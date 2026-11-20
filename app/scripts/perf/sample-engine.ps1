<#
引擎在线采样（只读）：每隔 Step 秒记一次录制引擎进程和它的子进程（原生助手）的 CPU 累计秒、工作集、私有内存、线程数，
写成 CSV，结束时打印每个进程这段时间的 CPU 秒、平均占几个核、内存平均 / 最大值。
配合 db-check.mjs --since <Seconds> 拿到这段时间存了几帧，算每帧 CPU 秒。

  powershell -File scripts/perf/sample-engine.ps1 [-EnginePid <pid>] [-Seconds 600] [-Step 5] [-Out <csv>]

-EnginePid 不给时自动找命令行里带 engine\main.js 的进程（只能有一个）。-Out 默认写到系统临时目录（给了的话不能在应用数据目录或仓库里）。
#>
param([int]$EnginePid = 0, [int]$Seconds = 600, [int]$Step = 5, [string]$Out = '')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'perf-guard.ps1')
# -Out 不能落在应用数据目录或仓库里；开始采样前就查，免得采了 10 分钟才报错
if ($Out) { $Out = Assert-PerfOutPath $Out }

if ($EnginePid -eq 0) {
  $found = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'engine[\\/]main\.js' -and $_.Name -notmatch 'powershell|pwsh' })
  if ($found.Count -ne 1) { throw "找到 $($found.Count) 个引擎进程，请用 -EnginePid 指定（可先跑 procs.ps1 看）" }
  $EnginePid = [int]$found[0].ProcessId
}
if (-not (Get-Process -Id $EnginePid -ErrorAction SilentlyContinue)) { throw "进程 $EnginePid 不存在" }
if (-not $Out) { $Out = Join-Path ([IO.Path]::GetTempPath()) ("screenmemo-engine-sample-{0:yyyyMMdd-HHmmss}.csv" -f (Get-Date)) }

"t,pid,name,cpu_s,ws_mb,private_mb,threads,handles" | Out-File -Encoding utf8 $Out
$first = @{}; $last = @{}; $wsSum = @{}; $wsMax = @{}; $privMax = @{}; $count = @{}; $names = @{}
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
  $t = [int]$sw.Elapsed.TotalSeconds
  # 子进程每轮重新找：原生助手可能被引擎重启
  $ids = @($EnginePid) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$EnginePid" | ForEach-Object { [int]$_.ProcessId })
  foreach ($id in $ids) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $cpu = $p.TotalProcessorTime.TotalSeconds; $ws = $p.WorkingSet64 / 1MB; $priv = $p.PrivateMemorySize64 / 1MB
    "{0},{1},{2},{3:F2},{4:F1},{5:F1},{6},{7}" -f $t, $id, $p.ProcessName, $cpu, $ws, $priv, $p.Threads.Count, $p.HandleCount | Out-File -Append -Encoding utf8 $Out
    if (-not $first.ContainsKey($id)) { $first[$id] = @($cpu, $t); $wsSum[$id] = 0; $wsMax[$id] = 0; $privMax[$id] = 0; $count[$id] = 0; $names[$id] = $p.ProcessName }
    $last[$id] = @($cpu, $t); $wsSum[$id] += $ws; $count[$id] += 1
    if ($ws -gt $wsMax[$id]) { $wsMax[$id] = $ws }
    if ($priv -gt $privMax[$id]) { $privMax[$id] = $priv }
  }
  if (-not (Get-Process -Id $EnginePid -ErrorAction SilentlyContinue)) { Write-Warning "引擎进程 $EnginePid 已退出，提前结束"; break }
  Start-Sleep -Seconds $Step
}

"采样 $([math]::Round($sw.Elapsed.TotalSeconds)) s，引擎 pid=$EnginePid，明细：$Out"
$totalCpu = 0
foreach ($id in $first.Keys) {
  $cpu = $last[$id][0] - $first[$id][0]; $span = [math]::Max(1, $last[$id][1] - $first[$id][1]); $totalCpu += $cpu
  "{0,-22} pid={1,-6} cpu_s={2,8:F1} 平均核={3,5:F2} ws_avg_MB={4,7:F1} ws_max_MB={5,7:F1} private_max_MB={6,7:F1}" -f $names[$id], $id, $cpu, ($cpu / $span), ($wsSum[$id] / $count[$id]), $wsMax[$id], $privMax[$id]
}
"合计 CPU 秒：{0:F1}（除以 db-check.mjs --since {1} 的 savedInWindow 得每帧 CPU 秒）" -f $totalCpu, $Seconds
