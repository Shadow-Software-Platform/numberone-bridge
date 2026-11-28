terraform {
  required_version = ">= 1.6.0"
  required_providers {
    helm = {
      source  = "hashicorp/helm"
      version = ">= 2.13.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = ">= 2.28.0"
    }
  }
}

variable "namespace" {
  type    = string
  default = "numberone-bridge"
}

variable "release_name" {
  type    = string
  default = "numberone-bridge"
}

variable "chart_path" {
  type    = string
  default = "../../../../deploy/helm/numberone-bridge"
}

variable "image_repository" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge"
}

variable "image_tag" {
  type    = string
  default = "0.1.0"
}

variable "service_port" {
  type    = number
  default = 8080
}

variable "ingress_enabled" {
  type    = bool
  default = true
}

variable "ingress_host" {
  type    = string
  default = "bridge.example.com"
}

variable "storage_class_name" {
  type    = string
  default = ""
}

variable "admin_token" {
  type      = string
  sensitive = true
}

resource "kubernetes_namespace" "this" {
  metadata {
    name = var.namespace
  }
}

resource "helm_release" "bridge" {
  name       = var.release_name
  namespace  = kubernetes_namespace.this.metadata[0].name
  chart      = var.chart_path
  atomic     = true
  wait       = true

  set {
    name  = "image.repository"
    value = var.image_repository
  }

  set {
    name  = "image.tag"
    value = var.image_tag
  }

  set {
    name  = "service.port"
    value = tostring(var.service_port)
  }

  set {
    name  = "ingress.enabled"
    value = tostring(var.ingress_enabled)
  }

  set {
    name  = "ingress.host"
    value = var.ingress_host
  }

  set {
    name  = "persistence.storageClassName"
    value = var.storage_class_name
  }

  set_sensitive {
    name  = "bridge.adminToken"
    value = var.admin_token
  }
}

output "namespace" {
  value = kubernetes_namespace.this.metadata[0].name
}

output "bridge_main_viewer_url" {
  value = var.ingress_enabled ? "https://${var.ingress_host}/" : "http://${var.release_name}.${var.namespace}.svc.cluster.local:${var.service_port}/"
}
