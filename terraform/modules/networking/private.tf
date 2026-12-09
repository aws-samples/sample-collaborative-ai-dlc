# Connectivity of network_profile = "private": on premises in, nothing out.
#
# On-premises clients reach the VPC through one of:
#   - a virtual private gateway (default), associated with a Direct Connect
#     gateway when dx_gateway_id is set. BGP routes from on premises propagate
#     into every private route table.
#   - a transit gateway (transit_gateway_id), when the organization already
#     routes Direct Connect or VPN through one. Static routes for onprem_cidrs
#     point at it.
#
# A Route 53 Resolver inbound endpoint lets on-premises resolvers forward the
# application zone (and, if wanted, the Region's amazonaws.com names of the
# interface endpoints) into the VPC.
#
# Whatever on premises advertises is routed. If it advertises 0.0.0.0/0, the
# VPC egresses through the corporate network: see the connectivity checklist.

resource "aws_vpn_gateway" "onprem" {
  count = local.create_vgw ? 1 : 0

  vpc_id          = aws_vpc.main[0].id
  amazon_side_asn = var.vgw_amazon_side_asn

  tags = {
    Name        = "${var.project_name}-${var.environment}-vgw"
    Environment = var.environment
  }
}

resource "aws_vpn_gateway_route_propagation" "private" {
  count = local.create_vgw ? length(aws_route_table.private) : 0

  vpn_gateway_id = aws_vpn_gateway.onprem[0].id
  route_table_id = aws_route_table.private[count.index].id
}

resource "aws_dx_gateway_association" "onprem" {
  count = local.create_vgw && var.dx_gateway_id != "" ? 1 : 0

  dx_gateway_id         = var.dx_gateway_id
  associated_gateway_id = aws_vpn_gateway.onprem[0].id
  allowed_prefixes      = [var.vpc_cidr]
}

resource "aws_ec2_transit_gateway_vpc_attachment" "onprem" {
  count = local.use_transit_gateway ? 1 : 0

  transit_gateway_id = var.transit_gateway_id
  vpc_id             = local.vpc_id
  subnet_ids         = local.private_subnet_ids

  tags = {
    Name        = "${var.project_name}-${var.environment}-tgw-attachment"
    Environment = var.environment
  }
}

resource "aws_route" "onprem_via_tgw" {
  for_each = local.use_transit_gateway && local.create_vpc ? {
    for pair in setproduct(range(local.private_route_table_count), var.onprem_cidrs) :
    "${pair[0]}-${pair[1]}" => { table = pair[0], cidr = pair[1] }
  } : {}

  route_table_id         = aws_route_table.private[each.value.table].id
  destination_cidr_block = each.value.cidr
  transit_gateway_id     = var.transit_gateway_id

  depends_on = [aws_ec2_transit_gateway_vpc_attachment.onprem]
}

resource "aws_security_group" "resolver_inbound" {
  count = local.private_profile && var.enable_resolver_inbound_endpoint ? 1 : 0

  name_prefix = "${var.project_name}-${var.environment}-resolver-in"
  description = "Route 53 Resolver inbound endpoint; DNS from on premises only"
  vpc_id      = local.vpc_id

  dynamic "ingress" {
    for_each = toset(["tcp", "udp"])
    content {
      description = "DNS (${ingress.value}) from on premises"
      from_port   = 53
      to_port     = 53
      protocol    = ingress.value
      cidr_blocks = var.onprem_cidrs
    }
  }

  egress {
    description = "Answers stay in the VPC"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = local.vpc_cidr_blocks
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-resolver-inbound"
    Environment = var.environment
  }
}

resource "aws_route53_resolver_endpoint" "inbound" {
  count = local.private_profile && var.enable_resolver_inbound_endpoint ? 1 : 0

  name               = "${var.project_name}-${var.environment}-inbound"
  direction          = "INBOUND"
  security_group_ids = [aws_security_group.resolver_inbound[0].id]

  dynamic "ip_address" {
    for_each = local.private_subnet_ids
    content {
      subnet_id = ip_address.value
    }
  }

  tags = {
    Environment = var.environment
  }

  lifecycle {
    precondition {
      condition     = length(var.onprem_cidrs) > 0
      error_message = "network_profile = \"private\" needs onprem_cidrs: the on-premises ranges allowed to query the Resolver inbound endpoint and to reach the application."
    }
  }
}
