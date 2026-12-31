resource "aws_iam_role" "user_access_cleanup" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-user-access-cleanup-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "user_access_cleanup_basic" {
  role       = aws_iam_role.user_access_cleanup.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "user_access_cleanup_vpc" {
  role       = aws_iam_role.user_access_cleanup.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

# Both deletion entry points use the same audited membership removal and binding
# invalidation path. Only the admin API can delete the Cognito account itself.
resource "aws_iam_role_policy" "user_deletion" {
  for_each = {
    admin   = aws_iam_role.cognito_reader.id
    cleanup = aws_iam_role.user_access_cleanup.id
  }
  role = each.value
  name = "remove-user-access"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem"]
        Resource = [var.access_table_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = [var.audit_table_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:UpdateItem"]
        Resource = [var.source_control_bindings_table_arn]
      },
      {
        # What the notification settings table holds for a deleted person,
        # their settings and their devices of browser push, is removed with
        # their access: the items of that person are found and deleted.
        # Neither path reads their content or writes a setting, and the item
        # of the platform is out of reach.
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:DeleteItem"]
        Resource = [var.notification_settings_table_arn]
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["user#*"] }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["cognito-idp:ListUsers"]
        Resource = var.cognito_user_pool_arn
      }
    ]
  })
}

module "user_access_cleanup_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/user-access-cleanup"
}

module "user_access_cleanup_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name                     = "${var.project_name}-user-access-cleanup-${var.environment}"
  description                       = "Hourly removal of access for users deleted outside the platform"
  handler                           = "index.handler"
  runtime                           = "nodejs24.x"
  timeout                           = 900
  reserved_concurrent_executions    = 1
  create_package                    = false
  local_existing_package            = module.user_access_cleanup_package.filename
  create_role                       = false
  lambda_role                       = aws_iam_role.user_access_cleanup.arn
  vpc_subnet_ids                    = var.private_subnet_ids
  vpc_security_group_ids            = [aws_security_group.lambda.id]
  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    NEPTUNE_ENDPOINT              = var.neptune_endpoint
    ACCESS_TABLE                  = var.access_table_name
    AUDIT_TABLE                   = var.audit_table_name
    SOURCE_CONTROL_BINDINGS_TABLE = var.source_control_bindings_table_name
    NOTIFICATION_SETTINGS_TABLE   = var.notification_settings_table_name
    COGNITO_USER_POOL_ID          = var.cognito_user_pool_id
    AWS_SDK_UA_APP_ID             = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME       = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL          = var.powertools_log_level
  }
  depends_on = [
    aws_iam_role_policy.user_deletion,
    aws_iam_role_policy_attachment.user_access_cleanup_basic,
    aws_iam_role_policy_attachment.user_access_cleanup_vpc,
    module.dynamodb_kms_runtime_access,
    module.users_lambda,
    module.projects_lambda,
    terraform_data.sso_claims_recorder,
  ]
}

resource "aws_scheduler_schedule_group" "user_access_cleanup" {
  name = "${var.project_name}-user-access-cleanup-${var.environment}"
}

resource "aws_iam_role" "user_access_cleanup_schedule" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-user-cleanup-schedule-${var.environment}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        ArnEquals    = { "aws:SourceArn" = aws_scheduler_schedule_group.user_access_cleanup.arn }
      }
    }]
  })
}

resource "aws_iam_role_policy" "user_access_cleanup_schedule" {
  role = aws_iam_role.user_access_cleanup_schedule.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["lambda:InvokeFunction"]
      Resource = module.user_access_cleanup_lambda.lambda_function_arn
    }]
  })
}

resource "aws_scheduler_schedule" "user_access_cleanup" {
  name                = "hourly"
  group_name          = aws_scheduler_schedule_group.user_access_cleanup.name
  schedule_expression = "rate(1 hour)"
  flexible_time_window { mode = "OFF" }
  target {
    arn      = module.user_access_cleanup_lambda.lambda_function_arn
    role_arn = aws_iam_role.user_access_cleanup_schedule.arn
    # A literal string, not jsonencode: jsonencode escapes < and > as \u003c and
    # \u003e, and Scheduler only replaces the unescaped context attribute.
    input = "{\"scheduledTime\":\"<aws.scheduler.scheduled-time>\"}"
    retry_policy {
      maximum_event_age_in_seconds = 3600
      maximum_retry_attempts       = 2
    }
  }
  depends_on = [aws_iam_role_policy.user_access_cleanup_schedule]
}

resource "aws_cloudwatch_log_metric_filter" "user_cleanup_ownerless" {
  name           = "UserCleanupOwnerlessSpace"
  log_group_name = module.user_access_cleanup_lambda.lambda_cloudwatch_log_group_name
  pattern        = "{ $.event = \"UserCleanupOwnerlessSpace\" }"
  metric_transformation {
    name      = "OwnerlessSpaces"
    namespace = "${var.project_name}/UserAccessCleanup/${var.environment}"
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "user_cleanup_ownerless" {
  alarm_name          = "${var.project_name}-user-cleanup-ownerless-${var.environment}"
  alarm_description   = "Cleanup removed a space's last Owner. Inspect cleanup logs and assign a new Owner."
  namespace           = "${var.project_name}/UserAccessCleanup/${var.environment}"
  metric_name         = "OwnerlessSpaces"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "user_cleanup_errors" {
  alarm_name          = "${var.project_name}-user-cleanup-errors-${var.environment}"
  alarm_description   = "User access cleanup failed. Inspect its logs; the next hourly run retries remaining access."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.user_access_cleanup_lambda.lambda_function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "user_cleanup_missed" {
  alarm_name          = "${var.project_name}-user-cleanup-missed-${var.environment}"
  alarm_description   = "No user access cleanup invocation for two hours. Check the hourly Scheduler target and permissions."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = module.user_access_cleanup_lambda.lambda_function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}
