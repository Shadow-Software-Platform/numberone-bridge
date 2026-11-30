terraform {
  required_version = ">= 1.6.0"
  required_providers {
    oci = {
      source  = "oracle/oci"
      version = ">= 5.35.0"
    }
  }
}

variable "compartment_id" {
  description = "Existing OCI Compartment OCID."
  type        = string
}

variable "availability_domain" {
  description = "OCI Availability Domain name."
  type        = string
}

variable "subnet_id" {
  description = "Existing OCI VCN Subnet OCID."
  type        = string
}

variable "display_name" {
  type    = string
  default = "numberone-bridge"
}

variable "container_image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

variable "admin_token" {
  type      = string
  sensitive = true
}

resource "oci_container_instances_container_instance" "bridge" {
  compartment_id      = var.compartment_id
  availability_domain = var.availability_domain
  display_name        = var.display_name
  shape               = "CI.Standard.E4.Flex"

  shape_config {
    ocpus         = 1
    memory_in_gbs = 2
  }

  vnics {
    subnet_id             = var.subnet_id
    is_public_ip_assigned = false
    display_name          = "${var.display_name}-vnic"
  }

  volumes {
    name        = "journal-data"
    volume_type = "EMPTYDIR"
  }

  containers {
    display_name = "numberone-bridge"
    image_url    = var.container_image

    environment_variables = {
      NODE_ENV                 = "production"
      BRIDGE_SERVICE_MODE      = "true"
      BRIDGE_HOST              = "0.0.0.0"
      BRIDGE_PORT              = "8080"
      BRIDGE_DATA_DIR          = "/data"
      BRIDGE_SERVE_UI          = "true"
      BRIDGE_TRUST_PROXY       = "true"
      BRIDGE_LOG_FORMAT        = "json"
      BRIDGE_ADMIN_TOKEN       = var.admin_token
    }

    volume_mounts {
      mount_path  = "/data"
      volume_name = "journal-data"
    }

    health_checks {
      health_check_type          = "HTTP"
      path                       = "/api/v1/health/ready"
      port                       = 8080
      interval_in_seconds        = 15
      timeout_in_seconds         = 5
      failure_threshold          = 3
      initial_delay_in_seconds   = 10
    }
  }
}

output "container_instance_id" {
  value = oci_container_instances_container_instance.bridge.id
}

output "private_ip" {
  value = oci_container_instances_container_instance.bridge.vnics[0].private_ip
}

output "bridge_main_viewer_url" {
  value = "http://${oci_container_instances_container_instance.bridge.vnics[0].private_ip}:8080/"
}
