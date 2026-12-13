# -----------------------------------------------------------------------------
# Notification service (lambda/notifications): the notifications of the
# signed-in person behind /users/me/notifications. The function reads the
# notification store and records the read state. Its role holds nothing else:
# no create, delete or scan of the store, and no permission on another table,
# on Neptune or on the user pool. It needs no private resource, so it is placed
# in the VPC only when lambda_vpc_scope is "all", like every other Lambda.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "notifications" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-notifications-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "notifications_basic" {
  role       = aws_iam_role.notifications.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "notifications_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.notifications.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "notifications" {
  name = "notification-store-read-and-mark-read"
  role = aws_iam_role.notifications.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Reading a page and counting the unread ones are queries on the two
        # indexes.
        Effect = "Allow"
        Action = ["dynamodb:Query"]
        Resource = [
          "${var.notification_store_table_arn}/index/by-created-at",
          "${var.notification_store_table_arn}/index/unread-by-created-at",
        ]
      },
      {
        # Marking read is a conditional update; the stored record is read when
        # the update is refused.
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem", "dynamodb:GetItem"]
        Resource = var.notification_store_table_arn
      },
    ]
  })
}

locals {
  notifications_environment = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
    NOTIFICATION_STORE_TABLE    = var.notification_store_table_name
  }
}

module "notifications_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-notifications-${var.environment}"
  description   = "Notifications of the signed-in person: list, unread count and read state"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 25

  source_path = [
    {
      path = "${path.module}/../../../../lambda/notifications"
      commands = [
        "rm -rf .build && cd ../.. && npm run build -w notifications-lambda",
        ":zip lambda/notifications/.build",
      ]
      patterns = ["!\\.build/.*"]
    }
  ]

  # Force a rebuild when bundled lambda/shared/** changes (see the local in main.tf).
  hash_extra = local.shared_sources_hash

  create_role = false
  lambda_role = aws_iam_role.notifications.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = local.notifications_environment

  depends_on = [
    aws_iam_role_policy.notifications,
    aws_iam_role_policy_attachment.notifications_basic,
    aws_iam_role_policy_attachment.notifications_vpc,
    module.dynamodb_kms_runtime_access,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}
