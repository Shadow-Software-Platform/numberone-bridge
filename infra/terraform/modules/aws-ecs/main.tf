data "aws_region" "current" {}

locals {
  create_cluster = var.existing_ecs_cluster_arn == ""
  cluster_id     = local.create_cluster ? aws_ecs_cluster.this[0].id : var.existing_ecs_cluster_arn
  create_secret  = var.admin_token_secret_arn == ""
  secret_arn     = local.create_secret ? aws_secretsmanager_secret.admin_token[0].arn : var.admin_token_secret_arn
  common_tags = merge(
    {
      Service   = "numberone-bridge"
      Viewer    = "bridge-main-viewer"
      ManagedBy = "terraform"
    },
    var.tags
  )
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/ecs/${var.name_prefix}"
  retention_in_days = var.log_retention_days
  tags              = local.common_tags
}

resource "aws_ecs_cluster" "this" {
  count = local.create_cluster ? 1 : 0
  name  = "${var.name_prefix}-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  tags = local.common_tags
}

resource "aws_secretsmanager_secret" "admin_token" {
  count                   = local.create_secret ? 1 : 0
  name_prefix             = "${var.name_prefix}-admin-token-"
  description             = "BRIDGE_ADMIN_TOKEN for Number One Bridge"
  recovery_window_in_days = 7
  tags                    = local.common_tags
}

resource "aws_secretsmanager_secret_version" "admin_token" {
  count         = local.create_secret && var.admin_token_initial_value != "" ? 1 : 0
  secret_id     = aws_secretsmanager_secret.admin_token[0].id
  secret_string = var.admin_token_initial_value
}

# Encrypted EFS persistent storage for append-only SHA-256 hash-chained journal
resource "aws_efs_file_system" "journal" {
  creation_token = "${var.name_prefix}-journal"
  encrypted      = true
  tags           = merge(local.common_tags, { Name = "${var.name_prefix}-journal" })
}

resource "aws_security_group" "alb" {
  name_prefix = "${var.name_prefix}-alb-"
  description = "ALB security group for Number One Bridge & bridge-main-viewer"
  vpc_id      = var.vpc_id

  ingress {
    description = "HTTP bridge-main-viewer / SSE"
    from_port   = var.certificate_arn == "" ? 80 : 443
    to_port     = var.certificate_arn == "" ? 80 : 443
    protocol    = "tcp"
    cidr_blocks = var.allowed_ingress_cidrs
  }

  ingress {
    description = "Direct port 8080 default view"
    from_port   = var.container_port
    to_port     = var.container_port
    protocol    = "tcp"
    cidr_blocks = var.allowed_ingress_cidrs
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = local.common_tags
}

resource "aws_security_group" "task" {
  name_prefix = "${var.name_prefix}-task-"
  description = "ECS task security group accepting port 8080 exclusively from ALB"
  vpc_id      = var.vpc_id

  ingress {
    description     = "ALB to Bridge container port"
    from_port       = var.container_port
    to_port         = var.container_port
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = local.common_tags
}

resource "aws_security_group" "efs" {
  name_prefix = "${var.name_prefix}-efs-"
  description = "EFS mount target security group for Number One Bridge journal"
  vpc_id      = var.vpc_id

  ingress {
    description     = "NFS from ECS tasks"
    from_port       = 2049
    to_port         = 2049
    protocol        = "tcp"
    security_groups = [aws_security_group.task.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = local.common_tags
}

resource "aws_efs_mount_target" "journal" {
  for_each        = toset(var.private_subnet_ids)
  file_system_id  = aws_efs_file_system.journal.id
  subnet_id       = each.value
  security_groups = [aws_security_group.efs.id]
}

resource "aws_efs_access_point" "journal" {
  file_system_id = aws_efs_file_system.journal.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/numberone-bridge"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "0750"
    }
  }

  tags = local.common_tags
}

# IAM Roles
data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name_prefix        = "${var.name_prefix}-exec-"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.common_tags
}

resource "aws_iam_role_policy_attachment" "execution_default" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  name = "read-bridge-admin-token"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [local.secret_arn]
      }
    ]
  })
}

resource "aws_iam_role" "task" {
  name_prefix        = "${var.name_prefix}-task-"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.common_tags
}

resource "aws_iam_role_policy" "task_efs" {
  name = "efs-journal-access"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite"
        ]
        Resource = [aws_efs_file_system.journal.arn]
        Condition = {
          StringEquals = {
            "elasticfilesystem:AccessPointArn" = aws_efs_access_point.journal.arn
          }
        }
      }
    ]
  })
}

# ALB tuned for long-lived Server-Sent Events (idle_timeout = 3600s)
resource "aws_lb" "this" {
  name               = substr("${var.name_prefix}-alb", 0, 32)
  internal           = var.internal_alb
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = var.alb_subnet_ids
  idle_timeout       = 3600
  tags               = local.common_tags
}

resource "aws_lb_target_group" "this" {
  name_prefix          = "n1br-"
  port                 = var.container_port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 15

  health_check {
    enabled             = true
    path                = "/api/v1/health/ready"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = local.common_tags
}

resource "aws_lb_listener" "port_8080" {
  load_balancer_arn = aws_lb.this.arn
  port              = var.container_port
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }
}

resource "aws_lb_listener" "primary" {
  load_balancer_arn = aws_lb.this.arn
  port              = var.certificate_arn != "" ? 443 : 80
  protocol          = var.certificate_arn != "" ? "HTTPS" : "HTTP"
  ssl_policy        = var.certificate_arn != "" ? "ELBSecurityPolicy-TLS13-1-2-2021-06" : null
  certificate_arn   = var.certificate_arn != "" ? var.certificate_arn : null

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }
}

resource "aws_ecs_task_definition" "this" {
  family                   = var.name_prefix
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.cpu)
  memory                   = tostring(var.memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  volume {
    name = "bridge-journal-data"
    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.journal.id
      transit_encryption = "ENABLED"
      authorization_config {
        access_point_id = aws_efs_access_point.journal.id
        iam             = "ENABLED"
      }
    }
  }

  container_definitions = jsonencode([
    {
      name                   = "numberone-bridge"
      image                  = var.container_image
      essential              = true
      user                   = "1000:1000"
      readonlyRootFilesystem = true
      stopTimeout            = 30
      portMappings = [
        {
          name          = "bridge-http"
          containerPort = var.container_port
          hostPort      = var.container_port
          protocol      = "tcp"
        }
      ]
      environment = [
        { name = "NODE_ENV", value = "production" },
        { name = "BRIDGE_SERVICE_MODE", value = "true" },
        { name = "BRIDGE_HOST", value = "0.0.0.0" },
        { name = "BRIDGE_PORT", value = tostring(var.container_port) },
        { name = "BRIDGE_DATA_DIR", value = "/data" },
        { name = "BRIDGE_SERVE_UI", value = tostring(var.serve_ui) },
        { name = "BRIDGE_TRUST_PROXY", value = "true" },
        { name = "BRIDGE_CORS_ORIGIN", value = var.cors_origin },
        { name = "BRIDGE_LOG_FORMAT", value = "json" },
        { name = "BRIDGE_SHUTDOWN_DRAIN_MS", value = "3000" }
      ]
      secrets = [
        {
          name      = "BRIDGE_ADMIN_TOKEN"
          valueFrom = local.secret_arn
        }
      ]
      mountPoints = [
        {
          sourceVolume  = "bridge-journal-data"
          containerPath = "/data"
          readOnly      = false
        }
      ]
      linuxParameters = {
        capabilities = {
          drop = ["ALL"]
        }
        initProcessEnabled = true
      }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "bridge"
        }
      }
    }
  ])

  tags = local.common_tags
}

resource "aws_ecs_service" "this" {
  name                               = var.name_prefix
  cluster                            = local.cluster_id
  task_definition                    = aws_ecs_task_definition.this.arn
  desired_count                      = 1
  launch_type                        = "FARGATE"
  health_check_grace_period_seconds  = 30
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = 0
  enable_execute_command             = true

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.task.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.this.arn
    container_name   = "numberone-bridge"
    container_port   = var.container_port
  }

  depends_on = [aws_efs_mount_target.journal, aws_lb_listener.port_8080]
  tags       = local.common_tags
}
