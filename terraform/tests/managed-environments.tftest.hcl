# Lambda zips come from modules/lambda-package, which builds them at plan time;
# lambda-packaging.tftest.hcl runs the real builds.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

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
  mock_resource "aws_iam_instance_profile" {
    override_during = plan
    defaults        = { arn = "arn:aws:iam::123456789012:instance-profile/test" }
  }
  # What GetEbsDefaultKmsKeyId returns while the default key is AWS managed.
  mock_data "aws_ebs_default_kms_key" {
    defaults = { key_arn = "alias/aws/ebs" }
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
  access_logs_bucket_name       = "test-access-logs"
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

# Package registries: the control lambda keeps the secrets of the definitions,
# runs the connection test in the core runtime, and reads two things of the
# process table: the sandbox settings and the running intents.
run "control_serves_package_registries_with_narrow_grants" {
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
      if length([for a in flatten([s.Action]) : a if startswith(a, "ssm:")]) > 0
      ] == [{
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"]
        Resource = "arn:aws:ssm:us-east-1:123456789012:parameter/test/test/package-registries/*"
    }]
    error_message = "The control lambda may write, read and delete only the secrets of package registries."
  }

  # Saving a selection checks, in the transaction that writes it, that the
  # selected definitions are still the ones that were tested.
  assert {
    condition = length([
      for s in jsondecode(aws_iam_role_policy.control.policy).Statement : s
      if contains(flatten([s.Action]), "dynamodb:ConditionCheckItem") && contains(flatten([s.Resource]), "arn:aws:dynamodb:us-east-1:123456789012:table/test-registry")
    ]) == 1
    error_message = "The control lambda must be allowed to condition-check the registry table in a transaction."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.control.policy).Statement : s
      if contains(flatten([s.Action]), "bedrock-agentcore:InvokeAgentRuntime")
      ] == [{
        Effect = "Allow"
        Action = ["bedrock-agentcore:InvokeAgentRuntime", "bedrock-agentcore:StopRuntimeSession"]
        Resource = [
          "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/core",
          "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/core/*",
        ]
    }]
    error_message = "The control lambda may run the connection test in the core runtime only."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.control.policy).Statement : s
      if contains(flatten([s.Resource]), "arn:aws:dynamodb:us-east-1:123456789012:table/test-process")
      ] == [{
        Effect    = "Allow"
        Action    = ["dynamodb:GetItem"]
        Resource  = "arn:aws:dynamodb:us-east-1:123456789012:table/test-process"
        Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["SETTINGS#SANDBOX"] } }
    }]
    error_message = "The control lambda may only GetItem the SETTINGS#SANDBOX item of the process table."
  }

  assert {
    condition = [
      for s in jsondecode(aws_iam_role_policy.control.policy).Statement : s
      if length([for r in flatten([s.Resource]) : r if startswith(r, "arn:aws:dynamodb:us-east-1:123456789012:table/test-process/")]) > 0
      ] == [{
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "arn:aws:dynamodb:us-east-1:123456789012:table/test-process/index/GSI3"
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["ACTIVE_EXECUTIONS"] }
          Null                        = { "dynamodb:LeadingKeys" = "false" }
        }
    }]
    error_message = "The control lambda may query only the partition of active executions in GSI3."
  }
}

run "instances_launch_with_the_platform_instance_profile" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled    = true
    iam_role_path                = "/product/"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/boundary"
  }

  override_resource {
    target          = aws_iam_role.instances_instance
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:role/product/test-instances-instance-test" }
  }

  assert {
    condition = (
      aws_iam_role.instances_instance.path == "/product/" &&
      aws_iam_role.instances_instance.permissions_boundary == "arn:aws:iam::123456789012:policy/boundary" &&
      aws_iam_instance_profile.instances.path == "/product/"
    )
    error_message = "The instance role and profile must use iam_role_path and iam_permissions_boundary_arn."
  }

  assert {
    condition     = jsondecode(aws_iam_role.instances_instance.assume_role_policy).Statement[0].Principal.Service == "ec2.amazonaws.com"
    error_message = "The instance role must be assumable by EC2."
  }

  assert {
    condition     = aws_iam_role_policy_attachment.instances_instance.policy_arn == "arn:aws:iam::aws:policy/BedrockAgentCoreRuntimeInstancesInstanceRolePolicy"
    error_message = "The instance role carries AgentCore's instance role policy."
  }

  assert {
    condition     = local.instances_compute_environment.MANAGED_INSTANCES_INSTANCE_PROFILE_ARN == "arn:aws:iam::123456789012:instance-profile/test"
    error_message = "New capacity providers must launch with the platform's instance profile."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      s.Action == ["iam:PassRole"] && s.Resource == aws_iam_role.instances_instance.arn && s.Condition.StringLike["iam:PassedToService"] == "ec2.*"
    ])
    error_message = "The operator role may pass only the instance role, and only to EC2."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement :
      s.Action == ["iam:PassRole"] && s.Resource == aws_iam_role.instances_instance.arn &&
      s.Condition.StringEquals["iam:PassedToService"] == "ec2.amazonaws.com"
    ])
    error_message = "CreateCapacityProvider's caller must be able to pass the instance role, to EC2 only."
  }

  assert {
    condition = length([
      for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement : s
      if contains(s.Action, "iam:PassRole") && s.Resource == aws_iam_role.instances_instance.arn
    ]) == 1
    error_message = "The status lambda may pass the instance role through one statement only, the EC2-scoped one."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement :
      s.Action == ["iam:GetInstanceProfile"] && s.Resource == aws_iam_instance_profile.instances.arn
    ])
    error_message = "CreateCapacityProvider's caller must be able to read the instance profile."
  }
}

run "instances_keep_the_aws_managed_ebs_default" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
  }

  assert {
    condition     = local.instances_compute_environment.MANAGED_INSTANCES_VOLUME_KMS_KEY_ARN == ""
    error_message = "Without kms_key_arn, Instances volumes must keep the account's EBS encryption default."
  }

  assert {
    condition     = length(data.aws_kms_key.ebs_default) == 0
    error_message = "The AWS managed default key must not be described (that creates it when missing)."
  }

  assert {
    condition = !anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:CreateGrant")
    ])
    error_message = "An AWS managed default key needs no KMS grant on the operator role."
  }

  assert {
    condition = !anytrue([
      for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement :
      contains(flatten([s.Action]), "kms:DescribeKey")
    ])
    error_message = "Without kms_key_arn, the status role must not get kms:DescribeKey (its resource would be empty)."
  }
}

run "instances_skip_the_aws_managed_default_given_as_alias_arn" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
  }

  override_data {
    target = data.aws_ebs_default_kms_key.current
    values = { key_arn = "arn:aws:kms:us-east-1:123456789012:alias/aws/ebs" }
  }

  assert {
    condition     = length(data.aws_kms_key.ebs_default) == 0
    error_message = "The AWS managed default key must not be described when given as an alias ARN."
  }
}

run "instances_grant_a_customer_managed_ebs_default_key" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
  }

  override_data {
    target = data.aws_ebs_default_kms_key.current
    values = { key_arn = "arn:aws:kms:us-east-1:123456789012:alias/ebs-default" }
  }

  override_data {
    target = data.aws_kms_key.ebs_default[0]
    values = {
      arn         = "arn:aws:kms:us-east-1:123456789012:key/22222222-3333-4444-5555-666666666666"
      key_manager = "CUSTOMER"
    }
  }

  assert {
    condition     = local.instances_compute_environment.MANAGED_INSTANCES_VOLUME_KMS_KEY_ARN == ""
    error_message = "Without kms_key_arn, Instances volumes must keep the account's EBS encryption default."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:CreateGrant") &&
      s.Resource == ["arn:aws:kms:us-east-1:123456789012:key/22222222-3333-4444-5555-666666666666"] &&
      s.Condition.Bool["kms:GrantIsForAWSResource"] == "true" &&
      s.Condition.StringLike["kms:ViaService"] == "ec2.*.amazonaws.com"
    ])
    error_message = "The operator role may create grants on the resolved default key, through EC2 and for AWS resources only."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:GenerateDataKeyWithoutPlaintext") &&
      s.Resource == ["arn:aws:kms:us-east-1:123456789012:key/22222222-3333-4444-5555-666666666666"]
    ])
    error_message = "The operator role may use the resolved default key to create encrypted volumes."
  }
}

run "instances_encrypt_workspace_volumes_with_kms_key_arn" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
    kms_key_arn               = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  }

  assert {
    condition     = local.instances_compute_environment.MANAGED_INSTANCES_VOLUME_KMS_KEY_ARN == var.kms_key_arn
    error_message = "Instances volumes must be encrypted with kms_key_arn."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:CreateGrant") && s.Resource == [var.kms_key_arn] &&
      s.Condition.Bool["kms:GrantIsForAWSResource"] == "true" &&
      s.Condition.StringLike["kms:ViaService"] == "ec2.*.amazonaws.com"
    ])
    error_message = "The operator role may create grants on kms_key_arn, through EC2 and for AWS resources only."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:GenerateDataKeyWithoutPlaintext") && s.Resource == [var.kms_key_arn] &&
      s.Condition.StringLike["kms:ViaService"] == "ec2.*.amazonaws.com"
    ])
    error_message = "The operator role may use kms_key_arn to create encrypted volumes, through EC2 only."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.status_instances[0].policy).Statement :
      s.Action == ["kms:DescribeKey"] && s.Resource == var.kms_key_arn
    ])
    error_message = "CreateCapacityProvider's caller must be able to describe kms_key_arn."
  }
}

run "instances_grant_no_aws_managed_default_key_given_by_arn" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
  }

  override_data {
    target = data.aws_ebs_default_kms_key.current
    values = { key_arn = "arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-44cd-86ef-1234567890ab" }
  }

  override_data {
    target = data.aws_kms_key.ebs_default[0]
    values = {
      arn         = "arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-44cd-86ef-1234567890ab"
      key_manager = "AWS"
    }
  }

  assert {
    condition = !anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:CreateGrant")
    ])
    error_message = "An AWS managed default key needs no KMS grant on the operator role, however it is named."
  }
}

run "instances_use_only_kms_key_arn_over_a_customer_managed_default" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = true
    kms_key_arn               = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  }

  override_data {
    target = data.aws_ebs_default_kms_key.current
    values = { key_arn = "arn:aws:kms:us-east-1:123456789012:key/22222222-3333-4444-5555-666666666666" }
  }

  assert {
    condition     = length(data.aws_kms_key.ebs_default) == 0
    error_message = "With kms_key_arn set, the default EBS key must not be described."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:CreateGrant") && s.Resource == [var.kms_key_arn]
    ])
    error_message = "With kms_key_arn set, the operator role may use only that key."
  }
}

run "instance_profile_and_key_access_survive_disabling_instances" {
  command = plan

  module {
    source = "./modules/compute/managed-environments"
  }

  variables {
    instances_compute_enabled = false
    kms_key_arn               = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  }

  assert {
    condition = (
      aws_iam_role.instances_instance.name == "test-instances-instance-test" &&
      aws_iam_instance_profile.instances.name == "test-instances-instance-test" &&
      aws_iam_role_policy_attachment.instances_instance.role == "test-instances-instance-test"
    )
    error_message = "The instance role and profile must exist with the feature off (retained capacity providers reference them)."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      s.Action == ["iam:PassRole"] && s.Resource == aws_iam_role.instances_instance.arn
    ])
    error_message = "Turning Instances off must keep the operator role's PassRole on the instance role."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_iam_role_policy.instances_operator.policy).Statement :
      contains(s.Action, "kms:CreateGrant") && s.Resource == [var.kms_key_arn]
    ])
    error_message = "Turning Instances off must keep the operator role's access to the volume key."
  }

  assert {
    condition = (
      local.instances_compute_environment.MANAGED_INSTANCES_INSTANCE_PROFILE_ARN == "" &&
      local.instances_compute_environment.MANAGED_INSTANCES_VOLUME_KMS_KEY_ARN == ""
    )
    error_message = "Turning Instances off must stop exposing the profile and the volume key to the lambdas."
  }
}

run "build_context_logs_and_expires_old_versions" {
  command = plan
  module {
    source = "./modules/compute/managed-environments"
  }

  assert {
    condition = (
      aws_s3_bucket_logging.build_context.target_bucket == "test-access-logs" &&
      aws_s3_bucket_logging.build_context.target_prefix == "s3/environment-builds/"
    )
    error_message = "The build context bucket must write server access logs under s3/environment-builds/ in the access logs bucket."
  }
  assert {
    condition = (
      length(aws_s3_bucket_lifecycle_configuration.build_context.rule) == 1 &&
      aws_s3_bucket_lifecycle_configuration.build_context.rule[0].noncurrent_version_expiration[0].noncurrent_days == 30 &&
      aws_s3_bucket_lifecycle_configuration.build_context.rule[0].expiration[0].expired_object_delete_marker == true &&
      aws_s3_bucket_lifecycle_configuration.build_context.rule[0].abort_incomplete_multipart_upload[0].days_after_initiation == 7
    )
    error_message = "By default the build context bucket must expire noncurrent versions after 30 days, delete markers left without versions, and incomplete multipart uploads after 7 days."
  }
}
