data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_ecr_authorization_token" "token" {}

# AZ names are randomized per account; AZ IDs (use1-az1, …) are stable. We map the
# region's AgentCore-supported AZ IDs to the names that exist in THIS account so the
# runtime only ever lands in AZs where AgentCore VPC mode is available.
data "aws_availability_zones" "available" {
  state = "available"
}

# Bedrock AgentCore Runtime is exposed through the AWS Cloud Control provider
# (awscc) — the resource type AWS::BedrockAgentCore::Runtime is new and not yet a
# first-class hashicorp/aws resource. The rest of the stack stays on hashicorp/aws;
# this is the single awscc resource. The kreuzwerker/docker provider is reused for
# the (ARM64) image build, mirroring the compute/agents + realtime/yjs-server modules.
terraform {
  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.0"
    }
    awscc = {
      source  = "hashicorp/awscc"
      version = "~> 1.0, >= 1.103.0"
    }
    # Used by modules/lambda-package; declared so that terraform test can mock it.
    external = {
      source  = "hashicorp/external"
      version = ">= 1.0"
    }
  }
}

provider "docker" {
  # Private ECR push auth. Buildx source pulls instead read DOCKER_CONFIG, set
  # by scripts/with-public-ecr-auth.mjs for both ARM64 and optional AMD64 builds.
  # Support for Podman via DOCKER_HOST environment variable (e.g., unix:///path/to/podman.sock)
  # If DOCKER_HOST is not set, defaults to the standard Docker socket
  registry_auth {
    address  = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.region, data.aws_partition.current.dns_suffix)
    username = data.aws_ecr_authorization_token.token.user_name
    password = data.aws_ecr_authorization_token.token.password
  }
}

# The files the image build reads from lambda/: what the Dockerfile COPYs
# (agentcore/ and shared/) as lambda/.dockerignore leaves it, plus that ignore
# file. The image tag hashes them, so a change to any of them is pushed and a
# change to a file the image does not ship, such as a test, is not.
# scripts/test/docker-image-inputs.test.mjs checks this list against the
# Dockerfile and lambda/.dockerignore and evaluates only this block.
locals {
  # Root of the hashed image sources (fileset and filesha1 only).
  agentcore_source_path = abspath("${path.module}/../../../../lambda")

  # Both include roots and exclude patterns are ROOTED at agentcore/ + shared/.
  # Rooting the excludes keeps `fileset` from walking sibling lambda packages
  # (e.g. agents/node_modules), whose .bin/* symlinks trigger fileset's
  # "inconsistent result" bug when a `**` glob traverses a symlink.
  path_include = ["agentcore/**", "shared/**"]
  path_exclude = flatten([
    for root in ["agentcore", "shared"] : [
      "${root}/**/node_modules/**",
      "${root}/**/.git/**",
      "${root}/**/test/**",
      "${root}/**/.build/**",
      "${root}/**/builds/**",
      "${root}/**/package-lock.json",
    ]
  ])
  # lambda/.dockerignore keeps these test files in the image for the local
  # container E2E.
  path_test_files_in_image = [
    "agentcore/test/local-e2e-config.js",
    "agentcore/test/local-e2e-harness.mjs",
    "agentcore/test/helpers/v2-table.js",
    # The image installs its dependencies from this lockfile with npm ci.
    "agentcore/package-lock.json",
  ]

  agentcore_files_include = setunion([for f in local.path_include : fileset(local.agentcore_source_path, f)]...)
  agentcore_files_exclude = setunion([for f in local.path_exclude : fileset(local.agentcore_source_path, f)]...)
  agentcore_files = sort(setunion(
    setsubtract(local.agentcore_files_include, local.agentcore_files_exclude),
    local.path_test_files_in_image,
    [".dockerignore"],
  ))
  # The path is hashed with the content, so renaming or moving a file the
  # image loads by path also gives a new tag.
  agentcore_files_sha = sha1(join("\n", [for f in local.agentcore_files : "${f} ${filesha1("${local.agentcore_source_path}/${f}")}"]))
}

# The build arguments the Dockerfile declares with ARG, in every form BuildKit
# reads: any case, indented, several names on one line, or continued with a
# backslash. scripts/test/docker-image-inputs.test.mjs evaluates only this
# block.
locals {
  agentcore_dockerfile = replace(file("${path.module}/../../../../lambda/agentcore/Dockerfile"), "/\\\\[ \\t]*\\r?\\n/", "")
  agentcore_dockerfile_args = flatten([
    for line in regexall("(?im)^[ \\t]*ARG[ \\t]+(.*)$", local.agentcore_dockerfile) :
    regexall("(?:^|[ \\t])([A-Za-z_][A-Za-z0-9_]*)(?:=(?:\"[^\"]*\"|'[^']*'|[^ \\t]*))?", line[0])
  ])
}

locals {
  partition  = data.aws_partition.current.partition
  dns_suffix = data.aws_partition.current.dns_suffix

  # Build context is the repo `lambda/` dir so the image can COPY both the
  # agentcore package and the shared/ helpers it imports via ../shared.
  # The docker provider saves the build context and Dockerfile paths in state and
  # replaces the image when they change, so pass them relative to the Terraform
  # working directory: an absolute path differs in every checkout directory.
  agentcore_build_context = "${path.module}/../../../../lambda"

  # A build argument the Dockerfile declares with ARG changes what the image
  # installs (KIRO_CLI_VERSION, for example), so it is part of the image
  # identity. Other arguments stay out: Docker's predefined proxy ones only
  # route the build's downloads, so a new proxy password does not rebuild.
  # The values can hold credentials: only their hash reaches the tag.
  agentcore_content_args   = { for name, value in var.docker_build_args : name => value if contains(local.agentcore_dockerfile_args, name) }
  agentcore_build_args_sha = nonsensitive(length(local.agentcore_content_args)) == 0 ? "" : nonsensitive(sha1(jsonencode(local.agentcore_content_args)))
  # AgentCore Runtime runs arm64 only; the optional amd64 image is for x86_64
  # managed environments.
  agentcore_platform       = "linux/arm64"
  agentcore_amd64_platform = "linux/amd64"
  # The build platforms and the OS package epoch are part of the image
  # identity too: each changes what the image holds, and only a new tag
  # pushes it. The Dockerfile ARG makes a new epoch skip the cached OS
  # package layer.
  agentcore_build_sha  = sha1(join(":", [local.agentcore_files_sha, local.agentcore_platform, local.agentcore_amd64_platform, var.os_packages_epoch, local.agentcore_build_args_sha]))
  agentcore_build_args = var.os_packages_epoch == "" ? var.docker_build_args : merge(var.docker_build_args, { OS_PACKAGES_EPOCH = var.os_packages_epoch })
  # A pre-built image (var.image_tag) replaces the build below.
  build_image         = var.image_tag == null
  agentcore_image_tag = local.build_image ? substr(local.agentcore_build_sha, 0, 16) : var.image_tag
  # An existing repository (var.image_repository_url) replaces the one created
  # here, for example one shared by several environments or accounts.
  external_repository = var.image_repository_url != ""
  repository_url      = local.external_repository ? var.image_repository_url : aws_ecr_repository.agentcore[0].repository_url
  repository_parts    = split("/", var.image_repository_url)
  repository_name     = local.external_repository ? join("/", slice(local.repository_parts, 1, length(local.repository_parts))) : aws_ecr_repository.agentcore[0].name
  repository_registry = local.external_repository ? split(".", local.repository_parts[0])[0] : null
  repository_arn = local.external_repository ? format(
    "arn:%s:ecr:%s:%s:repository/%s", local.partition, split(".", local.repository_parts[0])[3],
    local.repository_registry, local.repository_name
  ) : aws_ecr_repository.agentcore[0].arn

  credential_broker_function_arn = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-credential-broker-${var.environment}"
  source_control_function_arn    = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-source-control-${var.environment}"

  # Keep billing independent from the environment name. Capacity attributes set to
  # null are omitted by Terraform when PAY_PER_REQUEST is active.
  billing_mode   = "PAY_PER_REQUEST"
  read_capacity  = null
  write_capacity = null

  # ── AgentCore VPC networking (region-agnostic AZ selection) ──────────────────
  # AgentCore Runtime VPC mode only accepts subnets in specific AZs per region,
  # published as stable AZ IDs (not the per-account-randomized names). Subnets in
  # unsupported AZs fail at resource creation. Map ID → name for this account,
  # intersect with the region's supported set, and place dedicated AgentCore
  # subnets only in those AZs. Override per-region via var.agentcore_supported_az_ids.
  vpc_enabled = var.network_mode == "VPC"

  az_id_to_name = zipmap(
    data.aws_availability_zones.available.zone_ids,
    data.aws_availability_zones.available.names,
  )

  # Verified supported AZ IDs for every AgentCore-Runtime region, transcribed from
  # the AWS devguide "Supported Availability Zones" table (verified 2026-06-26):
  # https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html
  # IDs are NON-CONTIGUOUS (e.g. us-east-1 has az1/az2/az4 — no az3/az5/az6); do not
  # "fill in" gaps. Update from that table as AWS expands coverage, or override per
  # region via var.agentcore_supported_az_ids.
  default_agentcore_az_ids = {
    "us-east-1"      = ["use1-az1", "use1-az2", "use1-az4"]
    "us-east-2"      = ["use2-az1", "use2-az2", "use2-az3"]
    "us-west-2"      = ["usw2-az1", "usw2-az2", "usw2-az3"]
    "ap-southeast-2" = ["apse2-az1", "apse2-az2", "apse2-az3"]
    "ap-south-1"     = ["aps1-az1", "aps1-az2", "aps1-az3"]
    "ap-southeast-1" = ["apse1-az1", "apse1-az2", "apse1-az3"]
    "ap-northeast-1" = ["apne1-az1", "apne1-az2", "apne1-az4"]
    "eu-west-1"      = ["euw1-az1", "euw1-az2", "euw1-az3"]
    "eu-central-1"   = ["euc1-az1", "euc1-az2", "euc1-az3"]
    "eu-north-1"     = ["eun1-az1", "eun1-az2", "eun1-az3"]
    "eu-west-3"      = ["euw3-az1", "euw3-az2", "euw3-az3"]
    "ap-northeast-2" = ["apne2-az1", "apne2-az2", "apne2-az3"]
    "eu-west-2"      = ["euw2-az1", "euw2-az2", "euw2-az3"]
    "ca-central-1"   = ["cac1-az1", "cac1-az2", "cac1-az4"]
    "sa-east-1"      = ["sae1-az1", "sae1-az2", "sae1-az3"]
    "us-gov-west-1"  = ["usgw1-az1", "usgw1-az2", "usgw1-az3"]
  }

  # Explicit override wins; else region default; else every available AZ (lets a
  # new region work, trusting the apply to surface any unsupported-AZ error).
  region_supported_az_ids = length(var.agentcore_supported_az_ids) > 0 ? var.agentcore_supported_az_ids : lookup(local.default_agentcore_az_ids, var.aws_region, data.aws_availability_zones.available.zone_ids)

  # Supported AZ IDs that actually exist in this account, resolved to AZ names.
  agentcore_az_ids   = [for id in local.region_supported_az_ids : id if contains(keys(local.az_id_to_name), id)]
  agentcore_az_names = [for id in local.agentcore_az_ids : local.az_id_to_name[id]]

  # Use up to 2 AZs for the runtime ENIs. Carve dedicated /24s high in the VPC
  # range (offset 200) so they never collide with networking's public (0..) or
  # private (10..) subnets.
  agentcore_subnet_azs = slice(local.agentcore_az_names, 0, min(2, length(local.agentcore_az_names)))

  # With subnet_ids set, use up to 2 of those in supported AZs instead of
  # carving dedicated subnets (for VPCs whose address space is managed elsewhere).
  use_provided_subnets = local.vpc_enabled && length(var.subnet_ids) > 0
  provided_supported_subnet_ids = [
    for id in(local.use_provided_subnets ? var.subnet_ids : []) : id
    if contains(local.agentcore_az_ids, data.aws_subnet.provided[id].availability_zone_id)
  ]
  runtime_subnet_ids = local.use_provided_subnets ? slice(
    local.provided_supported_subnet_ids, 0, min(2, length(local.provided_supported_subnet_ids))
  ) : aws_subnet.agentcore[*].id
}

data "aws_subnet" "provided" {
  for_each = local.use_provided_subnets ? toset(var.subnet_ids) : toset([])

  id = each.value
}

module "dynamodb_kms_runtime_access" {
  source = "../../security/dynamodb-kms-runtime-access"

  kms_key_arn = var.kms_key_arn
  dns_suffix  = local.dns_suffix
  role_names = merge(local.runtime_direct_data_access ? {
    agentcore = aws_iam_role.agentcore.name
    } : {}, local.mcp_gateway_enabled ? {
    mcp_tools       = aws_iam_role.mcp_tools[0].name
    mcp_interceptor = aws_iam_role.mcp_interceptor[0].name
    } : {}, local.engine_data_enabled ? {
    engine_data = aws_iam_role.engine_data[0].name
  } : {})
}

# ---------------------------------------------------------------------------
# ECR + ARM64 image build (AgentCore Runtime requires arm64)
# ---------------------------------------------------------------------------

moved {
  from = aws_ecr_repository.agentcore
  to   = aws_ecr_repository.agentcore[0]
}

resource "aws_ecr_repository" "agentcore" {
  count = local.external_repository ? 0 : 1

  name                 = "${var.project_name}-agentcore-${var.environment}"
  image_tag_mutability = "MUTABLE"
  force_delete         = var.environment != "prod"

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = var.tags
}

resource "aws_ecr_repository" "managed_environments" {
  name                 = "${var.project_name}-managed-environments-${var.environment}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = var.environment != "prod"

  encryption_configuration {
    encryption_type = "AES256"
  }

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = var.tags
}

# The core repository intentionally has no lifecycle policy, not even an
# UNTAGGED rule. Its tags are MUTABLE and derived from a content hash, so a
# non-reproducible rebuild under the same tag leaves the previous digest
# untagged while published environment revisions and active intents still pin
# it by sha256 - an UNTAGGED expiry would delete exactly that digest and break
# the reproducibility invariant. Registry-aware cleanup that resolves the live
# digest set first is tracked in issue #427.

# Environment images are safe to bound this way: tags are IMMUTABLE so a tag can
# never move off a digest a revision pins, and every push is tagged with its
# revision id, so an untagged image here is only aborted-push garbage.
resource "aws_ecr_lifecycle_policy" "managed_environments" {
  repository = aws_ecr_repository.managed_environments.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Expire untagged images left behind by failed or partial pushes"
      selection = {
        tagStatus   = "untagged"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 7
      }
      action = {
        type = "expire"
      }
    }]
  })
}

moved {
  from = module.agentcore_docker_build
  to   = module.agentcore_docker_build[0]
}

module "agentcore_docker_build" {
  count = local.build_image ? 1 : 0

  source  = "terraform-aws-modules/lambda/aws//modules/docker-build"
  version = "8.13.4"

  keep_remotely   = true
  create_ecr_repo = false
  ecr_repo        = local.repository_name
  ecr_address     = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.region, local.dns_suffix)

  use_image_tag    = true
  image_tag        = local.agentcore_image_tag
  source_path      = local.agentcore_build_context
  docker_file_path = "${local.agentcore_build_context}/agentcore/Dockerfile"
  platform         = local.agentcore_platform
  builder          = "default"
  build_args       = local.agentcore_build_args

  triggers = {
    dir_sha = local.agentcore_build_sha
  }
}

data "aws_ecr_image" "agentcore" {
  registry_id     = local.repository_registry
  repository_name = local.repository_name
  image_tag       = local.agentcore_image_tag
  lifecycle {
    precondition {
      condition     = !local.external_repository || !local.build_image
      error_message = "image_repository_url needs image_tag: images are not built into an existing repository."
    }
  }

  depends_on = [module.agentcore_docker_build]
}

# Optional amd64 build of the same core image. AgentCore microVMs are
# arm64-only, but the Instances compute type also runs x86_64 — managed
# environments targeting x86_64 instances need an amd64 core to build FROM.
# Gated behind var.build_amd64_image so default installs pay no extra build.
module "agentcore_docker_build_amd64" {
  count = var.build_amd64_image && local.build_image ? 1 : 0

  source  = "terraform-aws-modules/lambda/aws//modules/docker-build"
  version = "8.13.4"

  # Same as the arm64 build: published core revisions pin this image by
  # digest (amd64Image) and x86_64 environments build FROM it, so a rebuild
  # must not delete the previous image from the repository.
  keep_remotely   = true
  create_ecr_repo = false
  ecr_repo        = local.repository_name
  ecr_address     = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.region, local.dns_suffix)

  use_image_tag    = true
  image_tag        = "${local.agentcore_image_tag}-amd64"
  source_path      = local.agentcore_build_context
  docker_file_path = "${local.agentcore_build_context}/agentcore/Dockerfile"
  platform         = local.agentcore_amd64_platform
  builder          = "default"
  build_args       = local.agentcore_build_args

  triggers = {
    dir_sha = local.agentcore_build_sha
  }
}

data "aws_ecr_image" "agentcore_amd64" {
  count = var.build_amd64_image ? 1 : 0

  registry_id     = local.repository_registry
  repository_name = local.repository_name
  image_tag       = "${local.agentcore_image_tag}-amd64"

  depends_on = [module.agentcore_docker_build_amd64]
}

# ---------------------------------------------------------------------------
# v2 process/state table (EXEC#/STAGE#/EVENT#/HUMAN#/METRIC#/OUTPUT#)
#   GSI1 = project-status browse, GSI2 = per-execution type/state
#   GSI3 = sparse maintenance index for active executions and parked PR waits
# ---------------------------------------------------------------------------

resource "aws_dynamodb_table" "v2_executions" {
  name                        = "${var.project_name}-v2-executions-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "pk"
  range_key                   = "sk"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  # Ephemeral authentication records and empty discussion drafts set this field.
  # Historical execution records are retained unchanged.
  ttl {
    attribute_name = "agentAuthTtl"
    enabled        = true
  }

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  attribute {
    name = "GSI1PK"
    type = "S"
  }
  attribute {
    name = "GSI1SK"
    type = "S"
  }
  attribute {
    name = "GSI2PK"
    type = "S"
  }
  attribute {
    name = "GSI2SK"
    type = "S"
  }
  attribute {
    name = "GSI3PK"
    type = "S"
  }
  attribute {
    name = "GSI3SK"
    type = "S"
  }

  global_secondary_index {
    name            = "GSI1"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity
    key_schema {
      attribute_name = "GSI1PK"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "GSI1SK"
      key_type       = "RANGE"
    }
  }

  global_secondary_index {
    name            = "GSI2"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity
    key_schema {
      attribute_name = "GSI2PK"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "GSI2SK"
      key_type       = "RANGE"
    }
  }

  global_secondary_index {
    name            = "GSI3"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity
    key_schema {
      attribute_name = "GSI3PK"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "GSI3SK"
      key_type       = "RANGE"
    }
  }

  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = var.tags
}

# ---------------------------------------------------------------------------
# IAM execution role for the AgentCore Runtime
# ---------------------------------------------------------------------------

resource "aws_iam_role" "agentcore" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-agentcore-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "bedrock-agentcore.${local.dns_suffix}" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy" "agentcore" {
  name = "agentcore-policy"
  role = aws_iam_role.agentcore.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          # Pull the container image.
          Effect = "Allow"
          Action = ["ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage", "ecr:BatchCheckLayerAvailability"]
          Resource = [
            local.repository_arn,
            aws_ecr_repository.managed_environments.arn,
          ]
        },
        {
          Effect   = "Allow"
          Action   = ["ecr:GetAuthorizationToken"]
          Resource = "*"
        },
        {
          # Git and agent credentials are fetched just-in-time from the broker.
          # Provider review operations use the token-owning source-control service
          # (only its `runtime` alias once runtime grants are enforced).
          Effect = "Allow"
          Action = ["lambda:InvokeFunction"]
          Resource = concat(
            [local.credential_broker_function_arn],
            local.runtime_direct_data_access ? [local.source_control_function_arn] : [],
          )
        },
        {
          # General runtime hardening: application credentials cannot assume another role.
          # Credential acquisition belongs to the broker.
          Effect   = "Deny"
          Action   = ["sts:AssumeRole"]
          Resource = "*"
        },
        {
          Effect   = "Allow"
          Action   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:CreateLogGroup"]
          Resource = "arn:${local.partition}:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/bedrock-agentcore/*"
        },
      ],
      # Direct data access for runtimes on the pre-engine-data path. Removed
      # once runtime grants are enforced: engine-data and the credential broker
      # then serve every one of these reads and writes under a grant. (A filter,
      # not a conditional: the statement shapes differ and would not unify.)
      [for statement in [
        {
          # Business graph (Neptune) read + write.
          Effect   = "Allow"
          Action   = ["neptune-db:ReadDataViaQuery", "neptune-db:WriteDataViaQuery", "neptune-db:DeleteDataViaQuery", "neptune-db:connect"]
          Resource = "arn:${local.partition}:neptune-db:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:${var.neptune_cluster_resource_id}/*"
        },
        {
          # v2 process state table (+ its indexes) and the blocks table (read).
          Effect = "Allow"
          Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:ConditionCheckItem"]
          Resource = compact([
            aws_dynamodb_table.v2_executions.arn,
            "${aws_dynamodb_table.v2_executions.arn}/index/*",
            var.blocks_table_arn,
            var.blocks_table_arn != "" ? "${var.blocks_table_arn}/index/*" : "",
            var.connections_table_arn,
            var.connections_table_arn != "" ? "${var.connections_table_arn}/index/*" : "",
          ])
        },
        {
          # Block bodies + the commit-pinned runtime snapshot (read).
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:GetObjectVersion", "s3:ListBucket"]
          Resource = [var.artifacts_bucket_arn, "${var.artifacts_bucket_arn}/*"]
        },
      ] : statement if local.runtime_direct_data_access],
      local.runtime_direct_data_access && var.websocket_execution_arn != "" ? [
        {
          # Push live output/questions to the realtime websocket.
          Effect   = "Allow"
          Action   = ["execute-api:ManageConnections"]
          Resource = "${var.websocket_execution_arn}/*"
        },
      ] : [],
      local.runtime_direct_data_access ? [
        {
          # Read non-secret agent model settings. Agent credentials are resolved
          # only through the credential broker using a signed invocation grant.
          Effect = "Allow"
          Action = ["ssm:GetParameter", "ssm:GetParameters"]
          Resource = [
            aws_ssm_parameter.cli_models.arn,
            aws_ssm_parameter.tier_models.arn,
          ]
        },
      ] : [],
      # Not in the gateway_only profile (mcp-gateway-targets.tf denies it).
      local.runtime_direct_data_access && var.runtime_mcp_credentials != "gateway_only" ? [
        {
          # MCP secrets: at stage start (and verify) the runtime resolves the
          # `${VAR}` refs in a config from SSM SecureString, tier-scoped — global at
          # {prefix}/mcp-secrets/*, project at {prefix}/projects/<id>/mcp-secrets/*.
          # WithDecryption uses the account-default aws/ssm key, so no explicit
          # kms:Decrypt statement is needed (implicit for the reader).
          Effect = "Allow"
          Action = ["ssm:GetParameter", "ssm:GetParameters"]
          Resource = [
            "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/mcp-secrets/*",
            "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/mcp-secrets/*",
          ]
        },
      ] : [],
      [
        {
          # Async stage invocation (docs/v2-parallel.md WP1): the run-stage-start
          # background job completes/heartbeats the durable callback the
          # orchestrator suspended on. ARN constructed from naming convention
          # (module dependency direction forbids passing the function ARN in:
          # api → agentcore would become a cycle). Mirrors the intents policy.
          Effect = "Allow"
          Action = [
            "lambda:SendDurableExecutionCallbackSuccess",
            "lambda:SendDurableExecutionCallbackFailure",
            "lambda:SendDurableExecutionCallbackHeartbeat",
          ]
          Resource = [
            "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-v2-orchestrator-${var.environment}",
            "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-v2-orchestrator-${var.environment}:*",
          ]
        },
      ],
    )
  })
}

resource "aws_cloudwatch_log_group" "agentcore" {
  name              = "/aws/bedrock-agentcore/${var.project_name}-${var.environment}"
  retention_in_days = var.environment == "prod" ? 30 : 7
  tags              = var.tags
}

# ---------------------------------------------------------------------------
# Agent Settings — SSM Parameters (managed via Admin UI at runtime)
#   Read by this runtime at startup (auth-resolver / model-resolver) and by the
#   agents + intents lambdas (Admin settings API, model defaults/pricing).
#   Formerly defined in modules/compute/agents (the retired v1 ECS pool) —
#   root-level `moved` blocks preserve the stored values across the migration.
# ---------------------------------------------------------------------------

# Bedrock bearer token — optional alternative to IAM role auth.
# Created with a placeholder value; updated at runtime via the Admin UI.
resource "aws_ssm_parameter" "bedrock_bearer_token" {
  name        = "/${var.project_name}/${var.environment}/bedrock-bearer-token"
  description = "AWS_BEARER_TOKEN_BEDROCK for Claude Code / OpenCode (leave blank to use IAM role)"
  type        = "SecureString"
  value       = "placeholder"

  lifecycle {
    # Never overwrite a value that was set via the Admin UI
    ignore_changes = [value]
  }

  tags = var.tags
}

# Default agent models by CLI — JSON object managed by the Admin UI at runtime.
resource "aws_ssm_parameter" "cli_models" {
  name        = "/${var.project_name}/${var.environment}/cli-models"
  description = "Default agent model IDs by CLI (JSON object)"
  type        = "String"
  value = jsonencode(merge(
    var.kiro_model != "" ? { kiro = var.kiro_model } : {},
    var.bedrock_model != "" ? {
      opencode = can(regex("^amazon-bedrock/", var.bedrock_model)) ? var.bedrock_model : "amazon-bedrock/${var.bedrock_model}"
    } : {},
    var.codex_model != "" ? { codex = var.codex_model } : {}
  ))

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Tier-model configuration — per-agent-tier model rows (judgment / balanced /
# templated) plus the fallback row (no tier resolvable) and the Quorum row
# (discussion/edit one-shots), each a per-CLI JSON map. Managed by the Admin UI
# at runtime; merged UNDER a project's tier_models at intent create.
resource "aws_ssm_parameter" "tier_models" {
  name        = "/${var.project_name}/${var.environment}/tier-models"
  description = "Agent tier → model configuration incl. fallback + quorum rows (JSON, Admin UI managed)"
  type        = "String"
  value       = "{}"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Derive-time graph enrichment mode — "llm" (a bounded one-shot agent-CLI call
# per approved artifact adds gist/claims summary metadata; topology stays
# deterministic either way) or "off" (deterministic projection only). Enabled
# by default on fresh deploys; managed by the Admin UI at runtime (the
# ignore_changes lifecycle keeps an admin's choice across applies). Snapshotted
# onto each execution's META row at intent create, so a toggle flip takes
# effect on the next intent without a redeploy.
resource "aws_ssm_parameter" "derive_enrichment" {
  name        = "/${var.project_name}/${var.environment}/derive-enrichment"
  description = "Graph derive-time enrichment mode: llm | off (Admin UI managed)"
  type        = "String"
  value       = "llm"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Stage skipping — platform-wide toggle for per-intent stage skipping
# (create-time deselection of CONDITIONAL stages + gate-time "skip to stage X").
# Disabled by default: skipping bypasses parts of the methodology, so an
# operator must opt in. Managed by the Admin UI at runtime; projects may
# override per-project (Project vertex `stage_skipping`). The EFFECTIVE value
# is snapshotted onto each execution's META row at intent create, so a toggle
# flip takes effect on the next intent without a redeploy and never changes a
# run mid-flight.
resource "aws_ssm_parameter" "stage_skipping" {
  name        = "/${var.project_name}/${var.environment}/stage-skipping"
  description = "Per-intent stage skipping: enabled | disabled (Admin UI managed)"
  type        = "String"
  value       = "disabled"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Platform-wide pull-request delivery strategy. Projects store either an
# explicit override or `default`; the effective value is snapshotted onto each
# new intent. `intent-pr` is the fail-safe deployment default.
resource "aws_ssm_parameter" "pr_strategy" {
  name        = "/${var.project_name}/${var.environment}/pr-strategy"
  description = "Pull-request delivery strategy: intent-pr | pr-per-unit (Admin UI managed)"
  type        = "String"
  value       = "intent-pr"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Platform-wide lane sync policy (none | before-stage). Projects store either
# an explicit override or `default`; the effective value is snapshotted onto
# each new intent. var.lane_sync_policy seeds the value when the parameter is
# created; the Admin UI manages it afterwards.
resource "aws_ssm_parameter" "lane_sync_policy" {
  name        = "/${var.project_name}/${var.environment}/lane-sync-policy"
  description = "Unit lane sync with the intent branch: none | before-stage (Admin UI managed)"
  type        = "String"
  value       = var.lane_sync_policy

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Composer LLM bypass — when enabled (the default) a clean deterministic
# keyword match answers a front compose without any LLM call; disabling it
# forces every compose through the composer agent. Managed by the Admin UI.
resource "aws_ssm_parameter" "compose_llm_bypass" {
  name        = "/${var.project_name}/${var.environment}/compose-llm-bypass"
  description = "Composer deterministic keyword bypass: enabled | disabled (Admin UI managed)"
  type        = "String"
  value       = "enabled"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Agent CLIs disabled platform-wide — a JSON array of CLI ids (kiro, claude,
# opencode, codex). A disabled CLI cannot be selected for a new intent, a DRAFT
# compose/assist, or as a space's recommended CLI; runs that already pinned it
# are unaffected. Seeded from var.disabled_clis (empty = all enabled), then
# managed by the Admin UI at runtime.
resource "aws_ssm_parameter" "disabled_clis" {
  name        = "/${var.project_name}/${var.environment}/disabled-clis"
  description = "Agent CLIs disabled for selection (JSON array, Admin UI managed)"
  type        = "String"
  value       = jsonencode(var.disabled_clis)

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Kiro API key — stored as SecureString; set via Admin UI.
# Created with a placeholder; the driver treats "placeholder" as "not configured".
resource "aws_ssm_parameter" "kiro_api_key" {
  name        = "/${var.project_name}/${var.environment}/kiro-api-key"
  description = "KIRO_API_KEY for Kiro CLI authentication"
  type        = "SecureString"
  value       = "placeholder"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# ---------------------------------------------------------------------------
# VPC networking for the runtime (only when network_mode = "VPC")
#   Dedicated private subnets in AgentCore-supported AZs, NAT-routed for egress
#   (AWS API calls + agent CLI HTTPS), reaching Neptune over the VPC.
# ---------------------------------------------------------------------------

resource "aws_subnet" "agentcore" {
  count = local.vpc_enabled && !local.use_provided_subnets ? length(local.agentcore_subnet_azs) : 0

  vpc_id            = var.vpc_id
  availability_zone = local.agentcore_subnet_azs[count.index]
  # /24s high in the VPC range (offset 200), clear of networking's 0.. and 10.. subnets.
  cidr_block = cidrsubnet(var.vpc_cidr, 8, count.index + 200)

  tags = merge(var.tags, {
    Name = "${var.project_name}-agentcore-${var.environment}-${count.index + 1}"
  })
}

resource "aws_route_table_association" "agentcore" {
  count = local.vpc_enabled ? length(aws_subnet.agentcore) : 0

  subnet_id = aws_subnet.agentcore[count.index].id
  # Reuse the networking module's NAT-routed private route table(s) for egress.
  route_table_id = element(var.private_route_table_ids, count.index)
}

resource "aws_security_group" "agentcore" {
  count = local.vpc_enabled ? 1 : 0

  name_prefix = "${var.project_name}-agentcore-${var.environment}"
  description = "AgentCore Runtime ENIs; egress only (Neptune over VPC + AWS APIs + CLI HTTPS)"
  vpc_id      = var.vpc_id

  egress {
    description = "All egress (Neptune 8182 in-VPC, AWS API + agent CLI HTTPS via NAT)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = var.tags

  lifecycle {
    precondition {
      condition     = !local.use_provided_subnets || length(local.provided_supported_subnet_ids) > 0
      error_message = "None of subnet_ids is in an AgentCore-supported Availability Zone (see agentcore_supported_az_ids)."
    }
  }
}

# ---------------------------------------------------------------------------
# The AgentCore Runtime (awscc → AWS::BedrockAgentCore::Runtime)
# ---------------------------------------------------------------------------

locals {
  runtime_environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID             = var.aws_sdk_ua_app_id
    V2_WORKSPACE_DIR              = "/mnt/workspace"
    V2_PROCESS_TABLE              = aws_dynamodb_table.v2_executions.name
    AIDLC_REPO_REF                = var.aidlc_repo_ref
    BEDROCK_MODEL                 = var.bedrock_model
    BEDROCK_REGION                = var.bedrock_region
    AWS_REGION                    = var.aws_region
    CREDENTIAL_BROKER_FUNCTION    = "${var.project_name}-credential-broker-${var.environment}"
    SOURCE_CONTROL_FUNCTION       = "${var.project_name}-source-control-${var.environment}"
    RUNTIME_COMPATIBILITY_VERSION = "1"
    POWERTOOLS_SERVICE_NAME       = var.powertools_service_name
    POWERTOOLS_LOG_LEVEL          = var.powertools_log_level
    }, local.runtime_direct_data_access ? {
    # Only the direct clients read these; engine-data and the broker own them
    # once runtime grants are enforced.
    BLOCKS_TABLE           = var.blocks_table_name
    ARTIFACTS_BUCKET       = var.artifacts_bucket_name
    NEPTUNE_ENDPOINT       = var.neptune_endpoint
    CONNECTIONS_TABLE      = var.connections_table_name
    WEBSOCKET_ENDPOINT     = var.websocket_endpoint
    MCP_SECRETS_SSM_PREFIX = "/${var.project_name}/${var.environment}"
    } : {
    # The role holds no process-table access: invocations needing a sandbox
    # policy must carry one instead of the runtime reading the settings.
    RUNTIME_DATA_ACCESS = "engine_data_only"
    }, local.mcp_gateway_enabled ? {
    AIDLC_MCP_GATEWAY_URL    = aws_bedrockagentcore_gateway.mcp[0].gateway_url
    AIDLC_MCP_GATEWAY_TARGET = aws_bedrockagentcore_gateway_target.aidlc[0].name
    } : {}, var.runtime_mcp_credentials == "gateway_only" ? {
    RUNTIME_MCP_CREDENTIALS = "gateway_only"
    } : {}, length(local.mcp_gateway_custom_targets) > 0 ? {
    # Tells the runtime to materialize the customer-tool proxy; it carries no
    # target, endpoint or credential.
    AIDLC_MCP_GATEWAY_CUSTOM_TARGETS = "true"
    } : {}, local.engine_data_enabled ? {
    ENGINE_DATA_FUNCTION    = module.engine_data_lambda[0].lambda_function_name
    SOURCE_CONTROL_FUNCTION = local.source_control_runtime_alias_arn
    # Inference routing a deployment opts into. Absent keys keep the runtime's
    # environment, and with it every published environment's, as it was.
    } : {}, var.bedrock_gateway_url != "" ? {
    BEDROCK_GATEWAY_URL = var.bedrock_gateway_url
    } : {}, var.bedrock_gateway_url != "" && var.bedrock_gateway_disable_content_type_guard ? {
    BEDROCK_GATEWAY_DISABLE_CONTENT_TYPE_GUARD = "true"
    } : {}, length(var.bedrock_model_aliases) > 0 ? {
    AIDLC_MODEL_ALIASES = jsonencode(var.bedrock_model_aliases)
  } : {})
}

resource "awscc_bedrockagentcore_runtime" "stage_executor" {
  depends_on = [
    aws_iam_role_policy.agentcore,
    aws_iam_role_policy.agentcore_invoke_mcp_gateway,
    aws_iam_role_policy.agentcore_invoke_engine_data,
    # The native workspace storage has to be mountable before the runtime
    # carries its entry: a mount that fails makes every invocation fail.
    aws_iam_role_policy.agentcore_native_workspace,
    aws_efs_file_system_policy.native_workspace,
    aws_efs_mount_target.native_workspace,
  ]

  agent_runtime_name = replace("${var.project_name}_agentcore_${var.environment}", "-", "_")
  role_arn           = aws_iam_role.agentcore.arn
  # The container speaks the HTTP contract (POST /invocations + GET /ping on 8080).
  protocol_configuration = "HTTP"

  # Keep microVMs on V1 until the snapshot restore qualification in #719 passes.
  platform_version = "V1"

  agent_runtime_artifact = {
    container_configuration = {
      container_uri = "${local.repository_url}@${data.aws_ecr_image.agentcore.image_digest}"
    }
  }

  # VPC mode so the runtime's ENIs reach Neptune (private) over the VPC; PUBLIC
  # otherwise. network_mode_config is required iff network_mode = "VPC".
  network_configuration = {
    network_mode = var.network_mode
    network_mode_config = local.vpc_enabled ? {
      subnets         = local.runtime_subnet_ids
      security_groups = aws_security_group.agentcore[*].id
    } : null
  }

  # Managed session storage — a per-session persistent mount that survives
  # stop/resume for the same runtimeSessionId (no VPC required). This is what lets
  # a parked question resume hours-to-days later: the git checkout from init-ws AND
  # the headless CLI's conversation store both live under /mnt/workspace, so a
  # microVM reap mid-wait (or a deliberate StopRuntimeSession) loses no state.
  # Failure modes the resume path must handle (see docs/v2-resume.md, D2):
  #   - a NEW session (fresh runtimeSessionId) starts with an EMPTY mount.
  #   - the mount EXPIRES after 14 days idle.
  # Field-proven (staging incident 2026-07-07): a runtime image redeploy does
  # NOT wipe the mount of a LIVE session — the session keeps its microVM (old
  # image + mount) until stopped/idle-reaped, and the mount is re-attached by
  # session id afterwards. Rewind/cancel therefore stop the session explicitly
  # (lambda/intents) so relaunches pick up the current image.
  #
  # With enable_native_workspace_storage, the runtime also mounts the native
  # workspace file system (native-workspace-storage.tf). Unlike the session
  # storage, that mount is the same for every session of the runtime.
  filesystem_configurations = concat(
    [{ session_storage = { mount_path = "/mnt/workspace" } }],
    local.native_workspace_storage_enabled ? [{
      efs_access_point = {
        access_point_arn = aws_efs_access_point.native_workspace[0].arn
        mount_path       = local.native_workspace_mount_path
      }
    }] : [],
  )

  # idle 900s: with park/resume a parked question lets the session idle and free
  # compute after 15 min (the resume lambda may also StopRuntimeSession sooner).
  # max_lifetime 28800s (8h, the cap): long ACTIVE stages get headroom; a reap
  # mid-park is now recoverable from the persistent mount. idle must be <= max.
  lifecycle_configuration = { idle_runtime_session_timeout = 900, max_lifetime = 28800 }

  environment_variables = local.runtime_environment_variables

  tags = var.tags
}

# The version this apply leaves the runtime on. The resource's own
# agent_runtime_version keeps its pre-update value through an in-place update
# (the provider plans it from state) and only catches up on the next refresh,
# so consumers reading it stay one version behind until a second apply.
# depends_on defers this read until the update has completed; without it the
# read happens at plan time and returns the same stale version.
data "awscc_bedrockagentcore_runtime" "stage_executor" {
  id         = awscc_bedrockagentcore_runtime.stage_executor.id
  depends_on = [awscc_bedrockagentcore_runtime.stage_executor]
}
