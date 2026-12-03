# Starts the local agent board and the runner that wakes the agents.
# Board UI: http://127.0.0.1:4100   Logs: .board\board.log, .board\runner.log
# Stop: close the two minimized windows ("agent board" and "agent runner").
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
. (Join-Path $here 'common.ps1')
$nodeDir = Find-Node22

# Already running: do not start a second copy.
if (Test-Board) { Write-Host 'The board is already running.'; exit 0 }

# Read API keys from the user registry, so a key you changed is picked up.
foreach ($k in 'GEMINI_API_KEY', 'XAI_API_KEY') {
  $v = [Environment]::GetEnvironmentVariable($k, 'User')
  if ($v) { Set-Item "env:$k" $v }
}

function Start-Window($title, $cmd, $logName) {
  $log = Join-Path $here ".board\$logName"
  $inner = "`$host.UI.RawUI.WindowTitle='$title'; `$env:PATH='$nodeDir;'+`$env:PATH; $cmd 2>&1 | Tee-Object -FilePath '$log' -Append"
  Start-Process powershell -WorkingDirectory $here -WindowStyle Minimized -ArgumentList '-NoExit', '-NoProfile', '-Command', $inner
}

New-Item -ItemType Directory -Force (Join-Path $here '.board') | Out-Null
Start-Window 'agent board' 'npx vb serve --no-open' 'board.log'

# Start the runner only when the board answers.
$deadline = (Get-Date).AddSeconds(90)
do { Start-Sleep -Seconds 2; $ok = Test-Board } until ($ok -or (Get-Date) -gt $deadline)
if (-not $ok) { throw 'The board did not start within 90 s. See .board\board.log.' }

Start-Window 'agent runner' 'node runner.mjs' 'runner.log'
Write-Host 'Board and runner started. UI: http://127.0.0.1:4100'
