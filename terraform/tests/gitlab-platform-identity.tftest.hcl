# GitLab platform identity (#1210): the source-control and credential-broker
# Lambdas, which verify and resolve bindings, may read each configured host's
# token secret, and nothing is granted when none is configured.
# Pure plan assertions: providers and packaged Lambda modules are mocked.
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

run "no_identity_no_grant" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [aws_iam_role_policy.source_control, aws_iam_role_policy.credential_broker]
  }

  assert {
    condition     = !strcontains(aws_iam_role_policy.source_control.policy, "gitlab-platform")
    error_message = "Without a platform identity the source-control role reads no platform token."
  }
}

run "identity_secret_readable_by_resolvers" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    gitlab_platform_identity_secrets = {
      "gitlab.com"         = "arn:aws:secretsmanager:us-east-1:123456789012:secret:gitlab-platform-saas"
      "gitlab.example.com" = "arn:aws:secretsmanager:us-east-1:123456789012:secret:gitlab-platform-host"
    }
    gitlab_instance_secrets = {
      "gitlab.example.com" = "arn:aws:secretsmanager:us-east-1:123456789012:secret:gitlab-oauth-host"
    }
  }
  plan_options {
    target = [aws_iam_role_policy.source_control, aws_iam_role_policy.credential_broker]
  }

  assert {
    condition = alltrue([
      for policy in [aws_iam_role_policy.source_control.policy, aws_iam_role_policy.credential_broker.policy] :
      anytrue([
        for statement in jsondecode(policy).Statement :
        contains(try(statement.Action, []), "secretsmanager:GetSecretValue") &&
        contains(try(statement.Resource, []), "arn:aws:secretsmanager:us-east-1:123456789012:secret:gitlab-platform-saas") &&
        contains(try(statement.Resource, []), "arn:aws:secretsmanager:us-east-1:123456789012:secret:gitlab-platform-host")
      ])
    ])
    error_message = "The source-control and credential-broker roles must read every configured platform identity secret."
  }
}

run "identity_host_must_be_registered" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    gitlab_platform_identity_secrets = {
      "gitlab.exmaple.com" = "arn:aws:secretsmanager:us-east-1:123456789012:secret:gitlab-platform-host"
    }
  }
  plan_options {
    target = [aws_iam_role_policy.source_control]
  }
  expect_failures = [aws_iam_role_policy.source_control]
}

run "identity_secret_must_be_in_the_deployment_account_and_region" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    gitlab_platform_identity_secrets = {
      "gitlab.com" = "arn:aws:secretsmanager:eu-west-1:210987654321:secret:gitlab-platform-saas"
    }
  }
  plan_options {
    target = [aws_iam_role_policy.source_control]
  }
  expect_failures = [aws_iam_role_policy.source_control]
}
