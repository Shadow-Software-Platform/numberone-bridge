import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeEngine } from '../src/engine/bridge-engine.js';
import {
  DEFAULT_BRIDGE_PORT,
  VIEWER_PRODUCT_NAME,
  detectDeploymentEnvironment,
  resolveBridgeServiceConfig
} from '../src/runtime/config.js';
import {
  renderCloudFoundryManifest,
  renderOpenRcScript,
  renderSystemdUnit,
  renderWindowsWinswXml
} from '../src/runtime/service-templates.js';
import { BridgeHttpServer } from '../src/server/http-server.js';

const tempDirs: string[] = [];
const activeServers: BridgeHttpServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-Platform Service Runtime & Port 8080 Default Configuration', () => {
  it('defaults to port 8080 and enforces flag > BRIDGE_PORT > PORT > config file precedence', async () => {
    expect(DEFAULT_BRIDGE_PORT).toBe(8080);

    const cfgDefault = await resolveBridgeServiceConfig({ env: {}, osPlatform: 'linux' });
    expect(cfgDefault.port).toBe(8080);
    expect(cfgDefault.serveUi).toBe(true);
    expect(cfgDefault.host).toBe('127.0.0.1');

    const cfgPaas = await resolveBridgeServiceConfig({
      env: { PORT: '9090' },
      osPlatform: 'linux'
    });
    expect(cfgPaas.port).toBe(9090);
    expect(cfgPaas.host).toBe('0.0.0.0');

    const cfgBridgePort = await resolveBridgeServiceConfig({
      env: { PORT: '9090', BRIDGE_PORT: '8443' },
      osPlatform: 'linux'
    });
    expect(cfgBridgePort.port).toBe(8443);

    const cfgFlag = await resolveBridgeServiceConfig({
      flags: { port: '8181' },
      env: { PORT: '9090', BRIDGE_PORT: '8443' },
      osPlatform: 'linux'
    });
    expect(cfgFlag.port).toBe(8181);
  });

  it('auto-detects Cloud Foundry VCAP + NFS volume, AWS ECS, Kubernetes, Azure ACA, GCP Cloud Run, Windows Service, and Linux systemd', async () => {
    const cfEnv: NodeJS.ProcessEnv = {
      PORT: '8080',
      CF_INSTANCE_INDEX: '0',
      CF_INSTANCE_GUID: 'cf-inst-123',
      VCAP_APPLICATION: JSON.stringify({
        application_name: 'numberone-bridge',
        space_name: 'prod',
        uris: ['numberone-bridge.apps.corp.example.com']
      }),
      VCAP_SERVICES: JSON.stringify({
        nfs: [
          {
            name: 'bridge-journal-vol',
            volume_mounts: [{ container_dir: '/var/vcap/data/nfs-bridge' }]
          }
        ]
      })
    };
    const cfCfg = await resolveBridgeServiceConfig({ env: cfEnv, osPlatform: 'linux' });
    expect(cfCfg.platformInfo.platform).toBe('cloud-foundry');
    expect(cfCfg.host).toBe('0.0.0.0');
    expect(cfCfg.trustProxy).toBe(true);
    expect(cfCfg.logFormat).toBe('json');
    expect(cfCfg.dataDir).toContain('/var/vcap/data/nfs-bridge');

    const ecsInfo = detectDeploymentEnvironment(
      { ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/abc' },
      'linux'
    );
    expect(ecsInfo.platform).toBe('aws-ecs');
    expect(ecsInfo.inContainer).toBe(true);

    expect(detectDeploymentEnvironment({ KUBERNETES_SERVICE_HOST: '10.96.0.1' }, 'linux').platform).toBe(
      'kubernetes'
    );
    expect(detectDeploymentEnvironment({ K_SERVICE: 'numberone-bridge' }, 'linux').platform).toBe(
      'gcp-cloud-run'
    );
    expect(detectDeploymentEnvironment({ CONTAINER_APP_NAME: 'n1bridge-app' }, 'linux').platform).toBe(
      'azure-container-apps'
    );

    const winCfg = await resolveBridgeServiceConfig({
      flags: { service: true },
      env: { ProgramData: 'C:\\ProgramData' },
      osPlatform: 'win32'
    });
    expect(winCfg.platformInfo.platform).toBe('windows-service');
    expect(winCfg.host).toBe('0.0.0.0');
    expect(winCfg.dataDir).toContain('NumberOneBridge');

    const linCfg = await resolveBridgeServiceConfig({
      flags: { service: true },
      env: {},
      osPlatform: 'linux'
    });
    expect(linCfg.platformInfo.platform).toBe('linux-systemd');
    expect(linCfg.dataDir).toBe('/var/lib/numberone-bridge');
  });

  it('loads JSON service config file via --config', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-cfg-'));
    tempDirs.push(dir);
    const cfgPath = path.join(dir, 'bridge.config.json');
    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        port: 8088,
        host: '0.0.0.0',
        basePath: '/ops/bridge/',
        trustProxy: true,
        metricsPublic: true,
        logFormat: 'json'
      }),
      'utf8'
    );

    const resolved = await resolveBridgeServiceConfig({
      flags: { config: cfgPath },
      env: {},
      osPlatform: 'linux'
    });
    expect(resolved.port).toBe(8088);
    expect(resolved.basePath).toBe('/ops/bridge');
    expect(resolved.trustProxy).toBe(true);
    expect(resolved.metricsPublic).toBe(true);
    expect(resolved.logFormat).toBe('json');
  });

  it('exposes /api/v1/health/{live,ready,startup}, /api/v1/metrics, /viewer-config.js, /bridge-main-viewer, basePath, and graceful drain 503', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'n1-bridge-svc-'));
    tempDirs.push(dataDir);

    const engine = new BridgeEngine({ dataDir, sse: { heartbeatMs: 60_000 } });
    const server = new BridgeHttpServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      basePath: '/bridge',
      trustProxy: true,
      metricsPublic: true,
      platform: 'aws-ecs',
      version: '0.1.0',
      auth: { adminToken: 'svc-secret', allowDevHeaderAuth: false }
    });
    activeServers.push(server);
    const addr = await server.listen();
    expect(addr.url).toContain('/bridge');

    const rootOrigin = `http://127.0.0.1:${addr.port}`;

    // Root health probes stay accessible even with basePath for ALB/K8s/CF
    const liveRes = await fetch(`${rootOrigin}/api/v1/health/live`);
    expect(liveRes.status).toBe(200);
    expect(((await liveRes.json()) as { status: string }).status).toBe('alive');

    const readyRes = await fetch(`${rootOrigin}/api/v1/health/ready`);
    expect(readyRes.status).toBe(200);
    const readyBody = (await readyRes.json()) as {
      status: string;
      pid: number;
      startedAt: string;
      capabilities: {
        repoMove: boolean;
        repoMerge: boolean;
        repoDelete: boolean;
        categoryManagement: boolean;
        sseHistoryWindow: boolean;
        subtasks: boolean;
        compression: boolean;
        compactViews: boolean;
        v12EventTypes: boolean;
        chainGapHealing: boolean;
        highResTelemetry: boolean;
        threeDVisualization: boolean;
      };
    };
    expect(readyBody.status).toBe('ready');
    expect(readyBody.pid).toBe(process.pid);
    expect(typeof readyBody.startedAt).toBe('string');
    expect(readyBody.capabilities).toEqual({
      repoMove: true,
      repoMerge: true,
      repoDelete: true,
      categoryManagement: true,
      sseHistoryWindow: true,
      subtasks: true,
      compression: true,
      compactViews: true,
      v12EventTypes: true,
      chainGapHealing: true,
      highResTelemetry: true,
      threeDVisualization: true
    });

    const healthRes = await fetch(`${addr.url}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(healthBody.viewer).toBe(VIEWER_PRODUCT_NAME);
    expect(healthBody.platform).toBe('aws-ecs');
    expect(healthBody.defaultPort).toBe(8080);
    expect(healthBody.pid).toBe(process.pid);
    expect((healthBody.capabilities as Record<string, boolean>).repoMove).toBe(true);
    expect((healthBody.capabilities as Record<string, boolean>).repoMerge).toBe(true);
    expect((healthBody.capabilities as Record<string, boolean>).repoDelete).toBe(true);

    // Prometheus metrics endpoint
    const metricsRes = await fetch(`${addr.url}/api/v1/metrics`);
    expect(metricsRes.status).toBe(200);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain('numberone_bridge_ready 1');
    expect(metricsText).toContain('numberone_bridge_journal_last_seq');

    // bridge-main-viewer default view, alias, and runtime viewer-config.js
    const rootHtml = await fetch(`${addr.url}/`);
    expect(rootHtml.status).toBe(200);
    expect(await rootHtml.text()).toContain('bridge-main-viewer');

    const aliasHtml = await fetch(`${addr.url}/bridge-main-viewer`);
    expect(aliasHtml.status).toBe(200);
    expect(await aliasHtml.text()).toContain('bridge-main-viewer');

    const cfgJs = await fetch(`${addr.url}/viewer-config.js`);
    expect(cfgJs.status).toBe(200);
    const cfgBody = await cfgJs.text();
    expect(cfgBody).toContain('__BRIDGE_MAIN_VIEWER_CONFIG__');
    expect(cfgBody).toContain('"/bridge"');

    // Graceful drain switches readiness & liveness to 503
    server.beginDrain();
    expect((await fetch(`${rootOrigin}/api/v1/health/ready`)).status).toBe(503);
    expect((await fetch(`${rootOrigin}/api/v1/health/live`)).status).toBe(503);
  });

  it('generates valid systemd, OpenRC, Windows WinSW, and Cloud Foundry service templates targeting port 8080', () => {
    const systemd = renderSystemdUnit();
    expect(systemd).toContain('BRIDGE_PORT=8080');
    expect(systemd).toContain('ProtectSystem=strict');

    const openrc = renderOpenRcScript();
    expect(openrc).toContain('#!/sbin/openrc-run');
    expect(openrc).toContain('--port 8080');

    const winsw = renderWindowsWinswXml();
    expect(winsw).toContain('<id>NumberOneBridge</id>');
    expect(winsw).toContain('value="8080"');

    const cf = renderCloudFoundryManifest();
    expect(cf).toContain('health-check-http-endpoint: /api/v1/health/ready');
    expect(cf).toContain('BRIDGE_PORT: "8080"');
  });

  it('ships syntactically valid JSON and balanced HCL/Terraform/Packer/Nomad deployment & IaC artifacts targeting port 8080', async () => {
    const root = process.cwd();
    const requiredFiles = [
      'deploy/windows/install-windows-service.ps1',
      'deploy/windows/uninstall-windows-service.ps1',
      'deploy/windows/install-antigravity-watcher.ps1',
      'deploy/windows/numberone-bridge.winsw.xml',
      'deploy/windows/bridge-main-viewer.ps1',
      'deploy/windows/bridge-main-viewer.cmd',
      'deploy/windows/iis-web.config',
      'deploy/linux/install-linux-service.sh',
      'deploy/linux/uninstall-linux-service.sh',
      'deploy/linux/install-antigravity-watcher.sh',
      'deploy/linux/uninstall-antigravity-watcher.sh',
      'deploy/linux/systemd/numberone-bridge.service',
      'deploy/linux/openrc/numberone-bridge',
      'deploy/linux/sysvinit/numberone-bridge',
      'deploy/linux/reverse-proxy/nginx.conf',
      'deploy/linux/reverse-proxy/caddy.Caddyfile',
      'deploy/linux/reverse-proxy/haproxy.cfg',
      'deploy/linux/reverse-proxy/apache-vhost.conf',
      'deploy/linux/packaging/nfpm.yaml',
      'deploy/aws-ecs/task-definition.fargate.json',
      'deploy/aws-ecs/task-definition.ec2.json',
      'deploy/aws-ecs/service-definition.json',
      'deploy/aws-ecs/appspec.yml',
      'deploy/aws-ecs/deploy-ecs.sh',
      'deploy/cloud-foundry/manifest.yml',
      'deploy/cloud-foundry/manifest-docker.yml',
      'deploy/cloud-foundry/deploy-cf.sh',
      'deploy/docker/docker-compose.yml',
      'deploy/docker/podman-quadlet/numberone-bridge.container',
      'deploy/kubernetes/base/statefulset.yaml',
      'deploy/helm/numberone-bridge/Chart.yaml',
      'deploy/nomad/numberone-bridge.nomad.hcl',
      'infra/terraform/modules/aws-ecs/main.tf',
      'infra/terraform/modules/aws-ec2-vm/main.tf',
      'infra/terraform/modules/azure-container-apps/main.tf',
      'infra/terraform/modules/gcp-cloud-run/main.tf',
      'infra/terraform/modules/cloud-foundry/main.tf',
      'infra/terraform/modules/digitalocean/main.tf',
      'infra/terraform/modules/oci-container-instances/main.tf',
      'infra/terraform/modules/kubernetes/main.tf',
      'infra/opentofu/encryption.tofu',
      'infra/pulumi/index.ts',
      'infra/cloudformation/aws-ecs-fargate.yaml',
      'infra/aws-cdk/lib/bridge-ecs-stack.ts',
      'infra/bicep/main.bicep',
      'infra/ansible/playbook-linux.yml',
      'infra/ansible/playbook-windows.yml',
      'infra/crossplane/xrd-numberonebridge.yaml',
      'infra/packer/numberone-bridge.pkr.hcl'
    ];

    for (const rel of requiredFiles) {
      const full = path.join(root, rel);
      const text = await fsp.readFile(full, 'utf8');
      expect(text.length, `${rel} must be non-empty`).toBeGreaterThan(20);

      if (rel.endsWith('.json')) {
        expect(() => JSON.parse(text), `${rel} must be valid JSON`).not.toThrow();
      }
      if (rel.endsWith('.tf') || rel.endsWith('.hcl') || rel.endsWith('.tofu')) {
        const opens = (text.match(/\{/g) ?? []).length;
        const closes = (text.match(/\}/g) ?? []).length;
        expect(opens, `${rel} must have balanced braces`).toBe(closes);
      }
    }
  });

  it('guarantees service installers restart existing running services on upgrade (never leaving stale backends behind)', async () => {
    const root = process.cwd();

    // 1. Validate bash syntax of Linux service & watcher scripts
    if (process.platform !== 'win32') {
      execFileSync('bash', ['-n', path.join(root, 'deploy/linux/install-linux-service.sh')], { stdio: 'pipe' });
      execFileSync('bash', ['-n', path.join(root, 'deploy/linux/uninstall-linux-service.sh')], { stdio: 'pipe' });
      execFileSync('bash', ['-n', path.join(root, 'deploy/linux/install-antigravity-watcher.sh')], { stdio: 'pipe' });
      execFileSync('bash', ['-n', path.join(root, 'deploy/linux/uninstall-antigravity-watcher.sh')], { stdio: 'pipe' });
    }

    // 2. Linux installers MUST run systemctl restart (NOT systemctl enable --now alone, which is a no-op on running units!)
    const linuxInstaller = await fsp.readFile(path.join(root, 'deploy/linux/install-linux-service.sh'), 'utf8');
    expect(linuxInstaller).not.toMatch(/systemctl\s+enable\s+--now/);
    expect(linuxInstaller).toContain('systemctl enable "${SERVICE_NAME}.service"');
    expect(linuxInstaller).toContain('systemctl restart "${SERVICE_NAME}.service"');
    expect(linuxInstaller).toContain('rc-service "${SERVICE_NAME}" restart');
    expect(linuxInstaller).toContain('"${INIT_PATH}" restart');
    expect(linuxInstaller).toContain('OLD_PID=');
    expect(linuxInstaller).toContain('capabilities.repoMove !== true');

    const linuxWatcherInstaller = await fsp.readFile(
      path.join(root, 'deploy/linux/install-antigravity-watcher.sh'),
      'utf8'
    );
    expect(linuxWatcherInstaller).not.toMatch(/systemctl\s+--user\s+enable\s+--now/);
    expect(linuxWatcherInstaller).toContain('systemctl --user enable "${SERVICE_NAME}.service"');
    expect(linuxWatcherInstaller).toContain('systemctl --user restart "${SERVICE_NAME}.service"');

    // 3. Windows installers MUST stop existing services/tasks in ALL modes (winsw, nssm, task, watcher)
    const winInstaller = await fsp.readFile(path.join(root, 'deploy/windows/install-windows-service.ps1'), 'utf8');
    expect(winInstaller).toContain('& $targetWinSw stop');
    expect(winInstaller).toContain('& $NssmExe stop $ServiceName');
    expect(winInstaller).toContain('Stop-ScheduledTask -TaskName $ServiceName');
    expect(winInstaller).toContain('$resp.capabilities.repoMove -eq $true');

    const winWatcherInstaller = await fsp.readFile(
      path.join(root, 'deploy/windows/install-antigravity-watcher.ps1'),
      'utf8'
    );
    expect(winWatcherInstaller).toContain('Stop-ScheduledTask -TaskName $TaskName');

    // 4. Ansible playbook MUST restart on package upgrade and flush handlers prior to readiness probe
    const ansibleLinux = await fsp.readFile(path.join(root, 'infra/ansible/playbook-linux.yml'), 'utf8');
    expect(ansibleLinux).toMatch(/npm install -g[\s\S]{0,200}notify:\s*Restart numberone-bridge/);
    expect(ansibleLinux).toContain('ansible.builtin.meta: flush_handlers');
  });
});
