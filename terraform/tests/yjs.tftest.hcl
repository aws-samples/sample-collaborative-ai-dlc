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
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/test-yjs" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-1:123456789012:log-group:test-yjs" }
  }
  mock_resource "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/test-members" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/test/1234567890123456" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/test/1234567890123456" }
  }
}

mock_provider "docker" {}

variables {
  access_table_name              = "test-access"
  access_table_arn               = "arn:aws:dynamodb:us-east-1:123456789012:table/test-access"
  stage_permissions_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:intents"
  space_permissions_function_arn = "arn:aws:lambda:us-east-1:123456789012:function:projects"
  aws_sdk_ua_app_id              = "Collaborative_AI-DLC-test"
  project_name                   = "test"
  environment                    = "prod"
  aws_region                     = "us-east-1"
  powertools_service_name        = "test-yjs"
  powertools_log_level           = "INFO"
  vpc_id                         = "vpc-0123456789abcdef0"
  private_subnet_ids             = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
  cognito_user_pool_id           = "us-east-1_test"
  cognito_client_id              = "testclient"
  realtime_doc_secret_param_arn  = "arn:aws:ssm:us-east-1:123456789012:parameter/test"
  documents_table_name           = "test-documents"
  documents_table_arn            = "arn:aws:dynamodb:us-east-1:123456789012:table/test-documents"
  snapshots_bucket_name          = "test-snapshots"
  snapshots_bucket_arn           = "arn:aws:s3:::test-snapshots"
}

run "standalone_defaults" {
  command = plan
  override_resource {
    target          = aws_cloudwatch_log_group.yjs_server
    override_during = plan
    values          = { arn = "arn:aws:logs:us-east-1:123456789012:log-group:test-yjs" }
  }
  assert {
    condition = contains(jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].environment, {
      name  = "ACCESS_TABLE"
      value = var.access_table_name
      }) && anytrue([
      for statement in jsondecode(aws_iam_role_policy.ecs_task.policy).Statement :
      statement.Action == ["dynamodb:GetItem"] && statement.Resource == var.access_table_arn
    ])
    error_message = "Yjs must read canonical membership directly with GetItem-only access."
  }
  assert {
    condition = contains(jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].environment, {
      name  = "SPACE_PERMISSIONS_FUNCTION"
      value = var.space_permissions_function_arn
      }) && anytrue([
      for statement in jsondecode(aws_iam_role_policy.ecs_task.policy).Statement :
      statement.Action == ["lambda:InvokeFunction"] && statement.Resource == var.space_permissions_function_arn
    ])
    error_message = "Yjs must call the current permission checker with narrowly scoped invocation rights."
  }
  assert {
    condition = contains(jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].environment, {
      name  = "AWS_SDK_UA_APP_ID"
      value = var.aws_sdk_ua_app_id
    })
    error_message = "The Yjs container must receive the release application ID for AWS SDK requests."
  }
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  assert {
    condition     = aws_ecs_task_definition.yjs_server.cpu == "1024" && aws_ecs_task_definition.yjs_server.memory == "2048"
    error_message = "Production must have one vCPU and 2 GiB by default."
  }
  assert {
    condition     = aws_appautoscaling_target.workers.min_capacity == 1 && aws_appautoscaling_target.workers.max_capacity == 1
    error_message = "Standalone must stay at one worker."
  }
  assert {
    condition     = length(aws_dynamodb_table.members) == 0 && length(aws_appautoscaling_policy.resources) == 0
    error_message = "Cluster storage and automatic scaling must be opt-in."
  }
  assert {
    condition     = aws_ecs_service.yjs_server.deployment_maximum_percent == 100 && aws_ecs_service.yjs_server.deployment_minimum_healthy_percent == 0
    error_message = "A single-worker upgrade must stop the old task before starting another owner."
  }
  assert {
    condition     = aws_ecs_service.yjs_server.availability_zone_rebalancing == "DISABLED"
    error_message = "Existing services must explicitly disable AZ rebalancing when adopting maximumPercent = 100."
  }
}

run "manual_cluster" {
  command = plan
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    scaling = { cluster_enabled = true, desired_count = 4, cpu = 512, memory = 2048 }
  }
  assert {
    condition     = aws_appautoscaling_target.workers.min_capacity == 4 && aws_appautoscaling_target.workers.max_capacity == 4
    error_message = "Manual scaling must update both bounds to the requested count."
  }
  assert {
    condition     = length(aws_dynamodb_table.members) == 1 && length(aws_iam_role_policy.cluster) == 1
    error_message = "Cluster mode needs membership storage and snapshot permissions."
  }
  assert {
    condition     = aws_ecs_service.yjs_server.availability_zone_rebalancing == "ENABLED" && aws_ecs_service.yjs_server.deployment_minimum_healthy_percent == 100 && aws_ecs_service.yjs_server.deployment_maximum_percent == 200
    error_message = "Cluster updates must start healthy replacement capacity before stopping old workers."
  }
  assert {
    condition     = aws_ecs_task_definition.yjs_server.skip_destroy
    error_message = "Previous task definitions must remain available for rollback."
  }
  assert {
    condition     = strcontains(jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].healthCheck.command[1], "/livez")
    error_message = "ECS must explicitly monitor container liveness; image-only health checks are ignored."
  }
  assert {
    condition     = jsondecode(aws_ecr_lifecycle_policy.yjs_server.policy).rules[0].selection.countNumber == 30
    error_message = "Release images must survive routine deployments within the rollback retention window."
  }
}

run "encrypted_cluster" {
  command = plan
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    scaling     = { cluster_enabled = true, desired_count = 2 }
    kms_key_arn = "arn:aws:kms:us-east-1:123456789012:key/00000000-0000-0000-0000-000000000457"
  }
  assert {
    condition     = aws_dynamodb_table.members[0].server_side_encryption[0].enabled && aws_dynamodb_table.members[0].server_side_encryption[0].kms_key_arn == var.kms_key_arn
    error_message = "Cluster membership must use the configured DynamoDB encryption key."
  }
}

run "automatic_cluster" {
  command = plan
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    scaling = { cluster_enabled = true, cpu = 2048, memory = 4096, autoscaling = { min_capacity = 2, max_capacity = 8 } }
  }
  assert {
    condition     = aws_appautoscaling_target.workers.min_capacity == 2 && aws_appautoscaling_target.workers.max_capacity == 8
    error_message = "Automatic scaling must preserve its bounds."
  }
  assert {
    condition     = aws_appautoscaling_policy.resources["cpu"].target_tracking_scaling_policy_configuration[0].target_value == 30
    error_message = "The CPU target must account for one Node event loop on two allocated vCPUs."
  }
  assert {
    condition     = aws_appautoscaling_policy.capacity[0].target_tracking_scaling_policy_configuration[0].scale_in_cooldown == 600
    error_message = "Scale-in must leave room transfers time to settle."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].stopTimeout == 120
    error_message = "ECS must give the application its checkpoint/drain budget."
  }
  assert {
    condition     = aws_ecs_service.yjs_server.availability_zone_rebalancing == "ENABLED" && aws_ecs_service.yjs_server.deployment_maximum_percent == 200
    error_message = "Steady cluster deployments must allow replacement capacity and AZ balancing."
  }
}

run "reject_uncoordinated_replicas" {
  command = plan
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    scaling = { desired_count = 2 }
  }
  expect_failures = [var.scaling]
}

run "reject_invalid_fargate_size" {
  command = plan
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    scaling = { cpu = 512, memory = 512 }
  }
  expect_failures = [aws_ecs_task_definition.yjs_server]
}

run "reject_single_worker_autoscaling" {
  command = plan
  module {
    source = "./modules/realtime/yjs-server"
  }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    scaling = { cluster_enabled = true, autoscaling = { min_capacity = 1, max_capacity = 4 } }
  }
  expect_failures = [var.scaling]
}

run "explicit_mode_transition" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables { scaling = { cluster_enabled = true, mode_transition = true } }
  assert {
    condition     = aws_ecs_service.yjs_server.deployment_minimum_healthy_percent == 0 && aws_ecs_service.yjs_server.deployment_maximum_percent == 100 && aws_ecs_service.yjs_server.availability_zone_rebalancing == "DISABLED"
    error_message = "The first standalone-to-cluster transition must prevent mixed workers."
  }
}

run "reject_scaled_mode_transition" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables { scaling = { cluster_enabled = true, mode_transition = true, desired_count = 4 } }
  expect_failures = [var.scaling]
}

run "reject_automatic_mode_transition" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables { scaling = { cluster_enabled = true, mode_transition = true, autoscaling = { min_capacity = 2, max_capacity = 4 } } }
  expect_failures = [var.scaling]
}

run "builds_image_by_default" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  assert {
    condition     = length(module.yjs_docker_build) == 1 && length(data.aws_ecr_image.yjs_server) == 0
    error_message = "Without image_tag the image must be built here, not looked up."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].image == "example.test/yjs:test"
    error_message = "Without image_tag the task must run the image built here."
  }
}

run "os_packages_epoch_rebuilds_image" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    os_packages_epoch = "2026-W48"
    docker_build_args = { HTTP_PROXY = "http://proxy.example.com:8080" }
  }
  assert {
    # The task definition runs the image by tag, so only a new tag rolls out the rebuilt image.
    condition     = output.yjs_image_tag != run.builds_image_by_default.yjs_image_tag && output.yjs_image_tag == substr(local.yjs_build_sha, 0, 16)
    error_message = "A new OS package epoch must give the image a new tag and rebuild trigger."
  }
  assert {
    condition     = local.yjs_build_sha != local.yjs_files_sha
    error_message = "The rebuild trigger must change with the OS package epoch."
  }
  assert {
    condition     = nonsensitive(local.yjs_build_args) == tomap({ HTTP_PROXY = "http://proxy.example.com:8080", OS_PACKAGES_EPOCH = "2026-W48" })
    error_message = "The build must receive the epoch as OS_PACKAGES_EPOCH next to the configured build arguments."
  }
}

run "same_os_packages_epoch_keeps_image" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables { os_packages_epoch = "2026-W48" }
  assert {
    condition     = output.yjs_image_tag == run.os_packages_epoch_rebuilds_image.yjs_image_tag
    error_message = "The same epoch and sources must keep the image tag, so a second deploy does not rebuild."
  }
}

run "empty_os_packages_epoch_keeps_source_hash" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  assert {
    condition     = local.yjs_build_sha == local.yjs_files_sha && output.yjs_image_tag == substr(local.yjs_files_sha, 0, 16)
    error_message = "Without an epoch the tag and trigger must stay the source hash, so existing deployments do not rebuild."
  }
  assert {
    condition     = !contains(keys(nonsensitive(local.yjs_build_args)), "OS_PACKAGES_EPOCH")
    error_message = "Without an epoch the build arguments must stay unchanged."
  }
}

run "rejects_an_invalid_os_packages_epoch" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  variables { os_packages_epoch = "2026 W48; rm -rf /" }
  expect_failures = [var.os_packages_epoch]
}

run "deploys_prebuilt_image_by_digest" {
  # The ECR lookup depends on the planned repository, so it is only read on (mock) apply.
  command = apply
  module { source = "./modules/realtime/yjs-server" }
  override_resource {
    target = aws_ecr_repository.yjs_server
    values = { repository_url = "123456789012.dkr.ecr.us-east-1.amazonaws.com/test-yjs-server-prod" }
  }
  override_data {
    target = data.aws_ecr_image.yjs_server[0]
    values = { image_digest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" }
  }
  variables { image_tag = "1.2.3" }
  assert {
    condition     = length(module.yjs_docker_build) == 0
    error_message = "A pre-built image_tag must skip the Docker build."
  }
  assert {
    condition     = data.aws_ecr_image.yjs_server[0].image_tag == "1.2.3"
    error_message = "The pre-built image must be looked up by the supplied tag."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].image == "123456789012.dkr.ecr.us-east-1.amazonaws.com/test-yjs-server-prod@sha256:1111111111111111111111111111111111111111111111111111111111111111"
    error_message = "A pre-built image must deploy by digest so a moved tag cannot change the revision."
  }
  assert {
    condition     = output.yjs_image_tag == "1.2.3"
    error_message = "The image tag output must report the supplied tag."
  }
}

run "no_extra_container_settings_by_default" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  assert {
    condition     = length(aws_iam_role_policy.ecs_execution_extra) == 0
    error_message = "The execution role must get no extra policy unless one is given."
  }
  assert {
    condition     = [for s in jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].secrets : s.name] == ["REALTIME_DOC_SECRET"]
    error_message = "The container must receive only the platform's own secret by default."
  }
}

run "extra_container_settings" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    extra_environment = { AGENT_PRODUCT = "example" }
    extra_secrets = {
      AGENT_TOKEN = "arn:aws:secretsmanager:us-east-1:210987654321:secret:agent/config-AbCdEf:token::"
    }
    execution_role_policy = jsonencode({
      Version = "2012-10-17"
      Statement = [{
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:us-east-1:210987654321:secret:agent/*"
      }]
    })
  }
  assert {
    condition = contains(jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].environment, {
      name  = "AGENT_PRODUCT"
      value = "example"
    })
    error_message = "extra_environment must be added to the container's environment."
  }
  assert {
    condition = contains(jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].environment, {
      name  = "AWS_SDK_UA_APP_ID"
      value = var.aws_sdk_ua_app_id
    })
    error_message = "extra_environment must not replace the platform's environment."
  }
  assert {
    condition     = [for s in jsondecode(aws_ecs_task_definition.yjs_server.container_definitions)[0].secrets : s.name] == ["REALTIME_DOC_SECRET", "AGENT_TOKEN"]
    error_message = "extra_secrets must be added after the platform's own secret."
  }
  assert {
    condition     = length(aws_iam_role_policy.ecs_execution_extra) == 1 && aws_iam_role_policy.ecs_execution_extra[0].policy == var.execution_role_policy
    error_message = "execution_role_policy must be added to the execution role."
  }
}

run "reject_extra_environment_platform_name" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    extra_environment = { COGNITO_CLIENT_ID = "other" }
  }
  expect_failures = [aws_ecs_task_definition.yjs_server]
}

run "reject_extra_secret_platform_name" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    extra_secrets = { REALTIME_DOC_SECRET = "arn:aws:ssm:us-east-1:123456789012:parameter/other" }
  }
  expect_failures = [aws_ecs_task_definition.yjs_server]
}

run "reject_extra_secret_not_an_arn" {
  command = plan
  module { source = "./modules/realtime/yjs-server" }
  override_module {
    target  = module.yjs_docker_build
    outputs = { image_uri = "example.test/yjs:test" }
  }
  variables {
    extra_secrets = { AGENT_TOKEN = "plain-text-token" }
  }
  expect_failures = [var.extra_secrets]
}
