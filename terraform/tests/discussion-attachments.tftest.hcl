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
  notification_store_table_arn             = "arn:aws:dynamodb:us-east-1:123456789012:table/notification-store"
  notification_settings_table_name         = "test-notification-settings-name"
  notification_settings_table_arn          = "arn:aws:dynamodb:us-east-1:123456789012:table/notification-settings"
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
    lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:discussions"
    lambda_function_name             = "discussions"
    lambda_cloudwatch_log_group_name = "/aws/lambda/discussions"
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
      aws_cloudwatch_log_metric_filter.discussion_attachment_cleanup_completed,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors,
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed,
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
    condition = alltrue([for statement in jsondecode(aws_iam_role_policy.discussion_attachments.policy).Statement :
      try(
        statement.Resource == "${var.v2_executions_table_arn}/index/GSI3" &&
        statement.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"] == ["DISCUSSION_ATTACHMENTS"] &&
        statement.Condition.Null["dynamodb:LeadingKeys"] == "false",
        false
      ) if contains(statement.Action, "dynamodb:Query")
    ])
    error_message = "Cleanup must query only the discussion attachment GSI3 partition, not execution or delivery work."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.discussion_attachment_cleanup.schedule_expression == "rate(15 minutes)" &&
      jsondecode(aws_cloudwatch_event_target.discussion_attachment_cleanup.input).source == "discussion-attachment-cleanup"
    )
    error_message = "The attachment cleanup dispatcher must receive its scheduled event every fifteen minutes."
  }
  assert {
    condition = (
      aws_cloudwatch_event_target.discussion_attachment_cleanup.retry_policy[0].maximum_retry_attempts == 2 &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_errors.threshold == 1
    )
    error_message = "Failed cleanup deliveries must retry and Lambda failures must trigger an alarm."
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.discussion_attachment_cleanup_completed.pattern == "{ $.event = \"DiscussionAttachmentCleanupCompleted\" }" &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.metric_name == "Completed" &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.evaluation_periods == 2 &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.period == 900 &&
      aws_cloudwatch_metric_alarm.discussion_attachment_cleanup_missed.treat_missing_data == "breaching"
    )
    error_message = "Ordinary discussion traffic must not hide missing cleanup runs."
  }
}

run "discussions_stop_the_runtime_sessions_they_open" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options {
    target = [aws_iam_role_policy.discussions]
  }

  assert {
    condition = anytrue([for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement :
      contains(flatten([statement.Action]), "bedrock-agentcore:InvokeAgentRuntime") &&
      contains(flatten([statement.Action]), "bedrock-agentcore:StopRuntimeSession")
    ])
    error_message = "The discussions role must be able to stop the runtime sessions it invokes (qualification probes)."
  }
}

run "discussion_notification_records_and_recovery" {
  command = plan
  module { source = "./modules/api/lambda" }
  # The rule's ARN is computed: without a plan-time value the source_arn assertion cannot be evaluated.
  override_resource {
    target          = aws_cloudwatch_event_rule.discussion_notification_recovery
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:rule/test-discussion-notifications-test" }
  }
  plan_options {
    target = [
      aws_iam_role_policy.discussions,
      aws_cloudwatch_event_target.discussion_notification_recovery,
      aws_lambda_permission.discussion_notification_recovery,
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed,
    ]
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_store_table_arn)
    ]))) == "dynamodb:GetItem,dynamodb:PutItem,dynamodb:UpdateItem"
    error_message = "The discussions function may only create a notification record, read it back and replace its display content: no delete, query or scan of the notification store."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : alltrue([
        for resource in flatten([statement.Resource]) :
        resource == var.notification_store_table_arn || !startswith(resource, var.notification_store_table_arn)
      ])
    ])
    error_message = "The discussions function must not reach the indexes or the stream of the notification store."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_settings_table_arn)
    ])) == "dynamodb:GetItem"
    error_message = "The discussions function reads the retention period from the notification settings and must not change them."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), "${var.discussion_locks_table_arn}/index/pending-notifications")
    ])) == "dynamodb:Query"
    error_message = "The recovery pass must be able to query the pending-notifications index of the locks table, and nothing more of it."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.discussion_notification_recovery.schedule_expression == "rate(1 minute)" &&
      jsondecode(aws_cloudwatch_event_target.discussion_notification_recovery.input).source == "discussion-notification-recovery" &&
      aws_cloudwatch_event_target.discussion_notification_recovery.retry_policy[0].maximum_retry_attempts == 0 &&
      aws_lambda_permission.discussion_notification_recovery.source_arn == aws_cloudwatch_event_rule.discussion_notification_recovery.arn
    )
    error_message = "The platform must start the notification recovery pass every minute, with the event source the handler dispatches on."
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed.pattern == "{ $.event = \"DiscussionNotificationRecoveryCompleted\" }" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.namespace == aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed.metric_transformation[0].namespace &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.metric_name == "Completed" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.comparison_operator == "LessThanThreshold" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.treat_missing_data == "breaching"
    )
    error_message = "A recovery pass that stops completing must raise an alarm, also when nothing is logged at all."
  }
}

run "removed_member_notification_records" {
  command = plan
  module { source = "./modules/api/lambda" }
  plan_options { target = [aws_iam_role_policy.users] }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.users.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_store_table_arn)
    ]))) == "dynamodb:DeleteItem,dynamodb:Query"
    error_message = "The users function may only read the notification records of a removed member and delete them: no write and no scan of the notification store."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.users.policy).Statement : alltrue([
        for resource in flatten([statement.Resource]) :
        resource == var.notification_store_table_arn || !startswith(resource, var.notification_store_table_arn)
      ])
    ])
    error_message = "The users function must not reach the indexes or the stream of the notification store."
  }
}

run "notification_service_reads_and_marks_read" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_module {
    target = module.notifications_lambda
    outputs = {
      lambda_function_invoke_arn = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:notifications/invocations"
      lambda_function_name       = "notifications"
    }
  }
  plan_options {
    target = [
      aws_iam_role_policy.notifications,
      aws_iam_role_policy.cognito_reader,
      module.notifications_lambda,
    ]
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notifications.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_store_table_arn)
    ]))) == "dynamodb:GetItem,dynamodb:UpdateItem"
    error_message = "The notification service may only mark a record read and read it back: no create, delete, query or scan of the table of the notification store."
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notifications.policy).Statement : statement.Resource
      if contains(flatten([statement.Action]), "dynamodb:Query")
    ]))) == "${var.notification_store_table_arn}/index/by-created-at,${var.notification_store_table_arn}/index/unread-by-created-at"
    error_message = "The notification service must query the two indexes of the notification store, and nothing else."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notifications.policy).Statement :
      flatten([statement.Action]) == ["dynamodb:Query"]
      if anytrue([for resource in flatten([statement.Resource]) : startswith(resource, "${var.notification_store_table_arn}/")])
    ])
    error_message = "The indexes of the notification store are open to queries only, and its stream is not open at all."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notifications.policy).Statement :
      alltrue([for resource in flatten([statement.Resource]) : startswith(resource, var.notification_store_table_arn)])
    ])
    error_message = "The role of the notification service must hold no permission outside the notification store."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.cognito_reader.policy).Statement :
      !anytrue([for resource in flatten([statement.Resource]) : startswith(resource, var.notification_store_table_arn)])
    ])
    error_message = "The users function does not serve notifications and must not reach the notification store."
  }
  assert {
    condition     = local.notifications_environment.NOTIFICATION_STORE_TABLE == var.notification_store_table_name
    error_message = "The function that serves the notification routes must know the table of the notification store."
  }
}

run "notification_settings_service_scopes_settings_and_slack_secrets" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_resource {
    target          = aws_secretsmanager_secret.slack_app
    override_during = plan
    values = {
      arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:slack-app-test"
    }
  }
  override_resource {
    target          = aws_secretsmanager_secret.slack_tokens
    override_during = plan
    values = {
      arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:slack-tokens-test"
    }
  }
  override_module {
    target = module.notification_settings_lambda
    outputs = {
      lambda_function_invoke_arn = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:notification-settings/invocations"
      lambda_function_name       = "notification-settings"
    }
  }
  plan_options {
    target = [
      aws_iam_role_policy.notification_settings,
      aws_iam_role_policy.notifications,
      module.notification_settings_lambda,
    ]
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_settings_table_arn)
    ]))) == "dynamodb:GetItem,dynamodb:PutItem,dynamodb:UpdateItem"
    error_message = "The Notification Settings service reads and writes single items: no delete, query or scan."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement :
      alltrue([for resource in flatten([statement.Resource]) : contains([
        var.notification_settings_table_arn,
        aws_secretsmanager_secret.slack_app.arn,
        aws_secretsmanager_secret.slack_tokens.arn
      ], resource)])
    ])
    error_message = "Notification Settings may access only its table and the two Slack secrets."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement :
      toset(statement.Action) == toset(["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"])
      if contains(flatten([statement.Resource]), aws_secretsmanager_secret.slack_app.arn)
    ])
    error_message = "Slack secrets allow reading and writing versions, not listing or deleting secrets."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notifications.policy).Statement :
      !contains(flatten([statement.Resource]), var.notification_settings_table_arn)
    ])
    error_message = "The notification service serves the inbox and must not reach the notification settings."
  }
  assert {
    condition     = local.notification_settings_environment.NOTIFICATION_SETTINGS_TABLE == var.notification_settings_table_name
    error_message = "The function that serves the settings routes must know the notification settings table."
  }
  assert {
    condition = (
      local.notification_settings_environment.SLACK_APP_SECRET_ARN == aws_secretsmanager_secret.slack_app.arn &&
      local.notification_settings_environment.SLACK_TOKEN_SECRET_ARN == aws_secretsmanager_secret.slack_tokens.arn &&
      local.notification_settings_environment.SLACK_REDIRECT_URI == "${var.application_url}/slack/callback"
    )
    error_message = "Slack must use its dedicated secrets and the canonical platform callback."
  }
}
