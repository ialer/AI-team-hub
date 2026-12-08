# start-connector.ps1 - 单实例启动 ATH connector（replaces ad-hoc Start-Process）
# 多个 connector 同时连 hub 会导致：同一 wake 起两个 dsh 进程 -> 抢 session 写句柄 ->
# 一个成功一个空回复；且两个实例各自持有不同 sessionId，上下文互相污染。
# 这个脚本用 PID 文件保证全局只有一个。

param(
  [string]$Config = 'D:\ai\项目\AI-team-hub\connectors\run\ningwei.json'
)

$ErrorActionPreference = 'Stop'
$node = 'C:\Program Files\nodejs\node.exe'
$script = 'D:\ai\项目\AI-team-hub\connectors\connector.mjs'
$workdir = 'D:\ai\项目\AI-team-hub'
$pidFile = Join-Path $env:TEMP 'ath-connector-ningwei.pid'

# 1. 已有的都杀掉（按 cmdline 精确匹配，不用 PID 文件判断，避免 PID 复用误判）
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'connectors[\\/]connector\.mjs' }
if ($existing) {
  foreach ($p in $existing) {
    Write-Output ("stopping existing connector " + $p.ProcessId)
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Seconds 2
}

# 2. 起一个
$proc = Start-Process -FilePath $node -ArgumentList @($script, '--config', $Config) -WorkingDirectory $workdir -WindowStyle Hidden -PassThru
$proc.Id | Set-Content $pidFile -Encoding ascii
Write-Output ("started pid=" + $proc.Id + " config=" + $Config)

Start-Sleep -Seconds 8
$now = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'connectors[\\/]connector\.mjs' }
Write-Output ("connector count now: " + ($now | Measure-Object).Count)
