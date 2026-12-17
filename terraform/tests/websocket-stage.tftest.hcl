# The WebSocket stage keeps explicit throttling limits. Without them, an apply
# after any change to the stage's default route settings writes 0 and 0, and
# API Gateway rejects every live-updates connection with 429.
mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { region = "us-east-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
}

mock_provider "random" {}

variables {
  aws_sdk_ua_app_id       = "Collaborative_AI-DLC-test"
  project_name            = "test"
  environment             = "test"
  powertools_service_name = "test-realtime"
  powertools_log_level    = "INFO"
  cognito_user_pool_id    = "us-east-1_test"
  cognito_client_id       = "testclient"
  connections_table_name  = "test-connections"
  connections_table_arn   = "arn:aws:dynamodb:us-east-1:123456789012:table/test-connections"
  lambda_packages = {
    "ws-connection" = "builds/mock.zip"
    "ws-message"    = "builds/mock.zip"
    "ws-authorizer" = "builds/mock.zip"
  }
}

run "websocket_stage_has_explicit_throttling" {
  command = plan
  module { source = "./modules/realtime" }

  override_module {
    target  = module.connection_lambda
    outputs = { lambda_function_name = "test-ws-connection", lambda_function_invoke_arn = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:test-ws-connection/invocations" }
  }
  override_module {
    target  = module.message_lambda
    outputs = { lambda_function_name = "test-ws-message", lambda_function_invoke_arn = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:test-ws-message/invocations" }
  }
  override_module {
    target  = module.authorizer_lambda
    outputs = { lambda_function_name = "test-ws-authorizer", lambda_function_invoke_arn = "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:test-ws-authorizer/invocations" }
  }

  assert {
    condition     = length(aws_apigatewayv2_stage.main.default_route_settings) == 1
    error_message = "The WebSocket stage must declare default_route_settings, or an apply after drift writes zero throttling limits."
  }

  assert {
    condition     = try(one(aws_apigatewayv2_stage.main.default_route_settings).throttling_burst_limit > 0, false)
    error_message = "The WebSocket stage burst limit must be above 0; 0 rejects every connection with 429."
  }

  assert {
    condition     = try(one(aws_apigatewayv2_stage.main.default_route_settings).throttling_rate_limit > 0, false)
    error_message = "The WebSocket stage rate limit must be above 0; 0 rejects every connection with 429."
  }
}
