# Deploying into an existing VPC: the networking module creates no network of
# its own, and AgentCore uses the given private subnets in its supported AZs
# instead of carving dedicated ones.
# Lambda zips come from modules/lambda-package, which builds them at plan time;
# lambda-packaging.tftest.hcl runs the real builds.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "us-east-1" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"], zone_ids = ["use1-az1", "use1-az2", "use1-az3"] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_vpc" {
    defaults = { cidr_block = "10.20.0.0/22" }
  }
  mock_data "aws_route_table" {
    defaults = { id = "rtb-0f0f0f0f0f0f0f0f0", routes = [{ cidr_block = "0.0.0.0/0", nat_gateway_id = "nat-01010101010101010", transit_gateway_id = "" }] }
  }
  mock_data "aws_nat_gateway" {
    defaults = { public_ip = "203.0.113.10", state = "available" }
  }
  mock_data "aws_subnet" {
    defaults = { vpc_id = "vpc-0e0e0e0e0e0e0e0e0", availability_zone_id = "use1-az1" }
  }
  mock_data "aws_internet_gateway" {
    defaults = { internet_gateway_id = "igw-0d0d0d0d0d0d0d0d0", attachments = [{ vpc_id = "vpc-0e0e0e0e0e0e0e0e0", state = "available" }] }
  }
  mock_resource "aws_ecr_repository" {
    override_during = plan
    defaults        = { arn = "arn:aws:ecr:us-east-1:123456789012:repository/test" }
  }
  mock_resource "aws_dynamodb_table" {
    override_during = plan
    defaults        = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-v2-executions" }
  }
  mock_resource "aws_ssm_parameter" {
    override_during = plan
    defaults        = { arn = "arn:aws:ssm:us-east-1:123456789012:parameter/test/test/models" }
  }
}

mock_provider "awscc" {}

# The networking runs' existing private subnets: subnet-0b... is in a second
# Availability Zone, the others in the mock default use1-az1.
override_data {
  target = data.aws_subnet.existing_private["subnet-0b0b0b0b0b0b0b0b0"]
  values = { vpc_id = "vpc-0e0e0e0e0e0e0e0e0", availability_zone_id = "use1-az2" }
}

override_module {
  target  = module.agentcore_docker_build
  outputs = { image_uri = "123456789012.dkr.ecr.us-east-1.amazonaws.com/test:tag" }
}

override_module {
  target  = module.engine_data_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:test-engine-data-test", lambda_function_name = "test-engine-data-test" }
}

override_module {
  target  = module.mcp_tools_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:test-mcp-tools-test", lambda_function_name = "test-mcp-tools-test" }
}

override_module {
  target  = module.mcp_interceptor_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:test-mcp-interceptor-test", lambda_function_name = "test-mcp-interceptor-test" }
}

variables {
  project_name = "test"
  environment  = "test"
}

run "networking_creates_vpc_by_default" {
  command = plan

  module {
    source = "./modules/networking"
  }

  assert {
    condition     = length(aws_vpc.main) == 1 && length(aws_subnet.private) == 2 && length(aws_subnet.public) == 2
    error_message = "Without existing_vpc_id the module must create its VPC and subnets."
  }

  assert {
    condition     = length(aws_internet_gateway.main) == 1 && length(aws_nat_gateway.main) == 1 && length(aws_route_table.private) == 1
    error_message = "Without existing_vpc_id the module must create its gateways and route tables."
  }

  assert {
    condition     = length(data.aws_vpc.existing) == 0 && length(data.aws_subnet.existing_private) == 0 && length(data.aws_route_table.existing_private) == 0 && length(data.aws_nat_gateway.existing) == 0 && length(data.aws_internet_gateway.existing) == 0
    error_message = "Without existing_vpc_id the module must not look up an existing VPC or its internet gateway."
  }

  assert {
    condition     = length(output.vpc_cidr_blocks) == 1 && output.vpc_cidr_blocks[0] == "10.0.0.0/16"
    error_message = "A created VPC has only its primary CIDR."
  }
}

run "networking_treats_empty_existing_vpc_id_as_unset" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id = ""
  }

  assert {
    condition     = length(aws_vpc.main) == 1 && length(data.aws_vpc.existing) == 0 && length(data.aws_internet_gateway.existing) == 0
    error_message = "An empty existing_vpc_id must create a VPC, not look one up without an id."
  }
}

run "networking_uses_existing_vpc" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"]
  }

  assert {
    condition = alltrue([
      length(aws_vpc.main) == 0,
      length(aws_subnet.public) == 0,
      length(aws_subnet.private) == 0,
      length(aws_internet_gateway.main) == 0,
      length(aws_eip.nat) == 0,
      length(aws_nat_gateway.main) == 0,
      length(aws_route_table.public) == 0,
      length(aws_route_table.private) == 0,
      length(aws_route_table_association.public) == 0,
      length(aws_route_table_association.private) == 0,
    ])
    error_message = "With existing_vpc_id the module must create no network resources."
  }

  assert {
    condition     = aws_security_group.default.vpc_id == "vpc-0e0e0e0e0e0e0e0e0"
    error_message = "The default security group must be created in the existing VPC."
  }

  assert {
    condition     = output.vpc_id == "vpc-0e0e0e0e0e0e0e0e0" && output.vpc_cidr_block == "10.20.0.0/22"
    error_message = "The VPC outputs must describe the existing VPC."
  }

  assert {
    condition     = output.private_subnet_ids == tolist(["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"]) && output.vpc_origin_subnet_ids == tolist(["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"])
    error_message = "The subnet outputs must be the given private subnets."
  }

  assert {
    condition     = output.private_route_table_ids == tolist(["rtb-0f0f0f0f0f0f0f0f0"])
    error_message = "Private route tables must be those of the given subnets, without duplicates."
  }

  assert {
    condition     = output.nat_gateway_ids == tolist(["nat-01010101010101010"])
    error_message = "NAT gateway IDs must be those on the given subnets' default routes."
  }

  assert {
    condition     = output.nat_public_ips == tolist(["203.0.113.10"])
    error_message = "NAT public IPs must be those of the NAT gateways on the given subnets' default routes."
  }

  assert {
    condition     = length(output.public_subnet_ids) == 0 && output.internet_gateway_id == null
    error_message = "No public subnets or internet gateway are managed for an existing VPC."
  }

  assert {
    condition     = one(data.aws_internet_gateway.existing[0].filter).name == "attachment.vpc-id" && one(data.aws_internet_gateway.existing[0].filter).values == toset(["vpc-0e0e0e0e0e0e0e0e0"])
    error_message = "The internet gateway lookup must be filtered on attachment to the existing VPC."
  }
}

# CloudFront VPC origins need an internet gateway attached to the VPC. With no
# gateway at all the provider lookup fails; a gateway whose attachment is not
# available fails the postcondition.
run "networking_existing_vpc_requires_internet_gateway" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_internet_gateway.existing[0]
    values = { attachments = [{ vpc_id = "vpc-0e0e0e0e0e0e0e0e0", state = "detaching" }] }
  }

  expect_failures = [data.aws_internet_gateway.existing]
}

# The VPC has two NAT gateways: nat-0101... on the given subnets' default route,
# and nat-0202..., which serves other workloads and appears on these route
# tables only for a more specific route. Only the first is the platform's
# egress.
run "networking_existing_vpc_nat_egress_follows_subnet_routes" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_route_table.existing_private["subnet-0a0a0a0a0a0a0a0a0"]
    values = {
      id = "rtb-0a0a0a0a0a0a0a0a0"
      routes = [
        { cidr_block = "0.0.0.0/0", nat_gateway_id = "nat-01010101010101010", transit_gateway_id = "" },
        { cidr_block = "198.51.100.0/24", nat_gateway_id = "nat-02020202020202020", transit_gateway_id = "" },
      ]
    }
  }

  override_data {
    target = data.aws_route_table.existing_private["subnet-0b0b0b0b0b0b0b0b0"]
    values = {
      id     = "rtb-0b0b0b0b0b0b0b0b0"
      routes = [{ cidr_block = "0.0.0.0/0", nat_gateway_id = "nat-01010101010101010", transit_gateway_id = "" }]
    }
  }

  assert {
    condition     = output.nat_gateway_ids == tolist(["nat-01010101010101010"])
    error_message = "Only the NAT gateway on the given subnets' default route is the platform's, listed once."
  }

  assert {
    condition     = keys(data.aws_nat_gateway.existing) == ["nat-01010101010101010"]
    error_message = "NAT gateways not on the given subnets' default route must not be looked up."
  }

  assert {
    condition     = output.nat_public_ips == tolist(["203.0.113.10"])
    error_message = "NAT public IPs must be those of the NAT gateway on the given subnets' default route."
  }
}

# Centralised egress: the default route goes to a Transit Gateway, so there is
# no NAT gateway in this VPC whose address could be allowlisted.
run "networking_existing_vpc_nat_egress_through_transit_gateway" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_route_table.existing_private["subnet-0a0a0a0a0a0a0a0a0"]
    values = { routes = [{ cidr_block = "0.0.0.0/0", nat_gateway_id = "", transit_gateway_id = "tgw-0c0c0c0c0c0c0c0c0" }] }
  }

  override_data {
    target = data.aws_route_table.existing_private["subnet-0b0b0b0b0b0b0b0b0"]
    values = { routes = [{ cidr_block = "0.0.0.0/0", nat_gateway_id = "", transit_gateway_id = "tgw-0c0c0c0c0c0c0c0c0" }] }
  }

  assert {
    condition     = length(output.nat_gateway_ids) == 0 && length(output.nat_public_ips) == 0
    error_message = "With a Transit Gateway default route there are no NAT gateways or addresses to list."
  }
}

# A private NAT gateway has no public IP, so it gives no allowlist address.
run "networking_existing_vpc_private_nat_gateway_has_no_address" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_nat_gateway.existing["nat-01010101010101010"]
    values = { connectivity_type = "private", public_ip = "", state = "available" }
  }

  assert {
    condition     = output.nat_gateway_ids == tolist(["nat-01010101010101010"]) && length(output.nat_public_ips) == 0
    error_message = "A NAT gateway without a public IP must not add an entry to nat_public_ips."
  }
}

# A public NAT gateway uses its secondary Elastic IPs as source addresses too.
run "networking_existing_vpc_nat_secondary_addresses" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_nat_gateway.existing["nat-01010101010101010"]
    values = { public_ip = "203.0.113.10", state = "available", secondary_allocation_ids = ["eipalloc-0a0a0a0a0a0a0a0a0"] }
  }

  override_data {
    target = data.aws_eip.existing_nat_secondary["eipalloc-0a0a0a0a0a0a0a0a0"]
    values = { public_ip = "203.0.113.20" }
  }

  assert {
    condition     = output.nat_public_ips == tolist(["203.0.113.10", "203.0.113.20"])
    error_message = "nat_public_ips must list a NAT gateway's secondary Elastic IPs as well as its primary one."
  }
}

# A regional NAT gateway keeps its addresses in regional_nat_gateway_address.
run "networking_existing_vpc_regional_nat_gateway_addresses" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_nat_gateway.existing["nat-01010101010101010"]
    values = {
      availability_mode = "regional"
      public_ip         = ""
      state             = "available"
      regional_nat_gateway_address = [
        { allocation_id = "eipalloc-0b0b0b0b0b0b0b0b0", public_ip = "203.0.113.31", status = "succeeded" },
        { allocation_id = "eipalloc-0c0c0c0c0c0c0c0c0", public_ip = "203.0.113.30", status = "succeeded" },
      ]
    }
  }

  assert {
    condition     = output.nat_public_ips == tolist(["203.0.113.30", "203.0.113.31"])
    error_message = "nat_public_ips must list a regional NAT gateway's addresses."
  }
}

run "networking_existing_vpc_secondary_cidrs" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
  }

  override_data {
    target = data.aws_vpc.existing[0]
    values = {
      cidr_block = "10.20.0.0/22"
      cidr_block_associations = [
        { association_id = "vpc-cidr-assoc-01", cidr_block = "10.20.0.0/22", state = "associated" },
        { association_id = "vpc-cidr-assoc-02", cidr_block = "100.64.0.0/16", state = "associated" },
        { association_id = "vpc-cidr-assoc-03", cidr_block = "10.30.0.0/24", state = "disassociated" },
      ]
    }
  }

  assert {
    condition     = output.vpc_cidr_block == "10.20.0.0/22"
    error_message = "vpc_cidr_block must stay the primary CIDR."
  }

  assert {
    condition     = output.vpc_cidr_blocks == tolist(["10.20.0.0/22", "100.64.0.0/16"])
    error_message = "vpc_cidr_blocks must hold every associated CIDR and no disassociated one."
  }
}

run "neptune_admits_vpc_cidr_by_default" {
  command = plan

  module {
    source = "./modules/data/neptune"
  }

  variables {
    name_prefix        = "test-test"
    vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr           = "10.0.0.0/16"
    private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0"]
  }

  assert {
    condition     = one([for rule in aws_security_group.neptune.ingress : rule.cidr_blocks if rule.from_port == 8182]) == tolist(["10.0.0.0/16"])
    error_message = "Without vpc_cidr_blocks, Neptune must admit vpc_cidr only."
  }

  assert {
    condition     = one(aws_security_group.neptune.egress).cidr_blocks == tolist(["10.0.0.0/16"])
    error_message = "Without vpc_cidr_blocks, Neptune egress must be limited to vpc_cidr."
  }
}

run "neptune_admits_secondary_vpc_cidrs" {
  command = plan

  module {
    source = "./modules/data/neptune"
  }

  variables {
    name_prefix        = "test-test"
    vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr           = "10.20.0.0/22"
    vpc_cidr_blocks    = ["10.20.0.0/22", "100.64.0.0/16"]
    private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0"]
  }

  assert {
    condition     = one([for rule in aws_security_group.neptune.ingress : rule.cidr_blocks if rule.from_port == 8182]) == tolist(["10.20.0.0/22", "100.64.0.0/16"])
    error_message = "Neptune must admit every VPC CIDR, including secondary ones."
  }

  assert {
    condition     = one(aws_security_group.neptune.egress).cidr_blocks == tolist(["10.20.0.0/22", "100.64.0.0/16"])
    error_message = "Neptune egress must use the same VPC CIDRs as its ingress."
  }
}

run "networking_existing_vpc_block_public_access_exclusions" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id                   = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids       = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"]
    vpc_block_public_access_exclusion = true
  }

  assert {
    condition     = length(aws_vpc_block_public_access_exclusion.private) == 3 && length(aws_vpc_block_public_access_exclusion.nat) == 0
    error_message = "Exclusions cover the given private subnets only; NAT subnets of an existing VPC are its owner's."
  }
}

# Flow logs are created only for a VPC the module creates; the owner of an
# existing VPC may already capture its traffic.
run "networking_existing_vpc_creates_no_flow_logs" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
    enable_vpc_flow_logs        = true
  }

  assert {
    condition = alltrue([
      length(aws_flow_log.vpc) == 0,
      length(aws_cloudwatch_log_group.vpc_flow_logs) == 0,
      length(aws_iam_role.vpc_flow_logs) == 0,
      length(aws_iam_role_policy.vpc_flow_logs) == 0,
    ])
    error_message = "enable_vpc_flow_logs must not create a flow log, log group or role for an existing VPC."
  }
}

run "networking_existing_vpc_rejects_subnet_in_another_vpc" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"]
  }

  override_data {
    target = data.aws_subnet.existing_private["subnet-0c0c0c0c0c0c0c0c0"]
    values = { vpc_id = "vpc-0909090909090909a", availability_zone_id = "use1-az3" }
  }

  expect_failures = [data.aws_subnet.existing_private]
}

run "networking_existing_vpc_requires_two_availability_zones" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id             = "vpc-0e0e0e0e0e0e0e0e0"
    existing_private_subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0c0c0c0c0c0c0c0c0"]
  }

  expect_failures = [aws_security_group.default]
}

run "networking_existing_vpc_requires_subnets" {
  command = plan

  module {
    source = "./modules/networking"
  }

  variables {
    existing_vpc_id = "vpc-0e0e0e0e0e0e0e0e0"
  }

  expect_failures = [aws_security_group.default]
}

run "agentcore_uses_supported_existing_subnets" {
  command = plan

  module {
    source = "./modules/compute/agentcore"
  }

  variables {
    aws_sdk_ua_app_id           = "Collaborative_AI-DLC-test"
    powertools_service_name     = "test"
    powertools_log_level        = "INFO"
    aws_region                  = "us-east-1"
    neptune_endpoint            = "neptune.example"
    neptune_cluster_resource_id = "cluster-TEST"
    artifacts_bucket_name       = "test-artifacts"
    artifacts_bucket_arn        = "arn:aws:s3:::test-artifacts"
    blocks_table_name           = "test-blocks"
    blocks_table_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/test-blocks"
    connections_table_name      = "test-connections"
    connections_table_arn       = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
    websocket_endpoint          = "https://ws.example"
    websocket_execution_arn     = "arn:aws:execute-api:us-east-1:123456789012:ws1/test"
    aidlc_repo_ref              = "main"
    bedrock_model               = "test-model"
    bedrock_region              = "us-east-1"
    kms_key_arn                 = "arn:aws:kms:us-east-1:123456789012:key/test"
    network_mode                = "VPC"
    vpc_id                      = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr                    = "10.20.0.0/22"
    private_route_table_ids     = ["rtb-0f0f0f0f0f0f0f0f0"]
    # use1-az3 is not an AgentCore-supported AZ in us-east-1.
    subnet_ids = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0d0d0d0d0d0d0d0d0", "subnet-0b0b0b0b0b0b0b0b0", "subnet-0c0c0c0c0c0c0c0c0"]
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0a0a0a0a0a0a0a0a0"]
    values = { availability_zone_id = "use1-az1" }
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0d0d0d0d0d0d0d0d0"]
    values = { availability_zone_id = "use1-az3" }
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0b0b0b0b0b0b0b0b0"]
    values = { availability_zone_id = "use1-az2" }
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0c0c0c0c0c0c0c0c0"]
    values = { availability_zone_id = "use1-az1" }
  }

  assert {
    condition     = length(aws_subnet.agentcore) == 0 && length(aws_route_table_association.agentcore) == 0
    error_message = "With subnet_ids the module must not carve its own subnets."
  }

  assert {
    condition     = output.runtime_subnet_ids == tolist(["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"])
    error_message = "The runtime must use up to two of the given subnets in supported AZs."
  }
}

run "agentcore_rejects_only_unsupported_subnets" {
  command = plan

  module {
    source = "./modules/compute/agentcore"
  }

  variables {
    aws_sdk_ua_app_id           = "Collaborative_AI-DLC-test"
    powertools_service_name     = "test"
    powertools_log_level        = "INFO"
    aws_region                  = "us-east-1"
    neptune_endpoint            = "neptune.example"
    neptune_cluster_resource_id = "cluster-TEST"
    artifacts_bucket_name       = "test-artifacts"
    artifacts_bucket_arn        = "arn:aws:s3:::test-artifacts"
    blocks_table_name           = "test-blocks"
    blocks_table_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/test-blocks"
    connections_table_name      = "test-connections"
    connections_table_arn       = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
    websocket_endpoint          = "https://ws.example"
    websocket_execution_arn     = "arn:aws:execute-api:us-east-1:123456789012:ws1/test"
    aidlc_repo_ref              = "main"
    bedrock_model               = "test-model"
    bedrock_region              = "us-east-1"
    kms_key_arn                 = "arn:aws:kms:us-east-1:123456789012:key/test"
    network_mode                = "VPC"
    vpc_id                      = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr                    = "10.20.0.0/22"
    private_route_table_ids     = ["rtb-0f0f0f0f0f0f0f0f0"]
    subnet_ids                  = ["subnet-0d0d0d0d0d0d0d0d0"]
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0d0d0d0d0d0d0d0d0"]
    values = { availability_zone_id = "use1-az3" }
  }

  expect_failures = [aws_security_group.agentcore]
}

run "agentcore_ignores_subnets_without_vpc_mode" {
  command = plan

  module {
    source = "./modules/compute/agentcore"
  }

  variables {
    aws_sdk_ua_app_id           = "Collaborative_AI-DLC-test"
    powertools_service_name     = "test"
    powertools_log_level        = "INFO"
    aws_region                  = "us-east-1"
    neptune_endpoint            = "neptune.example"
    neptune_cluster_resource_id = "cluster-TEST"
    artifacts_bucket_name       = "test-artifacts"
    artifacts_bucket_arn        = "arn:aws:s3:::test-artifacts"
    blocks_table_name           = "test-blocks"
    blocks_table_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/test-blocks"
    connections_table_name      = "test-connections"
    connections_table_arn       = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
    websocket_endpoint          = "https://ws.example"
    websocket_execution_arn     = "arn:aws:execute-api:us-east-1:123456789012:ws1/test"
    aidlc_repo_ref              = "main"
    bedrock_model               = "test-model"
    bedrock_region              = "us-east-1"
    kms_key_arn                 = "arn:aws:kms:us-east-1:123456789012:key/test"
    network_mode                = "PUBLIC"
    subnet_ids                  = ["subnet-0a0a0a0a0a0a0a0a0"]
  }

  assert {
    condition     = length(data.aws_subnet.provided) == 0 && length(aws_subnet.agentcore) == 0
    error_message = "Outside VPC mode, subnet_ids must not be looked up or used."
  }
}

run "agentcore_mcp_lambdas_reach_secondary_vpc_cidrs" {
  command = plan

  module {
    source = "./modules/compute/agentcore"
  }

  variables {
    aws_sdk_ua_app_id           = "Collaborative_AI-DLC-test"
    powertools_service_name     = "test"
    powertools_log_level        = "INFO"
    aws_region                  = "us-east-1"
    neptune_endpoint            = "neptune.example"
    neptune_cluster_resource_id = "cluster-TEST"
    artifacts_bucket_name       = "test-artifacts"
    artifacts_bucket_arn        = "arn:aws:s3:::test-artifacts"
    blocks_table_name           = "test-blocks"
    blocks_table_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/test-blocks"
    connections_table_name      = "test-connections"
    connections_table_arn       = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
    websocket_endpoint          = "https://ws.example"
    websocket_execution_arn     = "arn:aws:execute-api:us-east-1:123456789012:ws1/test"
    aidlc_repo_ref              = "main"
    bedrock_model               = "test-model"
    bedrock_region              = "us-east-1"
    kms_key_arn                 = "arn:aws:kms:us-east-1:123456789012:key/test"
    network_mode                = "VPC"
    vpc_id                      = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr                    = "10.20.0.0/22"
    vpc_cidr_blocks             = ["10.20.0.0/22", "100.64.0.0/16"]
    private_route_table_ids     = ["rtb-0f0f0f0f0f0f0f0f0"]
    subnet_ids                  = ["subnet-0a0a0a0a0a0a0a0a0"]
    enable_mcp_gateway          = true
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0a0a0a0a0a0a0a0a0"]
    values = { availability_zone_id = "use1-az1" }
  }

  assert {
    condition     = one([for rule in aws_security_group.mcp_tools[0].egress : rule.cidr_blocks if rule.from_port == 8182]) == tolist(["10.20.0.0/22", "100.64.0.0/16"])
    error_message = "The MCP tools Lambda must reach Neptune in every VPC CIDR."
  }

  assert {
    condition     = one([for rule in aws_security_group.mcp_interceptor[0].egress : rule.cidr_blocks if rule.from_port == 8182]) == tolist(["10.20.0.0/22", "100.64.0.0/16"])
    error_message = "The MCP interceptor Lambda must reach Neptune in every VPC CIDR."
  }
}

run "agentcore_mounts_workspace_storage_in_existing_subnets" {
  command = plan

  module {
    source = "./modules/compute/agentcore"
  }

  variables {
    aws_sdk_ua_app_id               = "Collaborative_AI-DLC-test"
    powertools_service_name         = "test"
    powertools_log_level            = "INFO"
    aws_region                      = "us-east-1"
    neptune_endpoint                = "neptune.example"
    neptune_cluster_resource_id     = "cluster-TEST"
    artifacts_bucket_name           = "test-artifacts"
    artifacts_bucket_arn            = "arn:aws:s3:::test-artifacts"
    blocks_table_name               = "test-blocks"
    blocks_table_arn                = "arn:aws:dynamodb:us-east-1:123456789012:table/test-blocks"
    connections_table_name          = "test-connections"
    connections_table_arn           = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
    websocket_endpoint              = "https://ws.example"
    websocket_execution_arn         = "arn:aws:execute-api:us-east-1:123456789012:ws1/test"
    aidlc_repo_ref                  = "main"
    bedrock_model                   = "test-model"
    bedrock_region                  = "us-east-1"
    kms_key_arn                     = "arn:aws:kms:us-east-1:123456789012:key/test"
    network_mode                    = "VPC"
    vpc_id                          = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr                        = "10.20.0.0/22"
    private_route_table_ids         = ["rtb-0f0f0f0f0f0f0f0f0"]
    subnet_ids                      = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"]
    enable_native_workspace_storage = true
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0a0a0a0a0a0a0a0a0"]
    values = { availability_zone_id = "use1-az1" }
  }

  override_data {
    target = data.aws_subnet.provided["subnet-0b0b0b0b0b0b0b0b0"]
    values = { availability_zone_id = "use1-az2" }
  }

  assert {
    condition     = sort([for target in aws_efs_mount_target.native_workspace : target.subnet_id]) == tolist(["subnet-0a0a0a0a0a0a0a0a0", "subnet-0b0b0b0b0b0b0b0b0"])
    error_message = "Every given runtime subnet's zone needs a workspace mount target, or the runtime cannot mount its workspace."
  }
}

run "agentcore_mounts_workspace_storage_once_per_zone" {
  command = plan

  module {
    source = "./modules/compute/agentcore"
  }

  variables {
    aws_sdk_ua_app_id               = "Collaborative_AI-DLC-test"
    powertools_service_name         = "test"
    powertools_log_level            = "INFO"
    aws_region                      = "us-east-1"
    neptune_endpoint                = "neptune.example"
    neptune_cluster_resource_id     = "cluster-TEST"
    artifacts_bucket_name           = "test-artifacts"
    artifacts_bucket_arn            = "arn:aws:s3:::test-artifacts"
    blocks_table_name               = "test-blocks"
    blocks_table_arn                = "arn:aws:dynamodb:us-east-1:123456789012:table/test-blocks"
    connections_table_name          = "test-connections"
    connections_table_arn           = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
    websocket_endpoint              = "https://ws.example"
    websocket_execution_arn         = "arn:aws:execute-api:us-east-1:123456789012:ws1/test"
    aidlc_repo_ref                  = "main"
    bedrock_model                   = "test-model"
    bedrock_region                  = "us-east-1"
    kms_key_arn                     = "arn:aws:kms:us-east-1:123456789012:key/test"
    network_mode                    = "VPC"
    vpc_id                          = "vpc-0e0e0e0e0e0e0e0e0"
    vpc_cidr                        = "10.20.0.0/22"
    private_route_table_ids         = ["rtb-0f0f0f0f0f0f0f0f0"]
    subnet_ids                      = ["subnet-0a0a0a0a0a0a0a0a0", "subnet-0c0c0c0c0c0c0c0c0"]
    enable_native_workspace_storage = true
  }

  # Both runtime subnets are in use1-az1 (the mock default); EFS allows one
  # mount target per zone.
  assert {
    condition     = [for target in aws_efs_mount_target.native_workspace : target.subnet_id] == ["subnet-0a0a0a0a0a0a0a0a0"]
    error_message = "Runtime subnets that share a zone need one workspace mount target between them."
  }
}
