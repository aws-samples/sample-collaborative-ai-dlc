variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "environment" {
  description = "Environment name (dev, staging, prod)"
  type        = string
}

variable "yjs_alb_dns_name" {
  description = "DNS name of the Yjs ALB"
  type        = string
  default     = ""
}

variable "access_logs_bucket_domain_name" {
  description = "Domain name of the shared access logging S3 bucket"
  type        = string
}

variable "access_logs_bucket_name" {
  description = "Name of the shared access logging S3 bucket that receives the frontend bucket's S3 server access logs"
  type        = string
}

variable "noncurrent_version_expiration_days" {
  description = "Days after an object version becomes noncurrent before the frontend bucket deletes it"
  type        = number
  default     = 30

  validation {
    condition     = var.noncurrent_version_expiration_days >= 1 && floor(var.noncurrent_version_expiration_days) == var.noncurrent_version_expiration_days
    error_message = "noncurrent_version_expiration_days must be a whole number of at least 1."
  }
}

variable "abort_incomplete_multipart_upload_days" {
  description = "Days after a multipart upload starts before the frontend bucket aborts it if it is still incomplete"
  type        = number
  default     = 7

  validation {
    condition     = var.abort_incomplete_multipart_upload_days >= 1 && floor(var.abort_incomplete_multipart_upload_days) == var.abort_incomplete_multipart_upload_days
    error_message = "abort_incomplete_multipart_upload_days must be a whole number of at least 1."
  }
}

variable "yjs_alb_arn" {
  description = "ARN of the Yjs ALB (used for VPC Origin)"
  type        = string
  default     = ""
}
variable "yjs_enabled" {
  description = "Whether to create the Yjs VPC Origin and CloudFront behavior"
  type        = bool
  default     = false
}

variable "api_gateway_domain_name" {
  description = "Domain name of the API Gateway used as CloudFront origin for /api/* and /github/callback. Empty disables API routing through CloudFront."
  type        = string
  default     = ""
}

variable "api_gateway_stage_path" {
  description = "Stage path prefix of the API Gateway (e.g. /staging) used as CloudFront origin_path so /api/* rewrites to /<stage>/*."
  type        = string
  default     = ""
}

variable "websocket_domain_name" {
  description = "Domain name of the WebSocket API Gateway. Empty disables WebSocket routing through CloudFront."
  type        = string
  default     = ""
}

variable "aliases" {
  description = "Custom hostnames this distribution answers on. Empty (the default) serves only on the CloudFront-assigned domain. Every entry must be covered by acm_certificate_arn."
  type        = list(string)
  default     = []
}

variable "acm_certificate_arn" {
  description = "ARN of a us-east-1 ACM certificate covering every entry in aliases. Empty uses the default CloudFront certificate, which requires aliases to be empty as well."
  type        = string
  default     = ""
}

variable "web_acl_arn" {
  description = "ARN of a CLOUDFRONT-scoped AWS WAFv2 web ACL. Empty leaves the distribution without AWS WAF."
  type        = string
  default     = ""
}
