<#
.SYNOPSIS
  Cleanly stops and uninstalls the Number One Bridge Windows Service.
#>
[CmdletBinding()]
param(
  [string]$ServiceName = 'NumberOneBridge',
  [string]$InstallDir = 'C:\Program Files\NumberOneBridge',
  [string]$DataRoot = 'C:\ProgramData\NumberOneBridge',
  [int]$Port = 8080,
  [switch]$PurgeData
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$winswExe = Join-Path $InstallDir "$ServiceName.exe"
$nssmCmd = Get-Command nssm.exe -ErrorAction SilentlyContinue

if (Test-Path $winswExe) {
  try { & $winswExe stop } catch { }
  try { & $winswExe uninstall } catch { }
} elseif (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
  Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
  if ($nssmCmd) {
    & $nssmCmd.Source remove $ServiceName confirm
  } else {
    & sc.exe delete $ServiceName | Out-Null
  }
}

if (Get-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $ServiceName -Confirm:$false
}

$ruleName = "NumberOneBridge-TCP-$Port"
Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule

$startMenuDir = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\Number One Bridge'
if (Test-Path $startMenuDir) {
  Remove-Item -Path $startMenuDir -Recurse -Force
}

if ($PurgeData -and (Test-Path $DataRoot)) {
  Remove-Item -Path $DataRoot -Recurse -Force
  Write-Host "[n1-bridge] Purged journal data directory $DataRoot" -ForegroundColor Yellow
}

Write-Host "[n1-bridge] Service '$ServiceName' uninstalled." -ForegroundColor Green
