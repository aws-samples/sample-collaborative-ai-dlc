mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:function/test-spa-rewrite" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::test-access-logs-test-0000" }
  }
}

variables {
  project_name = "test"
  environment  = "test"
}

run "data_buckets_log_to_the_access_logs_bucket" {
  command = apply
  module {
    source = "./modules/data/s3"
  }

  assert {
    condition = (
      aws_s3_bucket_logging.artifacts.bucket == aws_s3_bucket.artifacts.id &&
      aws_s3_bucket_logging.artifacts.target_bucket == aws_s3_bucket.access_logs.id &&
      aws_s3_bucket_logging.artifacts.target_prefix == "s3/artifacts/"
    )
    error_message = "The artifacts bucket must write server access logs under s3/artifacts/ in the access logs bucket."
  }
  assert {
    condition = (
      aws_s3_bucket_logging.code_snapshots.bucket == aws_s3_bucket.code_snapshots.id &&
      aws_s3_bucket_logging.code_snapshots.target_bucket == aws_s3_bucket.access_logs.id &&
      aws_s3_bucket_logging.code_snapshots.target_prefix == "s3/code-snapshots/"
    )
    error_message = "The code snapshots bucket must write server access logs under s3/code-snapshots/ in the access logs bucket."
  }
  assert {
    condition = jsonencode([
      for s in data.aws_iam_policy_document.access_logs.statement : {
        effect     = s.effect
        actions    = sort(s.actions)
        resources  = sort(s.resources)
        principals = [for p in s.principals : { type = p.type, identifiers = sort(p.identifiers) }]
        conditions = { for c in s.condition : "${c.test} ${c.variable}" => sort(c.values) }
      } if s.sid == "AllowS3ServerAccessLogs"
      ]) == jsonencode([{
        effect     = "Allow"
        actions    = ["s3:PutObject"]
        resources  = ["arn:aws:s3:::test-access-logs-test-0000/s3/*"]
        principals = [{ type = "Service", identifiers = ["logging.s3.amazonaws.com"] }]
        conditions = {
          "ArnLike aws:SourceArn"          = ["arn:aws:s3:::test-*"]
          "StringEquals aws:SourceAccount" = ["123456789012"]
        }
    }])
    error_message = "Only the S3 logging service, for this project's buckets in this account, may write under s3/ in the access logs bucket."
  }
  assert {
    condition = (
      length([for s in data.aws_iam_policy_document.access_logs.statement : s if s.sid == "DenyInsecureTransport"]) == 1 &&
      aws_s3_bucket_acl.access_logs.acl == "log-delivery-write"
    )
    error_message = "The TLS-only statement and the CloudFront log delivery ACL must stay in place."
  }
}

run "frontend_bucket_logs_to_the_access_logs_bucket" {
  command = apply
  module {
    source = "./modules/frontend"
  }
  variables {
    access_logs_bucket_domain_name = "test-access-logs-test-0000.s3.amazonaws.com"
    access_logs_bucket_name        = "test-access-logs-test-0000"
  }

  assert {
    condition = (
      aws_s3_bucket_logging.frontend.bucket == aws_s3_bucket.frontend.id &&
      aws_s3_bucket_logging.frontend.target_bucket == "test-access-logs-test-0000" &&
      aws_s3_bucket_logging.frontend.target_prefix == "s3/frontend/"
    )
    error_message = "The frontend bucket must write server access logs under s3/frontend/ in the access logs bucket."
  }
}
