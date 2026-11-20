<#
桌面应用（Electron）各进程一段时间里的 CPU 和内存，外加这段时间主进程起过的短命子进程（powershell / reg / conhost）。只读。

  powershell -File scripts/perf/sample-app.ps1 [-MainPid <pid>] [-Seconds 120] [-Out <txt>]

-MainPid 不给时自动找主进程：打包版 ScreenMemoDesktop.exe、开发版 electron.exe 里命令行不带 --type= 的那个（只能有一个）。
-Out 给了就把结果另存一份（不能是应用数据目录）。
#>
param([int]$MainPid = 0, [int]$Seconds = 120, [string]$Out = '')
$ErrorActionPreference = 'Stop'

if ($MainPid -eq 0) {
  $found = @(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'ScreenMemoDesktop.exe' -or $_.Name -eq 'electron.exe') -and $_.CommandLine -notmatch '--type=' })
  if ($found.Count -ne 1) { throw "找到 $($found.Count) 个候选主进程，请用 -MainPid 指定（可先跑 procs.ps1 看）" }
  $MainPid = [int]$found[0].ProcessId
}

$targets = @{ $MainPid = 'main' }
foreach ($k in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$MainPid")) {
  $t = if ($k.CommandLine -match '--type=([\w-]+)') { $Matches[1] } else { $k.Name }
  if ($k.CommandLine -match 'utility-sub-type=([\w.]+)') { $t = "utility:" + $Matches[1] }
  $targets[[int]$k.ProcessId] = $t
}
$start = @{}
foreach ($p in $targets.Keys) { $pr = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($pr) { $start[$p] = $pr.TotalProcessorTime.TotalSeconds } }
$seen = @{}; $spawns = New-Object System.Collections.ArrayList; $wsMax = @{}
# 开始前已经在的不算（也省得对每个现有进程查一遍 CIM）
foreach ($pr in (Get-Process -Name powershell, pwsh, reg, conhost -ErrorAction SilentlyContinue)) { $seen[$pr.Id] = $true }
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
  foreach ($pr in (Get-Process -Name powershell, pwsh, reg, conhost -ErrorAction SilentlyContinue)) {
    if ($seen.ContainsKey($pr.Id)) { continue }
    $c = Get-CimInstance Win32_Process -Filter "ProcessId=$($pr.Id)" -ErrorAction SilentlyContinue
    $seen[$pr.Id] = $true
    if ($c -and $c.ParentProcessId -eq $MainPid) {
      $cmd = if ($c.CommandLine) { $c.CommandLine.Substring(0, [math]::Min(120, $c.CommandLine.Length)) } else { '' }
      [void]$spawns.Add([pscustomobject]@{ t = [math]::Round($sw.Elapsed.TotalSeconds, 1); pid = $pr.Id; name = $pr.Name; cmd = $cmd })
    }
  }
  foreach ($p in $targets.Keys) {
    $pr = Get-Process -Id $p -ErrorAction SilentlyContinue
    if ($pr -and (-not $wsMax[$p] -or $pr.WorkingSet64 -gt $wsMax[$p])) { $wsMax[$p] = $pr.WorkingSet64 }
  }
  Start-Sleep -Milliseconds 200
}
$elapsed = $sw.Elapsed.TotalSeconds
$lines = @("采样 $([math]::Round($elapsed, 1)) s，主进程 pid=$MainPid")
foreach ($p in $targets.Keys) {
  $pr = Get-Process -Id $p -ErrorAction SilentlyContinue
  if (-not $pr -or -not $start.ContainsKey($p)) { continue }
  $cpu = $pr.TotalProcessorTime.TotalSeconds - $start[$p]
  $lines += ("{0,-34} pid={1,-6} cpu_s={2,6:N2} 平均核%={3,5:N2} ws_MB={4,6:N1} ws_max_MB={5,6:N1} private_MB={6,6:N1} threads={7}" -f $targets[$p], $p, $cpu, (100 * $cpu / $elapsed), ($pr.WorkingSet64 / 1MB), ($wsMax[$p] / 1MB), ($pr.PrivateMemorySize64 / 1MB), $pr.Threads.Count)
}
$lines += "这段时间主进程起的短命子进程：$($spawns.Count) 个"
foreach ($s in $spawns) { $lines += ("  t={0,6}s pid={1} {2} {3}" -f $s.t, $s.pid, $s.name, $s.cmd) }
if ($Out) {
  $appData = Join-Path $env:APPDATA 'ScreenMemoDesktop'
  if ([IO.Path]::GetFullPath($Out).StartsWith([IO.Path]::GetFullPath($appData), [StringComparison]::OrdinalIgnoreCase)) { throw '-Out 不能写进应用数据目录' }
  $lines | Out-File -Encoding utf8 $Out
}
$lines
