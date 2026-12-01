# Pure plan assertions: providers and packaged Lambda modules are mocked.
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
  target = module.discussions_lambda
  outputs = {
    lambda_function_arn  = "arn:aws:lambda:us-east-1:123456789012:function:discussions"
    lambda_function_name = "discussions"
  }
}

run "discussion_file_permissions_and_cleanup" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [
      aws_iam_role_policy.discussion_attachments,
      aws_iam_role_policy.discussion_attachment_deletion,
      aws_cloudwatch_event_target.discussion_attachment_cleanup,
    ]
  }
  assert {
    condition = alltrue([for action in [
      "dynamodb:ConditionCheckItem", "dynamodb:PutItem",
      "s3:PutObjectTagging", "s3:PutObjectVersionTagging", "s3:GetObjectVersion",
    ] : contains(flatten([for statement in jsondecode(aws_iam_role_policy.discussion_attachments.policy).Statement : statement.Action]), action)])
    error_message = "Discussion uploads need atomic ownership checks, tagged copies and exact-version reads and retention."
  }
  assert {
    condition = alltrue([for policy in aws_iam_role_policy.discussion_attachment_deletion :
      contains(flatten([for statement in jsondecode(policy.policy).Statement : statement.Action]), "s3:DeleteObjectVersion")
    ])
    error_message = "Both intent and project deletion must purge historical discussion object versions."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.discussion_attachment_cleanup.schedule_expression == "rate(15 minutes)" &&
      jsondecode(aws_cloudwatch_event_target.discussion_attachment_cleanup.input).source == "discussion-attachment-cleanup"
    )
    error_message = "The attachment cleanup dispatcher must receive its scheduled event every fifteen minutes."
  }
}
