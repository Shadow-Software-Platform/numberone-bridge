import { DEFAULT_BRIDGE_PORT } from './config.js';

export interface ServiceTemplateOptions {
  serviceName?: string;
  port?: number;
  host?: string;
  dataDir?: string;
  nodeBin?: string;
  cliScript?: string;
  user?: string;
  group?: string;
  envFile?: string;
  workingDir?: string;
  appName?: string;
}

function xmlEscape(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates a hardened Linux systemd service unit running Number One Bridge
 * and serving bridge-main-viewer on port 8080 by default.
 */
export function renderSystemdUnit(options: ServiceTemplateOptions = {}): string {
  const serviceName = options.serviceName ?? 'numberone-bridge';
  const port = options.port ?? DEFAULT_BRIDGE_PORT;
  const host = options.host ?? '0.0.0.0';
  const dataDir = options.dataDir ?? '/var/lib/numberone-bridge';
  const nodeBin = options.nodeBin ?? '/usr/bin/node';
  const cliScript = options.cliScript ?? '/opt/numberone-bridge/dist/cli.js';
  const user = options.user ?? 'n1bridge';
  const group = options.group ?? 'n1bridge';
  const envFile = options.envFile ?? '/etc/numberone-bridge/bridge.env';
  const workingDir = options.workingDir ?? '/opt/numberone-bridge';

  return `[Unit]
Description=Number One Bridge (n1-bridge) & bridge-main-viewer SSE Control Plane
Documentation=https://github.com/Shadow-Software-Platform/numberone-bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
Group=${group}
WorkingDirectory=${workingDir}
Environment=NODE_ENV=production
Environment=BRIDGE_SERVICE_MODE=true
Environment=BRIDGE_HOST=${host}
Environment=BRIDGE_PORT=${port}
Environment=BRIDGE_DATA_DIR=${dataDir}
Environment=BRIDGE_LOG_FORMAT=json
EnvironmentFile=-${envFile}
ExecStart=${nodeBin} ${cliScript} serve --service
Restart=on-failure
RestartSec=3s
TimeoutStopSec=30s
KillSignal=SIGTERM
LimitNOFILE=65536
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictRealtime=yes
LockPersonality=yes
ReadWritePaths=${dataDir}
CapabilityBoundingSet=
AmbientCapabilities=
SyslogIdentifier=${serviceName}

[Install]
WantedBy=multi-user.target
`;
}

/**
 * Generates an OpenRC init script for Alpine / Gentoo Linux servers.
 */
export function renderOpenRcScript(options: ServiceTemplateOptions = {}): string {
  const port = options.port ?? DEFAULT_BRIDGE_PORT;
  const host = options.host ?? '0.0.0.0';
  const dataDir = options.dataDir ?? '/var/lib/numberone-bridge';
  const nodeBin = options.nodeBin ?? '/usr/bin/node';
  const cliScript = options.cliScript ?? '/opt/numberone-bridge/dist/cli.js';
  const user = options.user ?? 'n1bridge';
  const group = options.group ?? 'n1bridge';
  const envFile = options.envFile ?? '/etc/numberone-bridge/bridge.env';

  return `#!/sbin/openrc-run
name="Number One Bridge"
description="Event-sourced SSE control plane and bridge-main-viewer on port ${port}"
command="${nodeBin}"
command_args="${cliScript} serve --service --host ${host} --port ${port} --data-dir ${dataDir}"
command_user="${user}:${group}"
command_background="yes"
pidfile="/run/\${RC_SVCNAME}.pid"
output_log="/var/log/numberone-bridge/stdout.log"
error_log="/var/log/numberone-bridge/stderr.log"

depend() {
  need net
  after firewall
}

start_pre() {
  if [ -f "${envFile}" ]; then
    set -a
    . "${envFile}"
    set +a
  fi
  checkpath --directory --owner ${user}:${group} --mode 0750 "${dataDir}"
  checkpath --directory --owner ${user}:${group} --mode 0750 /var/log/numberone-bridge
}
`;
}

/**
 * Generates a WinSW v2/v3 Windows Service descriptor for installing
 * Number One Bridge as a native Windows Service serving bridge-main-viewer on port 8080.
 */
export function renderWindowsWinswXml(options: ServiceTemplateOptions = {}): string {
  const serviceName = options.serviceName ?? 'NumberOneBridge';
  const port = options.port ?? DEFAULT_BRIDGE_PORT;
  const host = options.host ?? '0.0.0.0';
  const dataDir = options.dataDir ?? 'C:\\ProgramData\\NumberOneBridge\\data';
  const nodeBin = options.nodeBin ?? 'C:\\Program Files\\nodejs\\node.exe';
  const cliScript = options.cliScript ?? 'C:\\Program Files\\NumberOneBridge\\dist\\cli.js';
  const workingDir = options.workingDir ?? 'C:\\Program Files\\NumberOneBridge';

  return `<service>
  <id>${xmlEscape(serviceName)}</id>
  <name>Number One Bridge (${xmlEscape(serviceName)})</name>
  <description>Event-sourced, non-blocking aggregation bridge and bridge-main-viewer SSE control plane on port ${port}.</description>
  <executable>${xmlEscape(nodeBin)}</executable>
  <arguments>"${xmlEscape(cliScript)}" serve --service</arguments>
  <workingdirectory>${xmlEscape(workingDir)}</workingdirectory>
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <stoptimeout>30sec</stoptimeout>
  <stopparentprocessfirst>true</stopparentprocessfirst>
  <onfailure action="restart" delay="5 sec" />
  <onfailure action="restart" delay="15 sec" />
  <onfailure action="restart" delay="30 sec" />
  <resetfailure>1 hour</resetfailure>
  <env name="NODE_ENV" value="production" />
  <env name="BRIDGE_SERVICE_MODE" value="true" />
  <env name="BRIDGE_HOST" value="${xmlEscape(host)}" />
  <env name="BRIDGE_PORT" value="${port}" />
  <env name="BRIDGE_DATA_DIR" value="${xmlEscape(dataDir)}" />
  <env name="BRIDGE_SERVE_UI" value="true" />
  <env name="BRIDGE_LOG_FORMAT" value="json" />
  <logpath>C:\\ProgramData\\NumberOneBridge\\logs</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
`;
}

/**
 * Generates a Cloud Foundry manifest.yml ready for `cf push --strategy rolling`.
 */
export function renderCloudFoundryManifest(options: ServiceTemplateOptions = {}): string {
  const appName = options.appName ?? 'numberone-bridge';
  const port = options.port ?? DEFAULT_BRIDGE_PORT;
  return `---
version: 1
applications:
  - name: ${appName}
    instances: 1
    memory: 512M
    disk_quota: 2G
    buildpacks:
      - nodejs_buildpack
    command: node dist/cli.js serve --service
    health-check-type: http
    health-check-http-endpoint: /api/v1/health/ready
    health-check-invocation-timeout: 5
    env:
      NODE_ENV: production
      BRIDGE_HOST: 0.0.0.0
      BRIDGE_PORT: "${port}"
      BRIDGE_SERVE_UI: "true"
      BRIDGE_TRUST_PROXY: "true"
      BRIDGE_LOG_FORMAT: json
      BRIDGE_SSE_HEARTBEAT_MS: "15000"
`;
}

export interface AntigravityWatcherServiceOptions {
  serviceName?: string;
  nodeBin?: string;
  cliScript?: string;
  envFile?: string;
  brainDirs?: string;
  stateFile?: string;
  workingDir?: string;
}

/**
 * Generates a systemd --user service unit that tails Antigravity conversation transcripts
 * (~/.gemini/antigravity/brain and ~/.gemini/jetski/brain) and streams redacted chat events
 * into Number One Bridge in the background.
 */
export function renderAntigravityWatcherSystemdUnit(
  options: AntigravityWatcherServiceOptions = {}
): string {
  const serviceName = options.serviceName ?? 'numberone-antigravity-watcher';
  const nodeBin = options.nodeBin ?? '/usr/local/bin/node';
  const cliScript = options.cliScript ?? '/opt/numberone-bridge/dist/cli.js';
  const envFile = options.envFile ?? '%h/.config/numberone-bridge/tenant.env';
  const workingDir = options.workingDir ?? '%h';
  const brainDirEnv = options.brainDirs ? `Environment=ANTIGRAVITY_BRAIN_DIR=${options.brainDirs}\n` : '';
  const stateFileEnv = options.stateFile ? `Environment=ANTIGRAVITY_STATE_FILE=${options.stateFile}\n` : '';

  return `[Unit]
Description=Number One Bridge — Antigravity Chat Transcript Watcher (${serviceName})
Documentation=https://github.com/Shadow-Software-Platform/numberone-bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${workingDir}
Environment=NODE_ENV=production
${brainDirEnv}${stateFileEnv}EnvironmentFile=-${envFile}
ExecStart=${nodeBin} ${cliScript} connect-antigravity
Restart=on-failure
RestartSec=5s
TimeoutStopSec=15s
KillSignal=SIGTERM
NoNewPrivileges=yes
PrivateTmp=yes
SyslogIdentifier=${serviceName}

[Install]
WantedBy=default.target
`;
}

