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
  mock_data "aws_availability_zones" {
    defaults = { zone_ids = ["use1-az1", "use1-az2"], names = ["us-east-1a", "us-east-1b"] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

mock_provider "awscc" {}

mock_provider "docker" {}

variables {
  aws_sdk_ua_app_id           = "Collaborative_AI-DLC-test"
  project_name                = "test"
  environment                 = "test"
  powertools_service_name     = "test-agentcore"
  powertools_log_level        = "INFO"
  aws_region                  = "us-east-1"
  neptune_endpoint            = "neptune.test"
  neptune_cluster_resource_id = "cluster-TEST"
  artifacts_bucket_name       = "test-artifacts"
  artifacts_bucket_arn        = "arn:aws:s3:::test-artifacts"
  blocks_table_name           = "test-blocks"
  aidlc_repo_ref              = "main"
  bedrock_model               = "test-model"
  bedrock_region              = "us-east-1"
  network_mode                = "PUBLIC"
  build_amd64_image           = true
}

run "builds_image_by_default" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  assert {
    condition     = length(module.agentcore_docker_build) == 1 && length(module.agentcore_docker_build_amd64) == 1
    error_message = "Without image_tag both core images must be built here."
  }
  assert {
    condition     = length(output.image_tag) == 16 && data.aws_ecr_image.agentcore.image_tag == output.image_tag
    error_message = "Without image_tag the image must be tagged with the source content hash."
  }
}

run "uses_prebuilt_image" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  variables { image_tag = "1.2.3" }
  assert {
    condition     = length(module.agentcore_docker_build) == 0 && length(module.agentcore_docker_build_amd64) == 0
    error_message = "A pre-built image_tag must skip both Docker builds."
  }
  assert {
    condition     = data.aws_ecr_image.agentcore.image_tag == "1.2.3" && data.aws_ecr_image.agentcore_amd64[0].image_tag == "1.2.3-amd64"
    error_message = "The pre-built images must be looked up by the supplied tag and its -amd64 variant."
  }
  assert {
    condition     = output.image_tag == "1.2.3"
    error_message = "The image tag output must report the supplied tag."
  }
}

run "os_packages_epoch_rebuilds_image" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  variables {
    os_packages_epoch = "2026-W48"
    docker_build_args = { HTTP_PROXY = "http://proxy.example.com:8080" }
  }
  assert {
    condition     = output.image_tag != run.builds_image_by_default.image_tag && output.image_tag == substr(local.agentcore_build_sha, 0, 16)
    error_message = "A new OS package epoch must give the image a new tag and rebuild trigger."
  }
  assert {
    condition     = nonsensitive(local.agentcore_build_args) == tomap({ HTTP_PROXY = "http://proxy.example.com:8080", OS_PACKAGES_EPOCH = "2026-W48" })
    error_message = "Both builds must receive the epoch as OS_PACKAGES_EPOCH next to the configured build arguments."
  }
}

run "same_os_packages_epoch_keeps_image" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  variables { os_packages_epoch = "2026-W48" }
  assert {
    condition     = output.image_tag == run.os_packages_epoch_rebuilds_image.image_tag
    error_message = "The same epoch and sources must keep the image tag, so a second deploy does not rebuild."
  }
}

run "empty_os_packages_epoch_adds_no_build_arg" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  assert {
    condition     = !contains(keys(nonsensitive(local.agentcore_build_args)), "OS_PACKAGES_EPOCH")
    error_message = "Without an epoch the build arguments must stay unchanged."
  }
}

run "build_args_change_the_image_tag" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  variables {
    docker_build_args = { KIRO_CLI_VERSION = "2.30.0" }
  }
  assert {
    condition     = output.image_tag != run.builds_image_by_default.image_tag && output.image_tag == substr(local.agentcore_build_sha, 0, 16)
    error_message = "A build argument the Dockerfile declares must give the image a new tag, so the rebuilt image is pushed."
  }
}

run "undeclared_build_args_keep_the_image_tag" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  variables {
    docker_build_args = { HTTPS_PROXY = "http://proxy.example.com:3128", no_proxy = "localhost" }
  }
  assert {
    condition     = output.image_tag == run.builds_image_by_default.image_tag
    error_message = "Arguments the Dockerfile does not declare, such as proxy settings, must not give the image a new tag."
  }
}

run "rejects_an_invalid_os_packages_epoch" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  variables { os_packages_epoch = "2026 W48; rm -rf /" }
  expect_failures = [var.os_packages_epoch]
}

run "uses_existing_repository" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  variables {
    image_tag            = "1.2.3"
    image_repository_url = "210987654321.dkr.ecr.us-east-1.amazonaws.com/shared/agentcore"
  }
  assert {
    condition     = length(aws_ecr_repository.agentcore) == 0
    error_message = "An existing repository must replace the one created here."
  }
  assert {
    condition = (
      data.aws_ecr_image.agentcore.registry_id == "210987654321" &&
      data.aws_ecr_image.agentcore.repository_name == "shared/agentcore" &&
      data.aws_ecr_image.agentcore_amd64[0].registry_id == "210987654321"
    )
    error_message = "The images must be looked up in the existing repository's registry."
  }
  assert {
    condition     = startswith(awscc_bedrockagentcore_runtime.stage_executor.agent_runtime_artifact.container_configuration.container_uri, "210987654321.dkr.ecr.us-east-1.amazonaws.com/shared/agentcore@")
    error_message = "The runtime must run the image from the existing repository."
  }
  assert {
    condition = (
      output.ecr_repository_url == "210987654321.dkr.ecr.us-east-1.amazonaws.com/shared/agentcore" &&
      output.ecr_repository_arn == "arn:aws:ecr:us-east-1:210987654321:repository/shared/agentcore"
    )
    error_message = "The repository outputs must describe the existing repository."
  }
}

run "existing_repository_needs_prebuilt_image" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  variables {
    image_repository_url = "210987654321.dkr.ecr.us-east-1.amazonaws.com/shared/agentcore"
  }
  override_module {
    target  = module.agentcore_docker_build
    outputs = { image_uri = "example.test/agentcore:test" }
  }
  override_module {
    target  = module.agentcore_docker_build_amd64
    outputs = { image_uri = "example.test/agentcore:test-amd64" }
  }
  expect_failures = [data.aws_ecr_image.agentcore]
}

run "rejects_invalid_repository_url" {
  command = plan
  module { source = "./modules/compute/agentcore" }
  variables {
    image_tag            = "1.2.3"
    image_repository_url = "shared/agentcore"
  }
  expect_failures = [var.image_repository_url]
}
