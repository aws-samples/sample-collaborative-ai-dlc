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
    condition = alltrue([
      length(aws_iam_role.instances_instance) == 0,
      length(aws_iam_role_policy_attachment.instances_instance) == 0,
      length(aws_iam_instance_profile.instances) == 0,
      length(aws_iam_role_policy.instances_operator) == 0,
    ])
    error_message = "With both options off, no optional instance profile or operator policy may exist."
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

run "instances_defaults_use_the_account_defaults" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
  }

  assert {
    condition = alltrue([
      length(aws_iam_role.instances_instance) == 0,
      length(aws_iam_instance_profile.instances) == 0,
      length(aws_iam_role_policy.instances_operator) == 0,
    ])
    error_message = "Without the options, Instances keeps AgentCore's default instance role and the account's EBS default."
  }
}

run "instances_managed_instance_profile_and_volume_key" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled          = true
    instances_managed_instance_profile = true
    instances_volume_kms_key_arn       = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
    iam_role_path                      = "/product/"
  }

  override_resource {
    target          = aws_iam_instance_profile.instances[0]
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:instance-profile/product/test-instances-instance-test" }
  }

  assert {
    condition     = aws_iam_role.instances_instance[0].path == "/product/" && aws_iam_instance_profile.instances[0].path == "/product/"
    error_message = "The instance role and profile must use iam_role_path."
  }

  assert {
    condition     = jsondecode(aws_iam_role.instances_instance[0].assume_role_policy).Statement[0].Principal.Service == "ec2.amazonaws.com"
    error_message = "The instance role must be assumable by EC2."
  }

  assert {
    condition     = aws_iam_role_policy_attachment.instances_instance[0].policy_arn == "arn:aws:iam::aws:policy/BedrockAgentCoreRuntimeInstancesInstanceRolePolicy"
    error_message = "The instance role carries AgentCore's instance role policy."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "kms:CreateGrant") && s.Resource == var.instances_volume_kms_key_arn && s.Condition.Bool["kms:GrantIsForAWSResource"] == "true"
    ])
    error_message = "The operator role may create grants on the volume key for AWS resources only."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "kms:GenerateDataKeyWithoutPlaintext") && s.Resource == var.instances_volume_kms_key_arn
    ])
    error_message = "The operator role may use the volume key to create encrypted volumes."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement :
      contains(s.Action, "kms:DescribeKey") && s.Resource == var.instances_volume_kms_key_arn
    ])
    error_message = "CreateCapacityProvider's caller must be able to describe the volume key."
  }
}

run "instances_options_survive_disabling_instances" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled          = false
    instances_managed_instance_profile = true
    instances_volume_kms_key_arn       = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
    iam_role_path                      = "/product/"
  }

  assert {
    condition = alltrue([
      length(aws_iam_role.instances_instance) == 1,
      length(aws_iam_role_policy_attachment.instances_instance) == 1,
      length(aws_iam_instance_profile.instances) == 1,
      length(aws_iam_role_policy.instances_operator) == 1,
      length(aws_iam_role_policy.status_instances) == 0,
    ])
    error_message = "Turning Instances off must keep the instance profile and operator policy that retained capacity providers use."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "kms:CreateGrant") && s.Resource == var.instances_volume_kms_key_arn
    ])
    error_message = "Turning Instances off must keep the operator role's access to the volume key."
  }

  assert {
    condition = (
      local.instances_compute_environment.MANAGED_INSTANCES_INSTANCE_PROFILE_ARN == "" &&
      local.instances_compute_environment.MANAGED_INSTANCES_VOLUME_KMS_KEY_ARN == ""
    )
    error_message = "Turning Instances off must stop exposing the optional settings to the lambdas."
  }
}

run "instances_profile_only_survives_disabling_instances" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled          = false
    instances_managed_instance_profile = true
    iam_role_path                      = "/product/"
  }

  assert {
    condition = alltrue([
      length(aws_iam_role.instances_instance) == 1,
      length(aws_iam_role_policy_attachment.instances_instance) == 1,
      length(aws_iam_instance_profile.instances) == 1,
      length(aws_iam_role_policy.instances_operator) == 1,
      length(aws_iam_role_policy.status_instances) == 0,
    ])
    error_message = "The profile option alone must keep its instance role, profile and operator PassRole policy with the feature off."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "iam:PassRole") && s.Resource == aws_iam_role.instances_instance[0].arn
    ])
    error_message = "The operator policy must keep PassRole on the retained instance role."
  }

  assert {
    condition = !anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "kms:CreateGrant")
    ])
    error_message = "Without a volume key, the operator policy must not grant KMS access."
  }
}

run "instances_volume_key_only_survives_disabling_instances" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled    = false
    instances_volume_kms_key_arn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  }

  assert {
    condition = alltrue([
      length(aws_iam_role.instances_instance) == 0,
      length(aws_iam_role_policy_attachment.instances_instance) == 0,
      length(aws_iam_instance_profile.instances) == 0,
      length(aws_iam_role_policy.instances_operator) == 1,
      length(aws_iam_role_policy.status_instances) == 0,
    ])
    error_message = "The key option alone must keep only the operator KMS policy with the feature off."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "kms:CreateGrant") && s.Resource == var.instances_volume_kms_key_arn
    ])
    error_message = "The operator policy must keep access to the retained volume key."
  }

  assert {
    condition = !anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator[0].policy).Statement :
      contains(s.Action, "iam:PassRole")
    ])
    error_message = "Without the profile option, the operator policy must not grant PassRole."
  }
}
