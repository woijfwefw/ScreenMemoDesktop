<#
数一段时间里桌面应用主进程起了几个子进程（默认数 powershell.exe：引擎控制原来每次核对都起一个）。只读。

  powershell -File scripts/perf/count-spawns.ps1 [-MainPid <pid>] [-Seconds 60] [-ChildName powershell.exe]

-MainPid 不给时自动找主进程：打包版 ScreenMemoDesktop.exe、开发版 electron.exe 里命令行不带 --type= 的那个（只能有一个）。
每 100 ms 查一次，活不到 100 ms 的子进程可能漏数；要精确就开 Process Monitor。
#>
param([int]$MainPid = 0, [int]$Seconds = 60, [string]$ChildName = 'powershell.exe')
$ErrorActionPreference = 'Stop'

if ($MainPid -eq 0) {
  $found = @(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'ScreenMemoDesktop.exe' -or $_.Name -eq 'electron.exe') -and $_.CommandLine -notmatch '--type=' })
  if ($found.Count -ne 1) { throw "找到 $($found.Count) 个候选主进程，请用 -MainPid 指定（可先跑 procs.ps1 看）" }
  $MainPid = [int]$found[0].ProcessId
}

$seen = @{}; $polls = 0
# 开始前已经在的子进程不算
$before = @{}
foreach ($c in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$MainPid AND Name='$ChildName'")) { $before[[int]$c.ProcessId] = $true }
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
  $polls++
  foreach ($c in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$MainPid AND Name='$ChildName'")) {
    if (-not $before.ContainsKey([int]$c.ProcessId) -and -not $seen.ContainsKey([int]$c.ProcessId)) { $seen[[int]$c.ProcessId] = [math]::Round($sw.Elapsed.TotalSeconds, 1) }
  }
  [Threading.Thread]::Sleep(100)
}
$perMinute = [math]::Round($seen.Count * 60 / $Seconds, 1)
"主进程 pid=$MainPid，$Seconds s 内 $ChildName 新起 $($seen.Count) 个（约 $perMinute 个/分钟，查了 $polls 次）"
if ($seen.Count) { "出现时间（秒）：" + (($seen.Values | Sort-Object) -join ', ') }
