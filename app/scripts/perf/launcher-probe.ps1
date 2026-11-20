<#
登录启动器（main.ts 里 --background 分支：拉起录制引擎就退出）的存活时间和内存峰值。

默认不碰你的真实数据：每次运行前在系统临时目录建一个数据目录，把 SCREENMEMO_DATA_DIR 指过去，
里面写一份打开了「登录时后台录制」的 config.json（open_at_login + open_at_login_ack），
这样量到的是真实的「拉起录制引擎」路径，engine.log、desktop-profile 和引擎录下的东西都只落在临时目录。
每次量完立即结束这次新拉起的引擎（连同它的子进程），全部跑完删掉临时目录、恢复 SCREENMEMO_DATA_DIR。
注意：引擎被结束之前的一两秒里，它会在临时目录里截几张屏。

  打包版：powershell -File scripts/perf/launcher-probe.ps1 -Exe "<安装目录>\ScreenMemoDesktop.exe" [-Runs 3]
  开发版：powershell -File scripts/perf/launcher-probe.ps1 -Exe app\node_modules\electron\dist\electron.exe -AppDir app [-Runs 3]

-UseRealDataDir：改用当前环境的数据目录（没设 SCREENMEMO_DATA_DIR 时就是应用的真实数据目录）。
  这会往真实的 engine.log 追加记录；设置里开了自启时会拉起引擎往真实库里录——量完照样会结束它，恢复原状。

每次运行之间等 TimeoutS 秒内退出；结果是每次的存活毫秒数、峰值工作集、峰值私有内存，以及这次拉起的引擎进程数。
第一次是冷缓存，后面几次是热缓存，分开看。
#>
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [string]$AppDir = '',
  [int]$Runs = 3,
  [int]$TimeoutS = 20,
  [switch]$UseRealDataDir
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Exe)) { throw "找不到 $Exe" }
$Exe = (Resolve-Path $Exe).Path
$argList = @()
if ($AppDir) { $argList += "`"$((Resolve-Path $AppDir).Path)`"" }
$argList += '--background'

# 结束一个进程和它的所有子孙进程（引擎会起原生助手）。先收集整棵树再从叶子往上结束
function Stop-ProcessTree([int]$RootId) {
  $all = @(Get-CimInstance Win32_Process)
  $ids = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($RootId)
  while ($queue.Count -gt 0) {
    $id = [int]$queue.Dequeue()
    [void]$ids.Add($id)
    foreach ($child in ($all | Where-Object { [int]$_.ParentProcessId -eq $id -and [int]$_.ProcessId -ne $id })) { $queue.Enqueue([int]$child.ProcessId) }
  }
  [array]::Reverse($ids)
  foreach ($id in $ids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
}

function Get-EngineProcesses {
  @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'engine[\\/]main\.js' -and $_.Name -notmatch 'powershell|pwsh' })
}

$savedDataDir = $env:SCREENMEMO_DATA_DIR
$tempRoot = $null
try {
  if (-not $UseRealDataDir) {
    $tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("screenmemo-perf-launcher-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $tempRoot | Out-Null
  }
  for ($run = 1; $run -le $Runs; $run++) {
    if ($tempRoot) {
      # 每次一个新的数据目录：第 2 次起不会被上次留下的引擎锁、日志影响
      $dataDir = Join-Path $tempRoot "run$run"
      New-Item -ItemType Directory -Path $dataDir | Out-Null
      # config.json 不能带 BOM（应用用 JSON.parse 直接读）
      [IO.File]::WriteAllText((Join-Path $dataDir 'config.json'), '{"open_at_login":true,"open_at_login_ack":true}', (New-Object Text.UTF8Encoding $false))
      $env:SCREENMEMO_DATA_DIR = $dataDir
    }
    $enginesBefore = @{}
    foreach ($c in (Get-EngineProcesses)) { $enginesBefore[[int]$c.ProcessId] = $true }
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
    $timedOut = -not $proc.HasExited
    # 这次拉起的引擎：开始前没有、父进程是这个启动器（Windows 上启动器退出后 ParentProcessId 仍是它）
    $newEngines = @(Get-EngineProcesses | Where-Object { -not $enginesBefore.ContainsKey([int]$_.ProcessId) -and [int]$_.ParentProcessId -eq $proc.Id })
    # 量完就结束：不让测量脚本悄悄恢复录制，也不留进程占着临时目录
    foreach ($e in $newEngines) { Stop-ProcessTree ([int]$e.ProcessId) }
    if ($timedOut) {
      Stop-ProcessTree $proc.Id
      Write-Warning "第 $run 次：$TimeoutS s 内没退出（启动器应该在拉起引擎后马上退出），已结束它；结束的引擎进程 $($newEngines.Count) 个"
      continue
    }
    $lifeMs = [math]::Round(($proc.ExitTime - $proc.StartTime).TotalMilliseconds)
    "第 {0} 次：存活 {1} ms，退出码 {2}，峰值工作集 {3:N1} MB，私有内存 {4:N1} MB，拉起的引擎进程 {5} 个（已结束）" -f $run, $lifeMs, $proc.ExitCode, ($peakWs / 1MB), ($peakPriv / 1MB), $newEngines.Count
    Start-Sleep -Seconds 2
  }
} finally {
  if ($tempRoot) {
    if ($null -eq $savedDataDir) { Remove-Item Env:SCREENMEMO_DATA_DIR -ErrorAction SilentlyContinue } else { $env:SCREENMEMO_DATA_DIR = $savedDataDir }
    # 进程刚结束时文件句柄可能还没放，删不掉就多试几次
    for ($i = 0; $i -lt 10 -and (Test-Path $tempRoot); $i++) {
      try { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 500 }
    }
    if (Test-Path $tempRoot) { Write-Warning "临时数据目录没删掉，可以手动删：$tempRoot" }
  }
}
