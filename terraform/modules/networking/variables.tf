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

variable "network_profile" {
  description = "public: today's layout (public subnets, internet gateway, NAT, CloudFront in front). private: isolated subnets only, no internet or NAT gateway, reached from on premises over Direct Connect or a transit gateway"
  type        = string
  default     = "public"

  validation {
    condition     = contains(["public", "private"], var.network_profile)
    error_message = "network_profile must be public or private."
  }
}

variable "onprem_cidrs" {
  description = "On-premises CIDRs (private profile): clients allowed to reach the application and to query the Resolver inbound endpoint, and the destinations routed to the transit gateway"
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.onprem_cidrs : can(cidrhost(c, 0)) && c != "0.0.0.0/0"])
    error_message = "onprem_cidrs must be IPv4 CIDRs, and not 0.0.0.0/0."
  }
}

variable "vgw_amazon_side_asn" {
  description = "BGP ASN of the virtual private gateway (private profile without transit_gateway_id)"
  type        = number
  default     = 64512
}

variable "dx_gateway_id" {
  description = "Direct Connect gateway to associate the virtual private gateway with, advertising the VPC CIDR. Empty leaves the association to the network team"
  type        = string
  default     = ""
}

variable "transit_gateway_id" {
  description = "Transit gateway to attach instead of creating a virtual private gateway (private profile). Routes for onprem_cidrs point at it; its route tables are managed outside this stack"
  type        = string
  default     = ""
}

variable "enable_resolver_inbound_endpoint" {
  description = "Create a Route 53 Resolver inbound endpoint (private profile) so on-premises DNS can forward the application zone into the VPC. Turn off when a shared one already serves the VPC"
  type        = bool
  default     = true
}
