variable "name_prefix" {
  description = "Prefix applied to all AWS ECS resources for Number One Bridge."
  type        = string
  default     = "numberone-bridge"
}

variable "vpc_id" {
  description = "Existing AWS VPC ID where Number One Bridge will be installed."
  type        = string
}

variable "private_subnet_ids" {
  description = "Existing private subnet IDs for ECS tasks and EFS mount targets."
  type        = list(string)
}

variable "alb_subnet_ids" {
  description = "Existing subnet IDs for the Application Load Balancer (public or internal private)."
  type        = list(string)
}

variable "existing_ecs_cluster_arn" {
  description = "Optional ARN of an existing ECS cluster. If empty, a new ECS cluster is created."
  type        = string
  default     = ""
}

variable "internal_alb" {
  description = "Set true to deploy an internal corporate ALB inside your existing VPC."
  type        = bool
  default     = true
}

variable "allowed_ingress_cidrs" {
  description = "CIDR blocks permitted to reach bridge-main-viewer and SSE on the ALB."
  type        = list(string)
  default     = ["10.0.0.0/8"]
}

variable "certificate_arn" {
  description = "Optional ACM certificate ARN to enable HTTPS (443) listener on the ALB."
  type        = string
  default     = ""
}

variable "container_image" {
  description = "OCI image URI for Number One Bridge & bridge-main-viewer."
  type        = string
  default     = "ghcr.io/shadow-software-platform/numberone-bridge:0.1.0"
}

variable "container_port" {
  description = "Service listen port (default 8080 serves bridge-main-viewer at /)."
  type        = number
  default     = 8080
}

variable "cpu" {
  description = "Fargate task CPU units."
  type        = number
  default     = 512
}

variable "memory" {
  description = "Fargate task memory in MiB."
  type        = number
  default     = 1024
}

variable "admin_token_secret_arn" {
  description = "Optional existing AWS Secrets Manager ARN holding BRIDGE_ADMIN_TOKEN. If empty, a managed secret is created."
  type        = string
  default     = ""
}

variable "admin_token_initial_value" {
  description = "Initial BRIDGE_ADMIN_TOKEN value if creating a managed secret (leave empty to set out-of-band)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "serve_ui" {
  description = "Serve bridge-main-viewer default view at / on port 8080."
  type        = bool
  default     = true
}

variable "cors_origin" {
  description = "Optional Access-Control-Allow-Origin value."
  type        = string
  default     = ""
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention in days."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Common tags applied to all resources."
  type        = map(string)
  default     = {}
}
