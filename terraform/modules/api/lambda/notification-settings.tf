# -----------------------------------------------------------------------------
# Notification Settings service (lambda/notification-settings): the
# notification settings of the signed-in person behind
# /users/me/notification-settings, those of the platform behind
# /admin/notification-settings, and browser push: the devices of the signed-in
# person behind /users/me/notification-devices and the key pair of the
# platform behind /admin/notification-settings/web-push, and the set-up of
# the Slack app, including Slack OAuth, behind
# /admin/notification-settings/slack, and the set-up of the Microsoft Teams
# bot behind /admin/notification-settings/teams. A person links their Slack
# and Microsoft accounts behind /users/me/notification-settings/slack and
# /users/me/notification-settings/teams. Space settings are served behind
# /projects/{projectId}/notification-settings.
#
# The function reads and writes single items of the notification settings
# table, lists and removes the devices of a person, and writes the private key
# of browser push. Its role holds nothing else: no scan of that table, no read
# of the private key, and no permission on the notification store, Neptune
# or the user pool. It reads membership and checks Owner access atomically
# on space saves. It also reads and writes the two
# Slack secrets and the Teams secret. Slack and Teams use the public-egress
# network policy.
# -----------------------------------------------------------------------------

# The private key of browser push (VAPID). The deployment creates the
# parameter with a placeholder, which stands for "no key pair". A platform
# administrator generates the key pair in Platform Admin: the Notification
# Settings service then stores the private key here, and the delivery of
# notifications reads it (notification-delivery.tf). Nobody sets it by hand.
locals {
  notification_vapid_private_key_name = "/${var.project_name}/${var.environment}/notifications/web-push/vapid-private-key"
  notification_vapid_private_key_arn  = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter${local.notification_vapid_private_key_name}"
}

resource "aws_ssm_parameter" "notification_vapid_private_key" {
  name        = local.notification_vapid_private_key_name
  description = "Private key of browser push (VAPID). Generated in Platform Admin, never set by hand"
  type        = "SecureString"
  value       = "placeholder"

  lifecycle {
    # Never overwrite the key a platform administrator generated.
    ignore_changes = [value]
  }
}

resource "aws_secretsmanager_secret" "slack_app" {
  name_prefix = "${var.project_name}-${var.environment}-slack-app-"
  description = "Slack OAuth app credentials, configured in Platform Admin"
}

resource "aws_secretsmanager_secret" "slack_tokens" {
  name_prefix = "${var.project_name}-${var.environment}-slack-tokens-"
  description = "Slack workspace access and refresh tokens, written by OAuth"
}

resource "aws_secretsmanager_secret" "teams_app" {
  name_prefix = "${var.project_name}-${var.environment}-teams-app-"
  description = "Microsoft Teams bot client secret, configured in Platform Admin"
}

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
  count = local.enable_public_egress ? 1 : 0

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
      {
        Effect = "Allow"
        Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
        Resource = [
          aws_secretsmanager_secret.slack_app.arn,
          aws_secretsmanager_secret.slack_tokens.arn,
          aws_secretsmanager_secret.teams_app.arn,
        ]
      },
      {
        # Browser push: the devices of a person are items in the partition of
        # that person. They are listed and removed one by one; the item of the
        # platform is out of reach of both.
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:DeleteItem"]
        Resource = var.notification_settings_table_arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["user#*"] }
        }
      },
      {
        # Browser push: the service stores the private key it generated and
        # cannot read it back.
        Effect   = "Allow"
        Action   = ["ssm:PutParameter"]
        Resource = local.notification_vapid_private_key_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:ConditionCheckItem"]
        Resource = var.access_table_arn
        Condition = {
          "ForAllValues:StringLike" = {
            "dynamodb:LeadingKeys" = ["SPACE#*"]
          }
        }
      },
    ]
  })
}

locals {
  notification_settings_environment = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID                        = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME                  = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL                     = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT              = tostring(var.powertools_log_event)
    CORS_ALLOWED_ORIGINS                     = var.cors_allowed_origins
    NOTIFICATION_SETTINGS_TABLE              = var.notification_settings_table_name
    SLACK_APP_SECRET_ARN                     = aws_secretsmanager_secret.slack_app.arn
    SLACK_TOKEN_SECRET_ARN                   = aws_secretsmanager_secret.slack_tokens.arn
    SLACK_REDIRECT_URI                       = "${var.application_url}/slack/callback"
    NOTIFICATION_VAPID_PRIVATE_KEY_PARAMETER = local.notification_vapid_private_key_name
    ACCESS_TABLE                             = var.access_table_name
    SLACK_ACCOUNT_REDIRECT_URI               = "${var.application_url}/slack/account/callback"
    TEAMS_APP_SECRET_ARN                     = aws_secretsmanager_secret.teams_app.arn
    TEAMS_ACCOUNT_REDIRECT_URI               = "${var.application_url}/teams/account/callback"
  }
}

module "notification_settings_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/notification-settings"
}

module "notification_settings_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-notification-settings-${var.environment}"
  description   = "Notification settings of people, spaces and the platform, and the devices and the key pair of browser push"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 25
  memory_size   = 512

  create_package         = false
  local_existing_package = module.notification_settings_package.filename

  create_role = false
  lambda_role = aws_iam_role.notification_settings.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = local.notification_settings_environment

  depends_on = [
    aws_iam_role_policy.notification_settings,
    aws_iam_role_policy_attachment.notification_settings_basic,
    aws_iam_role_policy_attachment.notification_settings_vpc,
    module.dynamodb_kms_runtime_access,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# Space deletion removes its settings in the final membership transaction.
resource "aws_iam_role_policy" "space_notification_settings_cleanup" {
  name = "space-notification-settings-cleanup"
  role = aws_iam_role.neptune_artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["dynamodb:DeleteItem"]
      Resource = var.notification_settings_table_arn
      Condition = {
        "ForAllValues:StringLike" = {
          "dynamodb:LeadingKeys" = ["space#*"]
        }
      }
    }]
  })
}
