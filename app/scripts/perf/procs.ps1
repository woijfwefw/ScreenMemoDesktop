<#
列出和 ScreenMemo 有关的进程（只读快照）：主进程、渲染 / GPU / utility 子进程、录制引擎、原生助手，
带工作集、私有内存、CPU 秒、运行时长、线程数和截断的命令行，最后给内存合计。
「登录后 60 s 的进程」手测时用：注销再登录，等 60 s 跑一次。

  powershell -File scripts/perf/procs.ps1 [-Pattern <正则>]
#>
param([string]$Pattern = 'ScreenMemoDesktop|screenmemo-native|dist-desktop|engine[\\/]main\.js')

$procs = Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match $Pattern -or $_.Name -match $Pattern) -and $_.Name -notmatch 'powershell|pwsh' }
$rows = foreach ($p in $procs) {
  $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  if (-not $gp) { continue }
  $cmd = [string]$p.CommandLine
  if ($cmd.Length -gt 150) { $cmd = $cmd.Substring(0, 150) }
  $type = ''
  if ($cmd -match '--type=([a-z-]+)') { $type = $Matches[1] }
  if ($cmd -match '--utility-sub-type=([A-Za-z.]+)') { $type = "$type/" + $Matches[1] }
  if ($cmd -match 'engine[\\/]main\.js') { $type = 'engine' }
  [pscustomobject]@{
    Pid = $p.ProcessId; PPid = $p.ParentProcessId; Name = $p.Name; Type = $type
    WS_MB = [math]::Round($gp.WorkingSet64 / 1MB, 1)
    Priv_MB = [math]::Round($gp.PrivateMemorySize64 / 1MB, 1)
    CPU_s = [math]::Round($gp.CPU, 1)
    Up_s = [math]::Round(((Get-Date) - $gp.StartTime).TotalSeconds, 0)
    Thr = $gp.Threads.Count
    Cmd = $cmd
  }
}
$rows | Sort-Object Name, Pid | Format-Table -AutoSize | Out-String -Width 400
"合计：$(@($rows).Count) 个进程，工作集 $([math]::Round(($rows | Measure-Object WS_MB -Sum).Sum, 1)) MB，私有 $([math]::Round(($rows | Measure-Object Priv_MB -Sum).Sum, 1)) MB"
