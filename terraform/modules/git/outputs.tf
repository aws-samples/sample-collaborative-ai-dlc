output "github_oauth_secret_arn" {
  value = aws_secretsmanager_secret.github_oauth.arn
}

output "github_oauth_secret_name" {
  value = aws_secretsmanager_secret.github_oauth.name
}

output "gitlab_oauth_secret_arn" {
  value = aws_secretsmanager_secret.gitlab_oauth.arn
}

output "gitlab_oauth_secret_name" {
  value = aws_secretsmanager_secret.gitlab_oauth.name
}

output "bitbucket_oauth_secret_arn" {
  value = aws_secretsmanager_secret.bitbucket_oauth.arn
}

output "bitbucket_oauth_secret_name" {
  value = aws_secretsmanager_secret.bitbucket_oauth.name
}

output "jira_oauth_secret_arn" {
  value = aws_secretsmanager_secret.jira_oauth.arn
}

output "jira_oauth_secret_name" {
  value = aws_secretsmanager_secret.jira_oauth.name
}

output "github_app_private_key_secret_arn" {
  value = aws_secretsmanager_secret.github_app_private_key.arn
}

output "github_app_private_key_secret_name" {
  value = aws_secretsmanager_secret.github_app_private_key.name
}

output "github_app_config_param_name" {
  value = aws_ssm_parameter.github_app_config.name
}

output "github_app_config_param_arn" {
  value = aws_ssm_parameter.github_app_config.arn
}

output "codecommit_connection_param_name" {
  value = aws_ssm_parameter.codecommit_connection.name
}

output "codecommit_connection_param_arn" {
  value = aws_ssm_parameter.codecommit_connection.arn
}

# "aidlc:<uuid>" — the platform external ID the tenant names in the trust
# policy of their repository access role. Consumed by the codecommit,
# source-control and credential-broker Lambda env (CODECOMMIT_EXTERNAL_ID).
output "codecommit_external_id" {
  value = "aidlc:${random_uuid.codecommit_external_id.result}"
}

output "git_connections_table_name" {
  value = aws_dynamodb_table.git_connections.name
}

output "git_connections_table_arn" {
  value = aws_dynamodb_table.git_connections.arn
}

output "git_provider_connections_table_name" {
  value = aws_dynamodb_table.git_provider_connections.name
}

output "git_provider_connections_table_arn" {
  value = aws_dynamodb_table.git_provider_connections.arn
}

output "source_control_bindings_table_name" {
  value = aws_dynamodb_table.source_control_bindings.name
}

output "source_control_bindings_table_arn" {
  value = aws_dynamodb_table.source_control_bindings.arn
}

output "tracker_connections_table_name" {
  value = aws_dynamodb_table.tracker_connections.name
}

output "tracker_connections_table_arn" {
  value = aws_dynamodb_table.tracker_connections.arn
}

output "azure_devops_oauth_secret_arn" {
  value = aws_secretsmanager_secret.azure_devops_oauth.arn
}

output "azure_devops_oauth_secret_name" {
  value = aws_secretsmanager_secret.azure_devops_oauth.name
}
