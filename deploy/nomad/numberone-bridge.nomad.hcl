# HashiCorp Nomad job specification for Number One Bridge & bridge-main-viewer (:8080)
# Supports existing Nomad + Consul + Vault enterprise clusters with CSI persistent volume.

variable "image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.2.0"
}

variable "datacenters" {
  type    = list(string)
  default = ["dc1"]
}

variable "csi_volume_id" {
  type    = string
  default = "numberone-bridge-journal"
}

job "numberone-bridge" {
  datacenters = var.datacenters
  type        = "service"

  update {
    max_parallel      = 1
    health_check      = "checks"
    min_healthy_time  = "15s"
    healthy_deadline  = "3m"
    progress_deadline = "5m"
    auto_revert       = true
  }

  group "bridge" {
    # Single-writer append-only SHA-256 hash-chained journal
    count = 1

    network {
      port "http" {
        static = 8080
        to     = 8080
      }
    }

    volume "journal" {
      type            = "csi"
      source          = var.csi_volume_id
      attachment_mode = "file-system"
      access_mode     = "single-node-writer"
    }

    service {
      name     = "numberone-bridge"
      port     = "http"
      provider = "consul"
      tags = [
        "viewer=bridge-main-viewer",
        "traefik.enable=true",
        "traefik.http.routers.numberone-bridge.rule=Host(`bridge.example.com`)",
        "traefik.http.services.numberone-bridge.loadbalancer.responseforwarding.flushinterval=-1"
      ]

      check {
        name     = "bridge-readiness"
        type     = "http"
        path     = "/api/v1/health/ready"
        interval = "15s"
        timeout  = "5s"
      }
    }

    task "bridge" {
      driver = "docker"

      config {
        image          = var.image
        ports          = ["http"]
        readonly_rootfs = true
        cap_drop       = ["all"]
      }

      volume_mount {
        volume      = "journal"
        destination = "/data"
        read_only   = false
      }

      env {
        NODE_ENV                = "production"
        BRIDGE_SERVICE_MODE     = "true"
        BRIDGE_HOST             = "0.0.0.0"
        BRIDGE_PORT             = "8080"
        BRIDGE_DATA_DIR         = "/data"
        BRIDGE_SERVE_UI         = "true"
        BRIDGE_TRUST_PROXY      = "true"
        BRIDGE_LOG_FORMAT       = "json"
        BRIDGE_SHUTDOWN_DRAIN_MS = "2500"
      }

      # Uncomment when integrated with HashiCorp Vault
      # template {
      #   data        = "BRIDGE_ADMIN_TOKEN={{ with secret \"secret/data/numberone-bridge\" }}{{ .Data.data.admin_token }}{{ end }}"
      #   destination = "secrets/bridge.env"
      #   env         = true
      # }

      resources {
        cpu    = 500
        memory = 1024
      }
    }
  }
}
