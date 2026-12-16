# Plans the root module with mock providers: no AWS calls. Covers the tables
# that the agents Lambda role may read and write: local.agents_lambda_table_arns
# in main.tf, which module.lambda puts in the policy of the role. The
# notifications table is still created, so any data in it is kept, but no code
# has read or written it since the first release.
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

# Known table ARNs, so the plan can compare them.
override_resource {
  target          = module.dynamodb.aws_dynamodb_table.notifications
  override_during = plan
  values          = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-notifications-dev" }
}

override_resource {
  target          = module.dynamodb.aws_dynamodb_table.agent_questions
  override_during = plan
  values          = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-agent-questions-dev" }
}

override_resource {
  target          = module.dynamodb.aws_dynamodb_table.sessions
  override_during = plan
  values          = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-sessions-dev" }
}

override_resource {
  target          = module.dynamodb.aws_dynamodb_table.yjs_documents
  override_during = plan
  values          = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-yjs-documents-dev" }
}

override_resource {
  target          = module.dynamodb.aws_dynamodb_table.agent_outputs
  override_during = plan
  values          = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-agent-outputs-dev" }
}

run "agents_role_cannot_reach_the_notifications_table" {
  command = plan

  assert {
    condition     = contains(local.agents_lambda_table_arns, module.dynamodb.agent_questions_table_arn)
    error_message = "The agents Lambda role must keep its access to the agent questions table, which serves the v1 history."
  }

  assert {
    condition     = !contains(local.agents_lambda_table_arns, module.dynamodb.notifications_table_arn)
    error_message = "The agents Lambda role must not reach the unused notifications table: no code reads or writes it."
  }
}
