# HashiCorp Packer multi-cloud golden VM image template for Number One Bridge & bridge-main-viewer (:8080)
# Builds immutable hardened Linux VM images for AWS AMI, Azure Managed Image, and GCP Compute Image.

packer {
  required_version = ">= 1.10.0"
  required_plugins {
    amazon = {
      source  = "github.com/hashicorp/amazon"
      version = ">= 1.3.0"
    }
    azure = {
      source  = "github.com/hashicorp/azure"
      version = ">= 2.1.0"
    }
    googlecompute = {
      source  = "github.com/hashicorp/googlecompute"
      version = ">= 1.1.0"
    }
  }
}

variable "bridge_version" {
  type    = string
  default = "0.1.0"
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "gcp_project_id" {
  type    = string
  default = ""
}

source "amazon-ebs" "ubuntu24" {
  region        = var.aws_region
  instance_type = "t3.medium"
  ssh_username  = "ubuntu"
  ami_name      = "numberone-bridge-${var.bridge_version}-{{timestamp}}"

  source_ami_filter {
    filters = {
      name                = "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"
      root-device-type    = "ebs"
      virtualization-type = "hvm"
    }
    most_recent = true
    owners      = ["099720109477"]
  }
}

source "googlecompute" "ubuntu24" {
  project_id          = var.gcp_project_id
  source_image_family = "ubuntu-2404-lts-amd64"
  zone                = "us-central1-a"
  ssh_username        = "ubuntu"
  image_name          = "numberone-bridge-${replace(var.bridge_version, ".", "-")}-{{timestamp}}"
  image_family        = "numberone-bridge"
}

build {
  name = "numberone-bridge-golden-image"
  sources = [
    "source.amazon-ebs.ubuntu24",
    "source.googlecompute.ubuntu24"
  ]

  provisioner "shell" {
    inline = [
      "set -euo pipefail",
      "curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -",
      "sudo apt-get install -y nodejs",
      "sudo npm install -g @shadow-software-platform/numberone-bridge@${var.bridge_version}",
      "sudo groupadd --system n1bridge || true",
      "sudo useradd --system --gid n1bridge --home-dir /var/lib/numberone-bridge --shell /usr/sbin/nologin n1bridge || true",
      "sudo install -d -o n1bridge -g n1bridge -m 0750 /var/lib/numberone-bridge /var/log/numberone-bridge",
      "sudo install -d -o root -g n1bridge -m 0750 /etc/numberone-bridge",
      "CLI_BIN=$(readlink -f $(command -v n1-bridge))",
      "sudo n1-bridge service print-systemd --port 8080 --cli-script \"$CLI_BIN\" --working-dir \"$(dirname $(dirname $CLI_BIN))\" | sudo tee /etc/systemd/system/numberone-bridge.service >/dev/null",
      "sudo systemctl daemon-reload",
      "sudo systemctl enable numberone-bridge.service",
      "bridge-main-viewer --version",
      "n1-bridge --version"
    ]
  }
}
