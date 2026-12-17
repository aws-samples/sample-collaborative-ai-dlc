variable "subscription_id" {
  type        = string
  description = "Explicit operator-approved Azure subscription. There is no default."
  validation {
    condition     = can(regex("^[a-fA-F0-9-]{36}$", var.subscription_id))
    error_message = "Supply an explicit subscription UUID."
  }
}

variable "tenant_id" {
  type        = string
  description = "Explicit operator-approved Entra tenant. There is no default."
  validation {
    condition     = can(regex("^[a-fA-F0-9-]{36}$", var.tenant_id))
    error_message = "Supply an explicit workforce tenant UUID."
  }
}

variable "deployer_client_id" {
  type        = string
  description = "Approved workload-federated deployment identity; no Azure CLI credential fallback."
}

variable "deployer_object_id" {
  type        = string
  description = "Object ID of the approved federated deployer, for key provisioning RBAC."
}
variable "location" {
  type        = string
  description = "Operator-approved region after service availability and budget review."
}

variable "name" {
  type        = string
  description = "Globally unique lowercase prefix (6-16 alphanumeric characters)."
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{5,15}$", var.name))
    error_message = "Use 6-16 lowercase alphanumeric characters, starting with a letter."
  }
}

variable "postgres_admin_object_id" {
  type        = string
  description = "Entra administrator object ID for explicit database bootstrap/migrations."
}

variable "postgres_admin_name" {
  type        = string
  description = "Display name of the approved PostgreSQL Entra administrator."
}

variable "postgres_admin_type" {
  type        = string
  description = "Administrator principal type."
  validation {
    condition     = contains(["User", "Group", "ServicePrincipal"], var.postgres_admin_type)
    error_message = "Select User, Group or ServicePrincipal."
  }
}

variable "address_space" {
  type        = string
  description = "Approved non-overlapping private VNet CIDR, with at least /22 capacity."
}

variable "tags" {
  type        = map(string)
  description = "Required organizational ownership, environment and cost tags."
}

variable "postgres_sku" {
  type        = string
  description = "Approved PostgreSQL SKU; intentionally no cost-incurring default."
}

variable "postgres_storage_mb" {
  type        = number
  description = "Approved PostgreSQL storage allocation in MiB."
}

variable "backup_retention_days" {
  type        = number
  description = "Reviewed database and blob recovery retention, 7-35 days."
  validation {
    condition     = var.backup_retention_days >= 7 && var.backup_retention_days <= 35
    error_message = "Retention must be between 7 and 35 days."
  }
}

variable "deletion_protection" {
  type        = bool
  default     = true
  description = "Protect foundation resources with an Azure CanNotDelete lock."
}
