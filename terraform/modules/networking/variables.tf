variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "environment" {
  description = "Environment name (dev, prod)"
  type        = string
}

variable "vpc_cidr" {
  description = "CIDR block for VPC"
  type        = string
  default     = "10.0.0.0/16"
}

variable "vpc_block_public_access_exclusion" {
  description = "Exclude the private subnets (bidirectional) and the NAT gateway subnets (egress-only) from account-level VPC Block Public Access so CloudFront VPC origins can reach the internal ALB and the private subnets keep NAT egress"
  type        = bool
  default     = false
}

variable "enable_vpc_flow_logs" {
  description = "Publish flow logs for all VPC traffic to a CloudWatch Logs group. Only for a VPC this module creates: with existing_vpc_id no flow log is created"
  type        = bool
  default     = false
}

variable "iam_role_path" {
  description = "Path for the IAM roles this module creates"
  type        = string
  default     = "/"
}

variable "iam_permissions_boundary_arn" {
  description = "Permissions boundary for the IAM roles this module creates. Empty sets none."
  type        = string
  default     = ""
}

variable "existing_vpc_id" {
  description = "ID of an existing VPC to deploy into instead of creating one (null or empty creates one). When set, no VPC, subnets, internet or NAT gateways or route tables are created; only the default security group is created in this VPC. The VPC must have an internet gateway attached, which CloudFront VPC origins require (no routes to it are needed); planning fails otherwise"
  type        = string
  default     = null
}

variable "existing_private_subnet_ids" {
  description = "Private subnet IDs in existing_vpc_id, in at least two Availability Zones (both checked at plan time), each with an explicit route table association that provides internet egress (for example through a NAT gateway). Required when existing_vpc_id is set"
  type        = list(string)
  default     = []
}
