mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "us-east-1" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_resource "aws_iam_role" {
    override_during = plan
    defaults        = { arn = "arn:aws:iam::123456789012:role/test" }
  }
}

variables {
  aws_sdk_ua_app_id             = "Collaborative_AI-DLC-test"
  project_name                  = "test"
  environment                   = "test"
  powertools_service_name       = "test"
  powertools_log_level          = "INFO"
  powertools_log_event          = false
  registry_table_name           = "test-registry"
  registry_table_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/test-registry"
  process_table_name            = "test-process"
  process_table_arn             = "arn:aws:dynamodb:us-east-1:123456789012:table/test-process"
  core_image_uri                = "123456789012.dkr.ecr.us-east-1.amazonaws.com/core"
  core_image_digest             = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  core_image_size_bytes         = 1
  core_runtime_arn              = "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/core"
  core_runtime_version          = "1"
  runtime_compatibility_version = "1"
  runtime_role_arn              = "arn:aws:iam::123456789012:role/runtime"
  runtime_network_mode          = "VPC"
  runtime_subnet_ids            = ["subnet-1"]
  runtime_security_group_ids    = ["sg-1"]
  runtime_environment_variables = {}
  core_repository_arn           = "arn:aws:ecr:us-east-1:123456789012:repository/core"
  environment_repository_name   = "envs"
  environment_repository_url    = "123456789012.dkr.ecr.us-east-1.amazonaws.com/envs"
  environment_repository_arn    = "arn:aws:ecr:us-east-1:123456789012:repository/envs"
  cors_allowed_origins          = "*"
}

# The Lambda packages are built by the upstream module at plan time; the
# assertions here only concern IAM and the environment both lambdas receive.
override_module {
  target  = module.control_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:control", lambda_function_name = "control", lambda_function_invoke_arn = "arn:aws:apigateway:invoke/control" }
}
override_module {
  target  = module.status_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:status", lambda_function_name = "status" }
}
override_module {
  target  = module.tool_control_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:tool-control", lambda_function_name = "tool-control", lambda_function_invoke_arn = "arn:aws:apigateway:invoke/tool-control" }
}
override_module {
  target  = module.tool_status_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:tool-status", lambda_function_name = "tool-status" }
}

run "session_cleanup_survives_disabling_instances" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }
  variables {
    instances_compute_enabled = false
  }

  assert {
    condition     = length(aws_iam_role_policy.status_instances) == 0
    error_message = "Provisioning grants must stay gated by instances_compute_enabled."
  }
  assert {
    condition = contains(
      flatten([for s in jsondecode(aws_iam_role_policy.status_session_cleanup.policy).Statement : s.Action]),
      "bedrock-agentcore:DeleteCapacityProviderSession",
    )
    error_message = "The poller must keep DeleteCapacityProviderSession with the feature off, so queued releases still complete."
  }
  assert {
    condition     = aws_iam_role.instances_operator.name == "test-instances-operator-test"
    error_message = "The operator role must exist with the feature off (live capacity providers reference it)."
  }
  assert {
    condition = (
      try(jsondecode(aws_iam_role.instances_operator.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"], "") == "123456789012" &&
      jsondecode(aws_iam_role.instances_operator.assume_role_policy).Statement[0].Principal.Service == "bedrock-agentcore.amazonaws.com"
    )
    error_message = "Only AgentCore acting for this account may assume the operator role."
  }
  assert {
    condition = (
      local.instances_compute_environment.MANAGED_INSTANCES_OPERATOR_ROLE_ARN == "" &&
      local.instances_compute_environment.MANAGED_INSTANCES_SUBNETS == "[]"
    )
    error_message = "With the feature off the lambdas must not see Instances as configured."
  }
}

run "one_instances_configuration_for_both_lambdas" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }
  variables {
    instances_compute_enabled              = true
    instances_allowed_instance_types       = ["c7i.large"]
    instances_allowed_instance_types_arm64 = []
  }

  assert {
    condition     = length(aws_iam_role_policy.status_instances) == 1
    error_message = "Provisioning grants must exist when the feature is enabled."
  }
  assert {
    condition     = local.instances_compute_environment.MANAGED_INSTANCES_OPERATOR_ROLE_ARN == aws_iam_role.instances_operator.arn
    error_message = "With the feature on the lambdas must see the operator role."
  }
  assert {
    condition = (
      local.instances_compute_environment.MANAGED_INSTANCES_ALLOWED_TYPES == jsonencode(["c7i.large"]) &&
      local.instances_compute_environment.MANAGED_INSTANCES_ALLOWED_TYPES_ARM64 == jsonencode([])
    )
    error_message = "Custom and empty allowlists must reach the lambdas as configured."
  }
  assert {
    condition = !contains(
      flatten([for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement : s.Action]),
      "bedrock-agentcore:DeleteCapacityProviderSession",
    )
    error_message = "Session cleanup belongs to the ungated policy only."
  }
}

# Qualification runs the image's CLIs under the platform sandbox policy; the
# poller may read that one item of the process table and nothing else.
run "status_reads_only_the_sandbox_settings" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.status.policy).Statement : s
      if contains(flatten([s.Resource]), "arn:aws:dynamodb:us-east-1:123456789012:table/test-process")
      ] == [{
        Effect    = "Allow"
        Action    = ["dynamodb:GetItem"]
        Resource  = "arn:aws:dynamodb:us-east-1:123456789012:table/test-process"
        Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["SETTINGS#SANDBOX"] } }
    }]
    error_message = "The status lambda may only GetItem the SETTINGS#SANDBOX item of the process table."
  }
}

run "control_reads_only_the_core_image_scan" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }

  # The control policy also names these ARNs, which are unknown during plan.
  override_resource {
    target          = aws_s3_bucket.build_context
    override_during = plan
    values          = { arn = "arn:aws:s3:::test-build-context" }
  }
  override_resource {
    target          = aws_codebuild_project.managed_environments
    override_during = plan
    values          = { arn = "arn:aws:codebuild:us-east-1:123456789012:project/test-environments" }
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.control.policy).Statement : s
      if contains(flatten([s.Action]), "ecr:DescribeImageScanFindings")
      ] == [{
        Effect   = "Allow"
        Action   = ["ecr:DescribeImageScanFindings"]
        Resource = "arn:aws:ecr:us-east-1:123456789012:repository/core"
    }]
    error_message = "The control lambda may read scan findings only from the core image repository."
  }
}

# The scheduled refresh tick exists only when the deployment enables it, and
# invokes the control lambda, which already holds the build permissions.
run "refresh_tick_is_off_by_default" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }

  assert {
    condition     = length(aws_cloudwatch_event_rule.refresh) == 0 && length(aws_lambda_permission.refresh) == 0
    error_message = "No refresh tick unless refresh_enabled is set."
  }
}

run "refresh_tick_invokes_the_control_lambda" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }
  variables {
    refresh_enabled = true
  }

  assert {
    condition     = aws_cloudwatch_event_target.refresh[0].arn == "arn:aws:lambda:us-east-1:123456789012:function:control"
    error_message = "The tick must invoke the control lambda."
  }
  assert {
    condition     = jsondecode(aws_cloudwatch_event_target.refresh[0].input).action == "refresh"
    error_message = "The tick must send the refresh action."
  }
  assert {
    condition     = aws_lambda_permission.refresh[0].function_name == "control"
    error_message = "EventBridge must be allowed to invoke the control lambda."
  }
}

# With notification events on, the control lambda may put events on the bus
# (the refresh announces revisions waiting for review); off, it gets neither.
run "control_publishes_notification_events_only_when_enabled" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }

  assert {
    condition     = length(aws_iam_role_policy.control_notification_events) == 0 && !contains(keys(local.notification_event_env), "NOTIFICATION_EVENT_BUS")
    error_message = "No notification events unless notification_events_enabled is set."
  }
}

run "control_puts_events_on_the_notification_bus" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }
  variables {
    notification_events_enabled = true
    notification_event_bus_name = "test-events"
    notification_event_bus_arn  = "arn:aws:events:us-east-1:123456789012:event-bus/test-events"
    notification_event_source   = "test.aidlc"
  }

  assert {
    condition     = jsondecode(aws_iam_role_policy.control_notification_events[0].policy).Statement[0].Resource == "arn:aws:events:us-east-1:123456789012:event-bus/test-events"
    error_message = "The grant must name the notification bus."
  }
  assert {
    condition     = local.notification_event_env.NOTIFICATION_EVENT_BUS == "test-events" && local.notification_event_env.NOTIFICATION_EVENT_SOURCE == "test.aidlc"
    error_message = "The control lambda must get the bus and source."
  }
}

# The release check tick exists only when the deployment enables release
# feeds, and invokes the tool control lambda, which already builds tools.
run "tool_release_tick_is_off_by_default" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }

  assert {
    condition     = length(aws_cloudwatch_event_rule.tool_releases) == 0 && length(aws_lambda_permission.tool_releases) == 0
    error_message = "No release check tick unless tool_releases_enabled is set."
  }
}

run "tool_release_tick_invokes_the_tool_control_lambda" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }
  variables {
    tool_releases_enabled = true
  }

  assert {
    condition     = aws_cloudwatch_event_target.tool_releases[0].arn == "arn:aws:lambda:us-east-1:123456789012:function:tool-control"
    error_message = "The tick must invoke the tool control lambda."
  }
  assert {
    condition     = jsondecode(aws_cloudwatch_event_target.tool_releases[0].input).action == "check-releases"
    error_message = "The tick must send the check-releases action."
  }
  assert {
    condition     = aws_cloudwatch_event_rule.tool_releases[0].schedule_expression == "rate(1 hour)"
    error_message = "Feeds are read hourly by default."
  }
}
