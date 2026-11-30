terraform {
  required_version = ">= 1.6.0"
  required_providers {
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = ">= 2.36.0"
    }
  }
}

variable "name" {
  type    = string
  default = "numberone-bridge"
}

variable "region" {
  type    = string
  default = "nyc3"
}

variable "droplet_size" {
  type    = string
  default = "s-1vcpu-2gb"
}

variable "vpc_uuid" {
  description = "Optional existing DigitalOcean VPC UUID."
  type        = string
  default     = null
}

variable "ssh_key_fingerprints" {
  type    = list(string)
  default = []
}

variable "admin_token" {
  type      = string
  sensitive = true
}

variable "container_image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

resource "digitalocean_volume" "journal" {
  region                  = var.region
  name                    = "${var.name}-journal"
  size                    = 20
  initial_filesystem_type = "ext4"
  description             = "Persistent SHA-256 event journal for Number One Bridge"
}

resource "digitalocean_droplet" "bridge" {
  name     = var.name
  region   = var.region
  size     = var.droplet_size
  image    = "docker-20-04"
  vpc_uuid = var.vpc_uuid
  ssh_keys = var.ssh_key_fingerprints

  user_data = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p /mnt/bridge_journal
    mount -o discard,defaults,noatime "/dev/disk/by-id/scsi-0DO_Volume_${var.name}-journal" /mnt/bridge_journal || true
    chown 1000:1000 /mnt/bridge_journal
    docker run -d --name numberone-bridge --restart unless-stopped \
      --read-only --tmpfs /tmp:size=64m --cap-drop ALL --security-opt no-new-privileges \
      -p 8080:8080 \
      -v /mnt/bridge_journal:/data \
      -e BRIDGE_ADMIN_TOKEN='${var.admin_token}' \
      -e BRIDGE_PORT=8080 \
      -e BRIDGE_SERVE_UI=true \
      ${var.container_image}
  EOF
}

resource "digitalocean_volume_attachment" "journal" {
  droplet_id = digitalocean_droplet.bridge.id
  volume_id  = digitalocean_volume.journal.id
}

resource "digitalocean_firewall" "bridge" {
  name        = "${var.name}-fw"
  droplet_ids = [digitalocean_droplet.bridge.id]

  inbound_rule {
    protocol         = "tcp"
    port_range       = "8080"
    source_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "udp"
    port_range            = "53"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

output "bridge_main_viewer_url" {
  value = "http://${digitalocean_droplet.bridge.ipv4_address}:8080/"
}
