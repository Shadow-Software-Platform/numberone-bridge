output "alb_dns_name" {
  description = "Application Load Balancer DNS name."
  value       = aws_lb.this.dns_name
}

output "bridge_main_viewer_url" {
  description = "Default bridge-main-viewer URL on port 8080."
  value       = "http://${aws_lb.this.dns_name}:${var.container_port}/"
}

output "sse_endpoint" {
  description = "Real-time SSE endpoint URL."
  value       = "http://${aws_lb.this.dns_name}:${var.container_port}/api/v1/sse"
}

output "ecs_cluster_id" {
  description = "Target ECS cluster ID or ARN."
  value       = local.cluster_id
}

output "ecs_service_name" {
  description = "Deployed ECS service name."
  value       = aws_ecs_service.this.name
}

output "efs_file_system_id" {
  description = "Encrypted EFS FileSystem ID storing the SHA-256 event journal."
  value       = aws_efs_file_system.journal.id
}

output "admin_token_secret_arn" {
  description = "Secrets Manager ARN storing BRIDGE_ADMIN_TOKEN."
  value       = local.secret_arn
}
