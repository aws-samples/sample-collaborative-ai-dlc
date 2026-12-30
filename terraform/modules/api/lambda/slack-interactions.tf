# -----------------------------------------------------------------------------
# Slack interactions (lambda/slack-interactions): the buttons of a Slack
# notification. Slack calls POST /slack/interactions, which has no authorizer:
# the function verifies the signature of the Slack app on every request. A
# reply or an answer is handed to an asynchronous invocation of the function
# itself, which passes it to the discussions or the intents function as the
# member who wrote it.
#
# The function reads the notification settings and both Slack secrets, and
# refreshes the bot token as notification delivery does. It has no access to
# the graph, the access table or the notification store.
#
# It calls slack.com, so it is placed in the VPC only when lambda_vpc_scope is
# "public-egress" or "all".
# -----------------------------------------------------------------------------
locals {
  slack_interactions_function_name = "${var.project_name}-slack-interactions-${var.environment}"
  slack_interactions_function_arn  = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${local.slack_interactions_function_name}"
  # The names of module.discussions_lambda and module.intents_lambda.
  slack_reply_discussions_function_arn = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-discussions-${var.environment}"
  slack_gate_intents_function_arn      = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-intents-${var.environment}"
}

resource "aws_iam_role" "slack_interactions" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = local.slack_interactions_function_name
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "slack_interactions_basic" {
  role       = aws_iam_role.slack_interactions.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "slack_interactions_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.slack_interactions.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "slack_interactions" {
  name = "slack-replies"
  role = aws_iam_role.slack_interactions.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The Slack connection, and the Slack account a person linked.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = var.notification_settings_table_arn
      },
      {
        # Refresh the installed Slack token.
        Effect    = "Allow"
        Action    = ["dynamodb:UpdateItem"]
        Resource  = var.notification_settings_table_arn
        Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["platform"] } }
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.slack_app.arn, aws_secretsmanager_secret.slack_tokens.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:PutSecretValue"]
        Resource = aws_secretsmanager_secret.slack_tokens.arn
      },
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [local.slack_interactions_function_arn, local.slack_reply_discussions_function_arn, local.slack_gate_intents_function_arn]
      },
    ]
  })
}

module "slack_interactions_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/slack-interactions"
}

module "slack_interactions_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = local.slack_interactions_function_name
  description   = "Buttons of Slack notifications: replies to a discussion and answers to a gate from Slack"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  # A reply waits for up to four posts of the discussions function (30 seconds
  # each). Slack itself waits three seconds for the request before it, cold
  # start included, and Lambda CPU scales with memory.
  timeout     = 150
  memory_size = 1024

  create_package         = false
  local_existing_package = module.slack_interactions_package.filename

  create_role = false
  lambda_role = aws_iam_role.slack_interactions.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    NOTIFICATION_SETTINGS_TABLE = var.notification_settings_table_name
    SLACK_APP_SECRET_ARN        = aws_secretsmanager_secret.slack_app.arn
    SLACK_TOKEN_SECRET_ARN      = aws_secretsmanager_secret.slack_tokens.arn
    DISCUSSIONS_FUNCTION        = local.slack_reply_discussions_function_arn
    INTENTS_FUNCTION            = local.slack_gate_intents_function_arn
  }

  depends_on = [
    aws_iam_role_policy.slack_interactions,
    aws_iam_role_policy_attachment.slack_interactions_basic,
    aws_iam_role_policy_attachment.slack_interactions_vpc,
    module.dynamodb_kms_runtime_access,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}
