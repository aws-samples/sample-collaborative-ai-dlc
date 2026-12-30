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
  target = module.user_access_cleanup_lambda
  outputs = {
    lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:cleanup"
    lambda_function_name             = "cleanup"
    lambda_cloudwatch_log_group_name = "/aws/lambda/cleanup"
  }
}

run "hourly_cleanup_permissions_and_alarms" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [
      aws_scheduler_schedule.user_access_cleanup,
      aws_iam_role_policy.user_deletion,
      aws_iam_role_policy.cognito_reader,
      aws_cloudwatch_log_metric_filter.user_cleanup_ownerless,
      aws_cloudwatch_metric_alarm.user_cleanup_ownerless,
      aws_cloudwatch_metric_alarm.user_cleanup_errors,
      aws_cloudwatch_metric_alarm.user_cleanup_missed,
    ]
  }
  assert {
    condition     = aws_scheduler_schedule.user_access_cleanup.schedule_expression == "rate(1 hour)"
    error_message = "External user deletion must be checked hourly, without a business-hours timezone."
  }
  assert {
    condition     = aws_scheduler_schedule.user_access_cleanup.target[0].input == "{\"scheduledTime\":\"<aws.scheduler.scheduled-time>\"}"
    error_message = "Retries must retain the scheduled time, so they cannot count as another hourly confirmation. Scheduler only replaces an unescaped context attribute, so the input must not go through jsonencode."
  }
  assert {
    condition = (
      contains(flatten([for s in jsondecode(aws_iam_role_policy.cognito_reader.policy).Statement : s.Action]), "cognito-idp:AdminDeleteUser") &&
      !contains(flatten([for s in jsondecode(aws_iam_role_policy.user_deletion["cleanup"].policy).Statement : s.Action]), "cognito-idp:AdminDeleteUser")
    )
    error_message = "The admin API can delete Cognito accounts; cleanup can only read the directory."
  }
  assert {
    condition = alltrue([for policy in aws_iam_role_policy.user_deletion :
      alltrue([for action in ["dynamodb:Scan", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem", "dynamodb:UpdateItem", "neptune-db:WriteDataViaQuery", "cognito-idp:ListUsers"] :
        contains(flatten([for s in jsondecode(policy.policy).Statement : s.Action]), action)
      ])
    ])
    error_message = "Both paths need base-table scans, audited removals, deletion fences and delegated binding invalidation."
  }
  assert {
    condition = alltrue([for policy in aws_iam_role_policy.user_deletion :
      join(",", flatten([
        for s in jsondecode(policy.policy).Statement : s.Action
        if contains(flatten([s.Resource]), var.notification_settings_table_arn)
      ])) == "dynamodb:Query,dynamodb:DeleteItem"
    ])
    error_message = "Both paths find and remove what the notification settings table holds for a deleted person, and neither reads or writes settings."
  }
  assert {
    condition = alltrue([for policy in aws_iam_role_policy.user_deletion : alltrue([
      for s in jsondecode(policy.policy).Statement :
      s.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"] == ["user#*"]
      if contains(flatten([s.Resource]), var.notification_settings_table_arn)
    ])])
    error_message = "The deletion of a person reaches the partitions of people only: the notification settings of the platform stay out of reach."
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.user_cleanup_ownerless.pattern == "{ $.event = \"UserCleanupOwnerlessSpace\" }" &&
      aws_cloudwatch_metric_alarm.user_cleanup_ownerless.metric_name == "OwnerlessSpaces" &&
      aws_cloudwatch_metric_alarm.user_cleanup_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.user_cleanup_missed.treat_missing_data == "breaching"
    )
    error_message = "Ownerless cleanup, failed runs and missed runs must remain observable."
  }
  assert {
    condition     = alltrue([for alarm in [aws_cloudwatch_metric_alarm.user_cleanup_ownerless, aws_cloudwatch_metric_alarm.user_cleanup_errors, aws_cloudwatch_metric_alarm.user_cleanup_missed] : length(coalesce(alarm.alarm_actions, [])) == 0])
    error_message = "Without alarm_actions, cleanup alarms notify no one, as before the setting existed."
  }
}

run "alarms_notify_configured_actions" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    alarm_actions = ["arn:aws:sns:us-east-1:123456789012:ops-alerts"]
  }
  override_module {
    target = module.discussions_lambda
    outputs = {
      lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:discussions"
      lambda_function_name             = "discussions"
      lambda_cloudwatch_log_group_name = "/aws/lambda/discussions"
    }
  }
  plan_options {
    target = [
      aws_cloudwatch_metric_alarm.user_cleanup_ownerless,
      aws_cloudwatch_metric_alarm.user_cleanup_errors,
      aws_cloudwatch_metric_alarm.user_cleanup_missed,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind,
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters,
    ]
  }
  assert {
    condition = alltrue([for alarm in [
      aws_cloudwatch_metric_alarm.user_cleanup_ownerless,
      aws_cloudwatch_metric_alarm.user_cleanup_errors,
      aws_cloudwatch_metric_alarm.user_cleanup_missed,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind,
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters,
    ] : tolist(alarm.alarm_actions) == var.alarm_actions && tolist(alarm.ok_actions) == var.alarm_actions])
    error_message = "Every platform alarm must notify the configured actions when it fires and when it recovers."
  }
}
