variable "aws_sdk_ua_app_id" {
  description = "Application identifier appended by AWS SDKs to the User-Agent header"
  type        = string
}

variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "documents_table_name" {
  type = string
}

variable "documents_table_arn" {
  type = string
}

variable "snapshots_bucket_name" {
  type = string
}

variable "snapshots_bucket_arn" {
  type = string
}

variable "kms_key_arn" {
  description = "Optional customer-managed key for DynamoDB documents and membership."
  type        = string
  default     = ""
}

variable "scaling" {
  description = "Worker sizing and optional sharding/autoscaling; CPU units and memory in MiB."
  type = object({
    mode_transition          = optional(bool, false)
    cluster_enabled          = optional(bool, false)
    cpu                      = optional(number)
    memory                   = optional(number)
    desired_count            = optional(number, 1)
    max_connections          = optional(number, 2000)
    max_documents            = optional(number, 256)
    max_document_bytes       = optional(number, 8388608)
    max_total_document_bytes = optional(number, 67108864)
    max_buffered_bytes       = optional(number, 16777216)
    alarm_actions            = optional(list(string), [])
    autoscaling = optional(object({
      min_capacity = optional(number, 2)
      max_capacity = optional(number, 8)
    }))
  })
  default = {}

  validation {
    condition = (
      var.scaling.desired_count >= 1 && var.scaling.desired_count <= 64 &&
      floor(var.scaling.desired_count) == var.scaling.desired_count &&
      (var.scaling.cluster_enabled || (var.scaling.desired_count == 1 && var.scaling.autoscaling == null))
    )
    error_message = "Use 1–64 workers. Multiple workers and autoscaling require cluster_enabled."
  }

  validation {
    condition = var.scaling.autoscaling == null ? true : (
      var.scaling.autoscaling.min_capacity >= 2 &&
      var.scaling.autoscaling.max_capacity >= var.scaling.autoscaling.min_capacity &&
      var.scaling.autoscaling.max_capacity <= 64 &&
      floor(var.scaling.autoscaling.min_capacity) == var.scaling.autoscaling.min_capacity &&
      floor(var.scaling.autoscaling.max_capacity) == var.scaling.autoscaling.max_capacity
    )
    error_message = "Autoscaling requires integer bounds with 2 <= min_capacity <= max_capacity <= 64."
  }

  validation {
    condition     = !var.scaling.mode_transition || (var.scaling.desired_count == 1 && var.scaling.autoscaling == null)
    error_message = "A mode transition requires one fixed worker; finish the transition before increasing capacity."
  }

  validation {
    condition = alltrue([
      for value in [
        var.scaling.max_connections, var.scaling.max_documents, var.scaling.max_document_bytes,
        var.scaling.max_total_document_bytes, var.scaling.max_buffered_bytes,
      ] : value > 0 && floor(value) == value
      ]) && (
      var.scaling.max_document_bytes + 1024 <= var.scaling.max_buffered_bytes &&
      var.scaling.max_document_bytes <= var.scaling.max_total_document_bytes
    )
    error_message = "Limits must be positive integers; the buffer must fit a document plus framing, and the total budget must fit a document."
  }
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
}

variable "aws_region" {
  description = "AWS region"
  type        = string
}

variable "docker_build_args" {
  description = "Optional arguments passed to the Yjs server Docker build"
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "os_packages_epoch" {
  description = "Set to a new value to rebuild the image with current OS packages (see the root variable). Empty rebuilds only when the image sources change."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = can(regex("^[A-Za-z0-9._:-]{0,64}$", var.os_packages_epoch))
    error_message = "os_packages_epoch must be at most 64 letters, digits, dots, underscores, colons or hyphens."
  }
}

variable "vpc_id" {
  description = "VPC ID"
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnet IDs for ECS tasks and ALB"
  type        = list(string)
}

variable "cognito_user_pool_id" {
  description = "Cognito User Pool ID used to verify JWTs on WebSocket upgrade"
  type        = string
}

variable "cognito_client_id" {
  description = "Cognito User Pool Client ID used to verify JWTs on WebSocket upgrade"
  type        = string
}


variable "realtime_doc_secret_param_arn" {
  description = "SSM parameter ARN of the realtime doc-token secret (injected as ECS secret)"
  type        = string
}

variable "doc_token_enforce" {
  description = "Enforce realtime scope tokens on the Yjs upgrade path (operational kill switch)"
  type        = bool
  default     = true
}

variable "image_tag" {
  description = "Tag of a pre-built image in the yjs-server ECR repository. When set, the image is not built here."
  type        = string
  default     = null
}

variable "build_after" {
  description = <<-EOT
    Opaque value used ONLY to serialize this module's docker build after
    another image build (pass that build's image URI). Concurrent builds
    from separate kreuzwerker/docker provider instances deadlock at build
    context transfer (both hang at 0/0 steps). The value never influences
    the image content or tag.
  EOT
  type        = string
  default     = ""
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

variable "stage_permissions_function_arn" {
  description = "Intents Lambda ARN for stage-scoped collaborative document permissions."
  type        = string
}

variable "space_permissions_function_arn" {
  description = "Projects Lambda ARN used to resolve resource scope and permissions at connection time."
  type        = string
}

variable "access_table_name" {
  description = "Canonical space membership table for consistent per-frame authorization"
  type        = string
}

variable "access_table_arn" {
  description = "Canonical space membership table ARN; Yjs needs GetItem only"
  type        = string
}

variable "extra_environment" {
  description = "Additional environment variables for the Yjs container, for example to configure a monitoring agent baked into the image. Names the platform sets are rejected."
  type        = map(string)
  default     = {}
  validation {
    condition     = alltrue([for name in keys(var.extra_environment) : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", name))])
    error_message = "extra_environment names must be valid environment variable names."
  }
}

variable "extra_secrets" {
  description = "Additional secrets for the Yjs container: variable name to the ECS valueFrom (a Secrets Manager secret or SSM parameter ARN, optionally with a JSON key such as <secret-arn>:<key>::). Grant the execution role access with execution_role_policy. Names the platform sets are rejected."
  type        = map(string)
  default     = {}
  validation {
    condition     = alltrue([for name in keys(var.extra_secrets) : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", name))])
    error_message = "extra_secrets names must be valid environment variable names."
  }
  validation {
    condition     = alltrue([for value_from in values(var.extra_secrets) : can(regex("^arn:[^:]+:(secretsmanager|ssm):", value_from))])
    error_message = "extra_secrets values must be Secrets Manager secret or SSM parameter ARNs."
  }
}

variable "execution_role_policy" {
  description = "Optional IAM policy document (JSON) added to the Yjs task execution role, so it can resolve extra_secrets. Empty adds none."
  type        = string
  default     = ""
  validation {
    condition     = var.execution_role_policy == "" || can(jsondecode(var.execution_role_policy))
    error_message = "execution_role_policy must be a JSON policy document or empty."
  }
}
