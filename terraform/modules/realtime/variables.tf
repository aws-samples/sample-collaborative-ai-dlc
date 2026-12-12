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

variable "cognito_user_pool_id" {
  description = "Cognito User Pool ID"
  type        = string
}

variable "cognito_client_id" {
  description = "Cognito User Pool Client ID"
  type        = string
}

variable "connections_table_name" {
  description = "DynamoDB table name for WebSocket connections"
  type        = string
}

variable "connections_table_arn" {
  description = "DynamoDB table ARN for WebSocket connections"
  type        = string
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key ARN for DynamoDB encryption. Empty uses the AWS-owned service default."
  type        = string
  default     = ""
}

variable "lambda_vpc_scope" {
  description = "Lambda VPC placement scope"
  type        = string
  default     = "required"
}

variable "vpc_subnet_ids" {
  description = "Private subnet IDs used when lambda_vpc_scope is all"
  type        = list(string)
  default     = []
}

variable "vpc_security_group_ids" {
  description = "Security group IDs used when lambda_vpc_scope is all"
  type        = list(string)
  default     = []
}

variable "websocket_stage_name" {
  description = "Stage name for the WebSocket API Gateway (used as the URL path segment)"
  type        = string
  default     = "ws"
}
variable "doc_token_enforce" {
  description = "Enforce realtime scope tokens on the app-WS connect path (operational kill switch)"
  type        = bool
  default     = true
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

variable "lambda_packages" {
  description = "Zip of each WebSocket Lambda (ws-connection, ws-message, ws-authorizer), from modules/lambda-package in the root module"
  type        = map(string)

  validation {
    condition     = toset(keys(var.lambda_packages)) == toset(["ws-connection", "ws-message", "ws-authorizer"])
    error_message = "lambda_packages must have exactly the keys ws-connection, ws-message and ws-authorizer."
  }
}
