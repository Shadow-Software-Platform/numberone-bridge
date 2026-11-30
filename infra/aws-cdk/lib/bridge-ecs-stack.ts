import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

export interface NumberOneBridgeEcsStackProps extends cdk.StackProps {
  existingVpcId?: string;
  containerImage?: string;
  containerPort?: number;
  internalAlb?: boolean;
}

export class NumberOneBridgeEcsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: NumberOneBridgeEcsStackProps = {}) {
    super(scope, id, props);

    const containerPort = props.containerPort ?? 8080;
    const vpc = props.existingVpcId
      ? ec2.Vpc.fromLookup(this, 'ExistingVpc', { vpcId: props.existingVpcId })
      : new ec2.Vpc(this, 'BridgeVpc', { maxAzs: 2 });

    const cluster = new ecs.Cluster(this, 'BridgeCluster', {
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED
    });

    const adminSecret = new secretsmanager.Secret(this, 'BridgeAdminToken', {
      description: 'BRIDGE_ADMIN_TOKEN for Number One Bridge',
      generateSecretString: { passwordLength: 40, excludePunctuation: true }
    });

    const journalEfs = new efs.FileSystem(this, 'BridgeJournalEfs', {
      vpc,
      encrypted: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN
    });

    const accessPoint = journalEfs.addAccessPoint('BridgeJournalAp', {
      path: '/numberone-bridge',
      posixUser: { uid: '1000', gid: '1000' },
      createAcl: { ownerUid: '1000', ownerGid: '1000', permissions: '0750' }
    });

    const taskDef = new ecs.FargateTaskDefinition(this, 'BridgeTaskDef', {
      cpu: 512,
      memoryLimitMiB: 1024
    });

    taskDef.addVolume({
      name: 'bridge-journal-data',
      efsVolumeConfiguration: {
        fileSystemId: journalEfs.fileSystemId,
        transitEncryption: 'ENABLED',
        authorizationConfig: { accessPointId: accessPoint.accessPointId, iam: 'ENABLED' }
      }
    });

    const container = taskDef.addContainer('numberone-bridge', {
      image: ecs.ContainerImage.fromRegistry(
        props.containerImage ?? 'ghcr.io/shadow-software-platform/numberone-bridge:0.1.0'
      ),
      user: '1000:1000',
      readonlyRootFilesystem: true,
      stopTimeout: cdk.Duration.seconds(30),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'bridge',
        logRetention: logs.RetentionDays.ONE_MONTH
      }),
      environment: {
        NODE_ENV: 'production',
        BRIDGE_SERVICE_MODE: 'true',
        BRIDGE_HOST: '0.0.0.0',
        BRIDGE_PORT: String(containerPort),
        BRIDGE_DATA_DIR: '/data',
        BRIDGE_SERVE_UI: 'true',
        BRIDGE_TRUST_PROXY: 'true',
        BRIDGE_LOG_FORMAT: 'json',
        BRIDGE_SHUTDOWN_DRAIN_MS: '3000'
      },
      secrets: {
        BRIDGE_ADMIN_TOKEN: ecs.Secret.fromSecretsManager(adminSecret)
      }
    });

    container.addPortMappings({ containerPort, protocol: ecs.Protocol.TCP });
    container.addMountPoints({
      sourceVolume: 'bridge-journal-data',
      containerPath: '/data',
      readOnly: false
    });

    const service = new ecs.FargateService(this, 'BridgeService', {
      cluster,
      taskDefinition: taskDef,
      desiredCount: 1,
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      circuitBreaker: { enable: true, rollback: true },
      enableExecuteCommand: true
    });

    journalEfs.connections.allowDefaultPortFrom(service);

    const alb = new elbv2.ApplicationLoadBalancer(this, 'BridgeAlb', {
      vpc,
      internetFacing: !(props.internalAlb ?? true),
      idleTimeout: cdk.Duration.seconds(3600)
    });

    const listener = alb.addListener('Http8080', { port: containerPort, open: false });
    listener.addTargets('BridgeTargets', {
      port: containerPort,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      healthCheck: {
        path: '/api/v1/health/ready',
        interval: cdk.Duration.seconds(15),
        timeout: cdk.Duration.seconds(5)
      }
    });

    new cdk.CfnOutput(this, 'BridgeMainViewerUrl', {
      value: `http://${alb.loadBalancerDnsName}:${containerPort}/`
    });
    new cdk.CfnOutput(this, 'SseEndpoint', {
      value: `http://${alb.loadBalancerDnsName}:${containerPort}/api/v1/sse`
    });
  }
}
