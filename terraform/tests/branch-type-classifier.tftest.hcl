# The role of the branch type classifier and the permission of its caller. Pure plan
# assertions: providers and packaged Lambda modules are mocked. The mocked
# external provider answers the packaging shape, which names no grant;
# scripts/test/branch-type-grant.test.mjs runs the real grant script.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "us-east-1" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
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

override_module {
  target = module.branch_type_classifier_lambda
  outputs = {
    lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:test-branch-type-classifier-test"
    lambda_function_name             = "test-branch-type-classifier-test"
    lambda_cloudwatch_log_group_name = "/aws/lambda/test-branch-type-classifier-test"
  }
}

run "no_model_permission_without_a_grant" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [aws_iam_role_policy.branch_type_classifier]
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.branch_type_classifier.policy).Statement == [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource = ["test/intent-attachments/committed/*"]
      },
    ]
    error_message = "Without a grant the classifier reads committed intent attachments and nothing else: it has no model permission."
  }
}

run "model_permission_through_the_profile_of_the_alias" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    bedrock_region = "eu-west-1"
  }
  override_data {
    target = data.external.branch_type_grant
    values = {
      result = {
        profile_id = "eu.anthropic.claude-haiku-4-5-20251001-v1:0"
        model_id   = "anthropic.claude-haiku-4-5-20251001-v1:0"
      }
    }
  }
  plan_options {
    target = [aws_iam_role_policy.branch_type_classifier]
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.branch_type_classifier.policy).Statement == [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource = ["test/intent-attachments/committed/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["bedrock:InvokeModel"]
        Resource = ["arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-haiku-4-5-20251001-v1:0"]
      },
      {
        Effect = "Allow"
        Action = ["bedrock:InvokeModel"]
        Resource = [
          "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0",
          "arn:aws:bedrock:::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0",
        ]
        Condition = {
          StringEquals = {
            "bedrock:InferenceProfileArn" = "arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-haiku-4-5-20251001-v1:0"
          }
        }
      },
    ]
    error_message = "The classifier may call the profile of the alias in the Bedrock region, and the model only through that profile."
  }
}

run "half_a_grant_is_no_grant" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_data {
    target = data.external.branch_type_grant
    values = {
      result = { profile_id = "eu.anthropic.claude-haiku-4-5-20251001-v1:0", model_id = "" }
    }
  }
  plan_options {
    target = [aws_iam_role_policy.branch_type_classifier]
  }
  assert {
    condition     = length(jsondecode(aws_iam_role_policy.branch_type_classifier.policy).Statement) == 1
    error_message = "A profile without its model gives no model permission."
  }
}

run "orchestrator_may_invoke_the_classifier" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [aws_iam_role_policy.v2_orchestrator]
  }
  assert {
    condition = length([
      for s in jsondecode(aws_iam_role_policy.v2_orchestrator.policy).Statement : s
      if s.Effect == "Allow" && s.Action == ["lambda:InvokeFunction"] && s.Resource == ["arn:aws:lambda:us-east-1:123456789012:function:test-branch-type-classifier-test"]
    ]) == 1
    error_message = "The orchestrator must be allowed to invoke the branch type classifier, by its exact function ARN."
  }
}
