<#
各 .ps1 测量脚本共用的写路径检查（用 . "$PSScriptRoot\perf-guard.ps1" 引入，不单独运行）。
和 lib.mjs 的 assertWritable 同一套规矩：输出不能落在应用的真实数据目录里，也不能落在仓库里
（输出里有进程命令行等本机信息，仓库的 .gitignore 不覆盖这些路径）。
#>

# 把用户给的路径按 PowerShell 的当前目录解析成完整路径（[IO.Path]::GetFullPath 用的是进程当前目录，可能和 $PWD 不同）
function Resolve-PerfPath([string]$Path) {
  $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

function Test-PerfPathInside([string]$Path, [string]$Dir) {
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
  $root = [IO.Path]::GetFullPath($Dir).TrimEnd('\', '/')
  $full.Equals($root, [StringComparison]::OrdinalIgnoreCase) -or $full.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

# 检查通过时返回完整路径；不通过就 throw
function Assert-PerfOutPath([string]$Path, [string]$What = '-Out') {
  $full = Resolve-PerfPath $Path
  $appData = if ($env:APPDATA) { Join-Path $env:APPDATA 'ScreenMemoDesktop' } else { $null }
  if ($appData -and (Test-PerfPathInside $full $appData)) { throw "$What（$full）在应用的真实数据目录里，测量脚本不往那里写" }
  $repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
  if (Test-PerfPathInside $full $repo) { throw "$What（$full）在仓库里，不能写在仓库里（含本机数据）" }
  $full
}
