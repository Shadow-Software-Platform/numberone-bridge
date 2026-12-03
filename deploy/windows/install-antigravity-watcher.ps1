[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BridgeUrl,

  [Parameter(Mandatory = $true)]
  [string]$RepoId,

  [Parameter(Mandatory = $true)]
  [string]$Token,

  [string]$Principal = "user:$env:USERNAME",
  [string]$BrainDir = "",
  [string]$TaskName = "NumberOneBridgeAntigravityWatcher",
  [switch]$FromEnd
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  throw "Node.js >= 22 is required and was not found on PATH."
}
$NodeMajor = [int](& $NodeCmd.Source -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 22) {
  throw "Node.js >= 22 is required (found v$NodeMajor at $($NodeCmd.Source))."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$CliScript = Join-Path $RepoRoot "dist\cli.js"
if (-not (Test-Path $CliScript)) {
  throw "$CliScript not found. Run 'npm ci && npm run build' first."
}

$AppDataDir = Join-Path $env:LOCALAPPDATA "NumberOneBridge"
New-Item -ItemType Directory -Force -Path $AppDataDir | Out-Null

$StateFile = Join-Path $AppDataDir "antigravity-watcher-state.json"
$RunnerScript = Join-Path $AppDataDir "run-antigravity-watcher.cmd"

$Lines = @(
  "@echo off",
  "setlocal",
  "set `"BRIDGE_URL=$BridgeUrl`"",
  "set `"BRIDGE_TOKEN=$Token`"",
  "set `"BRIDGE_REPO_ID=$RepoId`"",
  "set `"BRIDGE_PRINCIPAL=$Principal`"",
  "set `"ANTIGRAVITY_STATE_FILE=$StateFile`""
)
if ($BrainDir) {
  $Lines += "set `"ANTIGRAVITY_BRAIN_DIR=$BrainDir`""
}
if ($FromEnd) {
  $Lines += "set `"ANTIGRAVITY_FROM_END=true`""
}
$Lines += "`"$($NodeCmd.Source)`" `"$CliScript`" connect-antigravity"

Set-Content -Path $RunnerScript -Value ($Lines -join "`r`n") -Encoding ASCII

# Restrict runner script containing the API token to the current user only
icacls $RunnerScript /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(F)" | Out-Null

$Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$RunnerScript`""
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 5 `
  -RestartInterval (New-TimeSpan -Minutes 1)

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Tails local Antigravity transcripts into Number One Bridge." `
  -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Host "[n1-bridge] Background Antigravity watcher task '$TaskName' registered and started."
Write-Host "[n1-bridge] Target Bridge: $BridgeUrl (repo=$RepoId)"
Write-Host "[n1-bridge] Checkpoint:    $StateFile"
