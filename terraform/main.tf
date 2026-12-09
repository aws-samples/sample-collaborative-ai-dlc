terraform {
  # terraform_data (used for plan-time configuration guards) requires 1.4.
  required_version = ">= 1.4"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
    awscc = {
      source  = "hashicorp/awscc"
      version = "~> 1.0, >= 1.103.0"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.13"
    }
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.0"
    }
  }
  backend "s3" {}
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = merge(var.extra_tags, {
      Environment = var.environment
      Project     = var.project_name
    })
  }
}

# CloudFront viewer certificates must live in us-east-1 regardless of where the
# rest of the stack is deployed. Used only by module.domain.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = merge(var.extra_tags, {
      Environment = var.environment
      Project     = var.project_name
    })
  }
}

# Route53 records for route53_zone_id and auth_route53_zone_id. Assumes
# dns_role_arn when the hosted zones live in another account; otherwise it is
# the deployment account's own credentials.
provider "aws" {
  alias  = "dns"
  region = var.aws_region

  dynamic "assume_role" {
    for_each = var.dns_role_arn == "" ? [] : [var.dns_role_arn]
    content {
      role_arn     = assume_role.value
      session_name = "${var.project_name}-${var.environment}-dns"
    }
  }

  default_tags {
    tags = {
      Environment = var.environment
      Project     = var.project_name
    }
  }
}

# Cloud Control provider (used only for the Bedrock AgentCore Runtime). Pin it to
# the deployment region so the AgentCore application region matches the ECR image
# region — otherwise awscc falls back to the profile/AWS_REGION default and a
# cross-region ECR URI is rejected.
provider "awscc" {
  region = var.aws_region
}

data "aws_partition" "current" {}

locals {
  partition               = data.aws_partition.current.partition
  dns_suffix              = data.aws_partition.current.dns_suffix
  powertools_service_name = "collaborative-aidlc"

  # Runtime environments set POWERTOOLS_SDK_UA_APP_ID_DISABLED=true so Powertools
  # preserves this application ID within the AWS SDK's 50-character limit.
  aws_sdk_ua_app_id = "Collaborative_AI-DLC-${jsondecode(file("${path.module}/../package.json")).version}"

  # Bedrock inference may live outside the deployment region (regional API keys
  # or model access). The runtime CLIs and the model picker share this value.
  bedrock_region = coalesce(var.bedrock_region, var.aws_region)

  custom_domain_enabled = var.app_domain != ""

  # network_profile = "private": no internet path in or out. Checked in
  # private-network.tf.
  private_profile = var.network_profile == "private"

  # AWS services the platform calls from inside the VPC. With no NAT gateway,
  # each needs an interface endpoint; S3 and DynamoDB use gateway endpoints.
  # Only services that code running in the VPC calls are listed: each
  # interface endpoint is billed per hour and per Availability Zone. Set
  # interface_endpoint_services to drop a service a Region does not offer.
  # cognito-idp comes with the user pool changes: PrivateLink rejects requests
  # for a user pool that has a domain.
  default_interface_endpoint_services = [
    "bedrock",                   # model and inference-profile discovery
    "bedrock-runtime",           # Claude Code / OpenCode with IAM inference
    "bedrock-mantle",            # Codex model catalog
    "bedrock-agentcore",         # runtime invocation, Identity
    "bedrock-agentcore-control", # managed environment runtimes
    "bedrock-agentcore.gateway", # MCP Gateway (enable_mcp_gateway)
    "codebuild",                 # starting managed environment image builds
    "codecommit",                # CodeCommit API (lambda/codecommit, Git provider)
    "git-codecommit",            # git clone and push from the agent runtime
    "ecr.api",                   # image pulls
    "ecr.dkr",
    "elasticfilesystem", # native workspace storage
    "events",            # EventBridge PutEvents
    "kms",               # grant signing, CMK encryption
    "lambda",            # Lambda-to-Lambda and runtime invocations
    "logs",
    "secretsmanager",
    "ssm",
    "sts",
  ]
  interface_endpoint_services = local.private_profile ? coalesce(var.interface_endpoint_services, local.default_interface_endpoint_services) : []

  # Security group egress of the workloads: anywhere in the public profile;
  # in the private one, the VPC and the S3 and DynamoDB gateway endpoint prefix
  # lists. one() keeps a plan with the gateway endpoints turned off on the
  # precondition message in private-network.tf instead of an index error.
  workload_egress_cidr_blocks     = local.private_profile ? module.networking.vpc_cidr_blocks : ["0.0.0.0/0"]
  workload_egress_prefix_list_ids = local.private_profile ? flatten(module.vpc_endpoints[*].gateway_prefix_list_ids) : []

  # Canonical hostname and URL for the deployment. Every consumer — OAuth
  # redirect URIs, CORS allowlists, the application_url output and the frontend
  # build — derives from these two values rather than recomputing the host.
  app_domain = local.custom_domain_enabled ? var.app_domain : module.frontend.cloudfront_domain_name
  app_url    = "https://${local.app_domain}"

  # All hostnames CloudFront answers on. Empty without a custom domain, which
  # keeps the distribution on its default certificate.
  app_aliases = local.custom_domain_enabled ? distinct(concat([var.app_domain], var.app_domain_aliases)) : []

  # The CloudFront domain stays in the allowlist alongside any custom domain.
  # It costs nothing, makes enabling a custom domain a zero-downtime change for
  # already-loaded bundles, and leaves operators a working entry point when
  # custom DNS is misconfigured. The canonical origin is first because
  # lambda/shared/response.js falls back to the first entry for unknown origins.
  # The Vite dev origin is listed only while cors_allow_localhost is true.
  cors_origin_list = distinct(concat(
    ["https://${local.app_domain}"],
    [for a in local.app_aliases : "https://${a}"],
    ["https://${module.frontend.cloudfront_domain_name}"],
    var.cors_allow_localhost ? ["http://localhost:5173"] : [],
  ))
  cors_allowed_origins = join(",", local.cors_origin_list)

  auth_certificate_arn = var.auth_certificate_arn != "" ? var.auth_certificate_arn : var.acm_certificate_arn

  sso_enabled = var.auth_mode != "local"

  # Infrastructure mappings and connection metadata. Business roles combine this
  # read-only baseline with UI additions stored independently in DynamoDB.
  sso_role_config = {
    providers = {
      for name, provider in var.sso_providers : name => {
        roleMappings        = provider.role_mappings
        requiredClaimValues = provider.required_claim_values
        roleClaim           = provider.role_claim
        displayName         = provider.display_name
      }
    }
  }
}

resource "terraform_data" "sso_preconditions" {
  input = var.sso_providers

  lifecycle {
    precondition {
      condition     = local.sso_enabled == (length(var.sso_providers) > 0)
      error_message = "local auth_mode requires no SSO providers; hybrid and sso-only require at least one."
    }

    precondition {
      condition = var.auth_mode != "sso-only" || anytrue([
        for provider in values(var.sso_providers) :
        length(lookup(provider.role_mappings, "platform-admin", [])) > 0
      ])
      error_message = "sso-only auth_mode requires at least one platform-admin role mapping."
    }

    precondition {
      condition = alltrue([
        for provider in values(var.sso_providers) :
        lower(provider.type) != "oidc" || (
          provider.issuer_url != "" &&
          provider.client_id != "" &&
          provider.client_secret_arn != "" &&
          contains(provider.scopes, "openid")
        )
      ])
      error_message = "OIDC providers require issuer_url, client_id, client_secret_arn, and the openid scope."
    }

    precondition {
      condition = alltrue([
        for provider in values(var.sso_providers) :
        lower(provider.type) != "saml" ||
        ((provider.metadata_url != "") != (provider.metadata_xml != ""))
      ])
      error_message = "SAML providers require exactly one of metadata_url or metadata_xml."
    }

    precondition {
      condition = alltrue([
        for provider in values(var.sso_providers) :
        (length(provider.role_mappings) == 0 && length(provider.required_claim_values) == 0) ||
        provider.role_claim != ""
      ])
      error_message = "Providers with role mappings or access gates require role_claim."
    }

    precondition {
      condition = alltrue(flatten([
        for provider in values(var.sso_providers) : [
          for role in keys(provider.role_mappings) :
          contains(concat(
            jsondecode(file("${path.module}/../config/platform-roles.json")),
            [for entry in jsondecode(file("${path.module}/../lambda/shared/business-role-catalog.json")) : entry.id]
          ), role)
        ]
      ]))
      error_message = "SSO role mappings may only target roles implemented by this release."
    }

    precondition {
      condition = alltrue(flatten([
        for provider in values(var.sso_providers) : [
          for claims in values(provider.role_mappings) : [
            for value in claims : (trimspace(value) != "")
          ]
        ]
      ]))
      error_message = "SSO role mapping values must not be empty or whitespace-only."
    }
  }
}

# Fails the plan on custom domain configurations that would otherwise surface as
# an opaque error minutes into a CloudFront apply. scripts/install.sh performs
# the same checks (plus certificate coverage and alias collisions) up front;
# these are the backstop for direct terraform runs.
resource "terraform_data" "domain_preconditions" {
  input = var.app_domain

  lifecycle {
    precondition {
      condition     = var.app_domain != "" || length(var.app_domain_aliases) == 0
      error_message = "app_domain_aliases is set but app_domain is empty. Set app_domain to the canonical hostname; aliases are additional names for the same deployment."
    }

    precondition {
      condition     = var.app_domain == "" || var.acm_certificate_arn != "" || var.route53_zone_id != ""
      error_message = "app_domain is set but neither acm_certificate_arn nor route53_zone_id was provided. Supply an existing us-east-1 certificate ARN, or a Route53 hosted zone ID so Terraform can request and validate one."
    }

    precondition {
      condition     = var.app_domain != "" || (var.acm_certificate_arn == "" && var.route53_zone_id == "")
      error_message = "acm_certificate_arn or route53_zone_id is set but app_domain is empty. Set app_domain to enable the custom domain, or clear both to serve on the CloudFront domain."
    }

    precondition {
      condition     = var.auth_domain == "" || local.auth_certificate_arn != ""
      error_message = "auth_domain is set but neither auth_certificate_arn nor acm_certificate_arn was provided. Supply an issued us-east-1 certificate covering auth_domain."
    }

    precondition {
      condition     = var.auth_domain == "" || !contains(local.app_aliases, var.auth_domain)
      error_message = "auth_domain must differ from app_domain and app_domain_aliases; the managed-login domain uses its own CloudFront distribution."
    }

    precondition {
      condition     = var.auth_domain != "" || var.auth_certificate_arn == ""
      error_message = "auth_certificate_arn is set but auth_domain is empty. Set auth_domain to enable the custom managed-login domain, or clear auth_certificate_arn."
    }

    precondition {
      condition     = !var.auth_domain_active || var.auth_domain != ""
      error_message = "auth_domain_active requires auth_domain. Provision its DNS and register its IdP callbacks before activating it."
    }
  }
}

resource "terraform_data" "resiliency_preconditions" {
  input = {
    environment         = var.environment
    skip_final_snapshot = var.skip_final_snapshot
  }

  lifecycle {
    precondition {
      condition     = var.environment != "prod" || !var.skip_final_snapshot
      error_message = "skip_final_snapshot must remain false in production."
    }
  }
}

# The strict custom MCP profile only holds when every path that could hand a
# custom MCP secret or a direct MCP connection to the runtime is grant-checked:
# custom tools through the Gateway, MCP secrets through engine-data's broker,
# and no legacy runtime request shapes left at the broker.
resource "terraform_data" "runtime_mcp_credentials_preconditions" {
  count = var.runtime_mcp_credentials == "gateway_only" ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.enable_mcp_gateway
      error_message = "runtime_mcp_credentials = \"gateway_only\" requires enable_mcp_gateway: customer MCP servers are then served only as Gateway targets."
    }
    precondition {
      condition     = var.enable_engine_data
      error_message = "runtime_mcp_credentials = \"gateway_only\" requires enable_engine_data: the credential broker is what refuses MCP secrets to the runtime."
    }
    precondition {
      condition     = var.enforce_runtime_grants
      error_message = "runtime_mcp_credentials = \"gateway_only\" requires enforce_runtime_grants: legacy runtime requests must no longer be served."
    }
  }
}

resource "terraform_data" "runtime_grant_preconditions" {
  count = var.enforce_runtime_grants ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.enable_engine_data
      error_message = "enforce_runtime_grants requires enable_engine_data: there is no Gateway grant to enforce without it."
    }
  }
}

# Certificate first, then the distribution that references it, then the alias
# records that point at the distribution. Splitting the certificate and the
# records into different graph positions is what avoids a dependency cycle.
module "domain" {
  source = "./modules/domain"

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
    aws.dns       = aws.dns
  }

  project_name    = var.project_name
  environment     = var.environment
  enabled         = local.custom_domain_enabled
  domain_name     = var.app_domain
  aliases         = var.app_domain_aliases
  certificate_arn = var.acm_certificate_arn
  route53_zone_id = var.route53_zone_id
}

# Account-level API Gateway CloudWatch logging role.
# This is a singleton per AWS account/region — both the REST API and WebSocket
# API stages need it configured before they can enable access logging.
resource "aws_iam_role" "api_gateway_cloudwatch" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-apigw-cw-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "apigateway.${local.dns_suffix}" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "api_gateway_cloudwatch" {
  role       = aws_iam_role.api_gateway_cloudwatch.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs"
}

resource "aws_api_gateway_account" "main" {
  cloudwatch_role_arn = aws_iam_role.api_gateway_cloudwatch.arn
}

# Networking
module "networking" {
  source = "./modules/networking"

  project_name                      = var.project_name
  environment                       = var.environment
  vpc_block_public_access_exclusion = var.vpc_block_public_access_exclusion
  enable_vpc_flow_logs              = var.enable_vpc_flow_logs
  iam_role_path                     = var.iam_role_path
  iam_permissions_boundary_arn      = var.iam_permissions_boundary_arn
  existing_vpc_id                   = var.existing_vpc_id
  existing_private_subnet_ids       = var.existing_private_subnet_ids

  network_profile                  = var.network_profile
  onprem_cidrs                     = var.onprem_cidrs
  vgw_amazon_side_asn              = var.vgw_amazon_side_asn
  dx_gateway_id                    = var.dx_gateway_id
  transit_gateway_id               = var.transit_gateway_id
  enable_resolver_inbound_endpoint = var.enable_resolver_inbound_endpoint
}

# Optional AWS WAF web ACLs
module "waf" {
  source = "./modules/security/waf"

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  enabled                  = var.enable_waf
  project_name             = var.project_name
  environment              = var.environment
  cloudfront_origin_secret = module.frontend.cloudfront_origin_secret
}

# Auth (Cognito)
module "auth" {
  source = "./modules/auth"

  deletion_protection = var.deletion_protection

  iam_role_path                = var.iam_role_path
  iam_permissions_boundary_arn = var.iam_permissions_boundary_arn

  aws_sdk_ua_app_id       = local.aws_sdk_ua_app_id
  project_name            = var.project_name
  environment             = var.environment
  powertools_service_name = local.powertools_service_name
  powertools_log_level    = var.powertools_log_level
  app_url                 = local.app_url
  auth_mode               = var.auth_mode
  sso_providers           = var.sso_providers
  lambda_vpc_scope        = var.lambda_vpc_scope
  vpc_subnet_ids          = module.networking.private_subnet_ids
  vpc_security_group_ids  = [module.networking.default_security_group_id]
  waf_enabled             = var.enable_waf
  web_acl_arn             = module.waf.regional_web_acl_arn

  access_token_validity_minutes = var.auth_access_token_validity_minutes
  id_token_validity_minutes     = var.auth_id_token_validity_minutes
  refresh_token_validity_hours  = var.auth_refresh_token_validity_hours

  access_table_name = module.dynamodb.access_table_name
  access_table_arn  = module.dynamodb.access_table_arn
  kms_key_arn       = var.kms_key_arn

  custom_domain                 = var.auth_domain
  custom_domain_active          = var.auth_domain_active
  custom_domain_certificate_arn = var.auth_domain == "" ? "" : terraform_data.auth_parent_dns[var.auth_domain].output
}

# Frontend (S3 + CloudFront)
module "frontend" {
  source                         = "./modules/frontend"
  project_name                   = var.project_name
  environment                    = var.environment
  yjs_enabled                    = true
  yjs_alb_dns_name               = module.yjs_server.alb_dns_name
  yjs_alb_arn                    = module.yjs_server.alb_arn
  access_logs_bucket_domain_name = module.s3.access_logs_bucket_domain_name
  access_logs_bucket_name        = module.s3.access_logs_bucket_name
  api_gateway_domain_name        = module.api.api_gateway_domain_name
  api_gateway_stage_path         = "/${var.environment}"
  websocket_domain_name          = regex("wss://([^/]+)", module.realtime.websocket_api_endpoint)[0]
  aliases                        = local.app_aliases
  acm_certificate_arn            = module.domain.certificate_arn
  web_acl_arn                    = module.waf.cloudfront_web_acl_arn
}

# Route53 alias records for the custom domain. Only created when route53_zone_id
# is set (in this account, or in another one through dns_role_arn); otherwise
# the dns_target and dns_target_hosted_zone_id outputs carry everything an
# external DNS provider needs.
#
# Both record types are required because the distribution has is_ipv6_enabled.
resource "aws_route53_record" "app" {
  provider = aws.dns
  for_each = var.route53_zone_id == "" ? {} : {
    for pair in setproduct(local.app_aliases, ["A", "AAAA"]) :
    "${pair[0]}-${pair[1]}" => { name = pair[0], type = pair[1] }
  }

  zone_id = var.route53_zone_id
  name    = each.value.name
  type    = each.value.type

  alias {
    name                   = module.frontend.cloudfront_domain_name
    zone_id                = module.frontend.cloudfront_hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "auth" {
  provider = aws.dns
  for_each = var.auth_route53_zone_id == "" || var.auth_domain == "" ? toset([]) : toset(["A", "AAAA"])

  zone_id = var.auth_route53_zone_id
  name    = var.auth_domain
  type    = each.value

  alias {
    name                   = module.auth.custom_domain_dns_target
    zone_id                = module.auth.custom_domain_dns_target_hosted_zone_id
    evaluate_target_health = false
  }
}

# Only the custom Cognito domain waits for the application DNS records. Making
# the whole auth module depend on the frontend would create a dependency cycle
# through the user pool and API. Gate the certificate input instead, and wait
# for public A-record resolution after Route53 has accepted the parent record.
resource "terraform_data" "auth_parent_dns" {
  for_each = var.auth_domain == "" ? {} : { (var.auth_domain) = local.auth_certificate_arn }

  input            = each.value
  triggers_replace = [each.key, each.value]

  provisioner "local-exec" {
    command     = "node scripts/wait-for-auth-parent-dns.mjs"
    working_dir = "${path.module}/.."
    environment = {
      AUTH_DOMAIN = each.key
    }
  }

  depends_on = [aws_route53_record.app]
}

# VPC Endpoints
module "vpc_endpoints" {
  source = "./modules/networking/vpc-endpoints"
  count  = var.enable_vpc_gateway_endpoints ? 1 : 0

  name_prefix     = "${var.project_name}-${var.environment}"
  vpc_id          = module.networking.vpc_id
  region          = var.aws_region
  route_table_ids = module.networking.private_route_table_ids

  interface_services = local.interface_endpoint_services
  subnet_ids         = module.networking.private_subnet_ids
  vpc_cidr_blocks    = module.networking.vpc_cidr_blocks

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

moved {
  from = module.vpc_endpoints
  to   = module.vpc_endpoints[0]
}

# S3 Data Storage
module "s3" {
  source = "./modules/data/s3"

  project_name = var.project_name
  environment  = var.environment

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

# DynamoDB Tables
module "dynamodb" {
  source = "./modules/data/dynamodb"

  project_name        = var.project_name
  environment         = var.environment
  kms_key_arn         = var.kms_key_arn
  deletion_protection = var.deletion_protection

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

# Neptune Graph Database
module "neptune" {
  source = "./modules/data/neptune"

  name_prefix             = "${var.project_name}-${var.environment}"
  vpc_id                  = module.networking.vpc_id
  vpc_cidr                = module.networking.vpc_cidr_block
  vpc_cidr_blocks         = module.networking.vpc_cidr_blocks
  private_subnet_ids      = module.networking.private_subnet_ids
  instance_class          = var.neptune_instance_class
  apply_immediately       = var.neptune_apply_immediately
  kms_key_arn             = var.kms_key_arn
  deletion_protection     = var.deletion_protection
  backup_retention_period = var.backup_retention_period
  skip_final_snapshot     = var.skip_final_snapshot

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

# Lambda CRUD Functions
module "lambda" {
  source                 = "./modules/api/lambda"
  egress_cidr_blocks     = local.workload_egress_cidr_blocks
  egress_prefix_list_ids = local.workload_egress_prefix_list_ids
  sso_token_lambda_arn   = module.auth.sso_token_lambda_arn
  access_table_name      = module.dynamodb.access_table_name
  access_table_arn       = module.dynamodb.access_table_arn
  audit_table_name       = module.dynamodb.audit_table_name
  audit_table_arn        = module.dynamodb.audit_table_arn

  notification_events_enabled = var.notification_events_enabled
  notification_event_bus_name = var.notification_event_bus_name
  notification_event_source   = var.notification_event_source

  iam_role_path                = var.iam_role_path
  iam_permissions_boundary_arn = var.iam_permissions_boundary_arn

  aws_sdk_ua_app_id           = local.aws_sdk_ua_app_id
  project_name                = var.project_name
  environment                 = var.environment
  powertools_service_name     = local.powertools_service_name
  powertools_log_level        = var.powertools_log_level
  powertools_log_event        = var.powertools_log_event
  lambda_vpc_scope            = var.lambda_vpc_scope
  aidlc_repo_ref              = var.aidlc_repo_ref
  aidlc_release_pinning       = var.aidlc_release_pinning
  pr_title_tracker_key        = var.pr_title_tracker_key
  application_url             = local.app_url
  vpc_id                      = module.networking.vpc_id
  private_subnet_ids          = module.networking.private_subnet_ids
  neptune_endpoint            = module.neptune.cluster_endpoint
  neptune_cluster_resource_id = module.neptune.cluster_resource_id

  # Custom AI-DLC fork releases kept in GitLab (seed-blocks importRelease).
  aidlc_custom_source_gitlab_url              = var.aidlc_custom_source_gitlab_url
  aidlc_custom_source_gitlab_token_secret_arn = var.aidlc_custom_source_gitlab_token_secret_arn

  dynamodb_table_arns = [
    module.dynamodb.sessions_table_arn,
    module.dynamodb.notifications_table_arn,
    module.dynamodb.agent_questions_table_arn,
    module.dynamodb.yjs_documents_table_arn,
    module.dynamodb.agent_outputs_table_arn
  ]
  kms_key_arn                              = var.kms_key_arn
  artifacts_bucket_name                    = module.s3.artifacts_bucket_name
  artifacts_bucket_arn                     = module.s3.artifacts_bucket_arn
  blocks_table_name                        = module.dynamodb.blocks_table_name
  blocks_table_arn                         = module.dynamodb.blocks_table_arn
  v2_executions_table_name                 = module.agentcore.v2_executions_table_name
  v2_executions_table_arn                  = module.agentcore.v2_executions_table_arn
  yjs_documents_table_name                 = module.dynamodb.yjs_documents_table_name
  yjs_documents_table_arn                  = module.dynamodb.yjs_documents_table_arn
  agentcore_runtime_arn                    = module.agentcore.runtime_arn
  enable_mcp_gateway                       = var.enable_mcp_gateway
  enable_engine_data                       = var.enable_engine_data
  enforce_runtime_grants                   = var.enforce_runtime_grants
  runtime_mcp_credentials                  = var.runtime_mcp_credentials
  gateway_grant_key_arn                    = module.agentcore.gateway_grant_key_arn
  gateway_grant_retirement_table_name      = module.agentcore.gateway_grant_retirement_table_name
  gateway_grant_retirement_table_arn       = module.agentcore.gateway_grant_retirement_table_arn
  environment_registry_table_name          = module.dynamodb.environment_registry_table_name
  environment_registry_table_arn           = module.dynamodb.environment_registry_table_arn
  core_image_digest                        = module.agentcore.image_digest
  core_runtime_version                     = module.agentcore.runtime_version
  runtime_compatibility_version            = module.agentcore.runtime_compatibility_version
  github_oauth_secret_name                 = module.git.github_oauth_secret_name
  github_oauth_secret_arn                  = module.git.github_oauth_secret_arn
  github_app_private_key_secret_name       = module.git.github_app_private_key_secret_name
  github_app_private_key_secret_arn        = module.git.github_app_private_key_secret_arn
  github_app_config_param_name             = module.git.github_app_config_param_name
  github_app_config_param_arn              = module.git.github_app_config_param_arn
  codecommit_connection_param_name         = module.git.codecommit_connection_param_name
  codecommit_connection_param_arn          = module.git.codecommit_connection_param_arn
  codecommit_external_id                   = module.git.codecommit_external_id
  gitlab_instance_secrets                  = var.gitlab_instance_secrets
  github_instance_secrets                  = var.github_instance_secrets
  github_instance_app_secrets              = var.github_instance_app_secrets
  gitlab_oauth_secret_name                 = module.git.gitlab_oauth_secret_name
  gitlab_oauth_secret_arn                  = module.git.gitlab_oauth_secret_arn
  bitbucket_oauth_secret_name              = module.git.bitbucket_oauth_secret_name
  azure_devops_oauth_secret_name           = module.git.azure_devops_oauth_secret_name
  bitbucket_oauth_secret_arn               = module.git.bitbucket_oauth_secret_arn
  azure_devops_oauth_secret_arn            = module.git.azure_devops_oauth_secret_arn
  git_connections_table_name               = module.git.git_connections_table_name
  git_connections_table_arn                = module.git.git_connections_table_arn
  git_provider_connections_table_name      = module.git.git_provider_connections_table_name
  git_provider_connections_table_arn       = module.git.git_provider_connections_table_arn
  source_control_bindings_table_name       = module.git.source_control_bindings_table_name
  source_control_bindings_table_arn        = module.git.source_control_bindings_table_arn
  tracker_connections_table_name           = module.git.tracker_connections_table_name
  tracker_connections_table_arn            = module.git.tracker_connections_table_arn
  github_redirect_uri                      = "${local.app_url}/github/callback"
  gitlab_redirect_uri                      = "${local.app_url}/gitlab/callback"
  bitbucket_redirect_uri                   = "${local.app_url}/bitbucket/callback"
  azure_devops_redirect_uri                = "${local.app_url}/azure-devops/callback"
  jira_oauth_secret_name                   = module.git.jira_oauth_secret_name
  jira_oauth_secret_arn                    = module.git.jira_oauth_secret_arn
  jira_redirect_uri                        = "${local.app_url}/trackers/callback/jira-cloud"
  cognito_user_pool_id                     = module.auth.user_pool_id
  cognito_user_pool_arn                    = module.auth.user_pool_arn
  sso_role_config                          = jsonencode(local.sso_role_config)
  cors_allowed_origins                     = local.cors_allowed_origins
  realtime_doc_secret_param_arn            = module.realtime.realtime_doc_secret_param_arn
  realtime_doc_secret_param_name           = module.realtime.realtime_doc_secret_param_name
  agent_credential_grant_secret_param_arn  = aws_ssm_parameter.agent_credential_grant_secret.arn
  agent_credential_grant_secret_param_name = aws_ssm_parameter.agent_credential_grant_secret.name
  bedrock_gateway_url                      = var.bedrock_gateway_url

  # Discussions feature
  discussion_locks_table_name      = module.dynamodb.discussion_locks_table_name
  discussion_locks_table_arn       = module.dynamodb.discussion_locks_table_arn
  discussion_read_state_table_name = module.dynamodb.discussion_read_state_table_name
  discussion_read_state_table_arn  = module.dynamodb.discussion_read_state_table_arn
  connections_table_name           = module.dynamodb.connections_table_name
  connections_table_arn            = module.dynamodb.connections_table_arn
  websocket_api_endpoint_https     = replace(module.realtime.websocket_api_endpoint, "wss://", "https://")
  websocket_execution_arn          = module.realtime.websocket_execution_arn
}

# API Gateway
module "api" {
  source            = "./modules/api"
  access_table_name = module.lambda.membership_access_table_name

  aws_sdk_ua_app_id                        = local.aws_sdk_ua_app_id
  credential_broker_role_arn               = module.lambda.credential_broker_role_arn
  project_name                             = var.project_name
  environment                              = var.environment
  powertools_service_name                  = local.powertools_service_name
  powertools_log_level                     = var.powertools_log_level
  powertools_log_event                     = var.powertools_log_event
  cognito_user_pool_arn                    = module.auth.user_pool_arn
  waf_enabled                              = var.enable_waf
  access_log_identity                      = var.api_access_log_identity
  web_acl_arn                              = module.waf.regional_web_acl_arn
  projects_lambda_invoke_arn               = module.lambda.projects_lambda_invoke_arn
  projects_lambda_name                     = module.lambda.projects_lambda_name
  users_lambda_invoke_arn                  = module.lambda.users_lambda_invoke_arn
  users_lambda_name                        = module.lambda.users_lambda_name
  sprints_lambda_invoke_arn                = module.lambda.sprints_lambda_invoke_arn
  sprints_lambda_name                      = module.lambda.sprints_lambda_name
  requirements_lambda_invoke_arn           = module.lambda.requirements_lambda_invoke_arn
  requirements_lambda_name                 = module.lambda.requirements_lambda_name
  user_stories_lambda_invoke_arn           = module.lambda.user_stories_lambda_invoke_arn
  user_stories_lambda_name                 = module.lambda.user_stories_lambda_name
  tasks_lambda_invoke_arn                  = module.lambda.tasks_lambda_invoke_arn
  tasks_lambda_name                        = module.lambda.tasks_lambda_name
  general_info_lambda_invoke_arn           = module.lambda.general_info_lambda_invoke_arn
  general_info_lambda_name                 = module.lambda.general_info_lambda_name
  code_files_lambda_invoke_arn             = module.lambda.code_files_lambda_invoke_arn
  code_files_lambda_name                   = module.lambda.code_files_lambda_name
  reviews_lambda_invoke_arn                = module.lambda.reviews_lambda_invoke_arn
  reviews_lambda_name                      = module.lambda.reviews_lambda_name
  questions_lambda_invoke_arn              = module.lambda.questions_lambda_invoke_arn
  questions_lambda_name                    = module.lambda.questions_lambda_name
  sprint_graph_lambda_invoke_arn           = module.lambda.sprint_graph_lambda_invoke_arn
  sprint_graph_lambda_name                 = module.lambda.sprint_graph_lambda_name
  timeline_events_lambda_invoke_arn        = module.lambda.timeline_events_lambda_invoke_arn
  timeline_events_lambda_name              = module.lambda.timeline_events_lambda_name
  discussions_lambda_invoke_arn            = module.lambda.discussions_lambda_invoke_arn
  discussions_lambda_name                  = module.lambda.discussions_lambda_name
  building_blocks_lambda_invoke_arn        = module.lambda.building_blocks_lambda_invoke_arn
  building_blocks_lambda_name              = module.lambda.building_blocks_lambda_name
  workflows_lambda_invoke_arn              = module.lambda.workflows_lambda_invoke_arn
  workflows_lambda_name                    = module.lambda.workflows_lambda_name
  intents_lambda_invoke_arn                = module.lambda.intents_lambda_invoke_arn
  intents_lambda_name                      = module.lambda.intents_lambda_name
  environments_lambda_invoke_arn           = module.managed_environments.control_lambda_invoke_arn
  environments_lambda_name                 = module.managed_environments.control_lambda_name
  tools_lambda_invoke_arn                  = module.managed_environments.tool_control_lambda_invoke_arn
  tools_lambda_name                        = module.managed_environments.tool_control_lambda_name
  github_lambda_invoke_arn                 = module.lambda.github_lambda_invoke_arn
  github_lambda_name                       = module.lambda.github_lambda_name
  gitlab_lambda_invoke_arn                 = module.lambda.gitlab_lambda_invoke_arn
  gitlab_lambda_name                       = module.lambda.gitlab_lambda_name
  bitbucket_lambda_invoke_arn              = module.lambda.bitbucket_lambda_invoke_arn
  azure_devops_lambda_invoke_arn           = module.lambda.azure_devops_lambda_invoke_arn
  bitbucket_lambda_name                    = module.lambda.bitbucket_lambda_name
  azure_devops_lambda_name                 = module.lambda.azure_devops_lambda_name
  codecommit_lambda_invoke_arn             = module.lambda.codecommit_lambda_invoke_arn
  codecommit_lambda_name                   = module.lambda.codecommit_lambda_name
  source_control_lambda_invoke_arn         = module.lambda.source_control_lambda_invoke_arn
  source_control_lambda_name               = module.lambda.source_control_lambda_name
  trackers_lambda_invoke_arn               = module.lambda.trackers_lambda_invoke_arn
  trackers_lambda_name                     = module.lambda.trackers_lambda_name
  cognito_users_lambda_invoke_arn          = module.lambda.cognito_users_lambda_invoke_arn
  cognito_users_lambda_name                = module.lambda.cognito_users_lambda_name
  agent_questions_table_name               = module.dynamodb.agent_questions_table_name
  agent_outputs_table_name                 = module.dynamodb.agent_outputs_table_name
  agents_lambda_role_arn                   = module.lambda.agents_orchestrator_role_arn
  agentcore_runtime_arn                    = module.agentcore.runtime_arn
  bedrock_region                           = local.bedrock_region
  bedrock_gateway_url                      = var.bedrock_gateway_url
  agent_credential_grant_secret_param_name = aws_ssm_parameter.agent_credential_grant_secret.name
  v2_executions_table_name                 = module.agentcore.v2_executions_table_name
  environment_registry_table_name          = module.dynamodb.environment_registry_table_name
  runtime_compatibility_version            = module.agentcore.runtime_compatibility_version
  core_runtime_version                     = module.agentcore.runtime_version
  enable_engine_data                       = var.enable_engine_data
  runtime_mcp_credentials                  = var.runtime_mcp_credentials
  private_subnet_ids                       = module.networking.private_subnet_ids
  lambda_security_group_ids                = [module.lambda.lambda_security_group_id]
  neptune_endpoint                         = module.neptune.cluster_endpoint
  cors_allowed_origins                     = local.cors_allowed_origins
  # Pass a non-deprecated attribute (the account's CloudWatch role ARN, not the
  # deprecated `.id`). The value itself is unused — the api module interpolates it
  # into the stage description to create an implicit dependency so the stage waits
  # for this account-level CloudWatch config (see modules/api/main.tf).
  api_gateway_account_id = aws_api_gateway_account.main.cloudwatch_role_arn
}

# Real-time (WebSocket)
module "realtime" {
  source = "./modules/realtime"

  iam_role_path                = var.iam_role_path
  iam_permissions_boundary_arn = var.iam_permissions_boundary_arn

  aws_sdk_ua_app_id       = local.aws_sdk_ua_app_id
  project_name            = var.project_name
  environment             = var.environment
  powertools_service_name = local.powertools_service_name
  powertools_log_level    = var.powertools_log_level
  cognito_user_pool_id    = module.auth.user_pool_id
  cognito_client_id       = module.auth.user_pool_client_id
  connections_table_name  = module.dynamodb.connections_table_name
  connections_table_arn   = module.dynamodb.connections_table_arn
  kms_key_arn             = var.kms_key_arn
  lambda_vpc_scope        = var.lambda_vpc_scope
  vpc_subnet_ids          = module.networking.private_subnet_ids
  vpc_security_group_ids  = [module.networking.default_security_group_id]

  # The WebSocket stage enables access logging, which requires the account-level
  # CloudWatch role to be configured first.
  depends_on = [aws_api_gateway_account.main]
}

# Yjs Server (ECS)
module "yjs_server" {
  source = "./modules/realtime/yjs-server"

  egress_cidr_blocks     = local.workload_egress_cidr_blocks
  egress_prefix_list_ids = local.workload_egress_prefix_list_ids

  stage_permissions_function_arn = module.lambda.intents_lambda_arn
  space_permissions_function_arn = module.lambda.projects_lambda_arn
  access_table_name              = module.dynamodb.access_table_name
  access_table_arn               = module.dynamodb.access_table_arn

  iam_role_path                = var.iam_role_path
  iam_permissions_boundary_arn = var.iam_permissions_boundary_arn

  aws_sdk_ua_app_id             = local.aws_sdk_ua_app_id
  project_name                  = var.project_name
  environment                   = var.environment
  powertools_service_name       = local.powertools_service_name
  powertools_log_level          = var.powertools_log_level
  aws_region                    = var.aws_region
  docker_build_args             = var.docker_build_args
  os_packages_epoch             = var.os_packages_epoch
  image_tag                     = var.yjs_image_tag
  vpc_id                        = module.networking.vpc_id
  private_subnet_ids            = module.networking.vpc_origin_subnet_ids
  cognito_user_pool_id          = module.auth.user_pool_id
  cognito_client_id             = module.auth.user_pool_client_id
  realtime_doc_secret_param_arn = module.realtime.realtime_doc_secret_param_arn
  scaling                       = var.yjs_scaling
  documents_table_name          = module.dynamodb.yjs_documents_table_name
  documents_table_arn           = module.dynamodb.yjs_documents_table_arn
  snapshots_bucket_name         = module.s3.artifacts_bucket_name
  snapshots_bucket_arn          = module.s3.artifacts_bucket_arn
  kms_key_arn                   = var.kms_key_arn
  # Serialize the yjs image build after the agentcore image build — concurrent
  # builds from the two docker provider instances deadlock at context
  # transfer. Value-neutral: only creates a dependency edge (see variable).
  build_after = module.agentcore.image_uri
}

# Bedrock AgentCore Runtime — v2 stage execution image + state table.
# Invoked by the v2-orchestrator (per-stage) and the agents lambda (capabilities
# probe). Also owns the agent-settings SSM parameters (Admin UI managed).
# See docs/v2-building-blocks.md (runtime) and docs/v2-agent.md.
module "agentcore" {
  source = "./modules/compute/agentcore"

  egress_cidr_blocks     = local.workload_egress_cidr_blocks
  egress_prefix_list_ids = local.workload_egress_prefix_list_ids

  iam_role_path                = var.iam_role_path
  iam_permissions_boundary_arn = var.iam_permissions_boundary_arn

  aws_sdk_ua_app_id                          = local.aws_sdk_ua_app_id
  project_name                               = var.project_name
  environment                                = var.environment
  powertools_service_name                    = local.powertools_service_name
  powertools_log_level                       = var.powertools_log_level
  aws_region                                 = var.aws_region
  docker_build_args                          = var.docker_build_args
  os_packages_epoch                          = var.os_packages_epoch
  image_tag                                  = var.agentcore_image_tag
  build_amd64_image                          = var.enable_instances_compute
  neptune_endpoint                           = module.neptune.cluster_endpoint
  neptune_cluster_resource_id                = module.neptune.cluster_resource_id
  artifacts_bucket_name                      = module.s3.artifacts_bucket_name
  artifacts_bucket_arn                       = module.s3.artifacts_bucket_arn
  blocks_table_name                          = module.dynamodb.blocks_table_name
  blocks_table_arn                           = module.dynamodb.blocks_table_arn
  connections_table_name                     = module.dynamodb.connections_table_name
  connections_table_arn                      = module.dynamodb.connections_table_arn
  websocket_endpoint                         = replace(module.realtime.websocket_api_endpoint, "wss://", "https://")
  websocket_execution_arn                    = module.realtime.websocket_execution_arn
  aidlc_repo_ref                             = var.aidlc_repo_ref
  lane_sync_policy                           = var.lane_sync_policy
  bedrock_model                              = var.bedrock_model
  bedrock_region                             = local.bedrock_region
  bedrock_gateway_url                        = var.bedrock_gateway_url
  bedrock_gateway_disable_content_type_guard = var.bedrock_gateway_disable_content_type_guard
  bedrock_model_aliases                      = var.bedrock_model_aliases
  # The kiro-cli build shipped in the agentcore image only accepts the "auto"
  # model selector; a concrete model id (e.g. "claude-opus-4.6") is rejected at
  # spawn with `error: Model '...' does not exist. Available models: auto`,
  # failing every stage with cli_nonzero_exit. Let kiro resolve the model.
  kiro_model          = "auto"
  codex_model         = var.codex_model
  disabled_clis       = var.disabled_clis
  kms_key_arn         = var.kms_key_arn
  deletion_protection = var.deletion_protection
  enable_mcp_gateway  = var.enable_mcp_gateway
  enable_engine_data  = var.enable_engine_data
  # With enable_engine_data, also strips the runtime role's direct data access.
  enforce_runtime_grants = var.enforce_runtime_grants

  enable_native_workspace_storage = var.enable_native_workspace_storage

  mcp_gateway_custom_targets = var.mcp_gateway_custom_targets
  runtime_mcp_credentials    = var.runtime_mcp_credentials

  # VPC networking so the runtime's ENIs reach Neptune (private). Subnets are
  # carved in this VPC in AgentCore-supported AZs, or taken from an existing
  # VPC's private subnets; egress via the private NAT route.
  vpc_id                  = module.networking.vpc_id
  vpc_cidr                = module.networking.vpc_cidr_block
  vpc_cidr_blocks         = module.networking.vpc_cidr_blocks
  private_route_table_ids = module.networking.private_route_table_ids
  subnet_ids              = var.existing_private_subnet_ids

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

module "managed_environments" {
  source = "./modules/compute/managed-environments"

  iam_role_path                = var.iam_role_path
  iam_permissions_boundary_arn = var.iam_permissions_boundary_arn

  aws_sdk_ua_app_id             = local.aws_sdk_ua_app_id
  project_name                  = var.project_name
  environment                   = var.environment
  powertools_service_name       = local.powertools_service_name
  powertools_log_level          = var.powertools_log_level
  powertools_log_event          = var.powertools_log_event
  registry_table_name           = module.dynamodb.environment_registry_table_name
  registry_table_arn            = module.dynamodb.environment_registry_table_arn
  process_table_name            = module.agentcore.v2_executions_table_name
  process_table_arn             = module.agentcore.v2_executions_table_arn
  kms_key_arn                   = var.kms_key_arn
  core_image_uri                = module.agentcore.ecr_repository_url
  core_image_digest             = module.agentcore.image_digest
  core_image_size_bytes         = module.agentcore.image_size_bytes
  core_runtime_arn              = module.agentcore.runtime_arn
  core_runtime_version          = module.agentcore.runtime_version
  runtime_compatibility_version = module.agentcore.runtime_compatibility_version
  runtime_role_arn              = module.agentcore.role_arn
  runtime_network_mode          = module.agentcore.network_mode
  runtime_subnet_ids            = module.agentcore.runtime_subnet_ids
  runtime_security_group_ids    = module.agentcore.runtime_security_group_ids
  runtime_environment_variables = module.agentcore.runtime_environment_variables
  core_repository_arn           = module.agentcore.ecr_repository_arn
  environment_repository_name   = module.agentcore.managed_environment_repository_name
  environment_repository_url    = module.agentcore.managed_environment_repository_url
  environment_repository_arn    = module.agentcore.managed_environment_repository_arn
  cors_allowed_origins          = local.cors_allowed_origins
  lambda_vpc_scope              = var.lambda_vpc_scope
  lambda_vpc_subnet_ids         = module.networking.private_subnet_ids
  lambda_vpc_security_group_ids = [module.networking.default_security_group_id]

  instances_compute_enabled              = var.enable_instances_compute
  core_image_uri_amd64                   = var.enable_instances_compute ? module.agentcore.ecr_repository_url : ""
  core_image_digest_amd64                = module.agentcore.image_digest_amd64
  instances_allowed_instance_types       = var.instances_allowed_instance_types
  instances_allowed_instance_types_arm64 = var.instances_allowed_instance_types_arm64
  instances_workspace_gib                = var.instances_workspace_gib
  access_logs_bucket_name                = module.s3.access_logs_bucket_name

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

# Tombstone for the retired v1 ECS agents module.
#
# Existing installations may still have Docker provider-owned objects in state at
# module.agents.module.agents_docker_build.*. Terraform needs the old child-module
# provider address (module.agents.provider["registry.terraform.io/kreuzwerker/docker"])
# present so it can destroy those orphaned objects. The module intentionally
# contains no resources and can be removed after environments have applied the v1
# retirement once.
module "agents" {
  source = "./modules/compute/agents"
}

# The agent-settings SSM parameters moved from the retired v1 ECS agents module
# (modules/compute/agents) into the agentcore module. The values set via the
# Admin UI survive because the parameters are moved in state, not recreated.
moved {
  from = module.agents.aws_ssm_parameter.bedrock_bearer_token
  to   = module.agentcore.aws_ssm_parameter.bedrock_bearer_token
}

moved {
  from = module.agents.aws_ssm_parameter.cli_models
  to   = module.agentcore.aws_ssm_parameter.cli_models
}

moved {
  from = module.agents.aws_ssm_parameter.kiro_api_key
  to   = module.agentcore.aws_ssm_parameter.kiro_api_key
}

# Git Integration (GitHub OAuth)
module "git" {
  source = "./modules/git"

  project_name        = var.project_name
  environment         = var.environment
  kms_key_arn         = var.kms_key_arn
  deletion_protection = var.deletion_protection

  tags = {
    Environment = var.environment
    Project     = var.project_name
  }
}

# CORS for the artifacts bucket — frontend uploads steering docs and attachments
# directly via presigned PUT/POST URLs, so the browser preflight needs the
# application origin.
# Defined here (not in module.s3) to avoid a cycle: module.frontend already
# depends on module.s3 for the access-logs bucket.
resource "aws_s3_bucket_cors_configuration" "artifacts" {
  bucket = module.s3.artifacts_bucket_name

  cors_rule {
    allowed_methods = ["GET", "PUT", "POST", "HEAD"]
    allowed_origins = local.cors_origin_list
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3000
  }
}
