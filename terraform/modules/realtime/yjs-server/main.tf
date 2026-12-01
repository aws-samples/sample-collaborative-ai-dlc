data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_ecr_authorization_token" "token" {}

locals {
  partition       = data.aws_partition.current.partition
  dns_suffix      = data.aws_partition.current.dns_suffix
  yjs_lb_name_raw = "${var.project_name}-yjs-${var.environment}"
  yjs_lb_name     = length(local.yjs_lb_name_raw) <= 32 ? local.yjs_lb_name_raw : "${substr(local.yjs_lb_name_raw, 0, 23)}-${substr(sha1(local.yjs_lb_name_raw), 0, 8)}"
  worker_cpu      = coalesce(var.scaling.cpu, var.environment == "prod" ? 1024 : 256)
  worker_memory   = coalesce(var.scaling.memory, var.environment == "prod" ? 2048 : 512)
  service_name    = "${var.project_name}-yjs-server"
  metric_service  = "${var.project_name}-yjs-server-${var.environment}"
  min_capacity    = try(var.scaling.autoscaling.min_capacity, var.scaling.desired_count)
  max_capacity    = try(var.scaling.autoscaling.max_capacity, var.scaling.desired_count)
  valid_memory = {
    "256"  = [512, 1024, 2048]
    "512"  = range(1024, 4097, 1024)
    "1024" = range(2048, 8193, 1024)
    "2048" = range(4096, 16385, 1024)
    "4096" = range(8192, 30721, 1024)
  }
}

terraform {
  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.0"
    }
  }
}

provider "docker" {
  # Private ECR push auth. Buildx source pulls instead read DOCKER_CONFIG, set
  # by scripts/with-public-ecr-auth.mjs before deployment applies.
  # Support for Podman via DOCKER_HOST environment variable (e.g., unix:///path/to/podman.sock)
  # If DOCKER_HOST is not set, defaults to the standard Docker socket
  registry_auth {
    address  = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.region, local.dns_suffix)
    username = data.aws_ecr_authorization_token.token.user_name
    password = data.aws_ecr_authorization_token.token.password
  }
}

# The files the image build reads from lambda/: the Dockerfile, its own ignore
# file (BuildKit reads it instead of lambda/.dockerignore) and what the COPY
# lines take. The image tag hashes them, so a change to any of them is pushed
# and a change to a file the image does not ship, such as a test, is not.
# scripts/test/docker-image-inputs.test.mjs checks this list against the
# Dockerfile and its ignore file and evaluates only this block.
locals {
  yjs_source_path = abspath("${path.module}/../../../../lambda")
  yjs_file_patterns = [
    "yjs-server/Dockerfile",
    "yjs-server/Dockerfile.dockerignore",
    "yjs-server/package.json",
    "yjs-server/package-lock.json",
    "yjs-server/*.js",
    "shared/space-permissions.js",
    "shared/space-membership.js",
    "shared/business-roles.js",
    "shared/business-role-catalog.json",
    "shared/realtime-token.js",
    "shared/policies/space.cedar",
  ]
  yjs_files = sort(setunion([for p in local.yjs_file_patterns : fileset(local.yjs_source_path, p)]...))
  # The path is hashed with the content, so a renamed file also gives a new tag.
  yjs_files_sha = sha1(join("\n", [for f in local.yjs_files : "${f} ${filesha1("${local.yjs_source_path}/${f}")}"]))
}

# The build arguments the Dockerfile declares with ARG, in every form BuildKit
# reads: any case, indented, several names on one line, or continued with a
# backslash. scripts/test/docker-image-inputs.test.mjs evaluates only this
# block.
locals {
  yjs_dockerfile = replace(file("${path.module}/../../../../lambda/yjs-server/Dockerfile"), "/\\\\[ \\t]*\\r?\\n/", "")
  yjs_dockerfile_args = flatten([
    for line in regexall("(?im)^[ \\t]*ARG[ \\t]+(.*)$", local.yjs_dockerfile) :
    regexall("(?:^|[ \\t])([A-Za-z_][A-Za-z0-9_]*)(?:=(?:\"[^\"]*\"|'[^']*'|[^ \\t]*))?", line[0])
  ])
}

locals {
  # The docker provider saves the build context and Dockerfile paths in state and
  # replaces the image when they change, so pass them relative to the Terraform
  # working directory: an absolute path differs in every checkout directory.
  yjs_build_context = "${path.module}/../../../../lambda"

  # The build platform, the OS package epoch and the build arguments the
  # Dockerfile declares with ARG are part of the image identity, as in the
  # AgentCore module. The tag must change too: only a new tag pushes the
  # rebuilt image.
  yjs_platform       = "linux/amd64"
  yjs_content_args   = { for name, value in var.docker_build_args : name => value if contains(local.yjs_dockerfile_args, name) }
  yjs_build_args_sha = nonsensitive(length(local.yjs_content_args)) == 0 ? "" : nonsensitive(sha1(jsonencode(local.yjs_content_args)))
  yjs_build_sha      = sha1(join(":", [local.yjs_files_sha, local.yjs_platform, var.os_packages_epoch, local.yjs_build_args_sha]))
  yjs_build_args     = var.os_packages_epoch == "" ? var.docker_build_args : merge(var.docker_build_args, { OS_PACKAGES_EPOCH = var.os_packages_epoch })
  # A pre-built image (var.image_tag) replaces the build below.
  build_image   = var.image_tag == null
  yjs_image_tag = local.build_image ? substr(local.yjs_build_sha, 0, 16) : var.image_tag
  # An existing repository (var.image_repository_url) replaces the one created
  # here, for example one shared by several environments or accounts.
  external_repository = var.image_repository_url != ""
  repository_url      = local.external_repository ? var.image_repository_url : aws_ecr_repository.yjs_server[0].repository_url
  repository_parts    = split("/", var.image_repository_url)
  repository_name     = local.external_repository ? join("/", slice(local.repository_parts, 1, length(local.repository_parts))) : aws_ecr_repository.yjs_server[0].name
  repository_registry = local.external_repository ? split(".", local.repository_parts[0])[0] : null
  repository_arn = local.external_repository ? format(
    "arn:%s:ecr:%s:%s:repository/%s", local.partition, split(".", local.repository_parts[0])[3],
    local.repository_registry, local.repository_name
  ) : aws_ecr_repository.yjs_server[0].arn
  # The task runs the image by digest: the one this build pushed, or the
  # pre-built tag's. A tag moved outside Terraform cannot change what new tasks
  # start, and a new digest always rolls out a new task definition.
  yjs_image_digest = local.build_image ? module.yjs_docker_build[0].image_id : data.aws_ecr_image.yjs_server[0].image_digest
  yjs_image_uri    = "${local.repository_url}@${local.yjs_image_digest}"
}

data "aws_ecr_image" "yjs_server" {
  count = local.build_image ? 0 : 1

  registry_id     = local.repository_registry
  repository_name = local.repository_name
  image_tag       = local.yjs_image_tag
}

# ECR Repository
moved {
  from = aws_ecr_repository.yjs_server
  to   = aws_ecr_repository.yjs_server[0]
}

resource "aws_ecr_repository" "yjs_server" {
  count = local.external_repository ? 0 : 1

  name                 = "${var.project_name}-yjs-server-${var.environment}"
  image_tag_mutability = "MUTABLE"
  force_delete         = var.environment != "prod"

  image_scanning_configuration {
    scan_on_push = true
  }

}

moved {
  from = aws_ecr_lifecycle_policy.yjs_server
  to   = aws_ecr_lifecycle_policy.yjs_server[0]
}

# An existing repository keeps its own lifecycle policy.
resource "aws_ecr_lifecycle_policy" "yjs_server" {
  count = local.external_repository ? 0 : 1

  repository = aws_ecr_repository.yjs_server[0].name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 30 release images for rollout rollback"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 30
      }
      action = {
        type = "expire"
      }
    }]
  })
}

# Docker build module
moved {
  from = module.yjs_docker_build
  to   = module.yjs_docker_build[0]
}

module "yjs_docker_build" {
  count = local.build_image ? 1 : 0

  source  = "terraform-aws-modules/lambda/aws//modules/docker-build"
  version = "~> 8.0"

  keep_remotely   = true
  create_ecr_repo = false
  ecr_repo        = local.repository_name
  ecr_address     = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.region, local.dns_suffix)

  use_image_tag = true
  # substr(var.build_after, 0, 0) is always "" — it exists only to create a
  # plan-graph dependency on the agents image build, so the two docker builds
  # never run concurrently (parallel kreuzwerker provider builds deadlock).
  # It can never change the tag or trigger a rebuild.
  image_tag        = "${local.yjs_image_tag}${substr(var.build_after, 0, 0)}"
  source_path      = local.yjs_build_context
  docker_file_path = "${local.yjs_build_context}/yjs-server/Dockerfile"
  platform         = local.yjs_platform
  # BuildKit session path instead of the provider's legacy tar.gz streaming —
  # see the agents module for rationale.
  builder    = "default"
  build_args = local.yjs_build_args

  triggers = {
    dir_sha = local.yjs_build_sha
  }
}

# ECS Cluster
resource "aws_ecs_cluster" "main" {
  name = "${var.project_name}-${var.environment}"

  setting {
    name  = "containerInsights"
    value = var.environment == "prod" ? "enabled" : "disabled"
  }
}

# ECS Task Execution Role
resource "aws_iam_role" "ecs_execution" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-ecs-execution-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.${local.dns_suffix}" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_execution" {
  role       = aws_iam_role.ecs_execution.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# The realtime doc-token secret is injected as an ECS secret from SSM,
# which the execution role resolves at task start.
resource "aws_iam_role_policy" "ecs_execution_doc_secret" {
  name = "${var.project_name}-yjs-doc-secret-${var.environment}"
  role = aws_iam_role.ecs_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameters"]
        Resource = var.realtime_doc_secret_param_arn
      }
    ]
  })
}

# ECS Task Role
resource "aws_iam_role" "ecs_task" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-yjs-task-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.${local.dns_suffix}" }
    }]
  })
}

resource "aws_iam_role_policy" "ecs_task" {
  name = "${var.project_name}-yjs-task-policy"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = var.space_permissions_function_arn
      },
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = var.stage_permissions_function_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = var.access_table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.yjs_server.arn}:*"
      }
    ]
  })
}

# Task Definition
resource "aws_ecs_task_definition" "yjs_server" {
  skip_destroy             = true
  family                   = "${var.project_name}-yjs-server-${var.environment}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(local.worker_cpu)
  memory                   = tostring(local.worker_memory)
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([{
    name        = "yjs-server"
    image       = local.yjs_image_uri
    essential   = true
    stopTimeout = 120
    # ECS ignores image-only Docker HEALTHCHECK instructions. Register the
    # liveness probe here so container health also avoids dependency restarts.
    healthCheck = {
      command     = ["CMD-SHELL", "wget --spider -q http://localhost:1234/livez || exit 1"]
      interval    = 30
      timeout     = 5
      startPeriod = 30
      retries     = 3
    }
    portMappings = [{
      containerPort = 1234
      protocol      = "tcp"
    }]
    environment = concat([
      { name = "STAGE_PERMISSIONS_FUNCTION", value = var.stage_permissions_function_arn },
      { name = "SPACE_PERMISSIONS_FUNCTION", value = var.space_permissions_function_arn },
      { name = "ACCESS_TABLE", value = var.access_table_name },
      {
        name  = "AWS_SDK_UA_APP_ID"
        value = var.aws_sdk_ua_app_id
      },
      {
        name  = "POWERTOOLS_SDK_UA_APP_ID_DISABLED"
        value = "true"
      },
      {
        name  = "COGNITO_USER_POOL_ID"
        value = var.cognito_user_pool_id
      },
      {
        name  = "COGNITO_CLIENT_ID"
        value = var.cognito_client_id
      },
      {
        name  = "DOC_TOKEN_ENFORCE"
        value = var.doc_token_enforce ? "true" : "false"
      },
      {
        name  = "POWERTOOLS_SERVICE_NAME"
        value = var.powertools_service_name
      },
      {
        name  = "POWERTOOLS_LOG_LEVEL"
        value = var.powertools_log_level
      },
      ], [for name, value in {
        YJS_CLUSTER_ENABLED          = tostring(var.scaling.cluster_enabled)
        YJS_DOCUMENTS_TABLE          = var.documents_table_name
        YJS_MEMBERS_TABLE            = try(aws_dynamodb_table.members[0].name, "")
        YJS_SNAPSHOTS_BUCKET         = var.snapshots_bucket_name
        YJS_SERVICE_NAME             = local.metric_service
        YJS_MEMORY_LIMIT_MIB         = tostring(local.worker_memory)
        YJS_MAX_CONNECTIONS          = tostring(var.scaling.max_connections)
        YJS_MAX_DOCUMENTS            = tostring(var.scaling.max_documents)
        YJS_MAX_DOCUMENT_BYTES       = tostring(var.scaling.max_document_bytes)
        YJS_MAX_PAYLOAD_BYTES        = tostring(var.scaling.max_document_bytes + 1024)
        YJS_MAX_TOTAL_DOCUMENT_BYTES = tostring(var.scaling.max_total_document_bytes)
        YJS_MAX_BUFFERED_BYTES       = tostring(var.scaling.max_buffered_bytes)
    } : { name = name, value = value }])
    secrets = [
      {
        # Realtime doc-token secret — verifies HMAC scope tokens
        # on every WebSocket upgrade.
        name      = "REALTIME_DOC_SECRET"
        valueFrom = var.realtime_doc_secret_param_arn
      },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.yjs_server.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "yjs"
      }
    }
  }])

  lifecycle {
    create_before_destroy = true
    precondition {
      condition     = try(contains(local.valid_memory[tostring(local.worker_cpu)], local.worker_memory), false)
      error_message = "Choose a supported Fargate CPU/memory pair (256–4096 CPU units)."
    }
    precondition {
      condition     = !local.external_repository || !local.build_image
      error_message = "image_repository_url needs image_tag: images are not built into an existing repository."
    }
  }
}

# CloudWatch Log Group
resource "aws_cloudwatch_log_group" "yjs_server" {
  name              = "/ecs/${var.project_name}-yjs-server-${var.environment}"
  retention_in_days = var.environment == "prod" ? 30 : 7
}

# Security Group for Yjs Server
resource "aws_security_group" "yjs_server" {
  name_prefix = "${var.project_name}-yjs-${var.environment}"
  description = "Security group for Yjs real-time collaboration ECS service"
  vpc_id      = var.vpc_id

  ingress {
    description     = "Allow WebSocket traffic from the internal ALB on Yjs port 1234"
    from_port       = 1234
    to_port         = 1234
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  dynamic "ingress" {
    for_each = var.scaling.cluster_enabled ? [1] : []
    content {
      description = "Authenticated forwarding between document owners"
      from_port   = 1234
      to_port     = 1234
      protocol    = "tcp"
      self        = true
    }
  }

  egress {
    description = "Allow all egress for AWS API calls (Cognito JWKS, CloudWatch Logs) via VPC endpoints / NAT"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  lifecycle {
    create_before_destroy = true
  }
}

# CloudFront managed prefix list for VPC origins.
# Using the managed prefix list (rather than the service-managed
# "CloudFront-VPCOrigins-Service-SG") avoids a chicken-and-egg on fresh
# accounts: the service-managed SG only exists after the first VPC origin
# is provisioned, so a terraform data source lookup fails on cold start.
# The managed prefix list exists from day one.
data "aws_ec2_managed_prefix_list" "cloudfront_origin_facing" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

# Security Group for ALB
resource "aws_security_group" "alb" {
  name_prefix = "${var.project_name}-yjs-alb-${var.environment}"
  description = "Security group for the internal ALB fronting the Yjs service; ingress restricted to CloudFront VPC origins"
  vpc_id      = var.vpc_id

  ingress {
    description     = "Allow HTTP from CloudFront VPC origins (managed prefix list) only"
    from_port       = 80
    to_port         = 80
    protocol        = "tcp"
    prefix_list_ids = [data.aws_ec2_managed_prefix_list.cloudfront_origin_facing.id]
  }

  egress {
    description = "Allow ALB health checks and traffic forwarding to the Yjs target group"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  lifecycle {
    create_before_destroy = true
  }
}

# Application Load Balancer
resource "aws_lb" "yjs_server" {
  name               = local.yjs_lb_name
  internal           = true
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = var.private_subnet_ids
}

# Target Group
resource "aws_lb_target_group" "yjs_server" {
  name                 = local.yjs_lb_name
  port                 = 1234
  protocol             = "HTTP"
  vpc_id               = var.vpc_id
  target_type          = "ip"
  deregistration_delay = 30

  health_check {
    path                = "/healthz"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    timeout             = 5
    interval            = 30
    matcher             = "200"
  }
}

# ALB Listener
resource "aws_lb_listener" "yjs_server" {
  load_balancer_arn = aws_lb.yjs_server.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.yjs_server.arn
  }
}

# ECS Service
resource "aws_ecs_service" "yjs_server" {
  name            = local.service_name
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.yjs_server.arn
  desired_count   = local.min_capacity
  launch_type     = "FARGATE"
  # Only the one-time mode transition needs a stop-before-start deployment.
  # Once every worker uses leases, replacement capacity must become healthy first.
  deployment_minimum_healthy_percent = var.scaling.cluster_enabled && !var.scaling.mode_transition ? 100 : 0
  deployment_maximum_percent         = var.scaling.cluster_enabled && !var.scaling.mode_transition ? 200 : 100
  # Existing services retain AZ rebalancing when an update omits it. Explicitly
  # disable it in the same update: ECS rejects rebalancing with maximumPercent
  # <= 100, which we require for standalone upgrades and the mode transition.
  availability_zone_rebalancing     = var.scaling.cluster_enabled && !var.scaling.mode_transition ? "ENABLED" : "DISABLED"
  health_check_grace_period_seconds = 60

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    # The scalable target owns the count in both modes. Fixed min=max applies
    # manual changes while preventing Terraform from resetting an autoscaler.
    ignore_changes = [desired_count]
  }

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.yjs_server.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.yjs_server.arn
    container_name   = "yjs-server"
    container_port   = 1234
  }

  depends_on = [
    aws_lb_listener.yjs_server,
    aws_iam_role_policy.cluster,
    aws_iam_role_policy.ecs_execution_doc_secret,
    aws_iam_role_policy_attachment.ecs_execution,
  ]
}
