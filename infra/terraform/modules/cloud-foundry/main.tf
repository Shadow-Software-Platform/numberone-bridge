terraform {
  required_version = ">= 1.6.0"
  required_providers {
    cloudfoundry = {
      source  = "cloudfoundry/cloudfoundry"
      version = ">= 1.0.0"
    }
  }
}

variable "org_name" {
  description = "Existing Cloud Foundry organization name."
  type        = string
}

variable "space_name" {
  description = "Existing Cloud Foundry space name."
  type        = string
}

variable "domain_name" {
  description = "Existing Cloud Foundry shared or private domain (e.g. apps.corp.example.com)."
  type        = string
}

variable "app_name" {
  type    = string
  default = "numberone-bridge"
}

variable "docker_image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

variable "admin_token" {
  type      = string
  sensitive = true
}

variable "volume_service_instance_id" {
  description = "Optional existing Cloud Foundry NFS/SMB volume service instance GUID for durable journal storage."
  type        = string
  default     = ""
}

data "cloudfoundry_org" "target" {
  name = var.org_name
}

data "cloudfoundry_space" "target" {
  name = var.space_name
  org  = data.cloudfoundry_org.target.id
}

data "cloudfoundry_domain" "target" {
  name = var.domain_name
}

resource "cloudfoundry_app" "bridge" {
  name       = var.app_name
  space_name = var.space_name
  org_name   = var.org_name

  docker_image = var.docker_image
  stopped      = false
  strategy     = "rolling"

  environment = {
    NODE_ENV                 = "production"
    BRIDGE_SERVICE_MODE      = "true"
    BRIDGE_HOST              = "0.0.0.0"
    BRIDGE_PORT              = "8080"
    BRIDGE_SERVE_UI          = "true"
    BRIDGE_TRUST_PROXY       = "true"
    BRIDGE_LOG_FORMAT        = "json"
    BRIDGE_SHUTDOWN_DRAIN_MS = "2000"
    BRIDGE_ADMIN_TOKEN       = var.admin_token
  }

  processes = [
    {
      type                         = "web"
      instances                    = 1
      memory                       = "512M"
      disk_quota                   = "2G"
      health_check_type            = "http"
      health_check_http_endpoint   = "/api/v1/health/ready"
      health_check_invocation_timeout = 5
    }
  ]

  routes = [
    {
      route = "${var.app_name}.${var.domain_name}"
    }
  ]
}

resource "cloudfoundry_service_credential_binding" "volume" {
  count            = var.volume_service_instance_id != "" ? 1 : 0
  type             = "app"
  service_instance = var.volume_service_instance_id
  app              = cloudfoundry_app.bridge.id
  parameters       = jsonencode({ mount = "/data" })
}

output "bridge_main_viewer_url" {
  value = "https://${var.app_name}.${var.domain_name}/"
}

output "sse_endpoint" {
  value = "https://${var.app_name}.${var.domain_name}/api/v1/sse"
}
