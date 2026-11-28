// Azure Bicep template for Number One Bridge & bridge-main-viewer (:8080) on Azure Container Apps
// Supports installing into an existing Azure Resource Group and optional existing VNet Subnet.

@description('Deployment location')
param location string = resourceGroup().location

@description('Resource name prefix')
param namePrefix string = 'n1bridge'

@description('Container image URI')
param containerImage string = 'ghcr.io/shadow-software-platform/numberone-bridge:0.1.0'

@description('Service port serving bridge-main-viewer at /')
param containerPort int = 8080

@secure()
@description('BRIDGE_ADMIN_TOKEN secret value')
param adminToken string

@description('Optional existing delegated VNet subnet resource ID for private corporate deployment')
param existingSubnetId string = ''

@description('Set true to restrict ingress to internal VNet only')
param internalOnly bool = false

var storageAccountName = toLower(replace('${namePrefix}${uniqueString(resourceGroup().id)}', '-', ''))

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${namePrefix}-logs'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take(storageAccountName, 24)
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource fileServices 'Microsoft.Storage/storageAccounts/fileServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

resource journalShare 'Microsoft.Storage/storageAccounts/fileServices/shares@2023-05-01' = {
  parent: fileServices
  name: 'bridge-journal'
  properties: {
    shareQuota: 20
  }
}

resource acaEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${namePrefix}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
    vnetConfiguration: empty(existingSubnetId) ? null : {
      infrastructureSubnetId: existingSubnetId
      internal: internalOnly
    }
  }
}

resource envStorage 'Microsoft.App/managedEnvironments/storages@2024-03-01' = {
  parent: acaEnv
  name: 'journal-share'
  properties: {
    azureFile: {
      accountName: storageAccount.name
      accountKey: storageAccount.listKeys().keys[0].value
      shareName: journalShare.name
      accessMode: 'ReadWrite'
    }
  }
}

resource bridgeApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${namePrefix}-app'
  location: location
  dependsOn: [envStorage]
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      secrets: [
        {
          name: 'bridge-admin-token'
          value: adminToken
        }
      ]
      ingress: {
        external: !internalOnly
        targetPort: containerPort
        transport: 'http'
      }
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
      volumes: [
        {
          name: 'journal-data'
          storageName: 'journal-share'
          storageType: 'AzureFile'
        }
      ]
      containers: [
        {
          name: 'numberone-bridge'
          image: containerImage
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            { name: 'NODE_ENV', value: 'production' }
            { name: 'BRIDGE_SERVICE_MODE', value: 'true' }
            { name: 'BRIDGE_HOST', value: '0.0.0.0' }
            { name: 'BRIDGE_PORT', value: string(containerPort) }
            { name: 'BRIDGE_DATA_DIR', value: '/data' }
            { name: 'BRIDGE_SERVE_UI', value: 'true' }
            { name: 'BRIDGE_TRUST_PROXY', value: 'true' }
            { name: 'BRIDGE_LOG_FORMAT', value: 'json' }
            { name: 'BRIDGE_ADMIN_TOKEN', secretRef: 'bridge-admin-token' }
          ]
          volumeMounts: [
            {
              volumeName: 'journal-data'
              mountPath: '/data'
            }
          ]
          probes: [
            {
              type: 'Readiness'
              httpGet: {
                path: '/api/v1/health/ready'
                port: containerPort
              }
              periodSeconds: 10
            }
            {
              type: 'Liveness'
              httpGet: {
                path: '/api/v1/health/live'
                port: containerPort
              }
              periodSeconds: 20
            }
          ]
        }
      ]
    }
  }
}

output bridgeMainViewerUrl string = 'https://${bridgeApp.properties.configuration.ingress.fqdn}/'
output sseEndpoint string = 'https://${bridgeApp.properties.configuration.ingress.fqdn}/api/v1/sse'
