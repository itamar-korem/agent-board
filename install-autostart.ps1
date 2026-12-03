# Starts the board at every Windows sign-in (a shortcut in your Startup folder).
# Remove it: .\install-autostart.ps1 -Remove
param([switch]$Remove)
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Agent board.lnk'
if ($Remove) { Remove-Item $lnk -ErrorAction SilentlyContinue; Write-Host 'Autostart removed.'; exit 0 }
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = 'powershell.exe'
$s.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$(Join-Path $PSScriptRoot 'start-board.ps1')`""
$s.WorkingDirectory = $PSScriptRoot
$s.Save()
Write-Host "Autostart added: $lnk"
