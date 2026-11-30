terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "vpc_id" {
  type = string
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "alb_subnet_ids" {
  type = list(string)
}

variable "existing_ecs_cluster_arn" {
  type    = string
  default = ""
}

variable "admin_token_secret_arn" {
  type    = string
  default = ""
}

variable "container_image" {
  type    = string
  default = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

module "numberone_bridge" {
  source                   = "../../modules/aws-ecs"
  vpc_id                   = var.vpc_id
  private_subnet_ids       = var.private_subnet_ids
  alb_subnet_ids           = var.alb_subnet_ids
  existing_ecs_cluster_arn = var.existing_ecs_cluster_arn
  admin_token_secret_arn   = var.admin_token_secret_arn
  container_image          = var.container_image
  container_port           = 8080
  serve_ui                 = true
}

output "bridge_main_viewer_url" {
  value = module.numberone_bridge.bridge_main_viewer_url
}

output "sse_endpoint" {
  value = module.numberone_bridge.sse_endpoint
}
