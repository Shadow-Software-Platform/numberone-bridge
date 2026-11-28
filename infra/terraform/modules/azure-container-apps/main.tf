terraform {
  required_version = ">= 1.6.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 3.100.0"
    }
  }
}

variable "resource_group_name" {
  description = "Existing Azure Resource Group name."
  type        = string
}

variable "location" {
  type    = string
  default = "eastus2"
}

variable "name_prefix" {
  type    = string
  default = "n1bridge"
}

variable "infrastructure_subnet_id" {
  description = "Optional existing VNet delegated subnet ID for internal corporate deployment."
  type        = string
  default     = null
}

variable "internal_load_balancer_enabled" {
  type    = bool
  default = false
}

variable "container_image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

variable "container_port" {
  type    = number
  default = 8080
}

variable "admin_token" {
  type      = string
  sensitive = true
}

resource "azurerm_log_analytics_workspace" "this" {
  name                = "${var.name_prefix}-logs"
  location            = var.location
  resource_group_name = var.resource_group_name
  sku                 = "PerGB2018"
  retention_in_days   = 30
}

resource "azurerm_storage_account" "journal" {
  name                     = lower(replace("${var.name_prefix}journal", "-", ""))
  resource_group_name      = var.resource_group_name
  location                 = var.location
  account_tier             = "Standard"
  account_replication_type = "LRS"
  min_tls_version          = "TLS1_2"
}

resource "azurerm_storage_share" "journal" {
  name                 = "bridge-journal"
  storage_account_name = azurerm_storage_account.journal.name
  quota                = 20
}

resource "azurerm_container_app_environment" "this" {
  name                           = "${var.name_prefix}-env"
  location                       = var.location
  resource_group_name            = var.resource_group_name
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.this.id
  infrastructure_subnet_id       = var.infrastructure_subnet_id
  internal_load_balancer_enabled = var.internal_load_balancer_enabled
}

resource "azurerm_container_app_environment_storage" "journal" {
  name                         = "journal-share"
  container_app_environment_id = azurerm_container_app_environment.this.id
  account_name                 = azurerm_storage_account.journal.name
  share_name                   = azurerm_storage_share.journal.name
  access_key                   = azurerm_storage_account.journal.primary_access_key
  access_mode                  = "ReadWrite"
}

resource "azurerm_container_app" "this" {
  name                         = "${var.name_prefix}-app"
  container_app_environment_id = azurerm_container_app_environment.this.id
  resource_group_name          = var.resource_group_name
  revision_mode                = "Single"

  secret {
    name  = "bridge-admin-token"
    value = var.admin_token
  }

  template {
    min_replicas = 1
    max_replicas = 1

    volume {
      name         = "journal-data"
      storage_name = azurerm_container_app_environment_storage.journal.name
      storage_type = "AzureFile"
    }

    container {
      name   = "numberone-bridge"
      image  = var.container_image
      cpu    = 0.5
      memory = "1Gi"

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "BRIDGE_SERVICE_MODE"
        value = "true"
      }
      env {
        name  = "BRIDGE_HOST"
        value = "0.0.0.0"
      }
      env {
        name  = "BRIDGE_PORT"
        value = tostring(var.container_port)
      }
      env {
        name  = "BRIDGE_DATA_DIR"
        value = "/data"
      }
      env {
        name  = "BRIDGE_SERVE_UI"
        value = "true"
      }
      env {
        name  = "BRIDGE_TRUST_PROXY"
        value = "true"
      }
      env {
        name  = "BRIDGE_LOG_FORMAT"
        value = "json"
      }
      env {
        name        = "BRIDGE_ADMIN_TOKEN"
        secret_name = "bridge-admin-token"
      }

      volume_mounts {
        name = "journal-data"
        path = "/data"
      }

      readiness_probe {
        transport = "HTTP"
        port      = var.container_port
        path      = "/api/v1/health/ready"
      }

      liveness_probe {
        transport = "HTTP"
        port      = var.container_port
        path      = "/api/v1/health/live"
      }
    }
  }

  ingress {
    external_enabled = !var.internal_load_balancer_enabled
    target_port      = var.container_port
    transport        = "http"

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }
}

output "bridge_main_viewer_url" {
  value = "https://${azurerm_container_app.this.ingress[0].fqdn}/"
}

output "sse_endpoint" {
  value = "https://${azurerm_container_app.this.ingress[0].fqdn}/api/v1/sse"
}
