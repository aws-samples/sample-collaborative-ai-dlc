output "agents_orchestrator_role_arn" {
  description = "ARN of the IAM role for the agents Lambda (most privileged: Neptune + DDB + SSM + AgentCore invoke). Consumed by the api module to wire the agents_lambda created in api/agents.tf."
  value       = aws_iam_role.agents_orchestrator.arn
  depends_on  = [aws_iam_role_policy.agents_orchestrator, aws_iam_role_policy.stage_role_setting]
}

output "lambda_security_group_id" {
  description = "Security group ID for Lambda functions"
  value       = aws_security_group.lambda.id
}

output "projects_lambda_arn" {
  description = "ARN of the projects Lambda function"
  value       = module.projects_lambda.lambda_function_arn
}

output "projects_lambda_invoke_arn" {
  description = "Invoke ARN of the projects Lambda function"
  value       = module.projects_lambda.lambda_function_invoke_arn
}

output "projects_lambda_name" {
  description = "Name of the projects Lambda function"
  value       = module.projects_lambda.lambda_function_name
}

output "users_lambda_arn" {
  description = "ARN of the users Lambda function"
  value       = module.users_lambda.lambda_function_arn
}

output "users_lambda_invoke_arn" {
  description = "Invoke ARN of the users Lambda function"
  value       = module.users_lambda.lambda_function_invoke_arn
}

output "users_lambda_name" {
  description = "Name of the users Lambda function"
  value       = module.users_lambda.lambda_function_name
}

output "sprints_lambda_arn" {
  value = module.sprints_lambda.lambda_function_arn
}
output "sprints_lambda_invoke_arn" {
  value = module.sprints_lambda.lambda_function_invoke_arn
}
output "sprints_lambda_name" {
  value = module.sprints_lambda.lambda_function_name
}

output "requirements_lambda_arn" {
  value = module.requirements_lambda.lambda_function_arn
}
output "requirements_lambda_invoke_arn" {
  value = module.requirements_lambda.lambda_function_invoke_arn
}
output "requirements_lambda_name" {
  value = module.requirements_lambda.lambda_function_name
}

output "user_stories_lambda_arn" {
  value = module.user_stories_lambda.lambda_function_arn
}
output "user_stories_lambda_invoke_arn" {
  value = module.user_stories_lambda.lambda_function_invoke_arn
}
output "user_stories_lambda_name" {
  value = module.user_stories_lambda.lambda_function_name
}

output "tasks_lambda_arn" {
  value = module.tasks_lambda.lambda_function_arn
}
output "tasks_lambda_invoke_arn" {
  value = module.tasks_lambda.lambda_function_invoke_arn
}
output "tasks_lambda_name" {
  value = module.tasks_lambda.lambda_function_name
}

output "code_files_lambda_arn" {
  value = module.code_files_lambda.lambda_function_arn
}
output "code_files_lambda_invoke_arn" {
  value = module.code_files_lambda.lambda_function_invoke_arn
}
output "code_files_lambda_name" {
  value = module.code_files_lambda.lambda_function_name
}

output "reviews_lambda_arn" {
  value = module.reviews_lambda.lambda_function_arn
}
output "reviews_lambda_invoke_arn" {
  value = module.reviews_lambda.lambda_function_invoke_arn
}
output "reviews_lambda_name" {
  value = module.reviews_lambda.lambda_function_name
}

output "questions_lambda_arn" {
  value = module.questions_lambda.lambda_function_arn
}
output "questions_lambda_invoke_arn" {
  value = module.questions_lambda.lambda_function_invoke_arn
}
output "questions_lambda_name" {
  value = module.questions_lambda.lambda_function_name
}

output "sprint_graph_lambda_arn" {
  value = module.sprint_graph_lambda.lambda_function_arn
}
output "sprint_graph_lambda_invoke_arn" {
  value = module.sprint_graph_lambda.lambda_function_invoke_arn
}
output "sprint_graph_lambda_name" {
  value = module.sprint_graph_lambda.lambda_function_name
}

output "general_info_lambda_arn" {
  value = module.general_info_lambda.lambda_function_arn
}
output "general_info_lambda_invoke_arn" {
  value = module.general_info_lambda.lambda_function_invoke_arn
}
output "general_info_lambda_name" {
  value = module.general_info_lambda.lambda_function_name
}

output "github_lambda_arn" {
  description = "ARN of the github Lambda function"
  value       = module.github_lambda.lambda_function_arn
}

output "github_lambda_invoke_arn" {
  description = "Invoke ARN of the github Lambda function"
  value       = module.github_lambda.lambda_function_invoke_arn
}

output "github_lambda_name" {
  description = "Name of the github Lambda function"
  value       = module.github_lambda.lambda_function_name
}

output "gitlab_lambda_arn" {
  description = "ARN of the gitlab Lambda function"
  value       = module.gitlab_lambda.lambda_function_arn
}

output "gitlab_lambda_invoke_arn" {
  description = "Invoke ARN of the gitlab Lambda function"
  value       = module.gitlab_lambda.lambda_function_invoke_arn
}

output "gitlab_lambda_name" {
  description = "Name of the gitlab Lambda function"
  value       = module.gitlab_lambda.lambda_function_name
}

output "bitbucket_lambda_arn" {
  description = "ARN of the bitbucket Lambda function"
  value       = module.bitbucket_lambda.lambda_function_arn
}

output "bitbucket_lambda_invoke_arn" {
  description = "Invoke ARN of the bitbucket Lambda function"
  value       = module.bitbucket_lambda.lambda_function_invoke_arn
}

output "bitbucket_lambda_name" {
  description = "Name of the bitbucket Lambda function"
  value       = module.bitbucket_lambda.lambda_function_name
}

output "codecommit_lambda_arn" {
  description = "ARN of the codecommit Lambda function"
  value       = module.codecommit_lambda.lambda_function_arn
}

output "codecommit_lambda_invoke_arn" {
  description = "Invoke ARN of the codecommit Lambda function"
  value       = module.codecommit_lambda.lambda_function_invoke_arn
}

output "codecommit_lambda_name" {
  description = "Name of the codecommit Lambda function"
  value       = module.codecommit_lambda.lambda_function_name
}

output "codecommit_platform_principals" {
  description = "Execution role ARNs a tenant CodeCommit access role must trust (comma-separated)"
  value       = local.codecommit_platform_principals
}

output "source_control_lambda_arn" {
  description = "ARN of the project source-control Lambda"
  value       = module.source_control_lambda.lambda_function_arn
}

output "source_control_lambda_invoke_arn" {
  description = "Invoke ARN of the project source-control Lambda"
  value       = module.source_control_lambda.lambda_function_invoke_arn
}

output "source_control_lambda_name" {
  description = "Name of the project source-control Lambda"
  value       = module.source_control_lambda.lambda_function_name
}

output "credential_broker_lambda_arn" {
  description = "ARN of the AgentCore-only credential broker"
  value       = module.credential_broker_lambda.lambda_function_arn
}

output "credential_broker_lambda_name" {
  description = "Name of the AgentCore-only credential broker"
  value       = module.credential_broker_lambda.lambda_function_name
}

output "trackers_lambda_arn" {
  description = "ARN of the trackers Lambda function"
  value       = module.trackers_lambda.lambda_function_arn
}

output "trackers_lambda_invoke_arn" {
  description = "Invoke ARN of the trackers Lambda function"
  value       = module.trackers_lambda.lambda_function_invoke_arn
}

output "trackers_lambda_name" {
  description = "Name of the trackers Lambda function"
  value       = module.trackers_lambda.lambda_function_name
}

output "timeline_events_lambda_arn" {
  value = module.timeline_events_lambda.lambda_function_arn
}
output "timeline_events_lambda_invoke_arn" {
  value = module.timeline_events_lambda.lambda_function_invoke_arn
}
output "timeline_events_lambda_name" {
  value = module.timeline_events_lambda.lambda_function_name
}

output "purge_neptune_lambda_name" {
  value = module.purge_neptune_lambda.lambda_function_name
}

output "migrate_tracker_fields_lambda_name" {
  description = "Name of the one-shot tracker-fields migration Lambda. Invoke via `aws lambda invoke` after deploy; see lambda/migrate-tracker-fields/index.js for the payload contract."
  value       = module.migrate_tracker_fields_lambda.lambda_function_name
}

output "building_blocks_lambda_invoke_arn" {
  description = "Invoke ARN of the building-blocks CRUD Lambda"
  value       = module.building_blocks_lambda.lambda_function_invoke_arn
}

output "building_blocks_lambda_name" {
  description = "Name of the building-blocks CRUD Lambda"
  value       = module.building_blocks_lambda.lambda_function_name
}

output "seed_blocks_lambda_name" {
  description = "Name of the seed and release-preparation Lambda used by the post-deploy catalog preparation step."
  value       = module.seed_blocks_lambda.lambda_function_name
}

output "workflows_lambda_invoke_arn" {
  description = "Invoke ARN of the workflows composition Lambda"
  value       = module.workflows_lambda.lambda_function_invoke_arn
}

output "workflows_lambda_name" {
  description = "Name of the workflows composition Lambda"
  value       = module.workflows_lambda.lambda_function_name
}

output "cognito_users_lambda_arn" {
  description = "ARN of the cognito-users Lambda function"
  value       = module.cognito_users_lambda.lambda_function_arn
}

output "cognito_users_lambda_invoke_arn" {
  description = "Invoke ARN of the cognito-users Lambda function"
  value       = module.cognito_users_lambda.lambda_function_invoke_arn
}

output "cognito_users_lambda_name" {
  description = "Name of the cognito-users Lambda function"
  value       = module.cognito_users_lambda.lambda_function_name
}

output "notifications_lambda_invoke_arn" {
  description = "Invoke ARN of the notifications Lambda function"
  value       = module.notifications_lambda.lambda_function_invoke_arn
}

output "notifications_lambda_name" {
  description = "Name of the notifications Lambda function"
  value       = module.notifications_lambda.lambda_function_name
}

output "notification_settings_lambda_invoke_arn" {
  description = "Invoke ARN of the notification-settings Lambda function"
  value       = module.notification_settings_lambda.lambda_function_invoke_arn
}

output "notification_settings_lambda_name" {
  description = "Name of the notification-settings Lambda function"
  value       = module.notification_settings_lambda.lambda_function_name
}

output "slack_interactions_lambda_invoke_arn" {
  description = "Invoke ARN of the slack-interactions Lambda function"
  value       = module.slack_interactions_lambda.lambda_function_invoke_arn
}

output "slack_interactions_lambda_name" {
  description = "Name of the slack-interactions Lambda function"
  value       = module.slack_interactions_lambda.lambda_function_name
}

output "discussions_lambda_invoke_arn" {
  description = "Invoke ARN of the discussions Lambda"
  value       = module.discussions_lambda.lambda_function_invoke_arn
}

output "discussions_lambda_name" {
  description = "Name of the discussions Lambda"
  value       = module.discussions_lambda.lambda_function_name
}

output "intents_lambda_arn" {
  value = module.intents_lambda.lambda_function_arn
}

output "intents_lambda_invoke_arn" {
  description = "Invoke ARN of the v2 intents Lambda"
  value       = module.intents_lambda.lambda_function_invoke_arn
}

output "intents_lambda_name" {
  description = "Name of the v2 intents Lambda"
  value       = module.intents_lambda.lambda_function_name
}

output "v2_orchestrator_lambda_arn" {
  description = "ARN of the v2 orchestrator durable Lambda"
  value       = module.v2_orchestrator_lambda.lambda_function_arn
}

output "v2_orchestrator_lambda_name" {
  description = "Name of the v2 orchestrator durable Lambda"
  value       = module.v2_orchestrator_lambda.lambda_function_name
}

output "v2_orchestrator_qualified_name" {
  description = "Qualified name of the v2 orchestrator durable Lambda"
  value       = "${module.v2_orchestrator_lambda.lambda_function_name}:${module.v2_orchestrator_alias.lambda_alias_name}"
}

output "v2_orchestrator_qualified_arn" {
  description = "Qualified ARN of the v2 orchestrator durable Lambda"
  value       = module.v2_orchestrator_alias.lambda_alias_arn
}

output "notification_event_bus_name" {
  description = "Notification event bus name, or empty when notification events are disabled"
  value       = local.notification_event_bus_name
}

output "notification_event_bus_arn" {
  description = "Notification event bus ARN, or empty when notification events are disabled"
  value       = var.notification_events_enabled ? aws_cloudwatch_event_bus.notifications.arn : ""
}

output "membership_access_table_name" {
  value      = var.access_table_name
  depends_on = [aws_lambda_invocation.membership_copy, aws_iam_role_policy.membership_read]
}

output "membership_migration_lambda_name" {
  value = module.membership_migration_lambda.lambda_function_name
}

output "azure_devops_lambda_arn" {
  description = "ARN of the azure_devops Lambda function"
  value       = module.azure_devops_lambda.lambda_function_arn
}

output "azure_devops_lambda_invoke_arn" {
  description = "Invoke ARN of the azure_devops Lambda function"
  value       = module.azure_devops_lambda.lambda_function_invoke_arn
}

output "azure_devops_lambda_name" {
  description = "Name of the azure_devops Lambda function"
  value       = module.azure_devops_lambda.lambda_function_name
}
