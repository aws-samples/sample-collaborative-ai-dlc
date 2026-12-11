# network_profile = "private": no internet path in or out. Mock providers, no
# AWS calls. The module runs apply against mocks so counts and routes are
# concrete; the root runs plan.
mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "eu-west-1", name = "eu-west-1" } }
  mock_data "aws_availability_zones" {
    defaults = {
      names    = ["eu-west-1a", "eu-west-1b", "eu-west-1c"]
      zone_ids = ["euw1-az1", "euw1-az2", "euw1-az3"]
    }
  }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_ebs_default_kms_key" { defaults = { key_arn = "alias/aws/ebs" } }
  mock_data "aws_network_interface" { defaults = { private_ip = "10.0.10.10" } }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/test" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-1:123456789012:log-group:test" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/test/0123456789abcdef" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:listener/app/test-test-private/0123456789abcdef/0123456789abcdef" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/test-test-private/0123456789abcdef" }
  }
}
mock_provider "aws" { alias = "us_east_1" }
mock_provider "aws" { alias = "dns" }
mock_provider "awscc" {}
mock_provider "random" {}
mock_provider "time" {}
mock_provider "docker" {}

variables {
  project_name = "test"
  environment  = "test"
}

run "public_profile_is_unchanged" {
  command = apply
  module {
    source = "./modules/networking"
  }

  assert {
    condition     = length(aws_internet_gateway.main) == 1 && length(aws_nat_gateway.main) == 1 && length(aws_subnet.public) == 2
    error_message = "The default profile must keep its internet gateway, NAT gateway and public subnets."
  }
  assert {
    condition     = length(aws_vpn_gateway.onprem) == 0 && length(aws_route53_resolver_endpoint.inbound) == 0
    error_message = "The default profile must not create private-profile connectivity."
  }
}

# Separate state: switching an existing public VPC to private is not supported
# (inline route table routes would persist), so each profile starts fresh.
run "private_profile_has_no_internet_path" {
  command   = apply
  state_key = "private_vgw"
  module {
    source = "./modules/networking"
  }
  variables {
    network_profile = "private"
    onprem_cidrs    = ["192.168.0.0/16"]
    dx_gateway_id   = "dxgw-0123456789abcdef0"
  }

  assert {
    condition = (
      length(aws_internet_gateway.main) == 0 &&
      length(aws_nat_gateway.main) == 0 &&
      length(aws_eip.nat) == 0 &&
      length(aws_subnet.public) == 0 &&
      length(aws_route_table.public) == 0
    )
    error_message = "The private profile must create no internet gateway, NAT gateway, Elastic IP or public subnet."
  }
  assert {
    condition     = alltrue([for table in aws_route_table.private : length(table.route) == 0])
    error_message = "Private route tables must carry no static route: on-premises routes are propagated."
  }
  assert {
    condition     = length(aws_route_table.private) == 2 && length(aws_route_table_association.private) == 2
    error_message = "Each private subnet must have its own route table."
  }
  assert {
    condition     = !contains(flatten([for rule in aws_security_group.default.egress : rule.cidr_blocks]), "0.0.0.0/0")
    error_message = "The default security group must not allow egress to 0.0.0.0/0."
  }
  assert {
    condition = length(data.aws_prefix_list.gateway) == 2 && anytrue([
      for rule in aws_security_group.default.egress :
      toset(rule.prefix_list_ids) == toset([for list in data.aws_prefix_list.gateway : list.id])
    ])
    error_message = "The default security group must reach S3 and DynamoDB through their gateway endpoint prefix lists: the realtime and managed environment Lambda functions use it."
  }
  assert {
    condition     = length(aws_vpn_gateway.onprem) == 1 && length(aws_vpn_gateway_route_propagation.private) == 2
    error_message = "The virtual private gateway must propagate on-premises routes into every private route table."
  }
  assert {
    condition     = aws_dx_gateway_association.onprem[0].allowed_prefixes == toset(["10.0.0.0/16"])
    error_message = "The Direct Connect gateway association must advertise the VPC CIDR only."
  }
  assert {
    condition = (
      length(aws_route53_resolver_endpoint.inbound) == 1 &&
      aws_route53_resolver_endpoint.inbound[0].direction == "INBOUND" &&
      alltrue([for rule in aws_security_group.resolver_inbound[0].ingress : toset(rule.cidr_blocks) == toset(["192.168.0.0/16"]) && rule.from_port == 53])
    )
    error_message = "The Resolver inbound endpoint must answer DNS from the on-premises CIDRs only."
  }
  assert {
    condition     = length(aws_vpc_block_public_access_exclusion.private) == 0 && length(aws_vpc_block_public_access_exclusion.nat) == 0
    error_message = "The private profile must not exclude any subnet from VPC Block Public Access."
  }
}

run "private_profile_through_transit_gateway" {
  command   = apply
  state_key = "private_tgw"
  module {
    source = "./modules/networking"
  }
  variables {
    network_profile    = "private"
    onprem_cidrs       = ["192.168.0.0/16", "172.16.0.0/12"]
    transit_gateway_id = "tgw-0123456789abcdef0"
  }

  assert {
    condition     = length(aws_vpn_gateway.onprem) == 0 && length(aws_ec2_transit_gateway_vpc_attachment.onprem) == 1
    error_message = "With transit_gateway_id the VPC must attach to it instead of creating a virtual private gateway."
  }
  assert {
    condition = (
      length(aws_route.onprem_via_tgw) == 4 &&
      alltrue([for route in aws_route.onprem_via_tgw : route.transit_gateway_id == "tgw-0123456789abcdef0" && route.destination_cidr_block != "0.0.0.0/0"])
    )
    error_message = "Each private route table must route each on-premises CIDR, and only those, to the transit gateway."
  }
}

# An existing VPC may list several private subnets in one Availability Zone.
# A transit gateway attachment accepts one subnet per zone, as do interface
# endpoints, so the module hands out the first subnet of each zone.
run "private_profile_existing_vpc_uses_one_subnet_per_zone" {
  command   = apply
  state_key = "private_existing_vpc"
  module {
    source = "./modules/networking"
  }
  variables {
    network_profile             = "private"
    onprem_cidrs                = ["192.168.0.0/16"]
    transit_gateway_id          = "tgw-0123456789abcdef0"
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"]
  }

  override_data {
    target = data.aws_vpc.existing
    values = { cidr_block = "10.20.0.0/22", cidr_block_associations = [{ cidr_block = "10.20.0.0/22", state = "associated" }] }
  }
  override_data {
    target = data.aws_subnet.existing_private["subnet-0a0a0a0a0a0a0a0a0"]
    values = { vpc_id = "vpc-0e0e0e0e0e0e0e0e0", availability_zone_id = "euw1-az1" }
  }
  override_data {
    target = data.aws_subnet.existing_private["subnet-0b0b0b0b0b0b0b0b0"]
    values = { vpc_id = "vpc-0e0e0e0e0e0e0e0e0", availability_zone_id = "euw1-az2" }
  }
  override_data {
    target = data.aws_subnet.existing_private["subnet-0c0c0c0c0c0c0c0c0"]
    values = { vpc_id = "vpc-0e0e0e0e0e0e0e0e0", availability_zone_id = "euw1-az1" }
  }

  assert {
    condition     = jsonencode(output.zone_subnet_ids) == jsonencode(["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"])
    error_message = "zone_subnet_ids must hold the first listed subnet of each Availability Zone."
  }
  assert {
    condition     = toset(aws_ec2_transit_gateway_vpc_attachment.onprem[0].subnet_ids) == toset(["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"])
    error_message = "The transit gateway attachment must use one subnet per Availability Zone."
  }
  assert {
    condition     = length(aws_route53_resolver_endpoint.inbound[0].ip_address) == 2
    error_message = "The Resolver inbound endpoint must take one address per Availability Zone."
  }
}

run "private_profile_rejects_default_route_cidr" {
  command = plan
  module {
    source = "./modules/networking"
  }
  variables {
    network_profile = "private"
    onprem_cidrs    = ["0.0.0.0/0"]
  }

  expect_failures = [var.onprem_cidrs]
}

run "interface_endpoints_are_private" {
  command = apply
  module {
    source = "./modules/networking/vpc-endpoints"
  }
  variables {
    name_prefix        = "test-test"
    vpc_id             = "vpc-0123456789abcdef0"
    region             = "eu-west-1"
    route_table_ids    = ["rtb-1", "rtb-2"]
    subnet_ids         = ["subnet-1", "subnet-2"]
    vpc_cidr_blocks    = ["10.0.0.0/16"]
    interface_services = ["sts", "logs"]
  }

  assert {
    condition     = alltrue([for endpoint in aws_vpc_endpoint.interface : endpoint.private_dns_enabled && endpoint.vpc_endpoint_type == "Interface"])
    error_message = "Interface endpoints must use private DNS so SDK defaults resolve to them."
  }
  assert {
    condition     = toset(one(aws_security_group.interface[0].ingress).cidr_blocks) == toset(["10.0.0.0/16"]) && one(aws_security_group.interface[0].ingress).from_port == 443
    error_message = "Interface endpoints must admit HTTPS from the VPC only."
  }
}

# Root plan with every private-profile requirement met.
run "root_private_profile" {
  command = plan

  variables {
    aws_region                       = "eu-west-1"
    network_profile                  = "private"
    private_profile_acknowledge_gaps = true
    onprem_cidrs                     = ["192.168.0.0/16"]
    lambda_vpc_scope                 = "all"
  }

  # Root tests see module outputs and locals, not the resources inside the
  # modules; the module runs above assert the resources themselves.
  assert {
    condition     = !contains(local.workload_egress_cidr_blocks, "0.0.0.0/0") && length(local.workload_egress_prefix_list_ids) == 2
    error_message = "Workload security groups must reach the VPC and the S3 and DynamoDB prefix lists only."
  }
  assert {
    condition     = output.private_network.enabled
    error_message = "The private_network output must describe the profile."
  }
  assert {
    condition = alltrue([
      for service in ["codecommit", "git-codecommit", "bedrock-mantle"] : contains(local.interface_endpoint_services, service)
    ])
    error_message = "The default interface endpoint list must cover CodeCommit (API and Git) and Bedrock Mantle."
  }
  # Nothing in the VPC calls the first three; each endpoint is billed.
  # execute-api comes with the private REST API (its private DNS would make the
  # public WebSocket API unreachable from the VPC), and cognito-idp with the
  # user pool changes (PrivateLink rejects a user pool that has a domain).
  assert {
    condition = alltrue([
      for service in ["sqs", "monitoring", "inspector2", "execute-api", "cognito-idp"] : !contains(local.interface_endpoint_services, service)
    ])
    error_message = "The default interface endpoint list must hold only services called from the VPC."
  }
}

run "root_private_profile_requires_acknowledgement" {
  command = plan

  variables {
    aws_region       = "eu-west-1"
    network_profile  = "private"
    onprem_cidrs     = ["192.168.0.0/16"]
    lambda_vpc_scope = "all"
  }

  expect_failures = [terraform_data.private_profile_preconditions]
}

run "root_private_profile_requires_all_lambdas_in_vpc" {
  command = plan

  variables {
    aws_region                       = "eu-west-1"
    network_profile                  = "private"
    private_profile_acknowledge_gaps = true
    onprem_cidrs                     = ["192.168.0.0/16"]
  }

  expect_failures = [terraform_data.private_profile_preconditions]
}

# Without the gateway endpoints the plan must stop on the precondition message,
# not on an index error where the prefix lists are read.
run "root_private_profile_requires_gateway_endpoints" {
  command = plan

  variables {
    aws_region                       = "eu-west-1"
    network_profile                  = "private"
    private_profile_acknowledge_gaps = true
    onprem_cidrs                     = ["192.168.0.0/16"]
    lambda_vpc_scope                 = "all"
    enable_vpc_gateway_endpoints     = false
  }

  expect_failures = [terraform_data.private_profile_preconditions]
}

run "root_private_profile_requires_bedrock_in_the_same_region" {
  command = plan

  variables {
    aws_region                       = "eu-west-1"
    bedrock_region                   = "us-east-1"
    network_profile                  = "private"
    private_profile_acknowledge_gaps = true
    onprem_cidrs                     = ["192.168.0.0/16"]
    lambda_vpc_scope                 = "all"
  }

  expect_failures = [terraform_data.private_profile_preconditions]
}
