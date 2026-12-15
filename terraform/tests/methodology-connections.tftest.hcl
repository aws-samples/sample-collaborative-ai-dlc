# The entry of the Projects Lambda into the source-control Lambda, for the
# connections of a space's methodology: the alias `methodology` and the one
# grant on it. Both exist on every deployment, with engine data and without.
# Pure plan assertions: providers and packaged Lambda modules are mocked.
# Lambda zips come from modules/lambda-package, which builds them at plan time;
# lambda-packaging.tftest.hcl runs the real builds.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "us-east-1" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_resource "aws_lambda_alias" {
    override_during = plan
    defaults        = { arn = "arn:aws:lambda:us-east-1:123456789012:function:test-source-control-test:methodology" }
  }
}

variables {
  aws_sdk_ua_app_id                        = "test"
  project_name                             = "test"
  environment                              = "test"
  powertools_service_name                  = "test"
  powertools_log_level                     = "INFO"
  powertools_log_event                     = false
  application_url                          = "https://example.test"
  vpc_id                                   = "vpc-test"
  private_subnet_ids                       = ["subnet-test"]
  lambda_vpc_scope                         = "neptune"
  neptune_endpoint                         = "test"
  neptune_cluster_resource_id              = "test"
  dynamodb_table_arns                      = []
  artifacts_bucket_name                    = "test"
  artifacts_bucket_arn                     = "test"
  blocks_table_name                        = "test"
  blocks_table_arn                         = "test"
  aidlc_repo_ref                           = "test"
  cognito_user_pool_id                     = "us-east-1_test"
  cognito_user_pool_arn                    = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_test"
  realtime_doc_secret_param_arn            = "test"
  realtime_doc_secret_param_name           = "test"
  agent_credential_grant_secret_param_arn  = "test"
  agent_credential_grant_secret_param_name = "test"
  discussion_locks_table_name              = "test"
  discussion_locks_table_arn               = "test"
  notification_store_table_name            = "test"
  notification_store_table_arn             = "test"
  notification_store_stream_arn            = "test"
  notification_settings_table_name         = "test-notification-settings-name"
  notification_settings_table_arn          = "test-notification-settings"
  discussion_read_state_table_name         = "test"
  discussion_read_state_table_arn          = "test"
  connections_table_name                   = "test"
  connections_table_arn                    = "test"
  websocket_api_endpoint_https             = "test"
  websocket_execution_arn                  = "test"
  v2_executions_table_name                 = "test"
  v2_executions_table_arn                  = "test"
  yjs_documents_table_name                 = "test"
  yjs_documents_table_arn                  = "test"
  agentcore_runtime_arn                    = "test"
  environment_registry_table_name          = "test"
  environment_registry_table_arn           = "test"
  core_image_digest                        = "test"
  core_runtime_version                     = "test"
  runtime_compatibility_version            = "test"
  access_table_name                        = "test"
  access_table_arn                         = "arn:aws:dynamodb:us-east-1:123456789012:table/access"
  audit_table_name                         = "test"
  audit_table_arn                          = "arn:aws:dynamodb:us-east-1:123456789012:table/audit"
  source_control_bindings_table_arn        = "arn:aws:dynamodb:us-east-1:123456789012:table/bindings"
}

override_resource {
  target          = aws_iam_role.neptune_artifacts
  override_during = plan
  values          = { id = "projects-role" }
}

override_module {
  target          = module.source_control_lambda
  override_during = plan
  outputs         = { lambda_function_name = "test-source-control-test" }
}

run "exists_without_engine_data" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [
      module.source_control_methodology_alias,
      aws_iam_role_policy.projects_methodology_connections,
    ]
  }

  assert {
    condition     = aws_iam_role_policy.projects_methodology_connections.role == "projects-role"
    error_message = "The grant on the alias belongs to the role of the Projects Lambda."
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.projects_methodology_connections.policy).Statement == [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [module.source_control_methodology_alias.lambda_alias_arn]
      },
    ]
    error_message = "The Projects role may invoke the alias, and nothing else through this policy."
  }
  assert {
    condition     = module.source_control_methodology_alias.lambda_alias_arn == "arn:aws:lambda:us-east-1:123456789012:function:test-source-control-test:methodology"
    error_message = "The grant must name the alias `methodology` of the source-control Lambda."
  }
}

run "exists_with_engine_data" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    enable_engine_data = true
  }
  plan_options {
    target = [
      module.source_control_methodology_alias,
      aws_iam_role_policy.projects_methodology_connections,
    ]
  }

  assert {
    condition     = aws_iam_role_policy.projects_methodology_connections.role == "projects-role"
    error_message = "The grant on the alias belongs to the role of the Projects Lambda."
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.projects_methodology_connections.policy).Statement == [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [module.source_control_methodology_alias.lambda_alias_arn]
      },
    ]
    error_message = "The Projects role may invoke the alias, and nothing else through this policy."
  }
}
