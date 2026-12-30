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
  description = "Log level for Powertools structured logging (DEBUG/INFO/WARN/ERROR)"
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

variable "application_url" {
  description = "Canonical public URL for links back to the application"
  type        = string
}

variable "pr_title_tracker_key" {
  description = "Add the intent's Jira issue key to intent pull request titles (at the end of a Conventional Commits title, otherwise at the start)"
  type        = bool
  default     = false
}

variable "vpc_id" {
  description = "VPC ID for Lambda functions"
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnet IDs for Lambda VPC config"
  type        = list(string)
}

variable "lambda_vpc_scope" {
  description = "Lambda VPC placement scope"
  type        = string
}

variable "neptune_endpoint" {
  description = "Neptune cluster endpoint"
  type        = string
}


variable "neptune_cluster_resource_id" {
  description = "Neptune cluster resource ID for IAM auth"
  type        = string
}

variable "dynamodb_table_arns" {
  description = "List of DynamoDB table ARNs for IAM policy"
  type        = list(string)
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key ARN for DynamoDB encryption. Empty uses the AWS-owned service default."
  type        = string
  default     = ""
}

variable "artifacts_bucket_name" {
  description = "S3 bucket name for artifacts"
  type        = string
}

variable "artifacts_bucket_arn" {
  description = "S3 bucket ARN for artifacts"
  type        = string
}

variable "blocks_table_name" {
  description = "Name of the building-blocks table"
  type        = string
}

variable "blocks_table_arn" {
  description = "ARN of the building-blocks table"
  type        = string
}

variable "aidlc_repo_ref" {
  description = "Pinned ref (commit SHA, tag, or branch) of awslabs/aidlc-workflows the seed-blocks lambda fetches the baseline from"
  type        = string
}

variable "aidlc_custom_source_gitlab_url" {
  description = "GitLab instance the seed-blocks lambda imports gitlab: custom fork releases from"
  type        = string
  default     = "https://gitlab.com"
}
variable "aidlc_custom_source_gitlab_token_secret_arn" {
  description = "Optional Secrets Manager secret ARN holding a GitLab read_api token for private gitlab: custom fork releases"
  type        = string
  default     = ""
}
variable "aidlc_release_pinning" {
  description = "Whether new intents are pinned to a published immutable AI-DLC release (\"on\"/\"off\")"
  type        = string
  default     = "on"
}

variable "github_oauth_secret_name" {
  description = "Secrets Manager secret name for GitHub OAuth credentials"
  type        = string
  default     = ""
}

variable "github_oauth_secret_arn" {
  description = "Secrets Manager secret ARN for GitHub OAuth credentials"
  type        = string
  default     = ""
}

variable "github_app_private_key_secret_name" {
  description = "Secrets Manager secret name for the GitHub App private key (PEM)"
  type        = string
  default     = ""
}

variable "github_app_private_key_secret_arn" {
  description = "Secrets Manager secret ARN for the GitHub App private key (PEM)"
  type        = string
  default     = ""
}

variable "github_app_config_param_name" {
  description = "SSM parameter name holding the GitHub App identity JSON ({appId})"
  type        = string
  default     = ""
}

variable "github_app_config_param_arn" {
  description = "SSM parameter ARN holding the GitHub App config JSON"
  type        = string
  default     = ""
}

variable "codecommit_connection_param_name" {
  description = "SSM parameter name holding the platform CodeCommit connection JSON ({roleArn, region})"
  type        = string
  default     = ""
}

variable "codecommit_connection_param_arn" {
  description = "SSM parameter ARN holding the platform CodeCommit connection JSON"
  type        = string
  default     = ""
}

variable "codecommit_external_id" {
  description = "Platform CodeCommit external ID (\"aidlc:<uuid>\") named in the tenant role trust policy"
  type        = string
  default     = ""
}

variable "git_connections_table_name" {
  description = "DynamoDB table name for git connections"
  type        = string
  default     = ""
}

variable "git_connections_table_arn" {
  description = "DynamoDB table ARN for git connections"
  type        = string
  default     = ""
}

variable "git_provider_connections_table_name" {
  description = "DynamoDB table name for per-provider git connections (composite key userId+provider)"
  type        = string
  default     = ""
}

variable "git_provider_connections_table_arn" {
  description = "DynamoDB table ARN for per-provider git connections"
  type        = string
  default     = ""
}

variable "source_control_bindings_table_name" {
  description = "DynamoDB table name for project source-control bindings"
  type        = string
  default     = ""
}

variable "source_control_bindings_table_arn" {
  description = "DynamoDB table ARN for project source-control bindings"
  type        = string
  default     = ""
}

variable "tracker_connections_table_name" {
  description = "DynamoDB table name for tracker connections (Jira / GitHub Issues / …)"
  type        = string
  default     = ""
}

variable "tracker_connections_table_arn" {
  description = "DynamoDB table ARN for tracker connections"
  type        = string
  default     = ""
}

variable "github_redirect_uri" {
  description = "OAuth redirect URI for GitHub callback"
  type        = string
  default     = ""
}

variable "github_instance_secrets" {
  description = "GitHub Enterprise Server HTTPS hostnames mapped to existing Secrets Manager OAuth application secret ARNs (client_id and client_secret)."
  type        = map(string)
  default     = {}
}

variable "github_instance_app_secrets" {
  description = "GitHub Enterprise Server HTTPS hostnames mapped to existing Secrets Manager GitHub App secret ARNs (app_id and private_key)."
  type        = map(string)
  default     = {}
}

variable "gitlab_instance_secrets" {
  description = "Self-managed GitLab HTTPS hostnames mapped to existing Secrets Manager OAuth application secret ARNs (client_id and client_secret)."
  type        = map(string)
  default     = {}
}

variable "gitlab_oauth_secret_name" {
  description = "Secrets Manager secret name for GitLab OAuth credentials"
  type        = string
  default     = ""
}

variable "gitlab_oauth_secret_arn" {
  description = "Secrets Manager secret ARN for GitLab OAuth credentials"
  type        = string
  default     = ""
}

variable "gitlab_redirect_uri" {
  description = "OAuth redirect URI for GitLab callback"
  type        = string
  default     = ""
}

variable "bitbucket_oauth_secret_name" {
  description = "Secrets Manager secret name for Bitbucket OAuth credentials"
  type        = string
  default     = ""
}

variable "bitbucket_oauth_secret_arn" {
  description = "Secrets Manager secret ARN for Bitbucket OAuth credentials"
  type        = string
  default     = ""
}

variable "bitbucket_redirect_uri" {
  description = "OAuth redirect URI for Bitbucket callback"
  type        = string
  default     = ""
}

variable "jira_oauth_secret_name" {
  description = "Secrets Manager secret name for Jira Cloud OAuth credentials"
  type        = string
  default     = ""
}

variable "jira_oauth_secret_arn" {
  description = "Secrets Manager secret ARN for Jira Cloud OAuth credentials"
  type        = string
  default     = ""
}

variable "jira_redirect_uri" {
  description = "OAuth redirect URI for Jira Cloud callback"
  type        = string
  default     = ""
}



variable "cognito_user_pool_id" {
  description = "Cognito User Pool ID for listing users"
  type        = string
}

variable "cognito_user_pool_arn" {
  description = "Cognito User Pool ARN for IAM permissions"
  type        = string
}

variable "sso_role_config" {
  description = "Normalized non-secret provider role mappings for the Cognito user directory"
  type        = string
  default     = "{\"providers\":{}}"
}

variable "cors_allowed_origins" {
  description = "Comma-separated list of allowed CORS origins (e.g. https://d3c2j...cloudfront.net,http://localhost:5173)"
  type        = string
  default     = "*"
}

variable "realtime_doc_secret_param_arn" {
  description = "SSM parameter ARN of the realtime doc-token secret (discussions lambda reads it to sign scope tokens)"
  type        = string
}

variable "realtime_doc_secret_param_name" {
  description = "SSM parameter name of the realtime doc-token secret"
  type        = string
}

variable "agent_credential_grant_secret_param_arn" {
  description = "SSM parameter ARN of the HMAC secret used to authorize AgentCore credential-broker requests"
  type        = string
}

variable "agent_credential_grant_secret_param_name" {
  description = "SSM parameter name of the HMAC secret used to authorize AgentCore credential-broker requests"
  type        = string
}

variable "bedrock_gateway_url" {
  description = "Bedrock gateway that API-key inference is sent to. The credential broker then leases every Bedrock API key as a key of this gateway, which a runtime without the same setting refuses. Empty when inference goes to Amazon Bedrock"
  type        = string
  default     = ""
}

variable "bedrock_region" {
  description = "Region the branch type classifier calls Amazon Bedrock in. Empty uses the deployment region"
  type        = string
  default     = ""
}

variable "bedrock_model_aliases" {
  description = "Bedrock model ids for the opus, sonnet and haiku aliases (AIDLC_MODEL_ALIASES). The branch type classifier resolves haiku with them. Empty keeps the built-in targets"
  type        = map(string)
  default     = {}
}

variable "discussion_locks_table_name" {
  description = "DynamoDB table name for discussion creation guards / message guards / assist locks"
  type        = string
}

variable "discussion_locks_table_arn" {
  description = "DynamoDB table ARN for discussion locks"
  type        = string
}

variable "notification_store_table_name" {
  description = "DynamoDB table name of the notification store: the notification-ingest Lambda writes the records, the notifications Lambda serves each person their own, and the users Lambda deletes those of a removed member"
  type        = string
}

variable "notification_store_table_arn" {
  description = "DynamoDB table ARN of the notification store"
  type        = string
}

variable "notification_store_stream_arn" {
  description = "ARN of the stream of the notification store table: the notification-delivery Lambda reads every new record from it"
  type        = string
}

variable "notification_settings_table_name" {
  description = "DynamoDB table name of the notification settings: the notification-settings Lambda serves them, the notification-ingest Lambda reads the retention period and who switched a type off, the notification-delivery Lambda reads the channels of a recipient, and the two user deletion paths remove the settings of a deleted person"
  type        = string
}

variable "notification_settings_table_arn" {
  description = "DynamoDB table ARN of the notification settings"
  type        = string
}

variable "discussion_read_state_table_name" {
  description = "DynamoDB table name for per-user discussion read cursors"
  type        = string
}

variable "discussion_read_state_table_arn" {
  description = "DynamoDB table ARN for discussion read state"
  type        = string
}

variable "connections_table_name" {
  description = "DynamoDB table name for WebSocket connections (discussions fan-out)"
  type        = string
}

variable "connections_table_arn" {
  description = "DynamoDB table ARN for WebSocket connections"
  type        = string
}

variable "websocket_api_endpoint_https" {
  description = "WebSocket API management endpoint (https:// form) for PostToConnection fan-out"
  type        = string
}

variable "websocket_execution_arn" {
  description = "Execution ARN of the WebSocket API (ManageConnections IAM scope)"
  type        = string
}

# ── v2 intents + orchestrator ──

variable "v2_executions_table_name" {
  description = "DynamoDB table name for the v2 process/execution state"
  type        = string
}

variable "v2_executions_table_arn" {
  description = "DynamoDB table ARN for the v2 process/execution state"
  type        = string
}

variable "yjs_documents_table_name" {
  description = "DynamoDB table name for realtime Yjs documents (intent-scoped docs are removed on intent delete)"
  type        = string
}

variable "yjs_documents_table_arn" {
  description = "DynamoDB table ARN for realtime Yjs documents"
  type        = string
}

variable "agentcore_runtime_arn" {
  description = "AgentCore stage-executor runtime ARN the orchestrator invokes"
  type        = string
}

variable "environment_registry_table_name" {
  description = "Managed environment registry table name"
  type        = string
}

variable "environment_registry_table_arn" {
  description = "Managed environment registry table ARN"
  type        = string
}

variable "core_image_digest" {
  description = "Immutable digest of the protected AgentCore image"
  type        = string
}

variable "core_runtime_version" {
  description = "Protected AgentCore runtime version"
  type        = string
}

variable "runtime_compatibility_version" {
  description = "Protected runtime contract version"
  type        = string
}

variable "iam_role_path" {
  description = "Path for the IAM roles this module creates"
  type        = string
  default     = "/"
}

variable "iam_permissions_boundary_arn" {
  description = "Permissions boundary for the IAM roles this module creates; empty sets none"
  type        = string
  default     = ""
}

variable "enable_mcp_gateway" {
  description = "Whether the built-in MCP is served through AgentCore Gateway (static, so IAM resources can be counted at plan time)"
  type        = bool
  default     = false
}

variable "enable_engine_data" {
  description = "Whether the engine's data access (process state, graph, catalog, blobs, realtime) goes through the engine-data Lambda, with review operations through the source-control runtime alias; the intents Lambda then signs execution grants (static, for plan-time counts)"
  type        = bool
  default     = false
}

variable "enforce_runtime_grants" {
  description = "Whether the credential broker refuses the pre-engine-data runtime request shapes (only with enable_engine_data); otherwise it serves them the legacy way and logs LEGACY_RUNTIME_REQUEST"
  type        = bool
  default     = false
}

variable "runtime_mcp_credentials" {
  description = "Custom MCP credential profile: \"allow\" (default) or \"gateway_only\", in which the credential broker, projects, intents and orchestrator Lambdas keep direct custom MCP servers and their secrets out of the runtime"
  type        = string
  default     = "allow"

  validation {
    condition     = contains(["allow", "gateway_only"], var.runtime_mcp_credentials)
    error_message = "runtime_mcp_credentials must be \"allow\" or \"gateway_only\"."
  }
}

variable "gateway_grant_key_arn" {
  description = "KMS key that signs AgentCore MCP Gateway grants (used only when enable_mcp_gateway is true)"
  type        = string
  default     = null
}

variable "notification_events_enabled" {
  description = "Publish notification events to the event bus of the platform"
  type        = bool
  default     = false
}

variable "notification_event_bus_name" {
  description = "Name of the event bus of the platform. Empty uses <project>-<environment>-events"
  type        = string
  default     = ""
}

variable "notification_event_source" {
  description = "EventBridge source of the notification events"
  type        = string
  default     = "collaborative-ai-dlc"
}

variable "access_table_name" {
  type = string
}

variable "access_table_arn" {
  type = string
}

variable "audit_table_name" {
  type = string
}

variable "audit_table_arn" {
  type = string
}

variable "gateway_grant_retirement_table_name" {
  description = "Table the orchestrator, intents and projects Lambdas record retired Gateway grants and executions in and grant consumers check (used only when enable_mcp_gateway is true)"
  type        = string
  default     = null
}

variable "gateway_grant_retirement_table_arn" {
  description = "ARN of the retired Gateway grant table (used only when enable_mcp_gateway is true)"
  type        = string
  default     = null
}

variable "sso_token_lambda_arn" {
  description = "SSO sign-in trigger that records federated claims; the backfill runs after it is deployed. Empty without SSO."
  type        = string
  default     = ""
}

variable "azure_devops_oauth_secret_name" {
  description = "Secrets Manager secret name for Azure Repos OAuth credentials"
  type        = string
  default     = ""
}

variable "azure_devops_oauth_secret_arn" {
  description = "Secrets Manager secret ARN for Azure Repos OAuth credentials"
  type        = string
  default     = ""
}

variable "azure_devops_redirect_uri" {
  description = "OAuth redirect URI for Azure Repos callback"
  type        = string
  default     = ""
}

variable "alarm_actions" {
  description = "Existing CloudWatch alarm-action ARNs that the alarms of this module notify when they fire and when they recover. [] sends no alarm notifications."
  type        = list(string)
  default     = []
  nullable    = false
}
