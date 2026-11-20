<#
登录启动器（main.ts 里 --background 分支：拉起录制引擎就退出）的存活时间和内存峰值。
注意：这会真的执行登录启动流程——设置里开了「开机自启」时会拉起录制引擎、开始录屏。
想只测启动器本身、不拉引擎，就设 SCREENMEMO_DATA_DIR 指一个空的临时目录（那里没有开机自启的设置）。

  打包版：powershell -File scripts/perf/launcher-probe.ps1 -Exe "<安装目录>\ScreenMemoDesktop.exe" [-Runs 3]
  开发版：powershell -File scripts/perf/launcher-probe.ps1 -Exe app\node_modules\electron\dist\electron.exe -AppDir app [-Runs 3]

每次运行之间等 TimeoutS 秒内退出；结果是每次的存活毫秒数、峰值工作集、峰值私有内存，以及期间有没有出现引擎进程。
第一次是冷缓存，后面几次是热缓存，分开看。
#>
param([Parameter(Mandatory = $true)][string]$Exe, [string]$AppDir = '', [int]$Runs = 3, [int]$TimeoutS = 20)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Exe)) { throw "找不到 $Exe" }
$argList = @()
if ($AppDir) { $argList += "`"$((Resolve-Path $AppDir).Path)`"" }
$argList += '--background'

for ($run = 1; $run -le $Runs; $run++) {
  $enginesBefore = @{}
  foreach ($c in (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'engine[\\/]main\.js' })) { $enginesBefore[[int]$c.ProcessId] = $true }
  $proc = Start-Process -FilePath $Exe -ArgumentList $argList -PassThru
  $peakWs = 0; $peakPriv = 0
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while (-not $proc.HasExited -and $sw.Elapsed.TotalSeconds -lt $TimeoutS) {
    try {
      $proc.Refresh()
      if ($proc.PeakWorkingSet64 -gt $peakWs) { $peakWs = $proc.PeakWorkingSet64 }
      if ($proc.PrivateMemorySize64 -gt $peakPriv) { $peakPriv = $proc.PrivateMemorySize64 }
    } catch { }
    [Threading.Thread]::Sleep(10)
  }
  if (-not $proc.HasExited) { Write-Warning "第 $run 次：$TimeoutS s 内没退出（启动器应该在拉起引擎后马上退出）"; continue }
  $lifeMs = [math]::Round(($proc.ExitTime - $proc.StartTime).TotalMilliseconds)
  $newEngines = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'engine[\\/]main\.js' -and -not $enginesBefore.ContainsKey([int]$_.ProcessId) })
  "第 {0} 次：存活 {1} ms，退出码 {2}，峰值工作集 {3:N1} MB，私有内存 {4:N1} MB，新出现的引擎进程 {5} 个" -f $run, $lifeMs, $proc.ExitCode, ($peakWs / 1MB), ($peakPriv / 1MB), $newEngines.Count
  Start-Sleep -Seconds 2
}
