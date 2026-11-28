<#
.SYNOPSIS
  Launches bridge-main-viewer on Windows (App Window, Browser, Proxy, Embedded :8080, or Windows Terminal CLI HUD).
.EXAMPLE
  .\bridge-main-viewer.ps1 -Url http://127.0.0.1:8080 -Mode app
  .\bridge-main-viewer.ps1 -Url https://bridge.corp.internal:8080 -Token $env:BRIDGE_TOKEN -Mode cli
#>
[CmdletBinding()]
param(
  [string]$Url = $(if ($env:BRIDGE_URL) { $env:BRIDGE_URL } else { 'http://127.0.0.1:8080' }),
  [string]$Token = $env:BRIDGE_TOKEN,
  [ValidateSet('app', 'web', 'cli', 'embedded')]
  [string]$Mode = 'app',
  [ValidateSet('tenant', 'group', 'owner')]
  [string]$GroupBy = 'tenant',
  [switch]$Demo
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$cliPath = Join-Path $PSScriptRoot 'dist\viewer\cli.js'
if (-not (Test-Path $cliPath)) {
  $cliPath = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path 'dist\viewer\cli.js'
}

if ($Mode -eq 'app' -and [string]::IsNullOrWhiteSpace($Token)) {
  # Fast zero-overhead launch straight against the service default view on :8080
  $edge = Get-Command msedge.exe -ErrorAction SilentlyContinue
  if (-not $edge) {
    $edgePath = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    if (Test-Path $edgePath) { $edge = $edgePath }
  }
  if ($edge) {
    $exe = if ($edge -is [string]) { $edge } else { $edge.Source }
    Start-Process -FilePath $exe -ArgumentList "--app=$Url"
    exit 0
  }
}

if (-not $nodeCmd) {
  Start-Process $Url
  exit 0
}

$argsList = @($cliPath, '--url', $Url, '--group-by', $GroupBy)
if (-not [string]::IsNullOrWhiteSpace($Token)) { $argsList += @('--token', $Token) }

switch ($Mode) {
  'app'      { $argsList += @('--web', '--app-window') }
  'web'      { $argsList += @('--web') }
  'cli'      { $argsList += @('--cli') }
  'embedded' {
    $argsList += @('--embedded', '--app-window')
    if ($Demo) { $argsList += '--demo' }
  }
}

& $nodeCmd.Source @argsList
