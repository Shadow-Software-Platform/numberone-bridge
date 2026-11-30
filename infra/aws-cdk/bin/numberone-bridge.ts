#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NumberOneBridgeEcsStack } from '../lib/bridge-ecs-stack.js';

const app = new cdk.App();

new NumberOneBridgeEcsStack(app, 'NumberOneBridgeEcsStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1'
  },
  existingVpcId: app.node.tryGetContext('existingVpcId'),
  containerImage:
    app.node.tryGetContext('containerImage') ??
    'ghcr.io/shadow-software-platform/numberone-bridge:0.1.0',
  internalAlb: app.node.tryGetContext('internalAlb') !== 'false'
});
