# -----------------------------------------------------------------------------
# Notification Settings service (lambda/notification-settings): the
# notification settings of the signed-in person behind
# /users/me/notification-settings and those of the platform behind
# /admin/notification-settings. The function reads and writes single items of
# the notification settings table. Its role holds nothing else: no delete,
# query or scan of that table, and no permission on the notification store, on
# another table, on Neptune or on the user pool. It needs no private resource,
# so it is placed in the VPC only when lambda_vpc_scope is "all", like every
# other Lambda.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "notification_settings" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-notification-settings-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "notification_settings_basic" {
  role       = aws_iam_role.notification_settings.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "notification_settings_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.notification_settings.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "notification_settings" {
  name = "notification-settings-read-and-write"
  role = aws_iam_role.notification_settings.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The settings of the platform and of a person are one item each: a
        # read, a conditional put of what a person chose, and a conditional
        # update of the retention period.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = var.notification_settings_table_arn
      },
    ]
  })
}

locals {
  notification_settings_environment = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
    NOTIFICATION_SETTINGS_TABLE = var.notification_settings_table_name
  }
}

module "notification_settings_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-notification-settings-${var.environment}"
  description   = "Notification settings of the signed-in person and of the platform"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 25

  source_path = [
    {
      path = "${path.module}/../../../../lambda/notification-settings"
      commands = [
        "rm -rf .build && cd ../.. && npm run build -w notification-settings-lambda",
        ":zip lambda/notification-settings/.build",
      ]
      patterns = ["!\\.build/.*"]
    }
  ]

  # Force a rebuild when bundled lambda/shared/** changes (see the local in main.tf).
  hash_extra = local.shared_sources_hash

  create_role = false
  lambda_role = aws_iam_role.notification_settings.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = local.notification_settings_environment

  depends_on = [
    aws_iam_role_policy.notification_settings,
    aws_iam_role_policy_attachment.notification_settings_basic,
    aws_iam_role_policy_attachment.notification_settings_vpc,
    module.dynamodb_kms_runtime_access,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}
