# Each API route that opens an AgentCore runtime session is throttled at the
# stage, with the defaults or the configured limits, and no other route is.

# Lambda zips come from modules/lambda-package, which builds them at plan time;
# lambda-packaging.tftest.hcl runs the real builds.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

mock_provider "aws" {}

variables {
  credential_broker_role_arn               = "arn:aws:iam::123456789012:role/credential-broker"
  aws_sdk_ua_app_id                        = "aws-sdk-ua-app-id"
  project_name                             = "project-name"
  powertools_service_name                  = "powertools-service-name"
  powertools_log_level                     = "INFO"
  powertools_log_event                     = false
  cognito_user_pool_arn                    = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_Test"
  projects_lambda_invoke_arn               = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:projects_lambda/invocations"
  projects_lambda_name                     = "projects-lambda-name"
  users_lambda_invoke_arn                  = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:users_lambda/invocations"
  users_lambda_name                        = "users-lambda-name"
  sprints_lambda_invoke_arn                = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:sprints_lambda/invocations"
  sprints_lambda_name                      = "sprints-lambda-name"
  requirements_lambda_invoke_arn           = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:requirements_lambda/invocations"
  requirements_lambda_name                 = "requirements-lambda-name"
  user_stories_lambda_invoke_arn           = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:user_stories_lambda/invocations"
  user_stories_lambda_name                 = "user-stories-lambda-name"
  tasks_lambda_invoke_arn                  = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:tasks_lambda/invocations"
  tasks_lambda_name                        = "tasks-lambda-name"
  general_info_lambda_invoke_arn           = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:general_info_lambda/invocations"
  general_info_lambda_name                 = "general-info-lambda-name"
  code_files_lambda_invoke_arn             = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:code_files_lambda/invocations"
  code_files_lambda_name                   = "code-files-lambda-name"
  reviews_lambda_invoke_arn                = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:reviews_lambda/invocations"
  reviews_lambda_name                      = "reviews-lambda-name"
  questions_lambda_invoke_arn              = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:questions_lambda/invocations"
  questions_lambda_name                    = "questions-lambda-name"
  sprint_graph_lambda_invoke_arn           = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:sprint_graph_lambda/invocations"
  sprint_graph_lambda_name                 = "sprint-graph-lambda-name"
  timeline_events_lambda_invoke_arn        = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:timeline_events_lambda/invocations"
  timeline_events_lambda_name              = "timeline-events-lambda-name"
  discussions_lambda_invoke_arn            = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:discussions_lambda/invocations"
  discussions_lambda_name                  = "discussions-lambda-name"
  building_blocks_lambda_invoke_arn        = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:building_blocks_lambda/invocations"
  building_blocks_lambda_name              = "building-blocks-lambda-name"
  workflows_lambda_invoke_arn              = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:workflows_lambda/invocations"
  workflows_lambda_name                    = "workflows-lambda-name"
  intents_lambda_invoke_arn                = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:intents_lambda/invocations"
  intents_lambda_name                      = "intents-lambda-name"
  environments_lambda_invoke_arn           = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:environments_lambda/invocations"
  environments_lambda_name                 = "environments-lambda-name"
  tools_lambda_invoke_arn                  = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:tools_lambda/invocations"
  tools_lambda_name                        = "tools-lambda-name"
  agent_credential_grant_secret_param_name = "agent-credential-grant-secret-param-name"
  bedrock_region                           = "us-east-1"
  environment_registry_table_name          = "environment-registry-table-name"
  runtime_compatibility_version            = "runtime-compatibility-version"
  cognito_users_lambda_invoke_arn          = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:cognito_users_lambda/invocations"
  cognito_users_lambda_name                = "cognito-users-lambda-name"
  notifications_lambda_invoke_arn          = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:notifications_lambda/invocations"
  notifications_lambda_name                = "notifications-lambda-name"
  notification_settings_lambda_invoke_arn  = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:notification_settings_lambda/invocations"
  notification_settings_lambda_name        = "notification-settings-lambda-name"
  api_gateway_account_id                   = "123456789012"
  v2_executions_table_name                 = "v2-executions-table-name"
  access_table_name                        = "access-table-name"
  environment                              = "test"
  github_lambda_invoke_arn                 = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:github-lambda/invocations"
  github_lambda_name                       = "github-lambda"
  gitlab_lambda_invoke_arn                 = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:gitlab-lambda/invocations"
  gitlab_lambda_name                       = "gitlab-lambda"
  bitbucket_lambda_invoke_arn              = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:bitbucket-lambda/invocations"
  source_control_lambda_invoke_arn         = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:source-control-lambda/invocations"
  bitbucket_lambda_name                    = "bitbucket-lambda"
  codecommit_lambda_invoke_arn             = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:codecommit-lambda/invocations"
  codecommit_lambda_name                   = "codecommit-lambda"
  source_control_lambda_name               = "source-control-lambda"
  trackers_lambda_invoke_arn               = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:trackers-lambda/invocations"
  trackers_lambda_name                     = "trackers-lambda"
  azure_devops_lambda_invoke_arn           = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:azure-devops-lambda/invocations"
  azure_devops_lambda_name                 = "azure-devops-lambda"
}

run "probe_routes_are_throttled_with_the_defaults" {
  command = plan
  module {
    source = "./modules/api"
  }

  assert {
    condition = toset(keys(aws_api_gateway_method_settings.probe_throttling)) == toset([
      "agent_capabilities", "project_agent_capabilities", "agent_verify_mcp", "agent_authentication_setup",
      "intent_compose", "discussion_assist",
    ])
    error_message = "Exactly the six routes that open a runtime session must be throttled."
  }

  assert {
    condition = alltrue([
      for setting in aws_api_gateway_method_settings.probe_throttling :
      setting.settings[0].throttling_rate_limit == 2 && setting.settings[0].throttling_burst_limit == 5
    ])
    error_message = "The default limit is 2 requests per second with a burst of 5."
  }

  assert {
    condition = (
      aws_api_gateway_method_settings.probe_throttling["agent_capabilities"].method_path == "api/agents/capabilities/GET" &&
      aws_api_gateway_method_settings.probe_throttling["project_agent_capabilities"].method_path == "api/projects/{projectId}/agent-capabilities/GET" &&
      aws_api_gateway_method_settings.probe_throttling["agent_verify_mcp"].method_path == "api/agents/verify-mcp/POST" &&
      aws_api_gateway_method_settings.probe_throttling["agent_authentication_setup"].method_path == "api/agents/authentication-setup/POST" &&
      aws_api_gateway_method_settings.probe_throttling["intent_compose"].method_path == "api/projects/{projectId}/intents/{intentId}/compose/POST" &&
      aws_api_gateway_method_settings.probe_throttling["discussion_assist"].method_path == "api/projects/{projectId}/intents/{intentId}/discussions/{discussionId}/assist/POST"
    )
    error_message = "Each setting must target its route and method on the stage."
  }
}

run "probe_limits_follow_the_variables" {
  command = plan
  module {
    source = "./modules/api"
  }
  variables {
    probe_throttling_rate_limit  = 10
    probe_throttling_burst_limit = 20
  }

  assert {
    condition = alltrue([
      for setting in aws_api_gateway_method_settings.probe_throttling :
      setting.settings[0].throttling_rate_limit == 10 && setting.settings[0].throttling_burst_limit == 20
    ])
    error_message = "The configured limits must apply to every throttled route."
  }
}

run "probe_limits_reject_a_zero_rate" {
  command = plan
  module {
    source = "./modules/api"
  }
  variables {
    probe_throttling_rate_limit = 0
  }

  expect_failures = [var.probe_throttling_rate_limit]
}

run "probe_limits_reject_a_fractional_burst" {
  command = plan
  module {
    source = "./modules/api"
  }
  variables {
    probe_throttling_burst_limit = 2.5
  }

  expect_failures = [var.probe_throttling_burst_limit]
}
