# Note: Uses local.dns_suffix from routes.tf (same module)
#
# The agents lambda is the v1 agent HISTORY + admin surface. The v1 execution
# engine (ECS pool dispatch) was removed when v2 became the only runtime:
# v1 projects are read-only. What remains:
#   - GET  /projects/{projectId}/agents        — sprint agent status (read)
#   - GET  /projects/{projectId}/agents/tasks  — per-task agent statuses (read)
#   - GET  /agents/{taskId}                    — execution status/output (read)
#   - GET  /agents/{taskId}/questions          — recorded agent questions (read)
#   - GET  /agents/capabilities                — CLI/model discovery (v2 model
#     picker; probes the AgentCore runtime and refreshes model-pricing SSM)
#   - scheduled `refresh-model-pricing`        — hourly Price List refresh of
#     the model-pricing SSM table
#   - GET/PUT /agents/settings                 — Admin CLI auth + model defaults
#     (SSM parameters consumed by the v2 AgentCore runtime and intents lambda)

locals {
  agents_shared_dir = "${path.module}/../../../lambda/shared"
  # Also fold in the root lockfile: the bundle embeds the resolved dependencies.
  agents_shared_sources_hash = sha256(join("", concat([
    for f in sort(fileset(local.agents_shared_dir, "**/*.{js,mjs,cjs,json}")) :
    filesha256("${local.agents_shared_dir}/${f}")
  ], [filesha256("${path.module}/../../../package-lock.json")])))
}

# Agents Lambda
module "agents_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-agents-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  source_path = [
    {
      path = "${path.module}/../../../lambda/agents"
      commands = [
        "rm -rf .build && cd ../.. && npm run build -w agents",
        ":zip lambda/agents/.build",
      ]
      patterns = ["!\\.build/.*"]
    }
  ]

  # Force a rebuild when bundled lambda/shared/** changes.
  hash_extra = local.agents_shared_sources_hash

  create_role = false
  lambda_role = var.agents_lambda_role_arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = var.lambda_security_group_ids

  environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID                   = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME             = var.powertools_service_name
    POWERTOOLS_LOG_LEVEL                = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT         = tostring(var.powertools_log_event)
    QUESTIONS_TABLE                     = var.agent_questions_table_name
    ACCESS_TABLE                        = var.access_table_name
    NEPTUNE_ENDPOINT                    = var.neptune_endpoint
    AGENT_OUTPUTS_TABLE                 = var.agent_outputs_table_name
    V2_PROCESS_TABLE                    = var.v2_executions_table_name
    AGENT_SETTINGS_SSM_PREFIX           = "/${var.project_name}/${var.environment}"
    AGENT_CREDENTIAL_METADATA_FUNCTION  = "${var.project_name}-credential-metadata-${var.environment}"
    AGENT_CREDENTIAL_GRANT_SECRET_PARAM = var.agent_credential_grant_secret_param_name
    CREDENTIAL_BROKER_ROLE_ARN          = var.credential_broker_role_arn
    CORS_ALLOWED_ORIGINS                = var.cors_allowed_origins
    # v2 model discovery: lets the agents Lambda invoke the runtime's
    # `capabilities` command for Kiro's model list + auth state when it has no
    # stored discovery for the request's inputs.
    AGENTCORE_RUNTIME_ARN         = var.agentcore_runtime_arn
    BEDROCK_REGION                = var.bedrock_region
    BEDROCK_GATEWAY_URL           = var.bedrock_gateway_url
    ENVIRONMENT_REGISTRY_TABLE    = var.environment_registry_table_name
    RUNTIME_COMPATIBILITY_VERSION = var.runtime_compatibility_version
    # What the core runtime serves: part of the key of a stored capability
    # discovery (lambda/agents/capabilities-store.js), so a discovery made on
    # an older runtime version is never read after an update.
    CORE_RUNTIME_VERSION = var.core_runtime_version
    }, var.enable_engine_data ? { ENGINE_DATA_ENABLED = "true" } : {},
    # Set only in the strict profile (lambda/shared/runtime-mcp-policy.js).
  var.runtime_mcp_credentials == "gateway_only" ? { RUNTIME_MCP_CREDENTIALS = "gateway_only" } : {})

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# The function is invoked asynchronously by its own `refresh-capabilities`
# events (lambda/agents/capabilities-refresh.js) and by the hourly price
# refresh below. Both handlers catch their errors, so what Lambda would retry
# is a run that reached the function's timeout: a capability probe on a
# runtime that is slow to start a session. Each retry would open another
# runtime session and credential lease for a read that one reader claimed
# once, so there are none. Nothing is lost without them: the next request
# after the retry age asks for the read again, and the next hourly event
# refreshes the prices. An event that waited a minute for a throttled function
# is dropped for the same reason; a started read is reported as running for
# that long.
resource "aws_lambda_function_event_invoke_config" "agents" {
  function_name                = module.agents_lambda.lambda_function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}


# Rebuild the model-pricing SSM table from the AWS Price List API every hour, so
# a price AWS publishes later is picked up without anyone opening a model
# picker. The table has no built-in prices: until the first run after a
# deployment, cost shows as unavailable.
resource "aws_cloudwatch_event_rule" "agents_model_pricing_refresh" {
  name                = "${var.project_name}-agents-model-pricing-refresh-${var.environment}"
  description         = "Refresh the model price table from the AWS Price List API"
  schedule_expression = "rate(1 hour)"
}

resource "aws_cloudwatch_event_target" "agents_model_pricing_refresh" {
  rule      = aws_cloudwatch_event_rule.agents_model_pricing_refresh.name
  target_id = "agents-model-pricing-refresh"
  arn       = module.agents_lambda.lambda_function_arn
  input     = jsonencode({ action = "refresh-model-pricing" })
}

resource "aws_lambda_permission" "agents_model_pricing_refresh" {
  statement_id  = "AllowExecutionFromModelPricingRefresh"
  action        = "lambda:InvokeFunction"
  function_name = module.agents_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.agents_model_pricing_refresh.arn
}

resource "aws_lambda_permission" "agents" {
  statement_id  = "AllowAPIGateway"
  action        = "lambda:InvokeFunction"
  function_name = module.agents_lambda.lambda_function_name
  principal     = "apigateway.${local.dns_suffix}"
  source_arn    = "${aws_api_gateway_rest_api.main.execution_arn}/*/*"
}

# /projects/{projectId}/agents
resource "aws_api_gateway_resource" "project_agents" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.project.id
  path_part   = "agents"
}

resource "aws_api_gateway_method" "project_agents_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.project_agents.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "project_agents_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.project_agents.id
  http_method             = aws_api_gateway_method.project_agents_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

# /projects/{projectId}/agent-credentials
resource "aws_api_gateway_resource" "project_agent_credentials" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.project.id
  path_part   = "agent-credentials"
}

resource "aws_api_gateway_method" "project_agent_credentials_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.project_agent_credentials.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "project_agent_credentials_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.project_agent_credentials.id
  http_method             = aws_api_gateway_method.project_agent_credentials_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

resource "aws_api_gateway_method" "project_agent_credentials_put" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.project_agent_credentials.id
  http_method   = "PUT"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "project_agent_credentials_put" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.project_agent_credentials.id
  http_method             = aws_api_gateway_method.project_agent_credentials_put.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_project_agent_credentials" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.project_agent_credentials.id
}

# /projects/{projectId}/agent-capabilities
resource "aws_api_gateway_resource" "project_agent_capabilities" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.project.id
  path_part   = "agent-capabilities"
}

resource "aws_api_gateway_method" "project_agent_capabilities_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.project_agent_capabilities.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "project_agent_capabilities_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.project_agent_capabilities.id
  http_method             = aws_api_gateway_method.project_agent_capabilities_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_project_agent_capabilities" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.project_agent_capabilities.id
}

# /projects/{projectId}/agents/tasks
resource "aws_api_gateway_resource" "project_agents_tasks" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.project_agents.id
  path_part   = "tasks"
}

resource "aws_api_gateway_method" "project_agents_tasks_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.project_agents_tasks.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "project_agents_tasks_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.project_agents_tasks.id
  http_method             = aws_api_gateway_method.project_agents_tasks_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

# /agents resource
resource "aws_api_gateway_resource" "agents_root" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.api.id
  path_part   = "agents"
}

# /agents/{taskId}
resource "aws_api_gateway_resource" "agent_task" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.agents_root.id
  path_part   = "{taskId}"
}

resource "aws_api_gateway_method" "agent_task_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_task.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_task_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_task.id
  http_method             = aws_api_gateway_method.agent_task_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

# /agents/{taskId}/questions
resource "aws_api_gateway_resource" "agent_questions" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.agent_task.id
  path_part   = "questions"
}

resource "aws_api_gateway_method" "agent_questions_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_questions.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_questions_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_questions.id
  http_method             = aws_api_gateway_method.agent_questions_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

# /agents/capabilities
resource "aws_api_gateway_resource" "agent_capabilities" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.agents_root.id
  path_part   = "capabilities"
}

resource "aws_api_gateway_method" "agent_capabilities_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_capabilities.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_capabilities_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_capabilities.id
  http_method             = aws_api_gateway_method.agent_capabilities_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_agent_capabilities" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agent_capabilities.id
}

# /agents/verify-mcp — probe custom MCP servers inside the AgentCore container
resource "aws_api_gateway_resource" "agent_verify_mcp" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.agents_root.id
  path_part   = "verify-mcp"
}

resource "aws_api_gateway_method" "agent_verify_mcp_post" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_verify_mcp.id
  http_method   = "POST"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_verify_mcp_post" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_verify_mcp.id
  http_method             = aws_api_gateway_method.agent_verify_mcp_post.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_agent_verify_mcp" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agent_verify_mcp.id
}

# /agents/authentication-setup — setup steps of registered authentication providers,
# selected by mode and action in the body, so providers add no API Gateway resources.
resource "aws_api_gateway_resource" "agent_authentication_setup" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.agents_root.id
  path_part   = "authentication-setup"
}

resource "aws_api_gateway_method" "agent_authentication_setup_post" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_authentication_setup.id
  http_method   = "POST"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_authentication_setup_post" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_authentication_setup.id
  http_method             = aws_api_gateway_method.agent_authentication_setup_post.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_agent_authentication_setup" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agent_authentication_setup.id
}

# /agents/settings
resource "aws_api_gateway_resource" "agent_settings" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.agents_root.id
  path_part   = "settings"
}

resource "aws_api_gateway_method" "agent_settings_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_settings.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_settings_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_settings.id
  http_method             = aws_api_gateway_method.agent_settings_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

resource "aws_api_gateway_method" "agent_settings_put" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.agent_settings.id
  http_method   = "PUT"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "agent_settings_put" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.agent_settings.id
  http_method             = aws_api_gateway_method.agent_settings_put.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_agent_settings" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agent_settings.id
}

# /users/me/agent-credentials
resource "aws_api_gateway_resource" "users_me" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.cognito_users.id
  path_part   = "me"
}

resource "aws_api_gateway_resource" "user_agent_credentials" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.users_me.id
  path_part   = "agent-credentials"
}

resource "aws_api_gateway_method" "user_agent_credentials_get" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.user_agent_credentials.id
  http_method   = "GET"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "user_agent_credentials_get" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.user_agent_credentials.id
  http_method             = aws_api_gateway_method.user_agent_credentials_get.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

resource "aws_api_gateway_method" "user_agent_credentials_put" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  resource_id   = aws_api_gateway_resource.user_agent_credentials.id
  http_method   = "PUT"
  authorization = "COGNITO_USER_POOLS"
  authorizer_id = aws_api_gateway_authorizer.cognito.id
}

resource "aws_api_gateway_integration" "user_agent_credentials_put" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.user_agent_credentials.id
  http_method             = aws_api_gateway_method.user_agent_credentials_put.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = module.agents_lambda.lambda_function_invoke_arn
}

module "cors_user_agent_credentials" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.user_agent_credentials.id
}

# CORS for agents endpoints
module "cors_project_agents_tasks" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.project_agents_tasks.id
}

module "cors_project_agents" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.project_agents.id
}

module "cors_agents_root" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agents_root.id
}

module "cors_agent_task" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agent_task.id
}

module "cors_agent_questions" {
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.agent_questions.id
}

# ---------------------------------------------------------------------------
# State moves: these resources were previously conditional on the removed
# `enable_agents` flag (count = 1). Moving [0] → unindexed preserves the live
# API Gateway resources (and thus deployed routes) across the refactor.
# ---------------------------------------------------------------------------

moved {
  from = aws_lambda_permission.agents[0]
  to   = aws_lambda_permission.agents
}

moved {
  from = aws_api_gateway_resource.project_agents[0]
  to   = aws_api_gateway_resource.project_agents
}

moved {
  from = aws_api_gateway_method.project_agents_get[0]
  to   = aws_api_gateway_method.project_agents_get
}

moved {
  from = aws_api_gateway_integration.project_agents_get[0]
  to   = aws_api_gateway_integration.project_agents_get
}

moved {
  from = aws_api_gateway_resource.project_agents_tasks[0]
  to   = aws_api_gateway_resource.project_agents_tasks
}

moved {
  from = aws_api_gateway_method.project_agents_tasks_get[0]
  to   = aws_api_gateway_method.project_agents_tasks_get
}

moved {
  from = aws_api_gateway_integration.project_agents_tasks_get[0]
  to   = aws_api_gateway_integration.project_agents_tasks_get
}

moved {
  from = aws_api_gateway_resource.agents_root[0]
  to   = aws_api_gateway_resource.agents_root
}

moved {
  from = aws_api_gateway_resource.agent_task[0]
  to   = aws_api_gateway_resource.agent_task
}

moved {
  from = aws_api_gateway_method.agent_task_get[0]
  to   = aws_api_gateway_method.agent_task_get
}

moved {
  from = aws_api_gateway_integration.agent_task_get[0]
  to   = aws_api_gateway_integration.agent_task_get
}

moved {
  from = aws_api_gateway_resource.agent_questions[0]
  to   = aws_api_gateway_resource.agent_questions
}

moved {
  from = aws_api_gateway_method.agent_questions_get[0]
  to   = aws_api_gateway_method.agent_questions_get
}

moved {
  from = aws_api_gateway_integration.agent_questions_get[0]
  to   = aws_api_gateway_integration.agent_questions_get
}

moved {
  from = aws_api_gateway_resource.agent_capabilities[0]
  to   = aws_api_gateway_resource.agent_capabilities
}

moved {
  from = aws_api_gateway_method.agent_capabilities_get[0]
  to   = aws_api_gateway_method.agent_capabilities_get
}

moved {
  from = aws_api_gateway_integration.agent_capabilities_get[0]
  to   = aws_api_gateway_integration.agent_capabilities_get
}

moved {
  from = module.cors_agent_capabilities[0]
  to   = module.cors_agent_capabilities
}

moved {
  from = aws_api_gateway_resource.agent_settings[0]
  to   = aws_api_gateway_resource.agent_settings
}

moved {
  from = aws_api_gateway_method.agent_settings_get[0]
  to   = aws_api_gateway_method.agent_settings_get
}

moved {
  from = aws_api_gateway_integration.agent_settings_get[0]
  to   = aws_api_gateway_integration.agent_settings_get
}

moved {
  from = aws_api_gateway_method.agent_settings_put[0]
  to   = aws_api_gateway_method.agent_settings_put
}

moved {
  from = aws_api_gateway_integration.agent_settings_put[0]
  to   = aws_api_gateway_integration.agent_settings_put
}

moved {
  from = module.cors_agent_settings[0]
  to   = module.cors_agent_settings
}

moved {
  from = module.cors_project_agents_tasks[0]
  to   = module.cors_project_agents_tasks
}

moved {
  from = module.cors_project_agents[0]
  to   = module.cors_project_agents
}

moved {
  from = module.cors_agents_root[0]
  to   = module.cors_agents_root
}

moved {
  from = module.cors_agent_task[0]
  to   = module.cors_agent_task
}

moved {
  from = module.cors_agent_questions[0]
  to   = module.cors_agent_questions
}
