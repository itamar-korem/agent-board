# Shared setup for start-board.ps1 and ask-board.ps1. Not meant to run alone.
$env:BOARD_URL = 'http://127.0.0.1:4100/api/board'

# Your own settings (name, Node path, models). Copy config.example.ps1 to config.local.ps1.
$localConfig = Join-Path $PSScriptRoot 'config.local.ps1'
if (Test-Path $localConfig) { . $localConfig }

# Vercel Board needs Node 22.18 or newer. Use BOARD_NODE_DIR, else the newest nvm-windows
# install, else "node" on PATH.
function Find-Node22 {
  $min = [version]'22.18.0'
  if ($env:BOARD_NODE_DIR) { return $env:BOARD_NODE_DIR }
  $roots = @($env:NVM_HOME, (Join-Path $env:LOCALAPPDATA 'nvm')) | Where-Object { $_ -and (Test-Path $_) }
  $best = $roots | ForEach-Object { Get-ChildItem $_ -Directory -Filter 'v*' } |
    Where-Object { $_.Name -match '^v\d+\.\d+\.\d+$' -and [version]$_.Name.TrimStart('v') -ge $min } |
    Sort-Object { [version]$_.Name.TrimStart('v') } -Descending | Select-Object -First 1
  if ($best) { return $best.FullName }
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node -and [version]((& $node.Source -v).TrimStart('v')) -ge $min) { return Split-Path $node.Source }
  throw 'Node 22.18 or newer not found. Install it, or set $env:BOARD_NODE_DIR in config.local.ps1.'
}

function Test-Board {
  try { return (Invoke-WebRequest $env:BOARD_URL -UseBasicParsing -TimeoutSec 3).StatusCode -lt 500 } catch { return $false }
}
