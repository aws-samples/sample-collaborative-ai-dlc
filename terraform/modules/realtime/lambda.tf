# =============================================================================
# Partition-Aware Data Sources
# =============================================================================
data "aws_partition" "realtime" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  realtime_partition  = data.aws_partition.realtime.partition
  realtime_dns_suffix = data.aws_partition.realtime.dns_suffix
  all_lambdas_in_vpc  = var.lambda_vpc_scope == "all"
  # ws-connection bundles lambda/shared/** via esbuild, but the lambda module
  # only hashes its own source_path. Fold the shared tree into hash_extra so a
  # shared-file change rebuilds the package (same as modules/api/lambda).
  # Every bundle also embeds dependencies resolved from the root lockfile.
  shared_dir         = "${path.module}/../../../lambda/shared"
  root_lockfile_hash = filesha256("${path.module}/../../../package-lock.json")
  shared_sources_hash = sha256(join("", concat([
    for f in sort(fileset(local.shared_dir, "**/*.{js,mjs,cjs,json}")) :
    filesha256("${local.shared_dir}/${f}")
  ], [local.root_lockfile_hash])))
}

# IAM Role for Lambda functions
resource "aws_iam_role" "lambda" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-ws-lambda-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "lambda.${local.realtime_dns_suffix}" }
    }]
  })
}

resource "aws_iam_role_policy" "lambda" {
  name = "${var.project_name}-ws-lambda-policy"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = "arn:${local.realtime_partition}:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:Query", "dynamodb:Scan"]
        Resource = [var.connections_table_arn, "${var.connections_table_arn}/index/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["execute-api:ManageConnections"]
        Resource = "${aws_apigatewayv2_api.websocket.execution_arn}/*"
      },
      {
        # ws-connection verifies realtime scope tokens at $connect.
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = aws_ssm_parameter.realtime_doc_secret.arn
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "lambda_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.lambda.name
  policy_arn = "arn:${local.realtime_partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

module "dynamodb_kms_runtime_access" {
  source = "../security/dynamodb-kms-runtime-access"

  kms_key_arn = var.kms_key_arn
  dns_suffix  = local.realtime_dns_suffix
  role_names = {
    websocket = aws_iam_role.lambda.name
  }
}

# Connection Lambda (handles $connect and $disconnect)
module "connection_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-ws-connection-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"

  source_path = [
    {
      path = "${path.module}/../../../lambda/ws-connection"
      commands = [
        "rm -rf .build && cd ../.. && npm run build -w ws-connection",
        ":zip lambda/ws-connection/.build",
      ]
      patterns = ["!\\.build/.*"]
    }
  ]
  # Force a rebuild when bundled lambda/shared/** changes (see local above).
  hash_extra = local.shared_sources_hash

  create_role = false
  lambda_role = aws_iam_role.lambda.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.vpc_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? var.vpc_security_group_ids : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID       = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME = var.powertools_service_name
    POWERTOOLS_LOG_LEVEL    = var.powertools_log_level
    CONNECTIONS_TABLE       = var.connections_table_name
    WEBSOCKET_ENDPOINT      = "https://${aws_apigatewayv2_api.websocket.id}.execute-api.${data.aws_region.current.region}.${local.realtime_dns_suffix}/${var.websocket_stage_name}"
    REALTIME_SECRET_PARAM   = aws_ssm_parameter.realtime_doc_secret.name
    DOC_TOKEN_ENFORCE       = var.doc_token_enforce ? "true" : "false"
  }

  depends_on = [aws_iam_role_policy_attachment.lambda_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# Message Lambda (handles $default)
module "message_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-ws-message-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"

  source_path = [
    {
      path = "${path.module}/../../../lambda/ws-message"
      commands = [
        "rm -rf .build && cd ../.. && npm run build -w ws-message",
        ":zip lambda/ws-message/.build",
      ]
      patterns = ["!\\.build/.*"]
    }
  ]
  hash_extra = local.root_lockfile_hash

  create_role = false
  lambda_role = aws_iam_role.lambda.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.vpc_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? var.vpc_security_group_ids : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID       = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME = var.powertools_service_name
    POWERTOOLS_LOG_LEVEL    = var.powertools_log_level
    CONNECTIONS_TABLE       = var.connections_table_name
    WEBSOCKET_ENDPOINT      = "https://${aws_apigatewayv2_api.websocket.id}.execute-api.${data.aws_region.current.region}.${local.realtime_dns_suffix}/${var.websocket_stage_name}"
  }

  depends_on = [aws_iam_role_policy_attachment.lambda_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# Authorizer Lambda (validates Cognito token)
module "authorizer_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-ws-authorizer-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"

  source_path = [
    {
      path = "${path.module}/../../../lambda/ws-authorizer"
      commands = [
        "rm -rf .build && cd ../.. && npm run build -w ws-authorizer",
        ":zip lambda/ws-authorizer/.build",
      ]
      patterns = ["!\\.build/.*"]
    }
  ]
  hash_extra = local.root_lockfile_hash

  create_role = false
  lambda_role = aws_iam_role.lambda.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.vpc_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? var.vpc_security_group_ids : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID       = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME = var.powertools_service_name
    POWERTOOLS_LOG_LEVEL    = var.powertools_log_level
    COGNITO_USER_POOL_ID    = var.cognito_user_pool_id
    COGNITO_CLIENT_ID       = var.cognito_client_id
  }

  depends_on = [aws_iam_role_policy_attachment.lambda_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}
