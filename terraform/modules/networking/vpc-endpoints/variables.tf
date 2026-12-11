variable "name_prefix" {
  description = "Prefix for resource names"
  type        = string
}

variable "vpc_id" {
  description = "VPC ID where endpoints will be created"
  type        = string
}

variable "region" {
  description = "AWS region"
  type        = string
}

variable "route_table_ids" {
  description = "List of route table IDs for gateway endpoints"
  type        = list(string)
}

variable "tags" {
  description = "Tags to apply to resources"
  type        = map(string)
  default     = {}
}

variable "interface_services" {
  description = "Service suffixes to create interface endpoints for, for example [\"sts\", \"logs\", \"ecr.api\"]. Empty creates none (public profile)"
  type        = list(string)
  default     = []
}

variable "subnet_ids" {
  description = "Subnets of the interface endpoints, one per Availability Zone"
  type        = list(string)
  default     = []
}

variable "vpc_cidr_blocks" {
  description = "VPC CIDRs allowed to reach the interface endpoints on 443"
  type        = list(string)
  default     = []
}
