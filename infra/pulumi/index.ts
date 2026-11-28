import * as pulumi from '@pulumi/pulumi';
import * as aws from '@pulumi/aws';
import * as azure from '@pulumi/azure-native';
import * as gcp from '@pulumi/gcp';
import * as k8s from '@pulumi/kubernetes';

const cfg = new pulumi.Config();
const cloudProvider = cfg.get('cloudProvider') ?? 'aws'; // aws | azure | gcp | kubernetes
const namePrefix = cfg.get('namePrefix') ?? 'numberone-bridge';
const containerImage =
  cfg.get('containerImage') ?? 'ghcr.io/shadow-software-platform/numberone-bridge:0.1.0';
const containerPort = cfg.getNumber('containerPort') ?? 8080;
const adminToken = cfg.requireSecret('adminToken');

let bridgeMainViewerUrl: pulumi.Output<string>;
let sseEndpoint: pulumi.Output<string>;

if (cloudProvider === 'aws') {
  const vpcId = cfg.require('vpcId');
  const privateSubnets = cfg.requireObject<string[]>('privateSubnetIds');
  const albSubnets = cfg.requireObject<string[]>('albSubnetIds');
  const existingClusterArn = cfg.get('existingEcsClusterArn');

  const logGroup = new aws.cloudwatch.LogGroup(`${namePrefix}-logs`, {
    name: `/ecs/${namePrefix}`,
    retentionInDays: 30
  });

  const clusterArn = existingClusterArn
    ? pulumi.output(existingClusterArn)
    : new aws.ecs.Cluster(`${namePrefix}-cluster`, {
        name: `${namePrefix}-cluster`
      }).arn;

  const secret = new aws.secretsmanager.Secret(`${namePrefix}-admin-token`, {
    namePrefix: `${namePrefix}-admin-token-`
  });
  new aws.secretsmanager.SecretVersion(`${namePrefix}-admin-token-v1`, {
    secretId: secret.id,
    secretString: adminToken
  });

  const efs = new aws.efs.FileSystem(`${namePrefix}-journal`, { encrypted: true });
  const efsAp = new aws.efs.AccessPoint(`${namePrefix}-ap`, {
    fileSystemId: efs.id,
    posixUser: { uid: 1000, gid: 1000 },
    rootDirectory: {
      path: '/numberone-bridge',
      creationInfo: { ownerUid: 1000, ownerGid: 1000, permissions: '0750' }
    }
  });

  const albSg = new aws.ec2.SecurityGroup(`${namePrefix}-alb-sg`, {
    vpcId,
    ingress: [
      { protocol: 'tcp', fromPort: containerPort, toPort: containerPort, cidrBlocks: ['10.0.0.0/8'] }
    ],
    egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }]
  });

  const taskSg = new aws.ec2.SecurityGroup(`${namePrefix}-task-sg`, {
    vpcId,
    ingress: [
      { protocol: 'tcp', fromPort: containerPort, toPort: containerPort, securityGroups: [albSg.id] }
    ],
    egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }]
  });

  const efsSg = new aws.ec2.SecurityGroup(`${namePrefix}-efs-sg`, {
    vpcId,
    ingress: [{ protocol: 'tcp', fromPort: 2049, toPort: 2049, securityGroups: [taskSg.id] }],
    egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }]
  });

  const mountTargets = privateSubnets.map(
    (subnetId, i) =>
      new aws.efs.MountTarget(`${namePrefix}-mt-${i}`, {
        fileSystemId: efs.id,
        subnetId,
        securityGroups: [efsSg.id]
      })
  );

  const execRole = new aws.iam.Role(`${namePrefix}-exec-role`, {
    assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'ecs-tasks.amazonaws.com' })
  });
  new aws.iam.RolePolicyAttachment(`${namePrefix}-exec-default`, {
    role: execRole.name,
    policyArn: 'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy'
  });
  new aws.iam.RolePolicy(`${namePrefix}-exec-secret`, {
    role: execRole.id,
    policy: secret.arn.apply((arn) =>
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: [arn] }]
      })
    )
  });

  const alb = new aws.lb.LoadBalancer(`${namePrefix}-alb`, {
    internal: cfg.getBoolean('internalAlb') ?? true,
    loadBalancerType: 'application',
    subnets: albSubnets,
    securityGroups: [albSg.id],
    idleTimeout: 3600
  });

  const tg = new aws.lb.TargetGroup(`${namePrefix}-tg`, {
    vpcId,
    port: containerPort,
    protocol: 'HTTP',
    targetType: 'ip',
    healthCheck: { path: '/api/v1/health/ready', matcher: '200', interval: 15, timeout: 5 }
  });

  const listener = new aws.lb.Listener(`${namePrefix}-listener`, {
    loadBalancerArn: alb.arn,
    port: containerPort,
    protocol: 'HTTP',
    defaultActions: [{ type: 'forward', targetGroupArn: tg.arn }]
  });

  const taskDef = new aws.ecs.TaskDefinition(`${namePrefix}-td`, {
    family: namePrefix,
    networkMode: 'awsvpc',
    requiresCompatibilities: ['FARGATE'],
    cpu: '512',
    memory: '1024',
    executionRoleArn: execRole.arn,
    volumes: [
      {
        name: 'bridge-journal-data',
        efsVolumeConfiguration: {
          fileSystemId: efs.id,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId: efsAp.id, iam: 'DISABLED' }
        }
      }
    ],
    containerDefinitions: pulumi.all([logGroup.name, secret.arn]).apply(([lg, secArn]) =>
      JSON.stringify([
        {
          name: 'numberone-bridge',
          image: containerImage,
          essential: true,
          user: '1000:1000',
          readonlyRootFilesystem: true,
          portMappings: [{ containerPort, hostPort: containerPort, protocol: 'tcp' }],
          environment: [
            { name: 'NODE_ENV', value: 'production' },
            { name: 'BRIDGE_SERVICE_MODE', value: 'true' },
            { name: 'BRIDGE_HOST', value: '0.0.0.0' },
            { name: 'BRIDGE_PORT', value: String(containerPort) },
            { name: 'BRIDGE_DATA_DIR', value: '/data' },
            { name: 'BRIDGE_SERVE_UI', value: 'true' },
            { name: 'BRIDGE_TRUST_PROXY', value: 'true' },
            { name: 'BRIDGE_LOG_FORMAT', value: 'json' }
          ],
          secrets: [{ name: 'BRIDGE_ADMIN_TOKEN', valueFrom: secArn }],
          mountPoints: [{ sourceVolume: 'bridge-journal-data', containerPath: '/data', readOnly: false }],
          logConfiguration: {
            logDriver: 'awslogs',
            options: {
              'awslogs-group': lg,
              'awslogs-region': aws.config.region ?? 'us-east-1',
              'awslogs-stream-prefix': 'bridge'
            }
          }
        }
      ])
    )
  });

  new aws.ecs.Service(
    `${namePrefix}-svc`,
    {
      cluster: clusterArn,
      taskDefinition: taskDef.arn,
      launchType: 'FARGATE',
      desiredCount: 1,
      deploymentMaximumPercent: 100,
      deploymentMinimumHealthyPercent: 0,
      deploymentCircuitBreaker: { enable: true, rollback: true },
      networkConfiguration: {
        subnets: privateSubnets,
        securityGroups: [taskSg.id],
        assignPublicIp: false
      },
      loadBalancers: [
        { targetGroupArn: tg.arn, containerName: 'numberone-bridge', containerPort }
      ]
    },
    { dependsOn: [listener, ...mountTargets] }
  );

  bridgeMainViewerUrl = pulumi.interpolate`http://${alb.dnsName}:${containerPort}/`;
  sseEndpoint = pulumi.interpolate`http://${alb.dnsName}:${containerPort}/api/v1/sse`;
} else if (cloudProvider === 'azure') {
  const resourceGroupName = cfg.require('resourceGroupName');
  const location = cfg.get('location') ?? 'eastus2';

  const env = new azure.app.ManagedEnvironment(`${namePrefix}-env`, {
    resourceGroupName,
    location
  });

  const app = new azure.app.ContainerApp(`${namePrefix}-app`, {
    resourceGroupName,
    location,
    managedEnvironmentId: env.id,
    configuration: {
      activeRevisionsMode: 'Single',
      secrets: [{ name: 'bridge-admin-token', value: adminToken }],
      ingress: { external: true, targetPort: containerPort, transport: 'http' }
    },
    template: {
      scale: { minReplicas: 1, maxReplicas: 1 },
      containers: [
        {
          name: 'numberone-bridge',
          image: containerImage,
          resources: { cpu: 0.5, memory: '1Gi' },
          env: [
            { name: 'NODE_ENV', value: 'production' },
            { name: 'BRIDGE_SERVICE_MODE', value: 'true' },
            { name: 'BRIDGE_PORT', value: String(containerPort) },
            { name: 'BRIDGE_SERVE_UI', value: 'true' },
            { name: 'BRIDGE_ADMIN_TOKEN', secretRef: 'bridge-admin-token' }
          ]
        }
      ]
    }
  });

  bridgeMainViewerUrl = pulumi.interpolate`https://${app.configuration.apply((c) => c?.ingress?.fqdn ?? '')}/`;
  sseEndpoint = pulumi.interpolate`${bridgeMainViewerUrl}api/v1/sse`;
} else if (cloudProvider === 'gcp') {
  const project = cfg.require('gcpProject');
  const region = cfg.get('gcpRegion') ?? 'us-central1';

  const svc = new gcp.cloudrunv2.Service(`${namePrefix}-run`, {
    project,
    location: region,
    name: namePrefix,
    template: {
      timeout: '3600s',
      scaling: { minInstanceCount: 1, maxInstanceCount: 1 },
      containers: [
        {
          image: containerImage,
          ports: { containerPort },
          envs: [
            { name: 'NODE_ENV', value: 'production' },
            { name: 'BRIDGE_SERVICE_MODE', value: 'true' },
            { name: 'BRIDGE_SERVE_UI', value: 'true' },
            { name: 'BRIDGE_TRUST_PROXY', value: 'true' },
            { name: 'BRIDGE_ADMIN_TOKEN', value: adminToken }
          ]
        }
      ]
    }
  });

  bridgeMainViewerUrl = pulumi.interpolate`${svc.uri}/`;
  sseEndpoint = pulumi.interpolate`${svc.uri}/api/v1/sse`;
} else if (cloudProvider === 'kubernetes') {
  const namespaceName = cfg.get('namespace') ?? 'numberone-bridge';
  const ns = new k8s.core.v1.Namespace(`${namePrefix}-ns`, {
    metadata: { name: namespaceName }
  });
  new k8s.helm.v3.Chart(`${namePrefix}-chart`, {
    path: '../../deploy/helm/numberone-bridge',
    namespace: ns.metadata.name,
    values: {
      service: { port: containerPort },
      bridge: { adminToken }
    }
  });
  bridgeMainViewerUrl = pulumi.output(
    `http://${namePrefix}.${namespaceName}.svc.cluster.local:${containerPort}/`
  );
  sseEndpoint = pulumi.output(
    `http://${namePrefix}.${namespaceName}.svc.cluster.local:${containerPort}/api/v1/sse`
  );
} else {
  throw new Error(`Unsupported cloudProvider "${cloudProvider}". Use aws | azure | gcp | kubernetes.`);
}

export { bridgeMainViewerUrl, sseEndpoint };
