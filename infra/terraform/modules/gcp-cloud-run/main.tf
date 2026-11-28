terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 5.25.0"
    }
  }
}

variable "project_id" {
  description = "Existing Google Cloud Project ID."
  type        = string
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "service_name" {
  type    = string
  default = "numberone-bridge"
}

variable "container_image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

variable "container_port" {
  type    = number
  default = 8080
}

variable "ingress" {
  description = "INGRESS_TRAFFIC_INTERNAL_ONLY for corporate VPCs or INGRESS_TRAFFIC_ALL."
  type        = string
  default     = "INGRESS_TRAFFIC_ALL"
}

variable "vpc_connector_name" {
  description = "Optional existing Serverless VPC Access connector for private infrastructures."
  type        = string
  default     = ""
}

variable "admin_token_secret_id" {
  description = "Existing Secret Manager secret ID holding BRIDGE_ADMIN_TOKEN."
  type        = string
}

variable "journal_bucket_name" {
  description = "GCS bucket mounted via Cloud Storage FUSE for durable append-only journal storage."
  type        = string
}

resource "google_service_account" "bridge" {
  project      = var.project_id
  account_id   = "${var.service_name}-sa"
  display_name = "Number One Bridge Service Account"
}

resource "google_secret_manager_secret_iam_member" "token_access" {
  project   = var.project_id
  secret_id = var.admin_token_secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.bridge.email}"
}

resource "google_storage_bucket_iam_member" "journal_rw" {
  bucket = var.journal_bucket_name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.bridge.email}"
}

resource "google_cloud_run_v2_service" "this" {
  project  = var.project_id
  name     = var.service_name
  location = var.region
  ingress  = var.ingress

  template {
    service_account = google_service_account.bridge.email
    # Extended 1h timeout for persistent Server-Sent Events (/api/v1/sse)
    timeout         = "3600s"

    scaling {
      min_instance_count = 1
      max_instance_count = 1
    }

    dynamic "vpc_access" {
      for_each = var.vpc_connector_name != "" ? [1] : []
      content {
        connector = var.vpc_connector_name
        egress    = "PRIVATE_RANGES_ONLY"
      }
    }

    volumes {
      name = "journal-data"
      gcs {
        bucket    = var.journal_bucket_name
        read_only = false
      }
    }

    containers {
      image = var.container_image

      ports {
        name           = "http1"
        container_port = var.container_port
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "BRIDGE_SERVICE_MODE"
        value = "true"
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
        name = "BRIDGE_ADMIN_TOKEN"
        value_source {
          secret_key_ref {
            secret  = var.admin_token_secret_id
            version = "latest"
          }
        }
      }

      volume_mounts {
        name       = "journal-data"
        mount_path = "/data"
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
        cpu_idle = false
      }

      startup_probe {
        http_get {
          path = "/api/v1/health/startup"
          port = var.container_port
        }
        initial_delay_seconds = 3
        period_seconds        = 5
      }

      liveness_probe {
        http_get {
          path = "/api/v1/health/live"
          port = var.container_port
        }
        period_seconds = 20
      }
    }
  }
}

output "bridge_main_viewer_url" {
  value = "${google_cloud_run_v2_service.this.uri}/"
}

output "sse_endpoint" {
  value = "${google_cloud_run_v2_service.this.uri}/api/v1/sse"
}
