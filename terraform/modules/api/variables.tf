variable "aws_sdk_ua_app_id" {
  description = "Application identifier appended by AWS SDKs to the User-Agent header"
  type        = string
}

variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "environment" {
  description = "Environment (dev/prod)"
  type        = string
}

variable "powertools_service_name" {
  description = "Service name included in Powertools structured logs"
  type        = string
}

variable "powertools_log_level" {
  description = "Log level for Powertools structured logging"
  type        = string

  validation {
    condition     = contains(["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL", "SILENT"], var.powertools_log_level)
    error_message = "powertools_log_level must be one of DEBUG, INFO, WARN, ERROR, CRITICAL or SILENT."
  }
}

variable "powertools_log_event" {
  description = "When true, Powertools logs sanitized incoming API events"
  type        = bool
}

variable "cognito_user_pool_arn" {
  description = "ARN of the Cognito User Pool for authorization"
  type        = string
}

variable "web_acl_arn" {
  description = "ARN of a regional AWS WAFv2 web ACL. Empty leaves the API stage without AWS WAF."
  type        = string
  default     = ""
}

variable "access_log_identity" {
  description = "Record the caller's Cognito subject (sub) and access-token client_id in the REST API access log; null enables it only in prod"
  type        = bool
  default     = null
}

variable "probe_throttling_rate_limit" {
  description = "Steady-state requests per second allowed on each route that opens a runtime session"
  type        = number
  default     = 2

  validation {
    condition     = var.probe_throttling_rate_limit > 0
    error_message = "probe_throttling_rate_limit must be greater than 0."
  }
}

variable "probe_throttling_burst_limit" {
  description = "Burst of requests allowed on each route that opens a runtime session"
  type        = number
  default     = 5

  validation {
    condition     = var.probe_throttling_burst_limit >= 1 && floor(var.probe_throttling_burst_limit) == var.probe_throttling_burst_limit
    error_message = "probe_throttling_burst_limit must be a whole number of at least 1."
  }
}

variable "waf_enabled" {
  description = "Whether to associate the API stage with AWS WAF"
  type        = bool
  default     = false
}

variable "projects_lambda_invoke_arn" {
  description = "Invoke ARN of the projects Lambda"
  type        = string
}

variable "projects_lambda_name" {
  description = "Name of the projects Lambda function"
  type        = string
}

variable "users_lambda_invoke_arn" {
  description = "Invoke ARN of the users Lambda"
  type        = string
}

variable "users_lambda_name" {
  description = "Name of the users Lambda function"
  type        = string
}

variable "sprints_lambda_invoke_arn" {
  type = string
}
variable "sprints_lambda_name" {
  type = string
}
variable "requirements_lambda_invoke_arn" {
  type = string
}
variable "requirements_lambda_name" {
  type = string
}
variable "user_stories_lambda_invoke_arn" {
  type = string
}
variable "user_stories_lambda_name" {
  type = string
}
variable "tasks_lambda_invoke_arn" {
  type = string
}
variable "tasks_lambda_name" {
  type = string
}
variable "general_info_lambda_invoke_arn" {
  type = string
}
variable "general_info_lambda_name" {
  type = string
}
variable "code_files_lambda_invoke_arn" {
  type = string
}
variable "code_files_lambda_name" {
  type = string
}
variable "reviews_lambda_invoke_arn" {
  type = string
}
variable "reviews_lambda_name" {
  type = string
}
variable "questions_lambda_invoke_arn" {
  type = string
}
variable "questions_lambda_name" {
  type = string
}
variable "sprint_graph_lambda_invoke_arn" {
  type = string
}
variable "sprint_graph_lambda_name" {
  type = string
}

variable "timeline_events_lambda_invoke_arn" {
  type = string
}
variable "timeline_events_lambda_name" {
  type = string
}

variable "discussions_lambda_invoke_arn" {
  type = string
}
variable "discussions_lambda_name" {
  type = string
}

variable "building_blocks_lambda_invoke_arn" {
  description = "Invoke ARN of the building-blocks CRUD Lambda"
  type        = string
}
variable "building_blocks_lambda_name" {
  description = "Name of the building-blocks CRUD Lambda"
  type        = string
}

variable "workflows_lambda_invoke_arn" {
  description = "Invoke ARN of the workflows composition Lambda"
  type        = string
}
variable "workflows_lambda_name" {
  description = "Name of the workflows composition Lambda"
  type        = string
}

variable "intents_lambda_invoke_arn" {
  description = "Invoke ARN of the v2 intents Lambda"
  type        = string
}
variable "intents_lambda_name" {
  description = "Name of the v2 intents Lambda"
  type        = string
}

variable "environments_lambda_invoke_arn" {
  description = "Invoke ARN of the managed environment control Lambda"
  type        = string
}

variable "environments_lambda_name" {
  description = "Name of the managed environment control Lambda"
  type        = string
}

variable "tools_lambda_invoke_arn" {
  description = "Invoke ARN of the managed tool control Lambda"
  type        = string
}

variable "tools_lambda_name" {
  description = "Name of the managed tool control Lambda"
  type        = string
}

variable "agent_questions_table_name" {
  description = "Name of the agent questions DynamoDB table"
  type        = string
  default     = ""
}

variable "agents_lambda_role_arn" {
  description = "ARN of the IAM role dedicated to the agents Lambda (agents-orchestrator). This role is the most privileged Lambda role (Neptune + multiple DDB tables + SSM agent-settings + AgentCore invoke) and is intentionally isolated from the other REST-API Lambdas."
  type        = string
  default     = ""
}

variable "agent_credential_grant_secret_param_name" {
  description = "SSM parameter name of the HMAC secret used to authorize AgentCore credential-broker requests"
  type        = string
}

variable "agentcore_runtime_arn" {
  description = "AgentCore v2 stage-executor runtime ARN. The agents Lambda invokes its `capabilities` command (GET /agents/capabilities?models=1) to discover Kiro's model list + per-CLI auth state. Empty on v1-only stacks."
  type        = string
  default     = ""
}

variable "bedrock_region" {
  description = "AWS region the agents Lambda lists Bedrock inference profiles from for the model picker"
  type        = string
}

variable "bedrock_gateway_url" {
  description = "Bedrock gateway that API-key inference is sent to. The agents Lambda reports it in agent settings so the UI can label keys as gateway keys. Empty when inference goes to Amazon Bedrock"
  type        = string
  default     = ""
}

variable "environment_registry_table_name" {
  description = "Managed environment registry table used to resolve project runtime targets"
  type        = string
}

variable "runtime_compatibility_version" {
  description = "Runtime contract version supported by the protected core runtime"
  type        = string
}

variable "core_runtime_version" {
  description = "Version of the protected core runtime. It changes with every update of the runtime, image or configuration, and is part of the key the agents Lambda stores capability discoveries under. Empty: discoveries are not stored and every request probes the runtime."
  type        = string
  default     = ""
}

variable "enable_engine_data" {
  description = "Whether the engine's data access (process state, graph, catalog, blobs, realtime) goes through engine-data, with credentials/secrets through the broker and review operations through the source-control runtime alias; the intents Lambda then signs execution grants and verify-mcp a broker verification grant (static, for plan-time counts)"
  type        = bool
  default     = false
}

variable "runtime_mcp_credentials" {
  description = "Custom MCP credential profile: \"allow\" (default) or \"gateway_only\", in which the agents Lambda refuses direct custom MCP servers, their secrets and runtime MCP verification"
  type        = string
  default     = "allow"

  validation {
    condition     = contains(["allow", "gateway_only"], var.runtime_mcp_credentials)
    error_message = "runtime_mcp_credentials must be \"allow\" or \"gateway_only\"."
  }
}





variable "github_lambda_invoke_arn" {
  description = "Invoke ARN of the github Lambda"
  type        = string
  default     = ""
}

variable "github_lambda_name" {
  description = "Name of the github Lambda function"
  type        = string
  default     = ""
}

variable "gitlab_lambda_invoke_arn" {
  description = "Invoke ARN of the gitlab Lambda"
  type        = string
  default     = ""
}

variable "gitlab_lambda_name" {
  description = "Name of the gitlab Lambda function"
  type        = string
  default     = ""
}

variable "bitbucket_lambda_invoke_arn" {
  description = "Invoke ARN of the bitbucket Lambda"
  type        = string
  default     = ""
}

variable "source_control_lambda_invoke_arn" {
  description = "Invoke ARN of the project source-control Lambda"
  type        = string
  default     = ""
}

variable "bitbucket_lambda_name" {
  description = "Name of the bitbucket Lambda function"
  type        = string
  default     = ""
}

variable "codecommit_lambda_invoke_arn" {
  description = "Invoke ARN of the codecommit Lambda"
  type        = string
  default     = ""
}

variable "codecommit_lambda_name" {
  description = "Name of the codecommit Lambda function"
  type        = string
  default     = ""
}

variable "source_control_lambda_name" {
  description = "Name of the project source-control Lambda"
  type        = string
  default     = ""
}

variable "trackers_lambda_invoke_arn" {
  description = "Invoke ARN of the trackers Lambda"
  type        = string
  default     = ""
}

variable "trackers_lambda_name" {
  description = "Name of the trackers Lambda function"
  type        = string
  default     = ""
}

variable "cognito_users_lambda_invoke_arn" {
  description = "Invoke ARN of the cognito-users Lambda"
  type        = string
}

variable "cognito_users_lambda_name" {
  description = "Name of the cognito-users Lambda function"
  type        = string
}

variable "notifications_lambda_invoke_arn" {
  description = "Invoke ARN of the notifications Lambda"
  type        = string
}

variable "notifications_lambda_name" {
  description = "Name of the notifications Lambda function"
  type        = string
}

variable "notification_settings_lambda_invoke_arn" {
  description = "Invoke ARN of the notification-settings Lambda"
  type        = string
}

variable "notification_settings_lambda_name" {
  description = "Name of the notification-settings Lambda function"
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnet IDs for Lambda VPC config"
  type        = list(string)
  default     = []
}

variable "lambda_security_group_ids" {
  description = "Security group IDs for Lambda VPC config"
  type        = list(string)
  default     = []
}

variable "neptune_endpoint" {
  description = "Neptune cluster endpoint"
  type        = string
  default     = ""
}




variable "agent_outputs_table_name" {
  description = "DynamoDB agent outputs table name"
  type        = string
  default     = ""
}

variable "cors_allowed_origins" {
  description = "Comma-separated list of allowed CORS origins (e.g. https://d3c2j...cloudfront.net,http://localhost:5173)"
  type        = string
  default     = "*"
}

variable "api_gateway_account_id" {
  description = "An attribute of the aws_api_gateway_account resource (its cloudwatch_role_arn). The value is unused — it is interpolated into the stage description to create an implicit dependency so the REST API stage waits for account-level CloudWatch logging to be configured."
  type        = string
}

variable "v2_executions_table_name" {
  description = "Process table used for authentication policy, reviews, and invocation inventory"
  type        = string
}

variable "access_table_name" {
  type = string
}

variable "azure_devops_lambda_invoke_arn" {
  description = "Invoke ARN of the azure_devops Lambda"
  type        = string
  default     = ""
}

variable "azure_devops_lambda_name" {
  description = "Name of the azure_devops Lambda function"
  type        = string
  default     = ""
}
