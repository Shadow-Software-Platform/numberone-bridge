# OpenTofu root stack reusing the shared Terraform multi-cloud modules
# Works seamlessly with `tofu init && tofu plan && tofu apply`.

terraform {
  required_version = ">= 1.7.0"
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

module "bridge_aws_ecs" {
  source                   = "../terraform/modules/aws-ecs"
  vpc_id                   = var.vpc_id
  private_subnet_ids       = var.private_subnet_ids
  alb_subnet_ids           = var.alb_subnet_ids
  existing_ecs_cluster_arn = var.existing_ecs_cluster_arn
  container_port           = 8080
}

output "bridge_main_viewer_url" {
  value = module.bridge_aws_ecs.bridge_main_viewer_url
}
