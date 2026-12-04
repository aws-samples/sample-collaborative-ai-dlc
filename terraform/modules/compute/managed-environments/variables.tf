variable "aws_sdk_ua_app_id" {
  description = "Application identifier appended by AWS SDKs to the User-Agent header"
  type        = string
}

variable "project_name" {
  description = "Project name used in resource names"
  type        = string
}

variable "environment" {
  description = "Deployment environment"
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
  description = "When true, Powertools logs sanitized incoming events"
  type        = bool
}

variable "registry_table_name" {
  description = "Managed environment registry table name"
  type        = string
}

variable "registry_table_arn" {
  description = "Managed environment registry table ARN"
  type        = string
}

variable "process_table_name" {
  description = "v2 process table name; the status lambda reads the platform sandbox settings from it"
  type        = string
}

variable "process_table_arn" {
  description = "v2 process table ARN"
  type        = string
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key ARN for DynamoDB encryption and Instances root and workspace volumes. Empty uses the AWS-owned DynamoDB default and the account's EBS encryption settings."
  type        = string
  default     = ""
}

variable "lambda_vpc_scope" {
  description = "Lambda VPC placement scope"
  type        = string
  default     = "required"
}

variable "lambda_vpc_subnet_ids" {
  description = "Private subnet IDs used when lambda_vpc_scope is all"
  type        = list(string)
  default     = []
}

variable "lambda_vpc_security_group_ids" {
  description = "Security group IDs used when lambda_vpc_scope is all"
  type        = list(string)
  default     = []
}

variable "core_image_uri" {
  description = "Protected AgentCore image repository URL"
  type        = string
}

variable "core_image_digest" {
  description = "Immutable protected AgentCore image digest"
  type        = string
}

variable "core_image_size_bytes" {
  description = "Compressed size of the protected AgentCore image"
  type        = number
}

variable "core_runtime_arn" {
  description = "Protected AgentCore runtime ARN"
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

variable "runtime_role_arn" {
  description = "Execution role used by managed AgentCore runtimes"
  type        = string
}

variable "runtime_network_mode" {
  description = "Network mode inherited by managed AgentCore runtimes"
  type        = string
}

variable "runtime_subnet_ids" {
  description = "Subnets inherited by managed AgentCore runtimes"
  type        = list(string)
}

variable "runtime_security_group_ids" {
  description = "Security groups inherited by managed AgentCore runtimes"
  type        = list(string)
}

variable "runtime_environment_variables" {
  description = "Protected environment variables inherited by managed AgentCore runtimes"
  type        = map(string)
}

variable "core_repository_arn" {
  description = "Protected AgentCore ECR repository ARN"
  type        = string
}

variable "environment_repository_name" {
  description = "Managed environment ECR repository name"
  type        = string
}

variable "environment_repository_url" {
  description = "Managed environment ECR repository URL"
  type        = string
}

variable "environment_repository_arn" {
  description = "Managed environment ECR repository ARN"
  type        = string
}

variable "cors_allowed_origins" {
  description = "Comma-separated CORS origins"
  type        = string
}

variable "access_logs_bucket_name" {
  description = "Name of the shared access logging S3 bucket that receives the build context bucket's S3 server access logs"
  type        = string
}

variable "noncurrent_version_expiration_days" {
  description = "Days after an object version becomes noncurrent before the build context bucket deletes it"
  type        = number
  default     = 30

  validation {
    condition     = var.noncurrent_version_expiration_days >= 1 && floor(var.noncurrent_version_expiration_days) == var.noncurrent_version_expiration_days
    error_message = "noncurrent_version_expiration_days must be a whole number of at least 1."
  }
}

variable "abort_incomplete_multipart_upload_days" {
  description = "Days after a multipart upload starts before the build context bucket aborts it if it is still incomplete"
  type        = number
  default     = 7

  validation {
    condition     = var.abort_incomplete_multipart_upload_days >= 1 && floor(var.abort_incomplete_multipart_upload_days) == var.abort_incomplete_multipart_upload_days
    error_message = "abort_incomplete_multipart_upload_days must be a whole number of at least 1."
  }
}

variable "tags" {
  description = "Tags applied to resources"
  type        = map(string)
  default     = {}
}

variable "instances_compute_enabled" {
  description = "Allow managed environments to target the AgentCore Instances compute type (EC2 managed instances via capacity providers)"
  type        = bool
  default     = false
}

variable "tool_releases_enabled" {
  description = "Let platform administrators give tool families a release feed, so new minor and patch releases are drafted and built automatically"
  type        = bool
  default     = false
}

variable "tool_releases_schedule" {
  description = "How often release feeds are read, as an EventBridge schedule expression"
  type        = string
  default     = "rate(1 hour)"
}

variable "core_image_uri_amd64" {
  description = "ECR repository URI of the amd64 core image (required for x86_64 environments)"
  type        = string
  default     = ""
}

variable "core_image_digest_amd64" {
  description = "Digest of the amd64 core image (required for x86_64 environments)"
  type        = string
  default     = ""
}

variable "instances_allowed_instance_types" {
  description = "x86_64 EC2 instance types allowed on the platform-managed capacity providers"
  type        = list(string)
  default     = ["m6i.large"] # burstable (t-family) is not supported by AgentCore Instances
}

variable "instances_allowed_instance_types_arm64" {
  description = "arm64 (Graviton) EC2 instance types allowed on the platform-managed capacity providers"
  type        = list(string)
  default     = ["m7g.large"]
}

variable "instances_workspace_gib" {
  description = "Size in GiB of the persistent EBS workspace volume on Instances sessions"
  type        = number
  default     = 50

  validation {
    condition     = var.instances_workspace_gib > 0 && floor(var.instances_workspace_gib) == var.instances_workspace_gib
    error_message = "instances_workspace_gib must be a positive whole number of GiB."
  }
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
