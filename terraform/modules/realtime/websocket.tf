# =============================================================================
# Partition-Aware Data Sources
# =============================================================================
data "aws_partition" "current" {}

locals {
  dns_suffix = data.aws_partition.current.dns_suffix
}

# WebSocket API Gateway
resource "aws_apigatewayv2_api" "websocket" {
  name                       = "${var.project_name}-ws-${var.environment}"
  protocol_type              = "WEBSOCKET"
  route_selection_expression = "$request.body.action"
}

# Cognito Authorizer for WebSocket
resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.websocket.id
  authorizer_type  = "REQUEST"
  authorizer_uri   = module.authorizer_lambda.lambda_function_invoke_arn
  identity_sources = ["route.request.querystring.token"]
  name             = "${var.project_name}-ws-authorizer"
}

# $connect route
resource "aws_apigatewayv2_route" "connect" {
  api_id             = aws_apigatewayv2_api.websocket.id
  route_key          = "$connect"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.cognito.id
  target             = "integrations/${aws_apigatewayv2_integration.connect.id}"
}

resource "aws_apigatewayv2_integration" "connect" {
  api_id             = aws_apigatewayv2_api.websocket.id
  integration_type   = "AWS_PROXY"
  integration_uri    = module.connection_lambda.lambda_function_invoke_arn
  integration_method = "POST"
}

# $disconnect route
resource "aws_apigatewayv2_route" "disconnect" {
  api_id    = aws_apigatewayv2_api.websocket.id
  route_key = "$disconnect"
  target    = "integrations/${aws_apigatewayv2_integration.disconnect.id}"
}

resource "aws_apigatewayv2_integration" "disconnect" {
  api_id             = aws_apigatewayv2_api.websocket.id
  integration_type   = "AWS_PROXY"
  integration_uri    = module.connection_lambda.lambda_function_invoke_arn
  integration_method = "POST"
}

# $default route
resource "aws_apigatewayv2_route" "default" {
  api_id    = aws_apigatewayv2_api.websocket.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.default.id}"
}

resource "aws_apigatewayv2_integration" "default" {
  api_id             = aws_apigatewayv2_api.websocket.id
  integration_type   = "AWS_PROXY"
  integration_uri    = module.message_lambda.lambda_function_invoke_arn
  integration_method = "POST"
}

# sync route
resource "aws_apigatewayv2_route" "sync" {
  api_id    = aws_apigatewayv2_api.websocket.id
  route_key = "sync"
  target    = "integrations/${aws_apigatewayv2_integration.default.id}"
}

# notification route
resource "aws_apigatewayv2_route" "notification" {
  api_id    = aws_apigatewayv2_api.websocket.id
  route_key = "notification"
  target    = "integrations/${aws_apigatewayv2_integration.default.id}"
}

# CloudWatch Log Group for WebSocket API access logs
resource "aws_cloudwatch_log_group" "websocket_access_logs" {
  name              = "/aws/apigateway/${var.project_name}-websocket-${var.environment}"
  retention_in_days = var.environment == "prod" ? 30 : 7
}

# Stage
resource "aws_apigatewayv2_stage" "main" {
  api_id      = aws_apigatewayv2_api.websocket.id
  name        = var.websocket_stage_name
  auto_deploy = true

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.websocket_access_logs.arn
    format = jsonencode({
      requestId      = "$context.requestId"
      ip             = "$context.identity.sourceIp"
      connectionId   = "$context.connectionId"
      eventType      = "$context.eventType"
      routeKey       = "$context.routeKey"
      status         = "$context.status"
      requestTime    = "$context.requestTime"
      integrationErr = "$context.integrationErrorMessage"
    })
  }

  # The stage sets no default route settings, and the AWS provider records the
  # throttling limits it never set as 0. Without this, an apply after any
  # change to these settings outside Terraform writes 0 and 0, and API Gateway
  # then answers every $connect with 429 (hashicorp/terraform-provider-aws#30373).
  # To manage these settings in Terraform, remove this rule and set both
  # throttling limits explicitly: with the rule, a block only applies on create.
  lifecycle {
    ignore_changes = [default_route_settings]
  }
}

# Lambda permissions for API Gateway
resource "aws_lambda_permission" "connect" {
  statement_id  = "AllowAPIGatewayConnect"
  action        = "lambda:InvokeFunction"
  function_name = module.connection_lambda.lambda_function_name
  principal     = "apigateway.${local.dns_suffix}"
  source_arn    = "${aws_apigatewayv2_api.websocket.execution_arn}/*/*"
}

resource "aws_lambda_permission" "message" {
  statement_id  = "AllowAPIGatewayMessage"
  action        = "lambda:InvokeFunction"
  function_name = module.message_lambda.lambda_function_name
  principal     = "apigateway.${local.dns_suffix}"
  source_arn    = "${aws_apigatewayv2_api.websocket.execution_arn}/*/*"
}

resource "aws_lambda_permission" "authorizer" {
  statement_id  = "AllowAPIGatewayAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = module.authorizer_lambda.lambda_function_name
  principal     = "apigateway.${local.dns_suffix}"
  source_arn    = "${aws_apigatewayv2_api.websocket.execution_arn}/*/*"
}
