terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40.0"
    }
  }
}

variable "name" {
  type    = string
  default = "numberone-bridge-vm"
}

variable "vpc_id" {
  description = "Existing AWS VPC ID."
  type        = string
}

variable "subnet_id" {
  description = "Existing subnet ID for the Linux or Windows Server VM."
  type        = string
}

variable "os_family" {
  description = "Target OS family: linux (systemd) or windows (Windows Service)."
  type        = string
  default     = "linux"
  validation {
    condition     = contains(["linux", "windows"], var.os_family)
    error_message = "os_family must be 'linux' or 'windows'."
  }
}

variable "ami_id" {
  description = "AMI ID (Ubuntu/RHEL/Amazon Linux 2023 or Windows Server 2022) in your AWS region."
  type        = string
}

variable "instance_type" {
  type    = string
  default = "t3.medium"
}

variable "port" {
  type    = number
  default = 8080
}

variable "allowed_cidrs" {
  type    = list(string)
  default = ["10.0.0.0/8"]
}

variable "package_version" {
  type    = string
  default = "0.1.0"
}

variable "admin_token" {
  type      = string
  sensitive = true
}

resource "aws_security_group" "vm" {
  name_prefix = "${var.name}-"
  vpc_id      = var.vpc_id

  ingress {
    description = "Number One Bridge & bridge-main-viewer default port"
    from_port   = var.port
    to_port     = var.port
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

locals {
  linux_user_data = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail
    npm install -g "@shadow-software-platform/numberone-bridge@${var.package_version}"
    mkdir -p /etc/numberone-bridge /var/lib/numberone-bridge
    cat > /etc/numberone-bridge/bridge.env <<ENV
    NODE_ENV=production
    BRIDGE_SERVICE_MODE=true
    BRIDGE_HOST=0.0.0.0
    BRIDGE_PORT=${var.port}
    BRIDGE_DATA_DIR=/var/lib/numberone-bridge
    BRIDGE_SERVE_UI=true
    BRIDGE_LOG_FORMAT=json
    BRIDGE_ADMIN_TOKEN=${var.admin_token}
    ENV
    chmod 0640 /etc/numberone-bridge/bridge.env
    n1-bridge service print-systemd --port ${var.port} --cli-script "$(command -v n1-bridge)" --user root --group root > /etc/systemd/system/numberone-bridge.service
    systemctl daemon-reload
    systemctl enable --now numberone-bridge.service
  EOF

  windows_user_data = <<-EOF
    <powershell>
    npm install -g "@shadow-software-platform/numberone-bridge@${var.package_version}"
    $env:BRIDGE_ADMIN_TOKEN = "${var.admin_token}"
    $pkgRoot = Join-Path (npm root -g).Trim() "@shadow-software-platform\numberone-bridge"
    & "$pkgRoot\deploy\windows\install-windows-service.ps1" -Port ${var.port} -AdminToken "${var.admin_token}"
    </powershell>
  EOF
}

resource "aws_instance" "this" {
  ami                    = var.ami_id
  instance_type          = var.instance_type
  subnet_id              = var.subnet_id
  vpc_security_group_ids = [aws_security_group.vm.id]
  user_data              = var.os_family == "windows" ? local.windows_user_data : local.linux_user_data

  root_block_device {
    encrypted   = true
    volume_type = "gp3"
    volume_size = 30
  }

  metadata_options {
    http_tokens = "required"
  }

  tags = {
    Name   = var.name
    OS     = var.os_family
    Viewer = "bridge-main-viewer"
  }
}

output "instance_id" {
  value = aws_instance.this.id
}

output "private_ip" {
  value = aws_instance.this.private_ip
}

output "bridge_main_viewer_url" {
  value = "http://${aws_instance.this.private_ip}:${var.port}/"
}
