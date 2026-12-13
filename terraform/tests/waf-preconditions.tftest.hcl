# Plans the root module with mock providers: no AWS calls. Covers the WAF
# settings that only take effect with enable_waf = true and fail the plan
# without it (terraform_data.waf_preconditions).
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

# The CloudFront domain is only known after apply; the CORS allowlist needs a
# value during plan.
override_resource {
  target          = module.frontend.aws_cloudfront_distribution.frontend
  override_during = plan
  values          = { domain_name = "d111111abcdef8.cloudfront.net" }
}

run "waf_off_with_defaults_plans" {
  command = plan
}

run "rate_limit_block_without_waf_fails" {
  command = plan

  variables {
    waf_api_rate_limit_action = "block"
  }

  expect_failures = [terraform_data.waf_preconditions]
}

run "allowlist_without_waf_fails" {
  command = plan

  variables {
    waf_allowed_ipv4_cidrs = ["203.0.113.10/32"]
  }

  expect_failures = [terraform_data.waf_preconditions]
}

run "waf_on_with_block_and_allowlist_plans" {
  command = plan

  variables {
    enable_waf                = true
    waf_api_rate_limit_action = "block"
    waf_allowed_ipv4_cidrs    = ["203.0.113.10/32"]
  }
}
