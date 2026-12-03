<#
.SYNOPSIS
  Installs Number One Bridge (n1-bridge) & bridge-main-viewer as a native Windows Service on port 8080.
.DESCRIPTION
  Supports existing Windows Server (2019/2022/2025) and Windows 10/11 infrastructures using:
    - WinSW (recommended: self-contained XML wrapper with rolling logs & graceful stop)
    - NSSM (Non-Sucking Service Manager)
    - Native Windows Scheduled Task fallback (if neither WinSW nor NSSM is available)
  Configures NTFS permissions, Windows Firewall inbound rule for port 8080, automatic crash recovery,
  and optionally creates a Start Menu shortcut for bridge-main-viewer.
#>
[CmdletBinding()]
param(
  [string]$ServiceName = 'NumberOneBridge',
  [string]$InstallDir = 'C:\Program Files\NumberOneBridge',
  [string]$DataDir = 'C:\ProgramData\NumberOneBridge\data',
  [string]$LogDir = 'C:\ProgramData\NumberOneBridge\logs',
  [string]$HostAddress = '0.0.0.0',
  [int]$Port = 8080,
  [string]$AdminToken = $env:BRIDGE_ADMIN_TOKEN,
  [string]$AdminEmail = $env:BRIDGE_ADMIN_EMAIL,
  [string]$AdminEmails = $env:BRIDGE_ADMIN_EMAILS,
  [string]$AdminPassword = $env:BRIDGE_ADMIN_PASSWORD,
  [string]$AdminPasswordHash = $env:BRIDGE_ADMIN_PASSWORD_HASH,
  [string]$GoogleClientId = $env:BRIDGE_GOOGLE_CLIENT_ID,
  [string]$GoogleClientSecret = $env:BRIDGE_GOOGLE_CLIENT_SECRET,
  [string]$GoogleRedirectUri = $env:BRIDGE_GOOGLE_REDIRECT_URI,
  [string]$NodeExe = '',
  [ValidateSet('auto', 'winsw', 'nssm', 'task')]
  [string]$ServiceWrapper = 'auto',
  [string]$WinSwExe = '',
  [string]$NssmExe = '',
  [switch]$OpenFirewall = $true,
  [switch]$CreateViewerShortcut = $true,
  [switch]$EnableDemo
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---- STEP 1 (REQUIRED): Administrator Email ----
$EnvConfigPath = Join-Path (Split-Path $DataDir -Parent) 'bridge.config.json'
$effectiveAdminRaw = if (-not [string]::IsNullOrWhiteSpace($AdminEmails)) { $AdminEmails } else { $AdminEmail }
if ([string]::IsNullOrWhiteSpace($effectiveAdminRaw) -and (Test-Path $EnvConfigPath)) {
  try {
    $existingCfg = Get-Content -Path $EnvConfigPath -Raw | ConvertFrom-Json
    if ($existingCfg.localAuth -and $existingCfg.localAuth.adminEmails) {
      $effectiveAdminRaw = ($existingCfg.localAuth.adminEmails -join ',')
    } elseif ($existingCfg.googleOAuth -and $existingCfg.googleOAuth.adminEmails) {
      $effectiveAdminRaw = ($existingCfg.googleOAuth.adminEmails -join ',')
    } elseif ($existingCfg.adminEmails) {
      $effectiveAdminRaw = ($existingCfg.adminEmails -join ',')
    }
  } catch { }
}

if ([string]::IsNullOrWhiteSpace($effectiveAdminRaw)) {
  if ([Environment]::UserInteractive) {
    Write-Host '=== Step 1 (Required): Administrator Email (Zero Cloud Required) ===' -ForegroundColor Cyan
    $promptVal = Read-Host 'Enter Admin email [onimurasame@gmail.com]'
    $effectiveAdminRaw = if ([string]::IsNullOrWhiteSpace($promptVal)) { 'onimurasame@gmail.com' } else { $promptVal.Trim() }
  } else {
    throw 'Step 1 Error: -AdminEmail (or BRIDGE_ADMIN_EMAIL / -AdminEmails) is required as the first step of installation (e.g. -AdminEmail onimurasame@gmail.com).'
  }
}

$adminEmailList = @($effectiveAdminRaw -split '[,;\s]+' | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
if ($adminEmailList.Count -eq 0) {
  throw 'Step 1 Error: At least one valid Admin email is required (e.g. onimurasame@gmail.com).'
}
foreach ($em in $adminEmailList) {
  if ($em -notmatch '^[^\s@]+@[^\s@]+\.[^\s@]+$') {
    throw "Step 1 Error: Invalid admin email address '$em'."
  }
}
Write-Host "[n1-bridge] Step 1 complete - Admin email(s): $($adminEmailList -join ', ')" -ForegroundColor Green

# ---- STEP 2: Local Admin Password (Optional at install - or set in browser on first visit) ----
if ([string]::IsNullOrWhiteSpace($AdminPassword) -and [string]::IsNullOrWhiteSpace($AdminPasswordHash) -and -not (Test-Path $EnvConfigPath) -and [Environment]::UserInteractive) {
  Write-Host '=== Step 2: Local Admin Password (Device Security Keys enabled automatically) ===' -ForegroundColor Cyan
  $securePw = Read-Host 'Enter Local Admin password (min 6 chars, or Enter to set in browser on first visit)' -AsSecureString
  if ($securePw -and $securePw.Length -gt 0) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePw)
    try {
      $plainPw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ($plainPw.Length -lt 6) {
      throw 'Step 2 Error: Local Admin password must be at least 6 characters.'
    }
    $AdminPassword = $plainPw
  }
}

function Assert-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run install-windows-service.ps1 from an elevated Administrator PowerShell prompt.'
  }
}

Assert-Administrator

if ([string]::IsNullOrWhiteSpace($NodeExe)) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw 'Node.js >= 22 (node.exe) was not found on PATH. Install Node.js 22 LTS or pass -NodeExe.'
  }
  $NodeExe = $nodeCmd.Source
}

$nodeMajor = [int]((& $NodeExe -p "process.versions.node.split('.')[0]").Trim())
if ($nodeMajor -lt 22) {
  throw "Node.js >= 22 is required (found v$nodeMajor at $NodeExe)."
}

# Hash plaintext AdminPassword with Node scrypt so plaintext is never written to bridge.config.json
if (-not [string]::IsNullOrWhiteSpace($AdminPassword) -and [string]::IsNullOrWhiteSpace($AdminPasswordHash)) {
  if ($AdminPassword.Length -lt 6) {
    throw 'Step 2 Error: Local Admin password must be at least 6 characters.'
  }
  $prevPwEnv = $env:BRIDGE_PW_INPUT
  $env:BRIDGE_PW_INPUT = $AdminPassword
  try {
    $AdminPasswordHash = (& $NodeExe -e "const c=require('node:crypto');const s=c.randomBytes(16);const d=c.scryptSync(process.env.BRIDGE_PW_INPUT||'',s,64,{N:16384,r:8,p:1,maxmem:64*1024*1024});process.stdout.write('scrypt$16384$8$1$'+s.toString('hex')+'$'+d.toString('hex'));").Trim()
  } finally {
    $env:BRIDGE_PW_INPUT = $prevPwEnv
  }
  $AdminPassword = ''
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$CliEntry = Join-Path $InstallDir 'dist\cli.js'

Write-Host "[n1-bridge] Installing into $InstallDir (Port: $Port, DataDir: $DataDir)" -ForegroundColor Cyan

foreach ($dir in @($InstallDir, $DataDir, $LogDir, (Split-Path $DataDir -Parent))) {
  if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
}

# Copy built runtime payload if source differs from target InstallDir
if ($RepoRoot.TrimEnd('\') -ne $InstallDir.TrimEnd('\')) {
  foreach ($item in @('dist', 'ui', 'node_modules', 'package.json', 'LICENSE', 'NOTICE')) {
    $src = Join-Path $RepoRoot $item
    if (Test-Path $src) {
      Copy-Item -Path $src -Destination (Join-Path $InstallDir $item) -Recurse -Force
    }
  }
  Copy-Item -Path (Join-Path $PSScriptRoot 'bridge-main-viewer.ps1') -Destination $InstallDir -Force
  Copy-Item -Path (Join-Path $PSScriptRoot 'bridge-main-viewer.cmd') -Destination $InstallDir -Force
}

if (-not (Test-Path $CliEntry)) {
  throw "Missing compiled CLI at $CliEntry. Run 'npm ci && npm run build' before installing."
}

# Generate a strong admin token if none provided and not demo mode
if ([string]::IsNullOrWhiteSpace($AdminToken) -and -not $EnableDemo) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $AdminToken = 'n1b_admin_' + ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
  Write-Warning "Generated BRIDGE_ADMIN_TOKEN and stored in $EnvConfigPath (restrict ACLs accordingly)."
}

$localCfg = [ordered]@{
  enabled     = $true
  adminEmails = $adminEmailList
}
if (-not [string]::IsNullOrWhiteSpace($AdminPasswordHash)) {
  $localCfg.adminPasswordHash = $AdminPasswordHash.Trim()
}

$configObj = [ordered]@{
  host               = $HostAddress
  port               = $Port
  dataDir            = $DataDir
  adminEmails        = $adminEmailList
  localAuth          = $localCfg
  adminToken         = $AdminToken
  allowDevHeaderAuth = [bool]$EnableDemo
  serveUi            = $true
  trustProxy         = $false
  enableSimulator    = [bool]$EnableDemo
  logFormat          = 'json'
  logFile            = (Join-Path $LogDir 'numberone-bridge.log')
  shutdownDrainMs    = 2000
}
if (-not [string]::IsNullOrWhiteSpace($AdminPasswordHash)) {
  $configObj.adminPasswordHash = $AdminPasswordHash.Trim()
}
if (-not [string]::IsNullOrWhiteSpace($GoogleClientId)) {
  $googleCfg = [ordered]@{
    clientId    = $GoogleClientId.Trim()
    adminEmails = $adminEmailList
  }
  if (-not [string]::IsNullOrWhiteSpace($GoogleClientSecret)) {
    $googleCfg.clientSecret = $GoogleClientSecret.Trim()
  }
  if (-not [string]::IsNullOrWhiteSpace($GoogleRedirectUri)) {
    $googleCfg.redirectUri = $GoogleRedirectUri.Trim()
  }
  $configObj.googleOAuth = $googleCfg
}
$configObj | ConvertTo-Json -Depth 5 | Set-Content -Path $EnvConfigPath -Encoding UTF8

# Restrict ACLs on ProgramData folder (SYSTEM + Administrators + NetworkService)
& icacls (Split-Path $DataDir -Parent) /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" "NETWORK SERVICE:(OI)(CI)M" | Out-Null

# Detect service wrapper
if ($ServiceWrapper -eq 'auto') {
  if (-not [string]::IsNullOrWhiteSpace($WinSwExe) -and (Test-Path $WinSwExe)) {
    $ServiceWrapper = 'winsw'
  } elseif (Get-Command winsw.exe -ErrorAction SilentlyContinue) {
    $WinSwExe = (Get-Command winsw.exe).Source
    $ServiceWrapper = 'winsw'
  } elseif (-not [string]::IsNullOrWhiteSpace($NssmExe) -and (Test-Path $NssmExe)) {
    $ServiceWrapper = 'nssm'
  } elseif (Get-Command nssm.exe -ErrorAction SilentlyContinue) {
    $NssmExe = (Get-Command nssm.exe).Source
    $ServiceWrapper = 'nssm'
  } else {
    $ServiceWrapper = 'task'
  }
}

$serveArgs = "`"$CliEntry`" serve --service --config `"$EnvConfigPath`""
if ($EnableDemo) { $serveArgs += ' --demo' }

switch ($ServiceWrapper) {
  'winsw' {
    $targetWinSw = Join-Path $InstallDir "$ServiceName.exe"
    $targetXml = Join-Path $InstallDir "$ServiceName.xml"
    Copy-Item -Path $WinSwExe -Destination $targetWinSw -Force

    $xmlContent = @"
<service>
  <id>$ServiceName</id>
  <name>Number One Bridge ($ServiceName)</name>
  <description>Event-sourced SSE control plane and bridge-main-viewer on port $Port.</description>
  <executable>$NodeExe</executable>
  <arguments>$serveArgs</arguments>
  <workingdirectory>$InstallDir</workingdirectory>
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <stoptimeout>30sec</stoptimeout>
  <stopparentprocessfirst>true</stopparentprocessfirst>
  <onfailure action="restart" delay="5 sec" />
  <onfailure action="restart" delay="15 sec" />
  <onfailure action="restart" delay="30 sec" />
  <resetfailure>1 hour</resetfailure>
  <serviceaccount>
    <username>NT AUTHORITY\NetworkService</username>
  </serviceaccount>
  <env name="NODE_ENV" value="production" />
  <env name="BRIDGE_SERVICE_MODE" value="true" />
  <env name="BRIDGE_PORT" value="$Port" />
  <logpath>$LogDir</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
"@
    Set-Content -Path $targetXml -Value $xmlContent -Encoding UTF8

    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
      & $targetWinSw stop | Out-Null
      & $targetWinSw uninstall | Out-Null
    }
    & $targetWinSw install
    & $targetWinSw start
  }
  'nssm' {
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
      & $NssmExe stop $ServiceName | Out-Null
      & $NssmExe remove $ServiceName confirm | Out-Null
    }
    & $NssmExe install $ServiceName $NodeExe $serveArgs
    & $NssmExe set $ServiceName AppDirectory $InstallDir
    & $NssmExe set $ServiceName ObjectName "NT AUTHORITY\NetworkService" ""
    & $NssmExe set $ServiceName DisplayName "Number One Bridge ($ServiceName)"
    & $NssmExe set $ServiceName Description "Event-sourced SSE control plane and bridge-main-viewer on port $Port."
    & $NssmExe set $ServiceName Start SERVICE_DELAYED_AUTO_START
    & $NssmExe set $ServiceName AppStdout (Join-Path $LogDir 'stdout.log')
    & $NssmExe set $ServiceName AppStderr (Join-Path $LogDir 'stderr.log')
    & $NssmExe set $ServiceName AppRotateFiles 1
    & $NssmExe set $ServiceName AppRotateBytes 10485760
    & $NssmExe set $ServiceName AppEnvironmentExtra "NODE_ENV=production" "BRIDGE_SERVICE_MODE=true" "BRIDGE_PORT=$Port"
    & $NssmExe start $ServiceName
  }
  'task' {
    Write-Warning 'Neither winsw.exe nor nssm.exe found; installing as a SYSTEM boot-triggered Scheduled Task.'
    if (Get-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue) {
      Stop-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 1
    }
    $action = New-ScheduledTaskAction -Execute $NodeExe -Argument $serveArgs -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\NETWORK SERVICE' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName $ServiceName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $ServiceName
  }
}

if ($OpenFirewall) {
  $ruleName = "NumberOneBridge-TCP-$Port"
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Domain,Private | Out-Null
  }
}

if ($CreateViewerShortcut) {
  $startMenuDir = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\Number One Bridge'
  if (-not (Test-Path $startMenuDir)) { New-Item -ItemType Directory -Path $startMenuDir -Force | Out-Null }
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut((Join-Path $startMenuDir 'Bridge Main Viewer.lnk'))
  $shortcut.TargetPath = Join-Path $InstallDir 'bridge-main-viewer.cmd'
  $shortcut.Arguments = "--app-window --url http://127.0.0.1:$Port"
  $shortcut.WorkingDirectory = $InstallDir
  $shortcut.Description = "Launch bridge-main-viewer on port $Port"
  $shortcut.Save()
}

# Health & capabilities verification probe
$healthUrl = "http://127.0.0.1:$Port/api/v1/health/ready"
$healthy = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    if ($resp.status -eq 'ready' -and $resp.capabilities.repoMove -eq $true) {
      $healthy = $true
      break
    }
  } catch { }
}

if ($healthy) {
  Write-Host "[n1-bridge] Service '$ServiceName' is READY." -ForegroundColor Green
  Write-Host "[n1-bridge] Default bridge-main-viewer URL: http://127.0.0.1:$Port/" -ForegroundColor Green
  Write-Host "[n1-bridge] SSE endpoint:                  http://127.0.0.1:$Port/api/v1/sse" -ForegroundColor Green
} else {
  Write-Warning "Service installed, but $healthUrl did not respond within 15s. Check logs under $LogDir."
}
