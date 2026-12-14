# Plans the root module with mock providers: no AWS calls. Covers the CORS
# allowlist that the API and the artifacts bucket share (local.cors_origin_list).
# Lambda zips come from modules/lambda-package, which builds them at plan time;
# lambda-packaging.tftest.hcl runs the real builds.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "us-east-1", name = "us-east-1" } }
  mock_data "aws_availability_zones" {
    defaults = {
      names    = ["us-east-1a", "us-east-1b", "us-east-1c"]
      zone_ids = ["use1-az1", "use1-az2", "use1-az3"]
    }
  }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_ebs_default_kms_key" { defaults = { key_arn = "alias/aws/ebs" } }
}
mock_provider "aws" { alias = "us_east_1" }
mock_provider "aws" { alias = "dns" }
mock_provider "awscc" {}
mock_provider "random" {}
mock_provider "time" {}
mock_provider "docker" {}

# The CloudFront domain is only known after apply; the allowlist needs a value
# during plan.
override_resource {
  target          = module.frontend.aws_cloudfront_distribution.frontend
  override_during = plan
  values          = { domain_name = "d111111abcdef8.cloudfront.net" }
}

run "localhost_allowed_by_default" {
  command = plan

  assert {
    condition = (
      toset(one(aws_s3_bucket_cors_configuration.artifacts.cors_rule).allowed_origins) ==
      toset(["https://d111111abcdef8.cloudfront.net", "http://localhost:5173"])
    ) && local.cors_allowed_origins == "https://d111111abcdef8.cloudfront.net,http://localhost:5173"
    error_message = "By default the allowlist must contain the CloudFront origin and the frontend dev origin."
  }
}

run "localhost_removed_when_disabled" {
  command = plan

  variables {
    cors_allow_localhost = false
  }

  assert {
    condition = (
      toset(one(aws_s3_bucket_cors_configuration.artifacts.cors_rule).allowed_origins) ==
      toset(["https://d111111abcdef8.cloudfront.net"])
    ) && local.cors_allowed_origins == "https://d111111abcdef8.cloudfront.net"
    error_message = "With cors_allow_localhost = false the allowlist must contain only the deployment's own origins."
  }
}
