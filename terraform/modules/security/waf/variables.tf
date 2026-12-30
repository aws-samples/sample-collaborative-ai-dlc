variable "enabled" {
  description = "Whether to create the AWS WAF web ACLs"
  type        = bool
}

variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "environment" {
  description = "Environment name"
  type        = string
}

variable "cloudfront_origin_secret" {
  description = "Secret injected by CloudFront as X-Origin-Verify and required by the REST API ACL"
  type        = string
  sensitive   = true
}

variable "api_rate_limit" {
  description = "REST API requests allowed per client IP in a 5-minute window before the rate-limit rule matches"
  type        = number
  default     = 2000
  nullable    = false

  validation {
    condition     = var.api_rate_limit == floor(var.api_rate_limit) && var.api_rate_limit >= 10 && var.api_rate_limit <= 2000000000
    error_message = "waf_api_rate_limit must be a whole number from 10 to 2000000000 (the AWS WAF rate-based rule limits)."
  }
}

variable "api_rate_limit_action" {
  description = "What the rate-limit rule does with matching requests: count (metric only) or block (HTTP 429)"
  type        = string
  default     = "count"
  nullable    = false

  validation {
    condition     = contains(["count", "block"], var.api_rate_limit_action)
    error_message = "waf_api_rate_limit_action must be count or block."
  }
}

variable "allowed_ipv4_cidrs" {
  description = "IPv4 CIDRs allowed to reach CloudFront. Empty allows every source; when set, every other source is blocked first."
  type        = list(string)
  default     = []
}
