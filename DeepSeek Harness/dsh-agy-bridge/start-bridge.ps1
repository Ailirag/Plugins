# Запуск / перезапуск AGY OpenAI Bridge.
# Ключ — пользовательская переменная AGY_BRIDGE_KEY (её же читает профиль DSH).
#   powershell -ExecutionPolicy Bypass -File start-bridge.ps1         — перезапустить в отдельном окне
#   powershell -ExecutionPolicy Bypass -File start-bridge.ps1 -Stop   — только остановить
param([switch]$Stop)

$bridge = Join-Path $PSScriptRoot 'agy_openai_bridge.js'

Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'agy_openai_bridge\.js' } |
  ForEach-Object {
    $bridgePid = $_.ProcessId
    # ACP sessions are long-lived child processes: stop them too, otherwise they stay orphaned.
    Get-CimInstance Win32_Process -Filter "Name='agy.exe' AND ParentProcessId=$bridgePid" |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Stop-Process -Id $bridgePid -Force; "stopped pid $bridgePid"
  }
# Orphans of an earlier bridge that was killed without cleanup (parent process no longer exists).
Get-CimInstance Win32_Process -Filter "Name='agy.exe'" |
  Where-Object { $_.CommandLine -match 'acp --stdio' -and -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; "stopped orphan agy pid $($_.ProcessId)" }
if ($Stop) { return }

$env:AGY_BRIDGE_KEY = [Environment]::GetEnvironmentVariable('AGY_BRIDGE_KEY', 'User')
if (-not $env:AGY_BRIDGE_KEY) { Write-Warning 'AGY_BRIDGE_KEY не задан: API будет без проверки ключа' }
$node = (Get-Command node -ErrorAction Stop).Source
# Обычное свёрнутое окно: мост виден в панели задач, его вывод — в этом окне.
$p = Start-Process -FilePath $node -ArgumentList "`"$bridge`"" -WorkingDirectory $PSScriptRoot -WindowStyle Minimized -PassThru
"started pid $($p.Id)"
