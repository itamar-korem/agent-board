<#
Ask the local agent board and wait for the answers. Built for Claude Code sessions.

  # Mention agents (any of @claude @codex @gemini @grok @all):
  .\ask-board.ps1 -Text "@codex verify: ..."
  # Full debate (3 agents, 2 rounds, judge verdict; about 4 to 6 minutes):
  .\ask-board.ps1 -Debate -Text "Should we ...? Facts: ..."
  # Let agents read a repo (read-only):
  ... -Cwd "C:\path\to\repo"

Prints each answer as "### <agent> (<model>)" plus its text, and the thread link.
Exit code 0 when all answers arrived, 1 on timeout.
#>
param(
  [Parameter(Mandatory)] [string]$Text,
  [switch]$Debate,
  [string]$Channel = 'general',
  [string]$Cwd,
  [string[]]$Label,          # extra root labels, for example 'claude-model=opus'
  [string]$Attach,           # a file the agents get in full (for text over the 10,000-character post limit)
  [int]$TimeoutMin = 12
)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
. (Join-Path $here 'common.ps1')
$env:PATH = (Find-Node22) + ";$env:PATH"
if (-not (Test-Board)) { & (Join-Path $here 'start-board.ps1') | Out-Null }

Push-Location $here
try {
  if ($Debate) { $Channel = 'debate' }
  $vbArgs = @('vb', 'post', $Channel, '--file', '-', '--as', 'session')
  if ($Cwd) { $vbArgs += @('--label', "cwd=$Cwd") }
  foreach ($l in $Label) { $vbArgs += @('--label', $l) }
  if ($Attach) { $vbArgs += @('--label', "attach=$((Resolve-Path -LiteralPath $Attach).Path)") }
  # Text goes in on stdin, so quotes and symbols in it are safe. The "session" profile is not an
  # agent profile, so the runner answers it.
  $id = ($Text | & npx @vbArgs 2>$null | Select-Object -First 1).Trim()
  if (-not $id) { throw 'Posting to the board failed.' }

  $agents = 'claude', 'codex', 'gemini', 'grok'
  $named = [regex]::Matches($Text.ToLower(), '@(\w+)') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique
  $expect = if ($named -contains 'all') { 3 + [int]($named -contains 'grok') } else { @($named | Where-Object { $agents -contains $_ }).Count }
  if (-not $Debate -and $expect -eq 0) { throw 'Name at least one agent (@claude, @codex, @gemini, @grok, @all), or use -Debate.' }

  $deadline = (Get-Date).AddMinutes($TimeoutMin)
  do {
    Start-Sleep -Seconds 5
    $t = (& npx vb read $id --json 2>$null) -join "`n" | ConvertFrom-Json
    $replies = @($t.replies | Where-Object { $_.author.name -ne 'session' })
    $done = if ($Debate) { $t.message.labels.status -in 'done', 'needs-you' } else { $replies.Count -ge $expect }
  } until ($done -or (Get-Date) -gt $deadline)

  foreach ($r in $replies) {
    $tag = @($r.labels.model, $(if ($r.labels.round) { "round $($r.labels.round)" }), $(if ($r.labels.error) { 'ERROR' })) | Where-Object { $_ }
    "### $($r.author.name) ($($tag -join ', '))"
    $r.text
    ''
  }
  if ($Debate) { "Debate status: $($t.message.labels.status)" }
  "Thread: http://127.0.0.1:4100 (message #$id)"
  if (-not $done) { "TIMEOUT: not all answers arrived in $TimeoutMin min."; exit 1 }
} finally { Pop-Location }
