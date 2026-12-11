output "vpc_id" {
  description = "ID of the VPC"
  value       = local.vpc_id
}

output "vpc_cidr_block" {
  description = "CIDR block of the VPC"
  value       = local.vpc_cidr_block
}

output "vpc_cidr_blocks" {
  description = "IPv4 CIDR blocks of the VPC: the primary one, plus any associated secondary ones of an existing VPC"
  value       = local.vpc_cidr_blocks
}

output "public_subnet_ids" {
  description = "IDs of the public subnets (empty when existing_vpc_id is set)"
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "IDs of the private subnets"
  value       = local.private_subnet_ids
}

output "vpc_origin_subnet_ids" {
  description = "IDs of the private subnets, available once any VPC Block Public Access exclusions exist"
  value       = local.private_subnet_ids
  depends_on = [
    aws_vpc_block_public_access_exclusion.private,
    aws_vpc_block_public_access_exclusion.nat,
  ]
}

output "internet_gateway_id" {
  description = "ID of the Internet Gateway (null when existing_vpc_id is set)"
  value       = one(aws_internet_gateway.main[*].id)
}

output "nat_gateway_ids" {
  description = "IDs of the NAT Gateways: those created, or with existing_vpc_id those on the given private subnets' default routes"
  value       = local.nat_gateway_ids
}

output "nat_public_ips" {
  description = "Static public IPv4 addresses used for private-subnet egress; with existing_vpc_id, every address of the NAT gateways on the given private subnets' default routes"
  value       = local.nat_public_ips
}

output "default_security_group_id" {
  description = "ID of the default security group"
  value       = aws_security_group.default.id
}

output "private_route_table_ids" {
  description = "IDs of the private route tables"
  value       = local.private_route_table_ids
}

output "network_profile" {
  description = "public or private"
  value       = var.network_profile
}

output "onprem_gateway_id" {
  description = "Private profile: the virtual private gateway, or the transit gateway attachment, that on-premises traffic enters through. Null otherwise"
  value       = one(concat(aws_vpn_gateway.onprem[*].id, aws_ec2_transit_gateway_vpc_attachment.onprem[*].id))
}

output "resolver_inbound_ips" {
  description = "IP addresses of the Resolver inbound endpoint; forward the application zone to them from on-premises resolvers"
  value       = flatten([for endpoint in aws_route53_resolver_endpoint.inbound : [for ip in endpoint.ip_address : ip.ip]])
}

output "zone_subnet_ids" {
  description = "One private subnet per Availability Zone, for interface endpoints and other resources that accept at most one subnet per zone"
  value       = local.zone_subnet_ids
}
