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
  notification_store_stream_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/notification-store/stream/2026-12-13T00:00:00.000"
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
  # The bus's ARN is computed: without it the policy of the function cannot be read.
  override_resource {
    target          = aws_cloudwatch_event_bus.notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:event-bus/test-test-events" }
  }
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

run "discussion_notification_requests_and_recovery" {
  command = plan
  module { source = "./modules/api/lambda" }
  # The rule's ARN is computed: without a plan-time value the source_arn assertion cannot be evaluated.
  override_resource {
    target          = aws_cloudwatch_event_rule.discussion_notification_recovery
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:rule/test-discussion-notifications-test" }
  }
  # The bus's ARN is computed too: without it the policy of the function cannot be read.
  override_resource {
    target          = aws_cloudwatch_event_bus.notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:event-bus/test-test-events" }
  }
  plan_options {
    target = [
      aws_iam_role_policy.discussions,
      aws_cloudwatch_event_target.discussion_notification_recovery,
      aws_lambda_permission.discussion_notification_recovery,
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed,
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind,
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind,
    ]
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), aws_cloudwatch_event_bus.notifications.arn)
    ])) == "events:PutEvents"
    error_message = "The discussions function publishes its notification requests to the event bus, and holds no other permission on it."
  }
  assert {
    condition = [
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : statement.Condition
      if contains(flatten([statement.Resource]), aws_cloudwatch_event_bus.notifications.arn)
      ] == [{
        "ForAllValues:StringEquals" = {
          "events:source"      = ["collaborative-ai-dlc.internal"]
          "events:detail-type" = ["notification.requested"]
        }
        Null = { "events:source" = "false", "events:detail-type" = "false" }
    }]
    error_message = "The discussions function may put only notification requests on the event bus: no other source and no other detail type."
  }
  assert {
    condition = (
      !var.notification_events_enabled &&
      aws_cloudwatch_event_bus.notifications.name == "${var.project_name}-${var.environment}-events" &&
      length(local.notification_event_env) == 0
    )
    error_message = "Every deployment has the event bus, also one that has not enabled the outbound notification events, which stay off."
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
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed.metric_transformation[0].value == "1" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.period * aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.evaluation_periods == 900 &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.comparison_operator == "LessThanThreshold" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_missed.treat_missing_data == "breaching"
    )
    error_message = "A recovery pass that stops completing must raise an alarm, also when nothing is logged at all."
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind.log_group_name == aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed.log_group_name &&
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind.pattern == "{ $.event = \"DiscussionNotificationRecoveryCompleted\" && $.behind IS TRUE }" &&
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind.name != aws_cloudwatch_log_metric_filter.discussion_notification_recovery_completed.name &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.namespace == aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind.metric_transformation[0].namespace &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.metric_name == aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind.metric_transformation[0].name &&
      aws_cloudwatch_log_metric_filter.discussion_notification_recovery_behind.metric_transformation[0].value == "1" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.period == 300 &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.threshold == 1 &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.evaluation_periods == 3 &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.datapoints_to_alarm == null &&
      aws_cloudwatch_metric_alarm.discussion_notification_recovery_behind.treat_missing_data == "notBreaching"
    )
    error_message = "A recovery pass that runs out of time with markers left in each of 3 periods of 5 minutes must raise an alarm; a pass that catches up within a few minutes must not."
  }
}

run "removed_member_notification_records" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_resource {
    target          = aws_cloudwatch_event_bus.notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:event-bus/test-test-events" }
  }
  plan_options { target = [aws_iam_role_policy.users, module.users_lambda] }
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
  assert {
    condition = (
      join(",", flatten([
        for statement in jsondecode(aws_iam_role_policy.users.policy).Statement : statement.Action
        if contains(flatten([statement.Resource]), aws_cloudwatch_event_bus.notifications.arn)
      ])) == "events:PutEvents" &&
      local.users_environment.NOTIFICATION_REQUEST_BUS == aws_cloudwatch_event_bus.notifications.name
    )
    error_message = "The users function must publish new-member notifications on the internal bus, even when outbound events are disabled."
  }
  assert {
    condition = [
      for statement in jsondecode(aws_iam_role_policy.users.policy).Statement : statement.Condition
      if contains(flatten([statement.Resource]), aws_cloudwatch_event_bus.notifications.arn)
      ] == [{
        "ForAllValues:StringEquals" = {
          "events:source"      = ["collaborative-ai-dlc.internal"]
          "events:detail-type" = ["notification.requested"]
        }
        Null = { "events:source" = "false", "events:detail-type" = "false" }
    }]
    error_message = "The users function may put only notification requests on the event bus while outbound events are disabled."
  }
}

run "outbound_events_are_limited_to_what_each_function_publishes" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    notification_events_enabled = true
    notification_event_source   = "example.platform"
  }
  override_resource {
    target          = aws_cloudwatch_event_bus.notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:event-bus/test-test-events" }
  }
  plan_options { target = [aws_iam_role_policy.notification_events] }
  assert {
    condition = {
      for name, policy in aws_iam_role_policy.notification_events :
      name => jsondecode(policy.policy).Statement
      } == {
      for name, detail_types in {
        projects        = ["space.created"]
        discussions     = ["discussion.message", "discussion.resolved"]
        users           = ["space.access.requested", "space.access.decided"]
        v2_orchestrator = ["gate.pending"]
      } :
      name => [{
        Effect   = "Allow"
        Action   = ["events:PutEvents"]
        Resource = aws_cloudwatch_event_bus.notifications.arn
        Condition = {
          "ForAllValues:StringEquals" = {
            "events:source"      = ["example.platform"]
            "events:detail-type" = detail_types
          }
          Null = { "events:source" = "false", "events:detail-type" = "false" }
        }
      }]
    }
    error_message = "Each function that publishes outbound notification events may put only its own event types, with the source of the deployment."
  }
}

run "notification_writer_takes_requests_from_the_bus" {
  command = plan
  module { source = "./modules/api/lambda" }
  # The role of the Notification Settings service names the Slack and Teams
  # secrets, which exist only after an apply: the run reads that role, so it
  # gives them an ARN for the plan.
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
  override_resource {
    target          = aws_secretsmanager_secret.teams_app
    override_during = plan
    values = {
      arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:teams-app-test"
    }
  }
  override_module {
    target = module.notification_ingest_lambda
    outputs = {
      lambda_function_arn  = "arn:aws:lambda:us-east-1:123456789012:function:notification-ingest"
      lambda_function_name = "notification-ingest"
    }
  }
  # Computed values the assertions compare: the ARN of the bus, of the rule and of the dead-letter queue.
  override_resource {
    target          = aws_cloudwatch_event_bus.notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:event-bus/test-test-events" }
  }
  override_resource {
    target          = aws_cloudwatch_event_rule.notification_ingest
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:rule/test-test-events/test-notification-ingest-test" }
  }
  override_resource {
    target          = aws_sqs_queue.notification_ingest_dlq
    override_during = plan
    values          = { arn = "arn:aws:sqs:us-east-1:123456789012:test-notification-ingest-dlq-test" }
  }
  plan_options {
    target = [
      aws_iam_role_policy.notification_ingest,
      aws_iam_role_policy.discussions,
      aws_iam_role_policy.notifications,
      aws_iam_role_policy.notification_settings,
      aws_cloudwatch_event_target.notification_ingest,
      aws_lambda_permission.notification_ingest,
      aws_lambda_function_event_invoke_config.notification_ingest,
      aws_sqs_queue_policy.notification_ingest_dlq,
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters,
    ]
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_ingest.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_store_table_arn)
    ]))) == "dynamodb:GetItem,dynamodb:PutItem,dynamodb:UpdateItem"
    error_message = "The writer may only create a notification record, read it back and replace its display content: no delete, query or scan of the notification store."
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_ingest.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_settings_table_arn)
    ]))) == "dynamodb:BatchGetItem,dynamodb:GetItem"
    error_message = "The writer reads the retention period and who switched a type off, and must not change a setting."
  }
  assert {
    condition = (
      join(",", flatten([
        for statement in jsondecode(aws_iam_role_policy.notification_ingest.policy).Statement : statement.Action
        if contains(flatten([statement.Resource]), var.access_table_arn)
      ])) == "dynamodb:BatchGetItem" &&
      local.notification_ingest_environment.ACCESS_TABLE == var.access_table_name
    )
    error_message = "The writer reads whether the recipients of a request are members of its space, and must not list or change a membership."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_ingest.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), aws_sqs_queue.notification_ingest_dlq.arn)
    ])) == "sqs:SendMessage"
    error_message = "The writer sends a request it gave up to the dead-letter queue, and must not take messages from it."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notification_ingest.policy).Statement : alltrue([
        for resource in flatten([statement.Resource]) : contains([
          var.notification_store_table_arn,
          var.notification_settings_table_arn,
          var.access_table_arn,
          aws_sqs_queue.notification_ingest_dlq.arn,
        ], resource)
      ])
    ])
    error_message = "The role of the writer must hold no permission outside the two notification tables, the access table and the dead-letter queue: no index, no stream, and nothing on the event bus."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.discussions.policy).Statement : alltrue([
        for resource in flatten([statement.Resource]) :
        !startswith(resource, var.notification_store_table_arn) && !startswith(resource, var.notification_settings_table_arn)
      ])
    ])
    error_message = "A producer must not reach the notification store or the notification settings: the writer on the bus is the only one that writes a record."
  }
  assert {
    condition = alltrue([
      for policy in [aws_iam_role_policy.notifications.policy, aws_iam_role_policy.notification_settings.policy] : alltrue([
        for statement in jsondecode(policy).Statement :
        !contains(flatten([statement.Action]), "dynamodb:PutItem") || !contains(flatten([statement.Resource]), var.notification_store_table_arn)
      ])
    ])
    error_message = "The writer on the bus is the only function that creates a record in the notification store."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.notification_ingest.event_bus_name == aws_cloudwatch_event_bus.notifications.name &&
      jsondecode(aws_cloudwatch_event_rule.notification_ingest.event_pattern) == {
        source        = [local.notification_request_source]
        "detail-type" = [local.notification_request_detail_type]
      }
    )
    error_message = "The rule of the writer must match the notification requests on the event bus and nothing else."
  }
  assert {
    condition = (
      aws_cloudwatch_event_target.notification_ingest.event_bus_name == aws_cloudwatch_event_bus.notifications.name &&
      aws_cloudwatch_event_target.notification_ingest.arn == "arn:aws:lambda:us-east-1:123456789012:function:notification-ingest" &&
      aws_lambda_permission.notification_ingest.function_name == "notification-ingest" &&
      aws_lambda_permission.notification_ingest.principal == "events.amazonaws.com" &&
      aws_lambda_permission.notification_ingest.source_arn == aws_cloudwatch_event_rule.notification_ingest.arn
    )
    error_message = "The rule must hand the requests to the writer, and only this rule may invoke it."
  }
  assert {
    condition = (
      aws_cloudwatch_event_target.notification_ingest.retry_policy[0].maximum_event_age_in_seconds == local.notification_ingest_delivery_seconds &&
      aws_lambda_function_event_invoke_config.notification_ingest.maximum_event_age_in_seconds == local.notification_ingest_retry_seconds &&
      aws_lambda_function_event_invoke_config.notification_ingest.maximum_retry_attempts == 2
    )
    error_message = "The bus and the function must give a request up after the delivery time and the retry time of this module: scripts/test/terraform-hardening.test.mjs holds their sum below the time after which a redaction is repeated."
  }
  assert {
    condition = (
      try(aws_cloudwatch_event_target.notification_ingest.dead_letter_config[0].arn, null) == aws_sqs_queue.notification_ingest_dlq.arn &&
      try(aws_lambda_function_event_invoke_config.notification_ingest.destination_config[0].on_failure[0].destination, null) == aws_sqs_queue.notification_ingest_dlq.arn &&
      aws_sqs_queue.notification_ingest_dlq.message_retention_seconds == 1209600
    )
    error_message = "A request the bus could not hand over and a request the writer gave up must both be moved to the dead-letter queue and stay there for 14 days."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_sqs_queue_policy.notification_ingest_dlq.policy).Statement :
      statement.Principal == { Service = "events.amazonaws.com" } &&
      statement.Action == "sqs:SendMessage" &&
      statement.Resource == aws_sqs_queue.notification_ingest_dlq.arn &&
      statement.Condition.ArnEquals["aws:SourceArn"] == aws_cloudwatch_event_rule.notification_ingest.arn
    ])
    error_message = "Only the rule of the writer may send to the dead-letter queue as the event service."
  }
  assert {
    condition     = aws_sqs_queue.notification_ingest_dlq.sqs_managed_sse_enabled
    error_message = "Notification requests hold names and excerpts: the dead-letter queue must be encrypted at rest."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters.namespace == "AWS/SQS" &&
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters.metric_name == "ApproximateNumberOfMessagesVisible" &&
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters.dimensions.QueueName == aws_sqs_queue.notification_ingest_dlq.name &&
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.notification_ingest_dead_letters.threshold == 0
    )
    error_message = "A message in the dead-letter queue is a lost notification and must raise an alarm."
  }
  assert {
    condition = (
      local.notification_ingest_environment.NOTIFICATION_STORE_TABLE == var.notification_store_table_name &&
      local.notification_ingest_environment.NOTIFICATION_SETTINGS_TABLE == var.notification_settings_table_name
    )
    error_message = "The writer must know the notification store and the notification settings table."
  }
}

run "gate_notices_reach_the_intents_function" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_module {
    target = module.intents_lambda
    outputs = {
      lambda_function_arn  = "arn:aws:lambda:us-east-1:123456789012:function:intents"
      lambda_function_name = "intents"
    }
  }
  # Computed values the assertions compare: the ARN of the bus, of the two rules and of the dead-letter queue.
  override_resource {
    target          = aws_cloudwatch_event_bus.notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:event-bus/test-test-events" }
  }
  override_resource {
    target          = aws_cloudwatch_event_rule.gate_notifications
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:rule/test-test-events/test-gate-notifications-test" }
  }
  override_resource {
    target          = aws_cloudwatch_event_rule.intents_attachment_created
    override_during = plan
    values          = { arn = "arn:aws:events:us-east-1:123456789012:rule/test-intents-attachment-created-test" }
  }
  override_resource {
    target          = aws_sqs_queue.intents_attachment_events_dlq
    override_during = plan
    values          = { arn = "arn:aws:sqs:us-east-1:123456789012:test-intents-attachment-events-dlq-test" }
  }
  plan_options {
    target = [
      aws_iam_role_policy.gate_notifications,
      aws_cloudwatch_event_target.gate_notifications,
      aws_lambda_permission.gate_notifications,
      aws_sqs_queue_policy.intents_attachment_events_dlq,
      aws_cloudwatch_metric_alarm.intents_dead_letters,
    ]
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.intents_dead_letters.namespace == "AWS/SQS" &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.metric_name == "ApproximateNumberOfMessagesVisible" &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.dimensions.QueueName == aws_sqs_queue.intents_attachment_events_dlq.name &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.statistic == "Maximum" &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.period == 300 &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.threshold == 0 &&
      aws_cloudwatch_metric_alarm.intents_dead_letters.treat_missing_data == "notBreaching"
    )
    error_message = "Any message in the intents dead-letter queue (a gate notice, an attachment event or a failed scheduled run) must raise an alarm within five minutes: nothing else reads that queue."
  }
  assert {
    condition = (
      length(coalesce(aws_cloudwatch_metric_alarm.intents_dead_letters.alarm_actions, [])) == 0 &&
      length(coalesce(aws_cloudwatch_metric_alarm.intents_dead_letters.ok_actions, [])) == 0
    )
    error_message = "Without alarm_actions, the intents dead-letter alarm notifies no one, like every alarm of the platform."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.gate_notifications.event_bus_name == aws_cloudwatch_event_bus.notifications.name &&
      jsondecode(aws_cloudwatch_event_rule.gate_notifications.event_pattern) == {
        source        = [local.notification_request_source]
        "detail-type" = [local.gate_pending_detail_type]
      } &&
      local.gate_pending_detail_type != "notification.requested"
    )
    error_message = "The rule must match the gate notices on the event bus and nothing else: a notification request must not reach the intents function."
  }
  assert {
    condition = (
      aws_cloudwatch_event_target.gate_notifications.event_bus_name == aws_cloudwatch_event_bus.notifications.name &&
      aws_cloudwatch_event_target.gate_notifications.arn == "arn:aws:lambda:us-east-1:123456789012:function:intents" &&
      aws_lambda_permission.gate_notifications.function_name == "intents" &&
      aws_lambda_permission.gate_notifications.principal == "events.amazonaws.com" &&
      aws_lambda_permission.gate_notifications.source_arn == aws_cloudwatch_event_rule.gate_notifications.arn
    )
    error_message = "The rule must hand the gate notices to the intents function, which owns the rule of who may act on a gate."
  }
  assert {
    condition = (
      aws_cloudwatch_event_target.gate_notifications.retry_policy[0].maximum_event_age_in_seconds == local.gate_notification_delivery_seconds &&
      try(aws_cloudwatch_event_target.gate_notifications.dead_letter_config[0].arn, null) == aws_sqs_queue.intents_attachment_events_dlq.arn
    )
    error_message = "A gate notice the bus could not hand over within the delivery time must be moved to the dead-letter queue of the intents function."
  }
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_sqs_queue_policy.intents_attachment_events_dlq.policy).Statement :
      statement.Principal == { Service = "events.amazonaws.com" } &&
      statement.Action == "sqs:SendMessage" &&
      sort(flatten([statement.Condition.ArnEquals["aws:SourceArn"]])) == sort([
        aws_cloudwatch_event_rule.intents_attachment_created.arn,
        aws_cloudwatch_event_rule.gate_notifications.arn,
      ])
    ])
    error_message = "The two rules that hand events to the intents function, and no other rule, may send to its dead-letter queue as the event service."
  }
  assert {
    condition = (
      join(",", sort(keys(aws_iam_role_policy.gate_notifications))) == "intents,v2_orchestrator" &&
      alltrue([
        for name, detail_type in {
          v2_orchestrator = "notification.gate-pending"
          intents         = "notification.requested"
        } :
        jsondecode(aws_iam_role_policy.gate_notifications[name].policy).Statement == [{
          Effect   = "Allow"
          Action   = ["events:PutEvents"]
          Resource = aws_cloudwatch_event_bus.notifications.arn
          Condition = {
            "ForAllValues:StringEquals" = {
              "events:source"      = ["collaborative-ai-dlc.internal"]
              "events:detail-type" = [detail_type]
            }
            Null = { "events:source" = "false", "events:detail-type" = "false" }
          }
        }]
      ])
    )
    error_message = "The orchestrator may put only gate notices on the event bus, and the intents function only notification requests: nobody else gains the permission."
  }
  assert {
    condition = (
      !contains(keys(local.membership_readers), "v2_orchestrator") &&
      !contains(local.sso_claim_readers, "v2_orchestrator")
    )
    error_message = "The orchestrator must not read memberships or sign-in claims: the intents function works out who may act on a gate."
  }
  assert {
    condition     = local.intents_environment.NOTIFICATION_REQUEST_BUS == aws_cloudwatch_event_bus.notifications.name
    error_message = "The intents function must know the event bus its notification requests go to."
  }
}

run "intents_dead_letter_alarm_notifies_configured_actions" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    alarm_actions = ["arn:aws:sns:us-east-1:123456789012:ops-alerts"]
  }
  plan_options {
    target = [aws_cloudwatch_metric_alarm.intents_dead_letters]
  }
  assert {
    condition = (
      tolist(aws_cloudwatch_metric_alarm.intents_dead_letters.alarm_actions) == tolist(["arn:aws:sns:us-east-1:123456789012:ops-alerts"]) &&
      tolist(aws_cloudwatch_metric_alarm.intents_dead_letters.ok_actions) == tolist(["arn:aws:sns:us-east-1:123456789012:ops-alerts"])
    )
    error_message = "The intents dead-letter alarm must notify the configured actions when it fires and when it recovers, like every alarm of the platform."
  }
}

run "notification_delivery_reads_the_stream_and_sends_on_configured_channels" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_resource {
    target          = aws_secretsmanager_secret.slack_app
    override_during = plan
    values          = { arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:slack-app-test" }
  }
  override_resource {
    target          = aws_secretsmanager_secret.slack_tokens
    override_during = plan
    values          = { arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:slack-tokens-test" }
  }
  variables {
    connections_table_arn   = "arn:aws:dynamodb:us-east-1:123456789012:table/connections"
    websocket_execution_arn = "arn:aws:execute-api:us-east-1:123456789012:ws123"
  }
  override_module {
    target = module.notification_delivery_lambda
    outputs = {
      lambda_function_arn  = "arn:aws:lambda:us-east-1:123456789012:function:notification-delivery"
      lambda_function_name = "notification-delivery"
    }
  }
  override_resource {
    target          = aws_sqs_queue.notification_delivery_dlq
    override_during = plan
    values          = { arn = "arn:aws:sqs:us-east-1:123456789012:test-notification-delivery-dlq-test" }
  }
  plan_options {
    target = [
      aws_iam_role_policy.notification_delivery,
      aws_lambda_event_source_mapping.notification_delivery,
    ]
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), "${var.notification_store_table_arn}/stream/*")
    ]))) == "dynamodb:DescribeStream,dynamodb:GetRecords,dynamodb:GetShardIterator,dynamodb:ListStreams"
    error_message = "The delivery function reads the stream of the notification store."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_store_table_arn)
    ])) == "dynamodb:GetItem,dynamodb:UpdateItem"
    error_message = "The delivery function reads a notification and reserves its Slack attempt, without delete or list access."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.notification_settings_table_arn) && !can(statement.Condition)
    ])) == "dynamodb:GetItem"
    error_message = "The delivery function reads the channels of a recipient and must not change a setting."
  }
  assert {
    condition = [
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement :
      { actions = join(",", statement.Action), partitions = join(",", statement.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"]) }
      if contains(flatten([statement.Resource]), var.notification_settings_table_arn) && can(statement.Condition["ForAllValues:StringLike"])
    ] == [{ actions = "dynamodb:Query,dynamodb:DeleteItem", partitions = "user#*" }]
    error_message = "Browser push lists the devices of a recipient and removes one that is gone, in the partition of a person only: the item of the platform stays out of reach."
  }
  assert {
    condition = [
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement :
      { actions = join(",", statement.Action), partitions = join(",", statement.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"]) }
      if contains(flatten([statement.Resource]), var.notification_settings_table_arn) && can(statement.Condition["ForAllValues:StringEquals"])
    ] == [{ actions = "dynamodb:UpdateItem", partitions = "platform" }]
    error_message = "Slack may update its platform connection during token refresh, but must not write personal or space settings."
  }
  assert {
    condition = (
      join(",", sort(flatten([
        for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
        if contains(flatten([statement.Resource]), aws_secretsmanager_secret.slack_app.arn)
      ]))) == "secretsmanager:GetSecretValue" &&
      join(",", sort(flatten([
        for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
        if contains(flatten([statement.Resource]), aws_secretsmanager_secret.slack_tokens.arn)
      ]))) == "secretsmanager:GetSecretValue,secretsmanager:PutSecretValue"
    )
    error_message = "Slack delivery may read app credentials and rotate the bot token, but must not change app credentials."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), local.notification_vapid_private_key_arn)
    ])) == "ssm:GetParameter"
    error_message = "The delivery function reads the private key of browser push and must not write it."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
      if anytrue([for resource in flatten([statement.Resource]) : startswith(resource, var.connections_table_arn)])
    ])) == "dynamodb:Query"
    error_message = "The delivery function may only query the connections of a channel."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : alltrue([
        for resource in flatten([statement.Resource]) : contains([
          "${var.notification_store_table_arn}/stream/*",
          var.access_table_arn,
          aws_secretsmanager_secret.slack_app.arn,
          aws_secretsmanager_secret.slack_tokens.arn,
          var.notification_store_table_arn,
          var.notification_settings_table_arn,
          local.notification_vapid_private_key_arn,
          "${var.connections_table_arn}/index/DocumentIdIndex",
          "${var.websocket_execution_arn}/*",
          aws_sqs_queue.notification_delivery_dlq.arn,
        ], resource)
      ])
    ])
    error_message = "The role of the delivery function must hold no permission outside the stream and the table of the notification store, the settings, the private key of browser push, the channel index of the connections, the WebSocket API and its dead-letter queue."
  }
  assert {
    condition = (
      join(",", flatten([
        for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
        if contains(flatten([statement.Resource]), aws_sqs_queue.notification_delivery_dlq.arn)
      ])) == "sqs:SendMessage" &&
      aws_lambda_event_source_mapping.notification_delivery.destination_config[0].on_failure[0].destination_arn == aws_sqs_queue.notification_delivery_dlq.arn
    )
    error_message = "A batch the delivery function gives up must be described in its dead-letter queue, which the role may only send to."
  }
  assert {
    condition = (
      aws_sqs_queue.notification_delivery_dlq.sqs_managed_sse_enabled == true &&
      aws_sqs_queue.notification_delivery_dlq.kms_master_key_id == null
    )
    error_message = "Like the other dead-letter queues, the queue of the delivery function is encrypted with the key of SQS: its messages hold no notification."
  }
  assert {
    condition     = aws_sqs_queue.notification_delivery_dlq.message_retention_seconds == 4 * 24 * 3600
    error_message = "The dead-letter queue of the delivery function keeps a message for 4 days: it cannot be replayed after the 24 hours of the stream."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_delivery.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), "${var.websocket_execution_arn}/*")
    ])) == "execute-api:ManageConnections"
    error_message = "The in-app channel sends a notification to the open applications of a person over the WebSocket API."
  }
  assert {
    condition = (
      aws_lambda_event_source_mapping.notification_delivery.event_source_arn == var.notification_store_stream_arn &&
      aws_lambda_event_source_mapping.notification_delivery.function_name == "arn:aws:lambda:us-east-1:123456789012:function:notification-delivery" &&
      aws_lambda_event_source_mapping.notification_delivery.starting_position == "LATEST" &&
      join(",", aws_lambda_event_source_mapping.notification_delivery.function_response_types) == "ReportBatchItemFailures"
    )
    error_message = "The delivery function must run on the stream of the notification store, from the records written after it exists, and return only the failed records to it."
  }
  assert {
    condition = (
      length(aws_lambda_event_source_mapping.notification_delivery.filter_criteria[0].filter) == 2 &&
      alltrue([
        for pattern in jsondecode(file("./modules/api/lambda/notification-delivery-stream-filters.json")) :
        contains([
          for filter in aws_lambda_event_source_mapping.notification_delivery.filter_criteria[0].filter : jsondecode(filter.pattern)
        ], pattern)
      ])
    )
    error_message = "The stream must reach the delivery function through the filters of notification-delivery-stream-filters.json, which lambda/notification-delivery/test/stream-filter.test.js checks against the records of the store."
  }
  assert {
    condition = (
      aws_lambda_event_source_mapping.notification_delivery.maximum_retry_attempts >= 0 &&
      aws_lambda_event_source_mapping.notification_delivery.maximum_retry_attempts <= 5 &&
      aws_lambda_event_source_mapping.notification_delivery.maximum_record_age_in_seconds > 0 &&
      aws_lambda_event_source_mapping.notification_delivery.maximum_record_age_in_seconds <= 900
    )
    error_message = "A record that keeps failing must be given up after a few attempts: without a limit it holds back every notification after it for a day."
  }
  assert {
    condition = (
      local.notification_delivery_environment.NOTIFICATION_STORE_TABLE == var.notification_store_table_name &&
      local.notification_delivery_environment.NOTIFICATION_SETTINGS_TABLE == var.notification_settings_table_name &&
      local.notification_delivery_environment.SLACK_APP_SECRET_ARN == aws_secretsmanager_secret.slack_app.arn &&
      local.notification_delivery_environment.SLACK_TOKEN_SECRET_ARN == aws_secretsmanager_secret.slack_tokens.arn &&
      local.notification_delivery_environment.PLATFORM_URL == var.application_url &&
      local.notification_delivery_environment.ACCESS_TABLE == var.access_table_name &&
      local.notification_delivery_environment.CONNECTIONS_TABLE == var.connections_table_name &&
      local.notification_delivery_environment.WEBSOCKET_ENDPOINT == var.websocket_api_endpoint_https &&
      local.notification_delivery_environment.NOTIFICATION_VAPID_PRIVATE_KEY_PARAMETER == "/test/test/notifications/web-push/vapid-private-key"
    )
    error_message = "The delivery function must know the notification store table, the notification settings table, the connections table, the WebSocket endpoint and the parameter of the private key of browser push."
  }
}

run "lost_notifications_raise_alarms" {
  command = plan
  module { source = "./modules/api/lambda" }
  override_module {
    target = module.notification_delivery_lambda
    outputs = {
      lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:notification-delivery"
      lambda_function_name             = "notification-delivery"
      lambda_cloudwatch_log_group_name = "/aws/lambda/notification-delivery"
    }
  }
  override_module {
    target = module.intents_lambda
    outputs = {
      lambda_function_name             = "intents"
      lambda_cloudwatch_log_group_name = "/aws/lambda/intents"
    }
  }
  override_module {
    target = module.v2_orchestrator_lambda
    outputs = {
      lambda_function_name             = "v2-orchestrator"
      lambda_cloudwatch_log_group_name = "/aws/lambda/v2-orchestrator"
    }
  }
  plan_options {
    target = [
      aws_cloudwatch_log_metric_filter.notification_log,
      aws_cloudwatch_metric_alarm.notification_log,
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters,
      aws_cloudwatch_metric_alarm.notification_delivery_iterator_age,
      aws_cloudwatch_metric_alarm.notification_delivery_errors,
    ]
  }
  assert {
    condition = {
      for key, filter in aws_cloudwatch_log_metric_filter.notification_log :
      key => { log_group = filter.log_group_name, pattern = filter.pattern }
      } == {
      delivery-failed                     = { log_group = "/aws/lambda/notification-delivery", pattern = "{ $.event = \"NotificationDeliveryFailed\" }" }
      delivery-not-recorded               = { log_group = "/aws/lambda/notification-delivery", pattern = "{ $.event = \"NotificationDeliveryNotRecorded\" }" }
      slack-failed                        = { log_group = "/aws/lambda/notification-delivery", pattern = "{ $.event = \"NotificationSlackFailed\" }" }
      slack-connection-failed             = { log_group = "/aws/lambda/notification-delivery", pattern = "{ $.event = \"NotificationSlackConnectionFailed\" }" }
      gate-notice-not-published           = { log_group = "/aws/lambda/v2-orchestrator", pattern = "{ $.event = \"GatePendingNoticeNotPublished\" }" }
      gate-notifications-failed           = { log_group = "/aws/lambda/intents", pattern = "{ $.event = \"GateNotificationsFailed\" && $.rejected IS TRUE }" }
      gate-notice-rejected                = { log_group = "/aws/lambda/intents", pattern = "{ $.event = \"GateNotificationNoticeRejected\" }" }
      discussion-publish-failed           = { log_group = "/aws/lambda/discussions", pattern = "{ $.event = \"DiscussionNotificationPublishFailed\" && $.dropped IS TRUE }" }
      discussion-redaction-publish-failed = { log_group = "/aws/lambda/discussions", pattern = "{ $.event = \"DiscussionNotificationPublishFailed\" && $.dropped IS FALSE }" }
    }
    error_message = "Each log line of a notification that may be lost or sent twice must be counted in the log group of the function that writes it; a gate request or a discussion request only when it is given up (rejected or dropped), and the requests of a redaction (dropped: false) apart, since they are tried again."
  }
  assert {
    condition = alltrue([
      for key, alarm in aws_cloudwatch_metric_alarm.notification_log :
      alarm.metric_name == aws_cloudwatch_log_metric_filter.notification_log[key].metric_transformation[0].name &&
      alarm.namespace == aws_cloudwatch_log_metric_filter.notification_log[key].metric_transformation[0].namespace &&
      alarm.threshold == 1 &&
      alarm.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      alarm.treat_missing_data == "notBreaching"
    ])
    error_message = "A log line of a lost notification must raise its alarm."
  }
  assert {
    condition = {
      for key, alarm in aws_cloudwatch_metric_alarm.notification_log :
      key => "${alarm.datapoints_to_alarm} of ${alarm.evaluation_periods}" if alarm.evaluation_periods != 1 || alarm.datapoints_to_alarm != 1
    } == { delivery-failed = "2 of 3", discussion-redaction-publish-failed = "2 of 9" }
    error_message = "A failed delivery and the requests of a redaction are tried again, so only failures that go on raise their alarms (the window of the redaction alarm holds two retries of the recovery pass); every other log line raises its alarm at once."
  }
  assert {
    condition = length(distinct([
      for filter in aws_cloudwatch_log_metric_filter.notification_log : "${filter.log_group_name} ${filter.name}"
    ])) == length(aws_cloudwatch_log_metric_filter.notification_log)
    error_message = "Two filters of the same log group must not share a name: the second would replace the first, and its alarm would stay quiet."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters.namespace == "AWS/SQS" &&
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters.metric_name == "NumberOfMessagesSent" &&
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters.dimensions.QueueName == aws_sqs_queue.notification_delivery_dlq.name &&
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters.threshold == 0
    )
    error_message = "Each batch the delivery function gives up must raise the dead-letter alarm, which clears by itself."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.notification_delivery_iterator_age.metric_name == "IteratorAge" &&
      aws_cloudwatch_metric_alarm.notification_delivery_iterator_age.dimensions.FunctionName == "notification-delivery" &&
      aws_cloudwatch_metric_alarm.notification_delivery_iterator_age.threshold < local.notification_delivery_record_age_seconds * 1000 &&
      aws_cloudwatch_metric_alarm.notification_delivery_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.notification_delivery_errors.dimensions.FunctionName == "notification-delivery"
    )
    error_message = "The delivery function must raise an alarm when it falls behind the stream before its records are left out, and when a batch fails."
  }
  assert {
    condition = alltrue([
      for alarm in concat(values(aws_cloudwatch_metric_alarm.notification_log), [
        aws_cloudwatch_metric_alarm.notification_delivery_dead_letters,
        aws_cloudwatch_metric_alarm.notification_delivery_iterator_age,
        aws_cloudwatch_metric_alarm.notification_delivery_errors,
      ]) : length(coalesce(alarm.alarm_actions, [])) == 0 && length(coalesce(alarm.ok_actions, [])) == 0
    ])
    error_message = "Without alarm_actions, the notification alarms notify no one, as before the setting existed."
  }
}

run "notification_alarms_notify_configured_actions" {
  command = plan
  module { source = "./modules/api/lambda" }
  variables {
    alarm_actions = ["arn:aws:sns:us-east-1:123456789012:ops-alerts"]
  }
  override_module {
    target = module.notification_delivery_lambda
    outputs = {
      lambda_function_arn              = "arn:aws:lambda:us-east-1:123456789012:function:notification-delivery"
      lambda_function_name             = "notification-delivery"
      lambda_cloudwatch_log_group_name = "/aws/lambda/notification-delivery"
    }
  }
  override_module {
    target = module.intents_lambda
    outputs = {
      lambda_function_name             = "intents"
      lambda_cloudwatch_log_group_name = "/aws/lambda/intents"
    }
  }
  override_module {
    target = module.v2_orchestrator_lambda
    outputs = {
      lambda_function_name             = "v2-orchestrator"
      lambda_cloudwatch_log_group_name = "/aws/lambda/v2-orchestrator"
    }
  }
  plan_options {
    target = [
      aws_cloudwatch_metric_alarm.notification_log,
      aws_cloudwatch_metric_alarm.notification_delivery_dead_letters,
      aws_cloudwatch_metric_alarm.notification_delivery_iterator_age,
      aws_cloudwatch_metric_alarm.notification_delivery_errors,
    ]
  }
  assert {
    condition = length(aws_cloudwatch_metric_alarm.notification_log) == 9 && alltrue([
      for alarm in concat(values(aws_cloudwatch_metric_alarm.notification_log), [
        aws_cloudwatch_metric_alarm.notification_delivery_dead_letters,
        aws_cloudwatch_metric_alarm.notification_delivery_iterator_age,
        aws_cloudwatch_metric_alarm.notification_delivery_errors,
      ]) : tolist(alarm.alarm_actions) == var.alarm_actions && tolist(alarm.ok_actions) == var.alarm_actions
    ])
    error_message = "Every notification alarm must notify the configured actions when it fires and when it recovers."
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

run "notification_settings_service_reaches_settings_devices_slack_secrets_and_the_push_key_only" {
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
  override_resource {
    target          = aws_secretsmanager_secret.teams_app
    override_during = plan
    values = {
      arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:teams-app-test"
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
      aws_ssm_parameter.notification_vapid_private_key,
      aws_iam_role_policy.space_notification_settings_cleanup,
      module.notification_settings_lambda,
    ]
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement : statement.Action
      if !can(statement.Condition) && contains(flatten([statement.Resource]), var.notification_settings_table_arn)
    ]))) == "dynamodb:GetItem,dynamodb:PutItem,dynamodb:UpdateItem"
    error_message = "The Notification Settings service reads and writes single items of the table: no scan, and no delete or query outside the partition of a person."
  }
  assert {
    condition = [
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement :
      { actions = join(",", statement.Action), partitions = join(",", statement.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"]) }
      if can(statement.Condition) && contains(flatten([statement.Resource]), var.notification_settings_table_arn)
    ] == [{ actions = "dynamodb:Query,dynamodb:DeleteItem", partitions = "user#*" }]
    error_message = "The devices of browser push are listed and removed in the partition of a person only: the item of the platform stays out of reach."
  }
  assert {
    condition = join(",", flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), local.notification_vapid_private_key_arn)
    ])) == "ssm:PutParameter"
    error_message = "The Notification Settings service stores the private key of browser push and must not read it back."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement : alltrue([
        for resource in flatten([statement.Resource]) : contains([
          var.notification_settings_table_arn,
          var.access_table_arn,
          local.notification_vapid_private_key_arn,
          aws_secretsmanager_secret.slack_app.arn,
          aws_secretsmanager_secret.slack_tokens.arn,
          aws_secretsmanager_secret.teams_app.arn,
        ], resource)
      ])
    ])
    error_message = "The role of the Notification Settings service must hold no permission outside the notification settings and membership tables, the private key of browser push, the two Slack secrets and the Teams secret."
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
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement :
      toset(statement.Action) == toset(["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"])
      if contains(flatten([statement.Resource]), aws_secretsmanager_secret.teams_app.arn)
    ])
    error_message = "The Teams secret allows reading and writing versions, not listing or deleting secrets."
  }
  assert {
    condition     = local.notification_settings_environment.TEAMS_APP_SECRET_ARN == aws_secretsmanager_secret.teams_app.arn
    error_message = "Teams must use its dedicated secret."
  }
  assert {
    condition     = local.notification_settings_environment.TEAMS_ACCOUNT_REDIRECT_URI == "${var.application_url}/teams/account/callback"
    error_message = "Linking a Microsoft account must return to the account callback page of the platform."
  }
  assert {
    condition = (
      aws_ssm_parameter.notification_vapid_private_key.type == "SecureString" &&
      aws_ssm_parameter.notification_vapid_private_key.name == "/test/test/notifications/web-push/vapid-private-key" &&
      local.notification_vapid_private_key_arn == "arn:aws:ssm:us-east-1:123456789012:parameter/test/test/notifications/web-push/vapid-private-key" &&
      local.notification_settings_environment.NOTIFICATION_VAPID_PRIVATE_KEY_PARAMETER == aws_ssm_parameter.notification_vapid_private_key.name
    )
    error_message = "The private key of browser push is an encrypted parameter, and the service must know its name."
  }
  assert {
    condition = join(",", sort(flatten([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement : statement.Action
      if contains(flatten([statement.Resource]), var.access_table_arn)
    ]))) == "dynamodb:ConditionCheckItem,dynamodb:GetItem"
    error_message = "The settings service may read membership and check Owner access atomically, but must not change it."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.notification_settings.policy).Statement :
      statement.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"] == ["SPACE#*"]
      if contains(flatten([statement.Resource]), var.access_table_arn)
    ])
    error_message = "Notification Settings may access only space memberships, never raw user SSO claims."
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.space_notification_settings_cleanup.policy).Statement :
      statement.Action == ["dynamodb:DeleteItem"] &&
      statement.Resource == var.notification_settings_table_arn &&
      statement.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"] == ["space#*"]
    ])
    error_message = "Space deletion may remove space settings only, never personal or platform settings."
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
      local.notification_settings_environment.SLACK_REDIRECT_URI == "${var.application_url}/slack/callback" &&
      local.notification_settings_environment.SLACK_ACCOUNT_REDIRECT_URI == "${var.application_url}/slack/account/callback"
    )
    error_message = "Slack must use its dedicated secrets and the canonical platform callback."
  }
  assert {
    condition     = local.notification_settings_environment.ACCESS_TABLE == var.access_table_name
    error_message = "The settings service needs the membership table for space authorization."
  }
}
