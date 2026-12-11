data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  # Set existing_vpc_id to deploy into a VPC managed outside this module. No
  # VPC, subnets, gateways or route tables are created then; only the default
  # security group is, inside the given VPC. An empty string counts as unset,
  # so a blank tfvars line creates a VPC rather than an unfiltered VPC lookup.
  create_vpc = var.existing_vpc_id == null || var.existing_vpc_id == ""

  # network_profile = "private": no internet gateway, no public subnets, no NAT
  # and no default route. The VPC reaches on premises over Direct Connect
  # (virtual private gateway) or a transit gateway, and AWS APIs through VPC
  # endpoints only.
  private_profile = var.network_profile == "private"
  create_public   = local.create_vpc && !local.private_profile
  nat_count       = local.create_public ? (var.environment == "prod" ? 2 : 1) : 0
  # One isolated route table per AZ in the private profile, so each can carry
  # its own propagated or transit gateway routes.
  private_route_table_count = local.create_vpc ? (local.private_profile ? 2 : local.nat_count) : 0
  use_transit_gateway       = local.private_profile && var.transit_gateway_id != ""
  create_vgw                = local.private_profile && local.create_vpc && !local.use_transit_gateway

  # Flow logs are only created for a VPC this module creates. The owner of an
  # existing VPC may already capture its traffic.
  create_flow_logs = var.enable_vpc_flow_logs && local.create_vpc

  vpc_id             = local.create_vpc ? aws_vpc.main[0].id : var.existing_vpc_id
  vpc_cidr_block     = local.create_vpc ? aws_vpc.main[0].cidr_block : data.aws_vpc.existing[0].cidr_block
  private_subnet_ids = local.create_vpc ? aws_subnet.private[*].id : var.existing_private_subnet_ids

  # One private subnet per Availability Zone, for the resources that accept at
  # most one subnet per zone (interface endpoints, transit gateway
  # attachments). existing_private_subnet_ids may list several in one zone;
  # the first one listed for each zone is used.
  zone_subnet_ids = local.create_vpc ? aws_subnet.private[*].id : [
    for zone, ids in {
      for id in var.existing_private_subnet_ids : data.aws_subnet.existing_private[id].availability_zone_id => id...
    } : ids[0]
  ]

  # An existing VPC's subnets may sit in any of its associated CIDRs.
  vpc_cidr_blocks = local.create_vpc ? [local.vpc_cidr_block] : sort(distinct([
    for association in data.aws_vpc.existing[0].cidr_block_associations :
    association.cidr_block if association.state == "associated"
  ]))

  private_route_table_ids = local.create_vpc ? aws_route_table.private[*].id : distinct([
    for id in var.existing_private_subnet_ids : data.aws_route_table.existing_private[id].id
  ])

  # The NAT gateways the given subnets egress through: the targets of their
  # route tables' default routes. Other NAT gateways in the VPC may serve other
  # workloads, so they are not listed. A default route to anything else (for
  # example a Transit Gateway to a central egress VPC) contributes nothing.
  existing_nat_gateway_ids = local.create_vpc ? [] : sort(distinct(flatten([
    for id in var.existing_private_subnet_ids : [
      for route in data.aws_route_table.existing_private[id].routes : route.nat_gateway_id
      if route.cidr_block == "0.0.0.0/0" && route.nat_gateway_id != null && route.nat_gateway_id != ""
    ]
  ])))
  # The static egress addresses of the available NAT gateways: a zonal
  # gateway's primary and secondary Elastic IPs, or a regional gateway's
  # addresses. A private NAT gateway has none.
  existing_available_nat_gateway_ids = [
    for id in local.existing_nat_gateway_ids : id
    if data.aws_nat_gateway.existing[id].state == "available"
  ]
  existing_nat_secondary_allocation_ids = toset(flatten([
    for id in local.existing_available_nat_gateway_ids : coalesce(data.aws_nat_gateway.existing[id].secondary_allocation_ids, [])
  ]))
  nat_gateway_ids = local.create_vpc ? aws_nat_gateway.main[*].id : local.existing_nat_gateway_ids
  nat_public_ips = local.create_vpc ? aws_eip.nat[*].public_ip : sort(distinct([
    for ip in flatten([
      [for id in local.existing_available_nat_gateway_ids : concat(
        [data.aws_nat_gateway.existing[id].public_ip],
        [for address in coalesce(data.aws_nat_gateway.existing[id].regional_nat_gateway_address, []) : address.public_ip],
      )],
      # A NAT gateway names its secondary Elastic IPs only by allocation ID.
      [for allocation_id in local.existing_nat_secondary_allocation_ids : data.aws_eip.existing_nat_secondary[allocation_id].public_ip],
    ]) : ip if ip != null && ip != ""
  ]))
}

# Existing VPC (existing_vpc_id set)
data "aws_vpc" "existing" {
  count = local.create_vpc ? 0 : 1

  id = var.existing_vpc_id
}

# The given private subnets must be in existing_vpc_id, and (checked on the
# default security group) in at least two Availability Zones, so a mistake
# fails the plan instead of the Neptune subnet group or the load balancer
# part-way through the apply.
data "aws_subnet" "existing_private" {
  for_each = local.create_vpc ? toset([]) : toset(var.existing_private_subnet_ids)

  id = each.value

  lifecycle {
    postcondition {
      condition     = self.vpc_id == var.existing_vpc_id
      error_message = "Subnet ${each.value} in existing_private_subnet_ids is in ${self.vpc_id}, not in existing_vpc_id ${var.existing_vpc_id}."
    }
  }
}

# Each private subnet must have an explicit route table association.
data "aws_route_table" "existing_private" {
  for_each = local.create_vpc ? toset([]) : toset(var.existing_private_subnet_ids)

  subnet_id = each.value
}

data "aws_nat_gateway" "existing" {
  for_each = toset(local.existing_nat_gateway_ids)

  id = each.value
}

data "aws_eip" "existing_nat_secondary" {
  for_each = local.existing_nat_secondary_allocation_ids

  id = each.value
}

# CloudFront VPC origins (always used for Yjs) require an internet gateway
# attached to the VPC, though nothing needs to route through it. Checking it
# here fails the plan instead of leaving CloudFront to reject the VPC origin
# at apply time. With no gateway attached at all, the lookup itself fails
# with "no matching EC2 Internet Gateway found".
data "aws_internet_gateway" "existing" {
  count = local.create_vpc || local.private_profile ? 0 : 1

  filter {
    name   = "attachment.vpc-id"
    values = [var.existing_vpc_id]
  }

  lifecycle {
    postcondition {
      condition     = anytrue([for attachment in self.attachments : attachment.vpc_id == var.existing_vpc_id && attachment.state == "available"])
      error_message = "existing_vpc_id ${var.existing_vpc_id} has no internet gateway attached. CloudFront VPC origins, used for the Yjs service, require one attached to the VPC; no routes to it are needed. See https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html#vpc-origin-prerequisites."
    }
  }
}

moved {
  from = aws_vpc.main
  to   = aws_vpc.main[0]
}

moved {
  from = aws_internet_gateway.main
  to   = aws_internet_gateway.main[0]
}

moved {
  from = aws_route_table.public
  to   = aws_route_table.public[0]
}

# VPC
resource "aws_vpc" "main" {
  count = local.create_vpc ? 1 : 0

  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name        = "${var.project_name}-${var.environment}-vpc"
    Environment = var.environment
  }
}

# Internet Gateway
resource "aws_internet_gateway" "main" {
  count = local.create_public ? 1 : 0

  vpc_id = aws_vpc.main[0].id

  tags = {
    Name        = "${var.project_name}-${var.environment}-igw"
    Environment = var.environment
  }
}

# Public Subnets
resource "aws_subnet" "public" {
  count = local.create_public ? 2 : 0

  vpc_id                  = aws_vpc.main[0].id
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  map_public_ip_on_launch = false

  tags = {
    Name        = "${var.project_name}-${var.environment}-public-${count.index + 1}"
    Environment = var.environment
    Type        = "public"
  }
}

# Private Subnets
resource "aws_subnet" "private" {
  count = local.create_vpc ? 2 : 0

  vpc_id            = aws_vpc.main[0].id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index + 10)
  availability_zone = data.aws_availability_zones.available.names[count.index]

  tags = {
    Name        = "${var.project_name}-${var.environment}-private-${count.index + 1}"
    Environment = var.environment
    Type        = "private"
  }
}

# Elastic IP for NAT Gateway
resource "aws_eip" "nat" {
  count = local.nat_count

  domain     = "vpc"
  depends_on = [aws_internet_gateway.main]

  tags = {
    Name        = "${var.project_name}-${var.environment}-nat-eip-${count.index + 1}"
    Environment = var.environment
  }
}

# NAT Gateway
resource "aws_nat_gateway" "main" {
  count = local.nat_count

  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = aws_subnet.public[count.index].id

  tags = {
    Name        = "${var.project_name}-${var.environment}-nat-${count.index + 1}"
    Environment = var.environment
  }

  depends_on = [aws_internet_gateway.main]
}

# Public Route Table
resource "aws_route_table" "public" {
  count = local.create_public ? 1 : 0

  vpc_id = aws_vpc.main[0].id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main[0].id
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-public-rt"
    Environment = var.environment
  }
}

# Private Route Tables
resource "aws_route_table" "private" {
  count = local.private_route_table_count

  vpc_id = aws_vpc.main[0].id

  dynamic "route" {
    for_each = local.private_profile ? [] : [1]
    content {
      cidr_block     = "0.0.0.0/0"
      nat_gateway_id = aws_nat_gateway.main[count.index].id
    }
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-private-rt-${count.index + 1}"
    Environment = var.environment
  }
}

# Public Route Table Associations
resource "aws_route_table_association" "public" {
  count = length(aws_subnet.public)

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public[0].id
}

# Private Route Table Associations
resource "aws_route_table_association" "private" {
  count = length(aws_subnet.private)

  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = var.environment == "prod" || local.private_profile ? aws_route_table.private[count.index].id : aws_route_table.private[0].id
}

# Default Security Group
resource "aws_security_group" "default" {
  name_prefix = "${var.project_name}-${var.environment}-default"
  description = "Default security group for the VPC; locked down by default"
  vpc_id      = local.vpc_id

  egress {
    description = local.private_profile ? "Egress inside the VPC only (interface endpoints, in-VPC services)" : "Allow all egress to the internet (via NAT / VPC endpoints)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = local.private_profile ? local.vpc_cidr_blocks : ["0.0.0.0/0"]
  }

  # S3 and DynamoDB are reached through gateway endpoints: the destination is
  # still the service's public range, which the route table sends to the
  # endpoint, so the private profile also allows their managed prefix lists.
  dynamic "egress" {
    for_each = local.private_profile ? [1] : []
    content {
      description     = "S3 and DynamoDB through their gateway endpoints"
      from_port       = 0
      to_port         = 0
      protocol        = "-1"
      prefix_list_ids = [for list in data.aws_prefix_list.gateway : list.id]
    }
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-default-sg"
    Environment = var.environment
  }

  lifecycle {
    precondition {
      condition     = local.create_vpc == (length(var.existing_private_subnet_ids) == 0)
      error_message = "existing_vpc_id and existing_private_subnet_ids must be set together."
    }

    precondition {
      condition     = local.create_vpc || length(distinct([for subnet in data.aws_subnet.existing_private : subnet.availability_zone_id])) >= 2
      error_message = "existing_private_subnet_ids must cover at least two distinct Availability Zones."
    }

    precondition {
      condition = !local.private_profile || local.create_vpc || alltrue([
        for id in var.existing_private_subnet_ids : !anytrue([
          for route in data.aws_route_table.existing_private[id].routes :
          (route.gateway_id != null && startswith(coalesce(route.gateway_id, "-"), "igw-")) || (route.nat_gateway_id != null && route.nat_gateway_id != "")
        ])
      ])
      error_message = "network_profile = \"private\": a route table of existing_private_subnet_ids routes to an internet or NAT gateway."
    }
  }
}

# CloudFront VPC origins cannot attach to subnets covered by VPC Block Public
# Access. The private subnets route only through NAT, so excluding them opens
# no internet ingress path; the ALB security group still admits CloudFront only.
resource "aws_vpc_block_public_access_exclusion" "private" {
  count = var.vpc_block_public_access_exclusion ? length(local.private_subnet_ids) : 0

  subnet_id                       = local.private_subnet_ids[count.index]
  internet_gateway_exclusion_mode = "allow-bidirectional"

  tags = {
    Name        = "${var.project_name}-${var.environment}-private-${count.index + 1}-bpa-exclusion"
    Environment = var.environment
  }
}

# In bidirectional mode Block Public Access also blocks the NAT gateways, which
# the private subnets need for egress (ECR, Cognito, AgentCore). An egress-only
# exclusion on the subnets holding them keeps inbound internet traffic blocked
# and has no effect in ingress-only mode, where NAT egress is already allowed.
resource "aws_vpc_block_public_access_exclusion" "nat" {
  count = var.vpc_block_public_access_exclusion ? length(aws_nat_gateway.main) : 0

  subnet_id                       = aws_nat_gateway.main[count.index].subnet_id
  internet_gateway_exclusion_mode = "allow-egress"

  tags = {
    Name        = "${var.project_name}-${var.environment}-nat-${count.index + 1}-bpa-exclusion"
    Environment = var.environment
  }
}

# VPC flow logs to CloudWatch Logs, so rejected and accepted connections can be
# investigated after the fact. Retention follows the other log groups.
data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

# AWS-managed prefix lists of the S3 and DynamoDB gateway endpoints, looked up
# by name so the default security group does not depend on the endpoints module.
data "aws_prefix_list" "gateway" {
  for_each = local.private_profile ? toset(["s3", "dynamodb"]) : toset([])

  name = "com.amazonaws.${data.aws_region.current.region}.${each.value}"
}
data "aws_partition" "current" {}

resource "aws_cloudwatch_log_group" "vpc_flow_logs" {
  count = local.create_flow_logs ? 1 : 0

  name              = "/aws/vpc/${var.project_name}-flow-logs-${var.environment}"
  retention_in_days = var.environment == "prod" ? 30 : 7

  tags = {
    Name        = "${var.project_name}-${var.environment}-vpc-flow-logs"
    Environment = var.environment
  }
}

resource "aws_iam_role" "vpc_flow_logs" {
  count = local.create_flow_logs ? 1 : 0

  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-vpc-flow-logs-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "vpc-flow-logs.${data.aws_partition.current.dns_suffix}" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:${data.aws_partition.current.partition}:ec2:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:vpc-flow-log/*" }
      }
    }]
  })

  tags = {
    Name        = "${var.project_name}-${var.environment}-vpc-flow-logs"
    Environment = var.environment
  }
}

resource "aws_iam_role_policy" "vpc_flow_logs" {
  count = local.create_flow_logs ? 1 : 0

  name = "vpc-flow-logs-delivery"
  role = aws_iam_role.vpc_flow_logs[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
        Resource = "${aws_cloudwatch_log_group.vpc_flow_logs[0].arn}:*"
      },
      {
        # DescribeLogGroups is a list action and cannot be scoped to one group.
        Effect   = "Allow"
        Action   = "logs:DescribeLogGroups"
        Resource = "arn:${data.aws_partition.current.partition}:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:log-group:*"
      },
    ]
  })
}

resource "aws_flow_log" "vpc" {
  count = local.create_flow_logs ? 1 : 0

  vpc_id               = aws_vpc.main[0].id
  traffic_type         = "ALL"
  log_destination_type = "cloud-watch-logs"
  log_destination      = aws_cloudwatch_log_group.vpc_flow_logs[0].arn
  iam_role_arn         = aws_iam_role.vpc_flow_logs[0].arn

  # Deliver only once the role can write to the log group.
  depends_on = [aws_iam_role_policy.vpc_flow_logs]

  tags = {
    Name        = "${var.project_name}-${var.environment}-vpc-flow-logs"
    Environment = var.environment
  }
}
