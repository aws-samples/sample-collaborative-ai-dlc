# network_profile = "private": the platform with no internet path in or out.
#
# This file holds the requirements of the profile. The network itself is in
# modules/networking (private.tf) and modules/networking/vpc-endpoints. The
# profile is built in steps on a feature branch; until the series is complete
# it is not usable, and private_profile_acknowledge_gaps says so.

# Every requirement of the profile is checked at plan time, so a wrong
# combination fails before anything is created.
resource "terraform_data" "private_profile_preconditions" {
  count = local.private_profile ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.private_profile_acknowledge_gaps
      error_message = <<-EOT
        network_profile = "private" is a preview and is not complete yet. These parts still use the internet or have no private path:
          - the entry point (CloudFront, the public REST API and the Yjs load balancer),
          - sign-in (the Cognito user pool has no private path and is reachable from the internet),
          - live updates (the WebSocket API),
          - file uploads and downloads (pre-signed links to the public S3 address),
          - Git access (hosted providers, on-premises servers) and the methodology seed, which downloads from GitHub,
          - environment and tool builds (CodeBuild runs outside the VPC).
          - the model price table (the AWS Price List API is only served from us-east-1 and ap-south-1).
        Set private_profile_acknowledge_gaps = true to plan it anyway.
      EOT
    }
    precondition {
      condition     = length(var.onprem_cidrs) > 0
      error_message = "network_profile = \"private\" needs onprem_cidrs: the on-premises client ranges."
    }
    precondition {
      condition     = var.lambda_vpc_scope == "all"
      error_message = "network_profile = \"private\" needs lambda_vpc_scope = \"all\": a Lambda function outside the VPC has internet egress."
    }
    precondition {
      condition     = var.enable_vpc_gateway_endpoints
      error_message = "network_profile = \"private\" needs enable_vpc_gateway_endpoints: the S3 and DynamoDB gateway endpoints are the only path to those services."
    }
    precondition {
      condition     = !var.vpc_block_public_access_exclusion
      error_message = "network_profile = \"private\" has no internet-facing subnet: turn off vpc_block_public_access_exclusion."
    }
    precondition {
      condition     = local.bedrock_region == var.aws_region
      error_message = "network_profile = \"private\" needs bedrock_region empty or equal to aws_region: the Bedrock interface endpoints exist in aws_region only, so another Region has no path."
    }
    precondition {
      condition = alltrue([
        for name, target in var.mcp_gateway_custom_targets : target.private_endpoint != null
      ])
      error_message = "network_profile = \"private\" needs private_endpoint on every mcp_gateway_custom_targets entry: the AgentCore Gateway calls a public endpoint from the AWS side, outside the VPC."
    }
  }
}
