data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  # The event bus of the platform. Every deployment has it: the producers of
  # notifications publish their requests to it (notification-ingest.tf).
  event_bus_name = var.notification_event_bus_name != "" ? var.notification_event_bus_name : "${var.project_name}-${var.environment}-events"

  # Outbound notification events (shared/notification-events.js) go to the
  # same bus: only the Lambdas that publish get the bus and permission, and
  # only when enabled.
  notification_event_bus_name = var.notification_events_enabled ? local.event_bus_name : ""
  notification_event_env = var.notification_events_enabled ? {
    NOTIFICATION_EVENT_BUS    = local.notification_event_bus_name
    NOTIFICATION_EVENT_SOURCE = var.notification_event_source
  } : {}
  notification_event_publishers = var.notification_events_enabled ? {
    projects        = aws_iam_role.neptune_artifacts.id
    discussions     = aws_iam_role.discussions.id
    v2_orchestrator = aws_iam_role.v2_orchestrator.id
    # Space access requests (space.access.requested, space.access.decided).
    users = aws_iam_role.users.id
  } : {}

  # The detail types each function puts on the event bus of the platform, by
  # source: its role may put these and no others.
  # scripts/test/terraform-hardening.test.mjs compares both maps with the
  # code of each function.
  #
  # The events of the platform for itself, with the source of the
  # notification requests (notification-ingest.tf, gate-notifications.tf).
  internal_event_types = {
    discussions     = [local.notification_request_detail_type]
    users           = [local.notification_request_detail_type]
    intents         = [local.notification_request_detail_type]
    v2_orchestrator = [local.gate_pending_detail_type]
  }
  # The outbound notification events, with the source of the deployment
  # (docs/using-the-platform/notification-events.md).
  notification_event_types = {
    projects        = ["space.created"]
    discussions     = ["discussion.message", "discussion.resolved"]
    users           = ["space.access.requested", "space.access.decided"]
    v2_orchestrator = ["gate.pending"]
  }

  # A request names a source and a detail type for each of its events, and
  # each one must be listed: ForAllValues alone would also allow a request
  # without the key.
  internal_event_publish_statements = {
    for name, detail_types in local.internal_event_types : name => {
      Effect   = "Allow"
      Action   = ["events:PutEvents"]
      Resource = aws_cloudwatch_event_bus.notifications.arn
      Condition = {
        "ForAllValues:StringEquals" = {
          "events:source"      = [local.notification_request_source]
          "events:detail-type" = detail_types
        }
        Null = { "events:source" = "false", "events:detail-type" = "false" }
      }
    }
  }

  partition            = data.aws_partition.current.partition
  dns_suffix           = data.aws_partition.current.dns_suffix
  enable_public_egress = contains(["public-egress", "all"], var.lambda_vpc_scope)
  all_lambdas_in_vpc   = var.lambda_vpc_scope == "all"

  powertools_service_name = var.powertools_service_name

  # runtime_mcp_credentials = gateway_only (lambda/shared/runtime-mcp-policy.js),
  # set only in the strict profile so default deployments are unchanged.
  runtime_mcp_policy_env = var.runtime_mcp_credentials == "gateway_only" ? {
    RUNTIME_MCP_CREDENTIALS = "gateway_only"
  } : {}

  # Neptune IAM resource ARN (scoped to the specific cluster only)
  neptune_resource_arn = "arn:${local.partition}:neptune-db:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:${var.neptune_cluster_resource_id}/*"

  # Both forms are needed because durable invocations target the `live` alias.
  v2_orchestrator_function_arns = [
    "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-v2-orchestrator-${var.environment}",
    "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-v2-orchestrator-${var.environment}:*",
  ]

  source_control_function_arn      = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-source-control-${var.environment}"
  credential_broker_function_arn   = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-credential-broker-${var.environment}"
  credential_metadata_function_arn = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-credential-metadata-${var.environment}"
  agents_function_arn              = "arn:${local.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}-agents-${var.environment}"
  managed_agentcore_runtime_arn    = "arn:${local.partition}:bedrock-agentcore:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:runtime/*"

  # Reusable assume-role policy for Lambda services
  lambda_assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "lambda.${local.dns_suffix}" }
    }]
  })

  # Neptune CRUD permissions (12 read/write Lambdas)
  neptune_statement = {
    Effect = "Allow"
    Action = [
      "neptune-db:ReadDataViaQuery",
      "neptune-db:WriteDataViaQuery",
      "neptune-db:DeleteDataViaQuery",
      "neptune-db:connect"
    ]
    Resource = local.neptune_resource_arn
  }
}

module "dynamodb_kms_runtime_access" {
  source = "../../security/dynamodb-kms-runtime-access"

  kms_key_arn = var.kms_key_arn
  dns_suffix  = local.dns_suffix
  role_names = {
    agents_orchestrator    = aws_iam_role.agents_orchestrator.name
    bitbucket_connector    = aws_iam_role.bitbucket_connector.name
    azure_devops_connector = aws_iam_role.azure_devops_connector.name
    blocks                 = aws_iam_role.blocks.name
    cognito_reader         = aws_iam_role.cognito_reader.name
    credential_broker      = aws_iam_role.credential_broker.name
    discussions            = aws_iam_role.discussions.name
    github_connector       = aws_iam_role.github_connector.name
    gitlab_connector       = aws_iam_role.gitlab_connector.name
    intent_pin_lookup      = aws_iam_role.intent_pin_lookup.name
    intents                = aws_iam_role.intents.name
    neptune_artifacts      = aws_iam_role.neptune_artifacts.name
    neptune_questions      = aws_iam_role.neptune_questions.name
    neptune_tasks          = aws_iam_role.neptune_tasks.name
    neptune_reader         = aws_iam_role.neptune_reader.name
    membership_migration   = aws_iam_role.membership_migration.name
    notification_delivery  = aws_iam_role.notification_delivery.name
    notification_ingest    = aws_iam_role.notification_ingest.name
    notification_settings  = aws_iam_role.notification_settings.name
    notifications          = aws_iam_role.notifications.name
    seed_blocks            = aws_iam_role.seed_blocks.name
    source_control         = aws_iam_role.source_control.name
    trackers               = aws_iam_role.trackers.name
    users                  = aws_iam_role.users.name
    user_access_cleanup    = aws_iam_role.user_access_cleanup.name
    v2_orchestrator        = aws_iam_role.v2_orchestrator.name
    workflows              = aws_iam_role.workflows.name
  }
}

# =============================================================================
# Least-privilege IAM roles — one per Lambda responsibility domain.
#
# Threat model: avoids an over-privileged shared role.
# Prior to this split, all 16 REST-API Lambdas shared a single role with
# permissions for SecretsManager, SSM git-token/*, ECS RunTask, IAM PassRole,
# Cognito ListUsers — a compromise of any Lambda exposed all of them.
#
# After the split each Lambda receives only the permissions its handler
# actually invokes (verified by AWS SDK imports + commands + env vars audit).
# Blast radius reduced by ~90%.
# =============================================================================

# -----------------------------------------------------------------------------
# Role 1: neptune-reader (10 Lambdas, pure Neptune CRUD)
# Lambdas: users, sprints, requirements, user-stories,
#          code-files, reviews, sprint-graph, general-info, timeline-events,
#          purge-neptune
# -----------------------------------------------------------------------------
resource "aws_iam_role" "neptune_reader" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-neptune-reader-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "neptune_reader_basic" {
  role       = aws_iam_role.neptune_reader.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "neptune_reader_vpc" {
  role       = aws_iam_role.neptune_reader.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "neptune_reader" {
  name = "neptune-access"
  role = aws_iam_role.neptune_reader.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = compact([var.git_connections_table_arn, var.git_provider_connections_table_arn])
      }
    ]
  })
}

# Project membership management also invalidates any OAuth bindings delegated
# by a removed member. Keep that write grant isolated from the read-only
# Lambdas that share neptune-reader.
resource "aws_iam_role" "users" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-users-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "users_basic" {
  role       = aws_iam_role.users.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "users_vpc" {
  role       = aws_iam_role.users.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "users" {
  name = "membership-and-binding-invalidation"
  role = aws_iam_role.users.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      local.internal_event_publish_statements.users,
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Query"]
        Resource = [var.blocks_table_arn, "${var.blocks_table_arn}/index/*", var.v2_executions_table_arn]
      },
      {
        # An intent's pinned block versions are read in batches for its plan.
        Effect   = "Allow"
        Action   = ["dynamodb:BatchGetItem"]
        Resource = [var.blocks_table_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = ["${var.artifacts_bucket_arn}/aidlc-releases/*", "${var.artifacts_bucket_arn}/aidlc-catalogs/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:UpdateItem"]
        Resource = [var.source_control_bindings_table_arn]
      },
      {
        # A member who is removed from a space keeps no notification record of
        # it: the members route reads the records of that member and deletes
        # those of the space. Nothing else of the notification store is open to
        # this function.
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:DeleteItem"]
        Resource = var.notification_store_table_arn
      },
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 2: neptune-questions (1 Lambda — questions)
# Read-only sprint Q&A history: plain Neptune access. (The DynamoDB
# agent-questions statement went with the retired v1 answer/resume path.)
# -----------------------------------------------------------------------------
resource "aws_iam_role" "neptune_questions" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-neptune-questions-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "neptune_questions_basic" {
  role       = aws_iam_role.neptune_questions.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "neptune_questions_vpc" {
  role       = aws_iam_role.neptune_questions.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "neptune_questions" {
  name = "neptune-and-questions-table"
  role = aws_iam_role.neptune_questions.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 3: github-connector (1 Lambda — github)
# OAuth callback + token storage; no Neptune, no ECS, no Cognito.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "github_connector" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-github-connector-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "github_connector_basic" {
  role       = aws_iam_role.github_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "github_connector_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.github_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "github_connector" {
  name = "github-oauth-and-token-storage"
  role = aws_iam_role.github_connector.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
        Resource = compact([
          var.git_connections_table_arn,
          var.git_provider_connections_table_arn,
          var.tracker_connections_table_arn,
          var.source_control_bindings_table_arn,
          "${var.source_control_bindings_table_arn}/index/*",
        ])
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = concat([var.github_oauth_secret_arn], values(var.github_instance_secrets), values(var.github_instance_app_secrets))
      },
      # GitHub App auth: read the private key for installation-token minting
      # and validation probes; write it from the Admin "GitHub Integration"
      # card (PUT /github/admin/config, platform-admin gated).
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
        Resource = [var.github_app_private_key_secret_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"]
        Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
      },
      # App identity config is managed independently from OAuth. Projects bind
      # a discovered installation per repository.
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = [var.github_app_config_param_arn]
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 3b: trackers (1 Lambda — trackers)
# Provider-agnostic tracker integration. Git-backed issue operations invoke the
# project source-control service. This role only deletes Git OAuth parameters
# when a user disconnects; it never reads repository credentials.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "trackers" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-trackers-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "trackers_basic" {
  role       = aws_iam_role.trackers.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "trackers_vpc" {
  role       = aws_iam_role.trackers.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "trackers" {
  name = "tracker-providers"
  role = aws_iam_role.trackers.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        local.neptune_statement,
        {
          Effect = "Allow"
          Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:Scan"]
          Resource = compact([
            var.git_connections_table_arn,
            var.git_provider_connections_table_arn,
            var.tracker_connections_table_arn,
            var.source_control_bindings_table_arn,
            "${var.source_control_bindings_table_arn}/index/*",
            var.v2_executions_table_arn,
            "${var.v2_executions_table_arn}/index/*",
          ])
        },
        {
          Effect   = "Allow"
          Action   = ["lambda:InvokeFunction"]
          Resource = [local.source_control_function_arn]
        },
        {
          Effect   = "Allow"
          Action   = ["ssm:DeleteParameter"]
          Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
        },
        # Jira Cloud (Phase 3 / #197): the trackers lambda owns the Jira OAuth
        # flow end to end — it reads the OAuth credentials from Secrets Manager
        # and persists access + refresh tokens into a dedicated SSM prefix so
        # the GitHub-token policy stays scoped narrowly.
        {
          Effect   = "Allow"
          Action   = ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"]
          Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/jira-token/*"
        },
      ],
      # Tracker OAuth secrets — read for OAuth flows, write from the
      # Admin "Tracker OAuth Apps" panel. Jira, GitHub and GitLab all flow
      # through the trackers Lambda's admin endpoints.
      var.jira_oauth_secret_arn != "" ? [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
          Resource = [var.jira_oauth_secret_arn]
        }
      ] : [],
      var.github_oauth_secret_arn != "" ? [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
          Resource = [var.github_oauth_secret_arn]
        }
      ] : [],
      var.gitlab_oauth_secret_arn != "" ? [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
          Resource = [var.gitlab_oauth_secret_arn]
        }
      ] : [],
      var.bitbucket_oauth_secret_arn != "" ? [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
          Resource = [var.bitbucket_oauth_secret_arn]
        }
      ] : [],
      var.azure_devops_oauth_secret_arn != "" ? [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
          Resource = [var.azure_devops_oauth_secret_arn]
        }
      ] : [],
    )
  })
}

# -----------------------------------------------------------------------------
# Role 4: cognito-reader (1 Lambda — cognito-users)
# ListUsers (user directory) + platform-admin group management (list members,
# add/remove — the Admin page's User Management card; the Lambda enforces the
# platform-admin gate before any group mutation).
# -----------------------------------------------------------------------------
resource "aws_iam_role" "cognito_reader" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-cognito-reader-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "cognito_reader_basic" {
  role       = aws_iam_role.cognito_reader.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "cognito_reader_vpc" {
  count = 1

  role       = aws_iam_role.cognito_reader.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "cognito_reader" {
  name = "cognito-list-users"
  role = aws_iam_role.cognito_reader.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "cognito-idp:ListUsers",
          "cognito-idp:ListUsersInGroup",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminAddUserToGroup",
          "cognito-idp:AdminRemoveUserFromGroup",
          "cognito-idp:AdminDeleteUser",
        ]
        Resource = var.cognito_user_pool_arn
      },
      {
        # SSO business-role mappings: the PLATFORM/SSO#<provider> item and its
        # audit entry are written in one transaction from the admin API.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
        Resource = [var.access_table_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = [var.audit_table_arn]
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 5: agents-orchestrator (1 Lambda — agents)
# Superset role: Neptune + multiple DynamoDB tables + SSM agent-settings +
# AgentCore runtime invoke (v2 model discovery). The v1 ECS dispatch perms
# (RunTask/StopTask/DescribeTasks + iam:PassRole) were removed with the v1
# execution engine. Still intentionally isolated from the other Lambda roles.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "agents_orchestrator" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-agents-orchestrator-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "agents_orchestrator_basic" {
  role       = aws_iam_role.agents_orchestrator.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "agents_orchestrator_vpc" {
  role       = aws_iam_role.agents_orchestrator.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "agents_orchestrator" {
  name = "agents-orchestration"
  role = aws_iam_role.agents_orchestrator.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      {
        # Scoped reviews query reference partitions; inheritance removes the
        # space selection. Conditional transactions authorize each item action.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:ConditionCheckItem"]
        Resource = [var.v2_executions_table_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Scan"]
        Resource = [var.environment_registry_table_arn]
      },
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
          "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:Scan"
        ]
        Resource = concat(
          var.dynamodb_table_arns,
          [for arn in var.dynamodb_table_arns : "${arn}/index/*"],
        )
      },
      # Non-credential agent settings read/write via the Admin UI.
      {
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:PutParameter",
        ]
        Resource = [
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/cli-models",
          # Agent tier → model configuration (incl. fallback + quorum rows),
          # merged under a project's tier_models at intent create.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/tier-models",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/derive-enrichment",
          # Platform stage-skipping toggle (per-intent stage skipping;
          # snapshotted onto the execution META row at intent create).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/stage-skipping",
          # Platform default for project PR delivery inheritance.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/pr-strategy",
          # Platform default for project lane sync inheritance.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/lane-sync-policy",
          # Composer LLM-bypass toggle (deterministic keyword match vs always-LLM).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/compose-llm-bypass",
          # Agent CLIs disabled platform-wide (Admin UI toggle).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/disabled-clis",
          # Global custom MCP servers injected into every agent session (merged
          # with project-level entries at intent-create).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/custom-mcp-servers",
          # Token→USD price table, refreshed from the Price List API on a
          # schedule (and by a model picker while no table exists), read by the
          # intents lambda to compute cost.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/model-pricing",
        ]
      },
      {
        # Platform credentials retain their Terraform-managed parameters and
        # are write-only from the Admin UI.
        Effect = "Allow"
        Action = ["ssm:PutParameter"]
        Resource = [
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/bedrock-bearer-token",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/kiro-api-key",
        ]
      },
      {
        # User and space credentials are write/delete-only from this management
        # surface. Reads go through the metadata-only broker, so this broad API
        # role cannot decrypt their values.
        Effect = "Allow"
        Action = ["ssm:PutParameter", "ssm:DeleteParameter"]
        Resource = [
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/users/*/agent-credentials/*",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/agent-credentials/*",
        ]
      },
      {
        # Metadata-only broker: set-state and effective source bindings, never
        # values. The value-redemption broker remains AgentCore-only.
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = local.credential_metadata_function_arn
      },
      {
        # The function sends itself `refresh-capabilities` events: a stored
        # capability discovery that is due is read again in an invocation of
        # its own, not by the request that found it.
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = local.agents_function_arn
      },
      {
        # Sign short-lived, binding-scoped grants for AgentCore capability
        # probes. This key is read-only and is never exposed to AgentCore.
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = var.agent_credential_grant_secret_param_arn
      },
      # GLOBAL-tier MCP secrets (one SecureString per referenced ${VAR}). The
      # agents lambda lists them (set-state only, no decrypt), rotates (Put) and
      # clears (Delete) them from the Admin MCP editor. Kept in a SEPARATE
      # statement because it needs GetParametersByPath + DeleteParameter and a
      # wildcard path, which the fixed settings params above do not.
      {
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath",
          "ssm:PutParameter",
          "ssm:DeleteParameter",
        ]
        Resource = [
          # The path NODE itself — GetParametersByPath authorizes against the
          # queried path, which `/*` (children only) does NOT match.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/mcp-secrets",
          # The per-var parameters under it (Get/Put/Delete of {VAR}).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/mcp-secrets/*",
        ]
      },
      # Model discovery for the project-settings picker (GET /agents/capabilities
      # ?models=1): list the region's Bedrock inference profiles (claude/opencode
      # models) and invoke the v2 runtime's `capabilities` command (Kiro's model
      # list + per-CLI auth state). ListInferenceProfiles is not resource-scopable.
      {
        Effect   = "Allow"
        Action   = ["bedrock:ListInferenceProfiles"]
        Resource = "*"
      },
      # Token→USD pricing: read published Bedrock model prices from the AWS Price
      # List API (hourly schedule and model discovery), to refresh the
      # model-pricing SSM table.
      # pricing:GetProducts is not resource-scopable.
      {
        Effect   = "Allow"
        Action   = ["pricing:GetProducts"]
        Resource = "*"
      },
      {
        # InvokeAgentRuntime: capability, MCP and connection probes.
        # StopRuntimeSession: end a probe's session once it answered.
        Effect = "Allow"
        Action = ["bedrock-agentcore:InvokeAgentRuntime", "bedrock-agentcore:StopRuntimeSession"]
        Resource = [
          var.agentcore_runtime_arn,
          "${var.agentcore_runtime_arn}/*",
          local.managed_agentcore_runtime_arn,
          "${local.managed_agentcore_runtime_arn}/*",
        ]
      },
      {
        # A probe against a space's Instances runtime gets an EBS workspace;
        # it is deleted right after the probe (shared/runtime-session.js
        # withDisposableSession).
        Effect   = "Allow"
        Action   = ["bedrock-agentcore:DeleteCapacityProviderSession"]
        Resource = "arn:${local.partition}:bedrock-agentcore:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:capacity-provider/*"
      },
      {
        # GetItem: resolve the space's environment snapshot. PutItem/DeleteItem:
        # the SESSION_CLEANUP# record that owns a probe session's release from
        # before it is invoked until it is deleted (the environments poller
        # finishes it if the probe cannot).
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"]
        Resource = var.environment_registry_table_arn
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 6: neptune-artifacts (Projects Lambda)
# Neptune CRUD + S3 presign for project custom agent rules (custom-rules/
# prefix): the projects lambda mints presigned PUT/GET URLs so the browser
# uploads/downloads the .md bodies directly.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "neptune_artifacts" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-neptune-artifacts-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "neptune_artifacts_basic" {
  role       = aws_iam_role.neptune_artifacts.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "neptune_artifacts_vpc" {
  role       = aws_iam_role.neptune_artifacts.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "neptune_artifacts" {
  name = "neptune-and-artifacts-bucket"
  role = aws_iam_role.neptune_artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      # Project custom agent rules: presign PUT/GET for the .md bodies under
      # the custom-rules/ prefix, and permanently purge on delete — the bucket
      # is versioned, so we delete all versions (DeleteObjectVersion +
      # ListBucketVersions) rather than leave a retrievable delete marker.
      {
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:DeleteObjectVersion",
        ]
        Resource = ["${var.artifacts_bucket_arn}/custom-rules/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucketVersions"]
        Resource = [var.artifacts_bucket_arn]
        Condition = {
          StringLike = { "s3:prefix" = ["custom-rules/*"] }
        }
      },
      # Project deletion reuses the intent cascade, which purges every
      # committed attachment version for each child intent. This shared role
      # is also used by tasks, so keep the grant restricted to the attachment
      # prefix rather than broadening bucket access.
      {
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:DeleteObjectVersion",
        ]
        Resource = ["${var.artifacts_bucket_arn}/intent-attachments/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucketVersions"]
        Resource = [var.artifacts_bucket_arn]
        Condition = {
          StringLike = { "s3:prefix" = ["intent-attachments/*"] }
        }
      },
      # The intent cascade (reused by project deletion) also purges each child
      # intent's native workspace export archives, all versions.
      {
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:DeleteObjectVersion",
        ]
        Resource = ["${var.artifacts_bucket_arn}/workflow-exports/*", "${var.artifacts_bucket_arn}/yjs-documents/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucketVersions"]
        Resource = [var.artifacts_bucket_arn]
        Condition = {
          StringLike = { "s3:prefix" = ["workflow-exports/*", "yjs-documents/*"] }
        }
      },
      # Project-tier MCP secrets: the projects lambda lists (set-state only),
      # rotates (Put) and clears (Delete) per-var SecureStrings under
      # projects/<id>/mcp-secrets/*. It also READS the GLOBAL custom-mcp-servers
      # config (refs-only) to run the save-time cross-tier collision check.
      {
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath",
          "ssm:PutParameter",
          "ssm:DeleteParameter",
        ]
        Resource = [
          # The path NODE per project — GetParametersByPath authorizes against
          # the queried path itself, which `/*` (children only) does NOT match.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/mcp-secrets",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/mcp-secrets/*",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/custom-mcp-servers",
        ]
      },
      # Admin disabled-CLI set: a space cannot recommend a CLI the platform
      # admin switched off.
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = ["arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/disabled-clis"]
      },
      # Native-execution flag (shared/native-execution.js): reported on the
      # space detail response so the browser can offer the native engine. The
      # parameter is not managed here; unset means the feature is off.
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = ["arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/native-execution"]
      },
      # Project teardown deletes the two Space credential SecureStrings. Keep
      # this delete-only so the Projects Lambda cannot read or rotate values.
      {
        Effect   = "Allow"
        Action   = ["ssm:DeleteParameter"]
        Resource = ["arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/agent-credentials/*"]
      },
    ]
  })
}

# Project delete cascades into every child intent, reusing the intents lambda's
# hardened deletion (shared/intent-deletion.js). That needs, beyond Neptune:
# drain each EXEC#<id> partition in the v2 process table (incl. METRIC# rows),
# remove intent-scoped Yjs docs, stop live AgentCore sessions, and wake parked
# durable callbacks with a cancel sentinel. The role is assumed only by the
# Projects Lambda; Tasks uses its own Neptune-only role below.
resource "aws_iam_role_policy" "projects_intent_cascade" {
  name = "projects-intent-cascade"
  role = aws_iam_role.neptune_artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Space deletion invalidates members' delegated source-control bindings.
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:UpdateItem"]
        Resource = [var.source_control_bindings_table_arn]
      },
      {
        # v2 process table: enumerate a project's executions (GSI1) then drain
        # each EXEC#<id> partition. Fence new discussion files before purging.
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
          "dynamodb:DeleteItem",
          "dynamodb:BatchWriteItem",
        ]
        Resource = [
          var.v2_executions_table_arn,
          "${var.v2_executions_table_arn}/index/*",
        ]
      },
      {
        # Yjs documents: remove the intent-scoped realtime docs (gate editors,
        # discussion threads, presence) for each deleted intent.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Scan", "dynamodb:Query"]
        Resource = [var.yjs_documents_table_arn, "${var.yjs_documents_table_arn}/index/cleanup"]
      },
      {
        # Wake a parked run's suspended durable callback with a cancel sentinel
        # so nothing resumes into a deleted partition.
        Effect   = "Allow"
        Action   = ["lambda:SendDurableExecutionCallbackSuccess"]
        Resource = local.v2_orchestrator_function_arns
      },
      {
        # Permanent intent deletion removes the intent's Instances sessions so
        # their persistent EBS volumes are released with the intent.
        Effect   = "Allow"
        Action   = ["bedrock-agentcore:DeleteCapacityProviderSession"]
        Resource = "arn:${local.partition}:bedrock-agentcore:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:capacity-provider/*"
      },
      {
        # Stop a deleted intent's live AgentCore session(s).
        Effect = "Allow"
        Action = ["bedrock-agentcore:StopRuntimeSession"]
        Resource = [
          var.agentcore_runtime_arn,
          "${var.agentcore_runtime_arn}/*",
          local.managed_agentcore_runtime_arn,
          "${local.managed_agentcore_runtime_arn}/*",
        ]
      },
      {
        # GetItem: resolve the assigned environment snapshot. PutItem: an
        # Instances workspace release that fails during the intent-deletion
        # cascade is queued as a SESSION_CLEANUP# record for the environments
        # status poller to retry (shared/session-cleanup-store.js).
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
        Resource = var.environment_registry_table_arn
      },
    ]
  })
}

# Saving the methodology setting of a space connects the repositories it names
# (lambda/shared/methodology-connections.js). The source-control Lambda
# verifies, stores and removes those connections, because it holds the
# credentials for it. The Projects Lambda only asks it to, through the
# `methodology` alias below, and reads the result from the bindings table with
# the Query granted above.
resource "aws_iam_role_policy" "projects_methodology_connections" {
  name = "projects-methodology-connections"
  role = aws_iam_role.neptune_artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [module.source_control_methodology_alias.lambda_alias_arn]
      },
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 6b: neptune-tasks (Tasks Lambda)
# Tasks only need direct Neptune access. Keeping this separate prevents a task
# handler from inheriting project deletion, S3, SSM, or AgentCore permissions.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "neptune_tasks" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-neptune-tasks-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "neptune_tasks_basic" {
  role       = aws_iam_role.neptune_tasks.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "neptune_tasks_vpc" {
  role       = aws_iam_role.neptune_tasks.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "neptune_tasks" {
  name = "neptune-access"
  role = aws_iam_role.neptune_tasks.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [local.neptune_statement]
  })
}

# -----------------------------------------------------------------------------
# Role 7: blocks (building-blocks CRUD; workflows and seed-blocks have their own)
# DynamoDB RW on the blocks table + its GSI1, plus S3 RW scoped to the blocks/
# prefix (content-addressed block bodies/scripts), the aidlc-runtime/ prefix
# (the seed job's commit-pinned internal runtime snapshot), and aidlc-catalogs/
# (structured methodology snapshots used by historical exports). No access to
# aidlc-releases/ — reading published release bytes belongs to Role 7a and
# writing them to Role 7b.
# No Neptune;
# seed-blocks optionally uses VPC NAT egress to download the pinned workflow
# source from codeload.github.com.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "blocks" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-blocks-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "blocks_basic" {
  role       = aws_iam_role.blocks.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "blocks_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.blocks.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "blocks" {
  name = "blocks-table-and-bucket"
  role = aws_iam_role.blocks.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          # Scan: the seed-blocks reseed mode scans for SYSTEM-owned partitions
          # to clear before rewriting the baseline (rare admin op, small table).
          "dynamodb:Scan",
          "dynamodb:BatchGetItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:TransactWriteItems",
          "dynamodb:ConditionCheckItem",
        ]
        Resource = [var.blocks_table_arn, "${var.blocks_table_arn}/index/*"]
      },
      {
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:PutObject"]
        Resource = [
          "${var.artifacts_bucket_arn}/blocks/*",
          "${var.artifacts_bucket_arn}/aidlc-runtime/*",
          "${var.artifacts_bucket_arn}/aidlc-catalogs/*",
        ]
      },
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 7a: workflows (workflow composition over the block library)
# The same blocks-table access Role 7 has, plus READ-ONLY aidlc-releases/ so the
# workflows Lambda can register a published release in the selection registry
# (only Role 7b may write there). Its own principal for two reasons: workflows is
# the only Lambda allowed to invoke the intent pin lookup (issue #482), and the
# user-facing building-blocks API must inherit neither that grant nor the release
# read. No Neptune — workflows carries no block bodies. It is placed in the VPC
# only when lambda_vpc_scope is "all", like every other Lambda.
#
# No s3:ListBucket is granted: without it S3 answers a GET for an absent key with
# 403 AccessDenied instead of 404 NoSuchKey, and the "is this profile published
# yet?" probe handles that in code (release-registry.js probePublishedManifest
# treats a masked 403 as "not published"). A prefix-conditioned ListBucket would
# NOT change the GET response anyway — s3:prefix is not part of the GetObject
# authorization context — so granting it would widen the role for no effect.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "workflows" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-workflows-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "workflows_basic" {
  role       = aws_iam_role.workflows.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "workflows_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.workflows.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "workflows" {
  name = "workflows-blocks-and-release-read"
  role = aws_iam_role.workflows.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:BatchGetItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:TransactWriteItems",
          "dynamodb:ConditionCheckItem",
        ]
        Resource = [var.blocks_table_arn, "${var.blocks_table_arn}/index/*"]
      },
      {
        Effect = "Allow"
        Action = ["s3:GetObject"]
        Resource = [
          "${var.artifacts_bucket_arn}/blocks/*",
          "${var.artifacts_bucket_arn}/aidlc-runtime/*",
          "${var.artifacts_bucket_arn}/aidlc-catalogs/*",
          "${var.artifacts_bucket_arn}/aidlc-releases/*",
        ]
      },
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 7c: intent-pin-lookup (read-only, invoked only by workflows)
# Neptune READ for the project-membership check and a single GetItem on the
# process table for the intent's META row. No write action anywhere, and no
# other Lambda's role grants permission to invoke the function that uses it.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "intent_pin_lookup" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-intent-pin-lookup-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "intent_pin_lookup_basic" {
  role       = aws_iam_role.intent_pin_lookup.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "intent_pin_lookup_vpc" {
  role       = aws_iam_role.intent_pin_lookup.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "intent_pin_lookup" {
  name = "intent-pin-lookup-read"
  role = aws_iam_role.intent_pin_lookup.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["neptune-db:ReadDataViaQuery", "neptune-db:connect"]
        Resource = local.neptune_resource_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = [var.v2_executions_table_arn]
      },
    ]
  })
}

# -----------------------------------------------------------------------------
# Role 7b: seed-blocks (admin one-shot only)
# Same blocks-table and legacy S3 access as Role 7 (the SYSTEM seed/reseed
# modes are unchanged), plus write access to aidlc-releases/: immutable,
# commit-pinned AI-DLC release bundles. Kept separate from Role 7 so the
# user-facing building-blocks and workflows Lambdas cannot write releases.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "seed_blocks" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-seed-blocks-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "seed_blocks_basic" {
  role       = aws_iam_role.seed_blocks.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "seed_blocks_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.seed_blocks.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "seed_blocks" {
  name = "seed-blocks-table-and-bucket"
  role = aws_iam_role.seed_blocks.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          # Scan: the reseed mode scans for SYSTEM-owned partitions to clear.
          "dynamodb:Scan",
          "dynamodb:BatchGetItem",
          "dynamodb:BatchWriteItem",
        ]
        Resource = [var.blocks_table_arn, "${var.blocks_table_arn}/index/*"]
      },
      {
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:PutObject"]
        Resource = [
          "${var.artifacts_bucket_arn}/blocks/*",
          "${var.artifacts_bucket_arn}/aidlc-runtime/*",
          "${var.artifacts_bucket_arn}/aidlc-catalogs/*",
          "${var.artifacts_bucket_arn}/aidlc-releases/*",
        ]
      }
      ],
      # Read the GitLab token for a private gitlab: custom fork release.
      var.aidlc_custom_source_gitlab_token_secret_arn != "" ? [{
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [var.aidlc_custom_source_gitlab_token_secret_arn]
    }] : [])
  })
}

# Security group for Lambda
resource "aws_security_group" "lambda" {
  name        = "${var.project_name}-lambda-sg-${var.environment}"
  description = "Security group for Lambda functions"
  vpc_id      = var.vpc_id

  egress {
    description = "Allow egress for AWS API calls (DynamoDB, Neptune, S3, Cognito, Bedrock) via VPC endpoints / NAT"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Project source-control service. This is the only API-facing component allowed
# to resolve delegated credentials and call repository provider APIs.
resource "aws_iam_role" "source_control" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-source-control-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "source_control_basic" {
  role       = aws_iam_role.source_control.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "source_control_vpc" {
  role       = aws_iam_role.source_control.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "source_control" {
  name = "project-source-control"
  role = aws_iam_role.source_control.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:BatchWriteItem",
          "dynamodb:TransactWriteItems",
        ]
        Resource = [
          var.source_control_bindings_table_arn,
          "${var.source_control_bindings_table_arn}/index/*",
        ]
      },
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
        ]
        Resource = compact([
          var.git_connections_table_arn,
          var.git_provider_connections_table_arn,
        ])
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
      },
      {
        Effect = "Allow"
        Action = ["ssm:GetParameter"]
        Resource = compact([
          var.github_app_config_param_arn,
          # The platform CodeCommit connection, read at bind time to resolve
          # the shared roleArn (the externalId comes from the env var).
          var.codecommit_connection_param_arn,
        ])
      },
      {
        Effect = "Allow"
        Action = ["secretsmanager:GetSecretValue"]
        Resource = concat(compact([
          var.github_app_private_key_secret_arn,
          var.gitlab_oauth_secret_arn,
          var.bitbucket_oauth_secret_arn,
          var.azure_devops_oauth_secret_arn,
        ]), values(var.gitlab_instance_secrets), values(var.github_instance_app_secrets))
      },
      {
        # CodeCommit (`codecommit-role` bindings): assume the tenant's repository
        # access role. The caller-side ExternalId condition means this role can
        # only ever assume a role whose trust policy names a platform-issued
        # external id — never a role that happens to trust the account broadly.
        Effect   = "Allow"
        Action   = ["sts:AssumeRole"]
        Resource = "arn:${local.partition}:iam::*:role/*"
        Condition = {
          StringLike = { "sts:ExternalId" = "aidlc:*" }
        }
      },
    ]
  })
}

module "source_control_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/source-control"
}

module "source_control_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-source-control-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 120
  # At the 128 MB default this function ran at its memory limit. Lambda CPU
  # scales with memory; 512 MB cut its warm GET duration 4-8x at about the same
  # cost per invocation.
  memory_size = 512

  create_package         = false
  local_existing_package = module.source_control_package.filename

  create_role = false
  lambda_role = aws_iam_role.source_control.arn

  # The runtime alias needs a published version; without engine data nothing
  # targets a version and the function stays unpublished.
  publish = var.enable_engine_data

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7

  environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"
    GITHUB_INSTANCE_SECRETS           = jsonencode(var.github_instance_secrets)
    GITHUB_INSTANCE_APP_SECRETS       = jsonencode(var.github_instance_app_secrets)

    AWS_SDK_UA_APP_ID                  = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME            = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL               = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT        = tostring(var.powertools_log_event)
    ACCESS_TABLE                       = var.access_table_name
    AUDIT_TABLE                        = var.audit_table_name
    NEPTUNE_ENDPOINT                   = var.neptune_endpoint
    SOURCE_CONTROL_BINDINGS_TABLE      = var.source_control_bindings_table_name
    GIT_CONNECTIONS_TABLE              = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE     = var.git_provider_connections_table_name
    GITHUB_APP_CONFIG_PARAM            = var.github_app_config_param_name
    GITHUB_APP_PRIVATE_KEY_SECRET_NAME = var.github_app_private_key_secret_name
    GITLAB_INSTANCE_SECRETS            = jsonencode(var.gitlab_instance_secrets)
    GITLAB_OAUTH_SECRET_NAME           = var.gitlab_oauth_secret_name
    GITLAB_REDIRECT_URI                = var.gitlab_redirect_uri
    BITBUCKET_OAUTH_SECRET_NAME        = var.bitbucket_oauth_secret_name
    AZURE_DEVOPS_OAUTH_SECRET_NAME     = var.azure_devops_oauth_secret_name
    CODECOMMIT_EXTERNAL_ID             = var.codecommit_external_id
    CODECOMMIT_CONNECTION_PARAM        = var.codecommit_connection_param_name
    ENVIRONMENT                        = var.environment
    CORS_ALLOWED_ORIGINS               = var.cors_allowed_origins
    }, var.enable_engine_data ? {
    ENGINE_DATA_ENABLED            = "true"
    GATEWAY_GRANT_KEY_IDS          = var.gateway_grant_key_arn
    V2_PROCESS_TABLE               = var.v2_executions_table_name
    GATEWAY_GRANT_RETIREMENT_TABLE = var.gateway_grant_retirement_table_name
  } : {})
}

# The runtime's grant-only entry point into the same function: invocations
# through this alias are routed by their qualified ARN, before the event is
# read, and accept only Gateway-grant-scoped review operations. Control-plane
# callers keep the unqualified function.
module "source_control_runtime_alias" {
  count = var.enable_engine_data ? 1 : 0

  source  = "terraform-aws-modules/lambda/aws//modules/alias"
  version = "8.13.4"

  name             = "runtime"
  function_name    = module.source_control_lambda.lambda_function_name
  function_version = module.source_control_lambda.lambda_function_version

  create_async_event_config = false
}

# The Projects Lambda's entry point into the same function, for the
# connections of a space's methodology
# (lambda/source-control/methodology-connections.js). A connection is made with
# the identity of the member the caller names, so the caller has to be the
# service that authenticated that member. Only the Projects role may invoke
# this alias, and the handler serves those actions through it alone. The
# unqualified function is not enough of a boundary: until
# enforce_runtime_grants is on, the runtime role may invoke it as well.
#
# The alias exists on every deployment. A deployment without engine data
# fetches a private source of a methodology as well: its credential broker
# serves the runtime without a grant. The function is published with engine
# data only, so the alias names `$LATEST`, on every deployment alike.
module "source_control_methodology_alias" {
  source  = "terraform-aws-modules/lambda/aws//modules/alias"
  version = "8.13.4"

  name             = "methodology"
  function_name    = module.source_control_lambda.lambda_function_name
  function_version = "$LATEST"

  create_async_event_config = false
}

# The first build of this alias existed with engine data only. A deployment
# that applied it holds the alias and its grant under the counted address.
moved {
  from = module.source_control_methodology_alias[0]
  to   = module.source_control_methodology_alias
}

moved {
  from = aws_iam_role_policy.projects_methodology_connections[0]
  to   = aws_iam_role_policy.projects_methodology_connections
}

resource "aws_iam_role_policy" "source_control_runtime_alias" {
  count = var.enable_engine_data ? 1 : 0

  name = "source-control-runtime-alias"
  role = aws_iam_role.source_control.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "VerifyGatewayGrants"
        Effect   = "Allow"
        Action   = ["kms:GetPublicKey"]
        Resource = var.gateway_grant_key_arn
      },
      {
        # META (GetItem) and the execution's own UNITPR# rows (Query on the
        # base table, partition-keyed by the granted execution), which bind
        # the review numbers the runtime may act on.
        Sid      = "ReadExecutionProcessRecords"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Query"]
        Resource = var.v2_executions_table_arn
      },
    ]
  })
}

# AgentCore-only credential broker. It has no API Gateway or event source; the
# runtime role is the sole role granted lambda:InvokeFunction below.
resource "aws_iam_role" "credential_broker" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-credential-broker-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "credential_broker_basic" {
  role       = aws_iam_role.credential_broker.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "credential_broker_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.credential_broker.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "credential_broker" {
  name = "agentcore-credential-resolution"
  role = aws_iam_role.credential_broker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Names and set-state are returned only by the metadata broker.
        Effect   = "Allow"
        Action   = ["ssm:DescribeParameters"]
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem", "dynamodb:ConditionCheckItem"]
        Resource = [var.v2_executions_table_arn, var.source_control_bindings_table_arn]
      },
      {
        # A refused CodeCommit credential (role + external ID) invalidates every
        # binding on it: they are found through the credentialRef index.
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = ["${var.source_control_bindings_table_arn}/index/*"]
      },
      {
        Effect = "Allow"
        Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"]
        Resource = compact([
          var.git_connections_table_arn,
          var.git_provider_connections_table_arn,
        ])
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
      },
      {
        # AgentCore presents a signed, short-lived grant; the broker alone
        # decrypts the exact platform/space/user binding named by that grant.
        Effect = "Allow"
        Action = ["ssm:GetParameter", "ssm:GetParameters"]
        Resource = [
          var.agent_credential_grant_secret_param_arn,
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/connections/*",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/bedrock-bearer-token",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/kiro-api-key",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/users/*/agent-credentials/*",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/agent-credentials/*",
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = [var.github_app_config_param_arn]
      },
      {
        Effect = "Allow"
        Action = ["secretsmanager:GetSecretValue"]
        Resource = concat(compact([
          var.github_app_private_key_secret_arn,
          var.gitlab_oauth_secret_arn,
          var.bitbucket_oauth_secret_arn,
          var.azure_devops_oauth_secret_arn,
        ]), values(var.gitlab_instance_secrets), values(var.github_instance_app_secrets))
      },
      {
        # CodeCommit (`codecommit-role` bindings): assume the tenant's repository
        # access role. The caller-side ExternalId condition means this role can
        # only ever assume a role whose trust policy names a platform-issued
        # external id — never a role that happens to trust the account broadly.
        Effect   = "Allow"
        Action   = ["sts:AssumeRole"]
        Resource = "arn:${local.partition}:iam::*:role/*"
        Condition = {
          StringLike = { "sts:ExternalId" = "aidlc:*" }
        }
      },
    ]
  })
}

module "credential_broker_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/credential-broker"
}

module "credential_broker_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  depends_on = [aws_iam_role_policy.credential_broker, aws_iam_role_policy_attachment.credential_broker_vpc]

  function_name = "${var.project_name}-credential-broker-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.credential_broker_package.filename

  create_role = false
  lambda_role = aws_iam_role.credential_broker.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7

  environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"
    GITHUB_INSTANCE_SECRETS           = jsonencode(var.github_instance_secrets)
    GITHUB_INSTANCE_APP_SECRETS       = jsonencode(var.github_instance_app_secrets)

    AWS_SDK_UA_APP_ID                  = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME            = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL               = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT        = tostring(var.powertools_log_event)
    V2_PROCESS_TABLE                   = var.v2_executions_table_name
    SOURCE_CONTROL_BINDINGS_TABLE      = var.source_control_bindings_table_name
    GIT_CONNECTIONS_TABLE              = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE     = var.git_provider_connections_table_name
    GITHUB_APP_CONFIG_PARAM            = var.github_app_config_param_name
    GITHUB_APP_PRIVATE_KEY_SECRET_NAME = var.github_app_private_key_secret_name
    GITLAB_INSTANCE_SECRETS            = jsonencode(var.gitlab_instance_secrets)
    GITLAB_OAUTH_SECRET_NAME           = var.gitlab_oauth_secret_name
    GITLAB_REDIRECT_URI                = var.gitlab_redirect_uri
    BITBUCKET_OAUTH_SECRET_NAME        = var.bitbucket_oauth_secret_name
    AZURE_DEVOPS_OAUTH_SECRET_NAME     = var.azure_devops_oauth_secret_name
    # Recognises a platform binding (binding.externalId === this) so a refused
    # platform role does not invalidate it (#531). No SSM read needed here.
    CODECOMMIT_EXTERNAL_ID              = var.codecommit_external_id
    AGENT_SETTINGS_SSM_PREFIX           = "/${var.project_name}/${var.environment}"
    AGENT_CREDENTIAL_GRANT_SECRET_PARAM = var.agent_credential_grant_secret_param_name
    # Bedrock API keys are leased as keys of this gateway (empty: of Amazon Bedrock).
    BEDROCK_GATEWAY_URL = var.bedrock_gateway_url
    }, var.enable_engine_data ? {
    ENGINE_DATA_ENABLED            = "true"
    GATEWAY_GRANT_KEY_IDS          = var.gateway_grant_key_arn
    GATEWAY_GRANT_RETIREMENT_TABLE = var.gateway_grant_retirement_table_name
    } : {}, var.enable_engine_data && var.enforce_runtime_grants ? {
    RUNTIME_GRANTS_ENFORCED = "true"
  } : {}, local.runtime_mcp_policy_env)

}

# With engine data enabled the broker verifies Gateway grants on Git requests
# and resolves MCP secrets for the runtime (a stage, a turn of a native intent
# and verify-mcp), deriving the parameter paths itself. Invocation accounting rows use the process-table
# item actions the broker already holds.
resource "aws_iam_role_policy" "credential_broker_engine_data" {
  count = var.enable_engine_data ? 1 : 0

  name = "engine-data-authority"
  role = aws_iam_role.credential_broker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "VerifyGatewayGrants"
        Effect   = "Allow"
        Action   = ["kms:GetPublicKey"]
        Resource = var.gateway_grant_key_arn
      },
      {
        Sid    = "ResolveMcpSecrets"
        Effect = "Allow"
        Action = ["ssm:GetParameter"]
        Resource = [
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/mcp-secrets/*",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/projects/*/mcp-secrets/*",
        ]
      },
    ]
  })
}

module "credential_metadata_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/credential-metadata"
}

# Metadata-only companion to the value-redemption broker. It runs under the
# SAME dedicated credential_broker role (the sole IAM principal with read access
# to agent credential paths) but exposes only set-state/effective bindings.
module "credential_metadata_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  depends_on = [aws_iam_role_policy.credential_broker, aws_iam_role_policy_attachment.credential_broker_vpc]

  function_name = "${var.project_name}-credential-metadata-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.credential_metadata_package.filename

  create_role = false
  lambda_role = aws_iam_role.credential_broker.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    V2_PROCESS_TABLE            = var.v2_executions_table_name
    AGENT_SETTINGS_SSM_PREFIX   = "/${var.project_name}/${var.environment}"
  }

}

module "projects_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/projects"
}

# Projects Lambda
module "projects_lambda" {
  depends_on = [
    aws_lambda_invocation.membership_copy,
    aws_iam_role_policy.space_notification_settings_cleanup,
  ]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-projects-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  # Project delete cascades sequentially through every child intent (each a
  # multi-store purge), so give it more headroom than the 30s CRUD default. API
  # Gateway still caps the synchronous response at 29s, but the cascade drops the
  # Project vertex LAST, so a client-side timeout on a big project leaves it
  # listed and the delete simply re-runs to completion.
  timeout = 300
  # At the 128 MB default this function ran at its memory limit. Lambda CPU
  # scales with memory; 512 MB cut its warm GET duration 4-8x at about the same
  # cost per invocation.
  memory_size = 512

  create_package         = false
  local_existing_package = module.projects_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_artifacts.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"
    GITHUB_INSTANCE_SECRETS           = jsonencode(var.github_instance_secrets)
    GITHUB_INSTANCE_APP_SECRETS       = jsonencode(var.github_instance_app_secrets)

    AWS_SDK_UA_APP_ID              = var.aws_sdk_ua_app_id
    ACCESS_TABLE                   = var.access_table_name
    NOTIFICATION_SETTINGS_TABLE    = var.notification_settings_table_name
    AUDIT_TABLE                    = var.audit_table_name
    NEPTUNE_ENDPOINT               = var.neptune_endpoint
    ENVIRONMENT                    = var.environment
    CORS_ALLOWED_ORIGINS           = var.cors_allowed_origins
    GITLAB_INSTANCE_SECRETS        = jsonencode(var.gitlab_instance_secrets)
    GIT_CONNECTIONS_TABLE          = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE = var.git_provider_connections_table_name
    SOURCE_CONTROL_BINDINGS_TABLE  = var.source_control_bindings_table_name
    ARTIFACTS_BUCKET               = var.artifacts_bucket_name
    # Powertools structured logging (see lambda/projects/index.js).
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    # Project delete fans out into the intents' process state: the v2 process
    # table (drained per intent, incl. metrics), the intent-scoped Yjs docs, and
    # the AgentCore runtime (stop live sessions of deleted intents).
    V2_PROCESS_TABLE              = var.v2_executions_table_name
    YJS_DOCUMENTS_TABLE           = var.yjs_documents_table_name
    AGENTCORE_RUNTIME_ARN         = var.agentcore_runtime_arn
    ENVIRONMENT_REGISTRY_TABLE    = var.environment_registry_table_name
    RUNTIME_COMPATIBILITY_VERSION = var.runtime_compatibility_version
    # MCP secrets: the base SSM prefix for per-var SecureStrings (project tier at
    # {prefix}/projects/<id>/mcp-secrets/<VAR>) + the global config read for the
    # save-time cross-tier collision check.
    MCP_SECRETS_SSM_PREFIX    = "/${var.project_name}/${var.environment}"
    AGENT_SETTINGS_SSM_PREFIX = "/${var.project_name}/${var.environment}"
    # Connects the repositories of a space's methodology setting on a save.
    SOURCE_CONTROL_METHODOLOGY_FUNCTION = module.source_control_methodology_alias.lambda_alias_arn
    }, var.enable_mcp_gateway ? {
    GATEWAY_GRANT_RETIREMENT_TABLE = var.gateway_grant_retirement_table_name
  } : {}, local.notification_event_env, local.runtime_mcp_policy_env)

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

locals {
  # The notification settings count toward the 4 KB environment check in
  # membership.tf.
  users_environment = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID             = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME       = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL          = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT   = tostring(var.powertools_log_event)
    BLOCKS_TABLE                  = var.blocks_table_name
    V2_EXECUTIONS_TABLE           = var.v2_executions_table_name
    ARTIFACTS_BUCKET              = var.artifacts_bucket_name
    ACCESS_TABLE                  = var.access_table_name
    AUDIT_TABLE                   = var.audit_table_name
    NEPTUNE_ENDPOINT              = var.neptune_endpoint
    SOURCE_CONTROL_BINDINGS_TABLE = var.source_control_bindings_table_name
    NOTIFICATION_REQUEST_BUS      = aws_cloudwatch_event_bus.notifications.name
    NOTIFICATION_STORE_TABLE      = var.notification_store_table_name
    ENVIRONMENT                   = var.environment
    CORS_ALLOWED_ORIGINS          = var.cors_allowed_origins
    SSO_ROLE_CONFIG               = var.sso_role_config
  }, local.notification_event_env)
}

module "users_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/users"
}

# Users Lambda
module "users_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy, aws_lambda_invocation.sso_claims_backfill]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-users-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30
  # Stage responsibilities load an intent's pinned plan and evaluate the
  # workflow's Cedar policy, which is CPU-bound. Lambda CPU scales with memory,
  # and the 128 MB default also ran at its memory limit.
  memory_size = 1024

  create_package         = false
  local_existing_package = module.users_package.filename

  create_role = false
  lambda_role = aws_iam_role.users.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = local.users_environment

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "sprints_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/sprints"
}

# Sprints Lambda
module "sprints_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-sprints-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.sprints_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "requirements_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/requirements"
}

# Requirements Lambda
module "requirements_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-requirements-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.requirements_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "user_stories_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/user-stories"
}

# User Stories Lambda
module "user_stories_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-user-stories-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.user_stories_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "tasks_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/tasks"
}

# Tasks Lambda
module "tasks_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-tasks-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.tasks_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_tasks.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "code_files_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/code-files"
}

# Code Files Lambda
module "code_files_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-code-files-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.code_files_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "reviews_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/reviews"
}

# Reviews Lambda
module "reviews_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-reviews-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.reviews_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "questions_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/questions"
}

# Questions Lambda
module "questions_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-questions-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.questions_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_questions.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "sprint_graph_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/sprint-graph"
}

# Sprint Graph Lambda
module "sprint_graph_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-sprint-graph-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.sprint_graph_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "general_info_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/general-info"
}

# General Info Lambda
module "general_info_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-general-info-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.general_info_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "github_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/github"
}

# GitHub Lambda
module "github_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-github-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.github_package.filename

  create_role = false
  lambda_role = aws_iam_role.github_connector.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"
    GITHUB_INSTANCE_SECRETS           = jsonencode(var.github_instance_secrets)
    GITHUB_INSTANCE_APP_SECRETS       = jsonencode(var.github_instance_app_secrets)

    AWS_SDK_UA_APP_ID                  = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME            = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL               = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT        = tostring(var.powertools_log_event)
    GITHUB_OAUTH_SECRET_NAME           = var.github_oauth_secret_name
    GIT_CONNECTIONS_TABLE              = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE     = var.git_provider_connections_table_name
    GIT_TOKEN_SSM_PREFIX               = "${var.project_name}/${var.environment}/git-token"
    GITHUB_REDIRECT_URI                = var.github_redirect_uri
    GITHUB_APP_CONFIG_PARAM            = var.github_app_config_param_name
    GITHUB_APP_PRIVATE_KEY_SECRET_NAME = var.github_app_private_key_secret_name
    ENVIRONMENT                        = var.environment
    CORS_ALLOWED_ORIGINS               = var.cors_allowed_origins
  }

  depends_on = [aws_iam_role_policy_attachment.github_connector_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# -----------------------------------------------------------------------------
# Role 3c: gitlab-connector (1 Lambda — gitlab)
# OAuth callback + token storage for GitLab; mirrors github-connector.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "gitlab_connector" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-gitlab-connector-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "gitlab_connector_basic" {
  role       = aws_iam_role.gitlab_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "gitlab_connector_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.gitlab_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "gitlab_connector" {
  name = "gitlab-oauth-and-token-storage"
  role = aws_iam_role.gitlab_connector.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ]
        Resource = compact([
          var.git_connections_table_arn,
          var.git_provider_connections_table_arn,
          var.source_control_bindings_table_arn,
          "${var.source_control_bindings_table_arn}/index/*",
        ])
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = concat([var.gitlab_oauth_secret_arn], values(var.gitlab_instance_secrets))
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"]
        Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
      }
    ]
  })
}

module "gitlab_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/gitlab"
}

# GitLab Lambda
module "gitlab_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-gitlab-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30
  # The repo picker parses up to 10 pages of full GitLab project objects at
  # once; the 128 MB default already peaks at ~120 MB on one page.
  memory_size = 512

  create_package         = false
  local_existing_package = module.gitlab_package.filename

  create_role = false
  lambda_role = aws_iam_role.gitlab_connector.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID              = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME        = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL           = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT    = tostring(var.powertools_log_event)
    GITLAB_INSTANCE_SECRETS        = jsonencode(var.gitlab_instance_secrets)
    GITLAB_OAUTH_SECRET_NAME       = var.gitlab_oauth_secret_name
    GIT_CONNECTIONS_TABLE          = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE = var.git_provider_connections_table_name
    SOURCE_CONTROL_BINDINGS_TABLE  = var.source_control_bindings_table_name
    GIT_TOKEN_SSM_PREFIX           = "${var.project_name}/${var.environment}/git-token"
    GITLAB_REDIRECT_URI            = var.gitlab_redirect_uri
    ENVIRONMENT                    = var.environment
    CORS_ALLOWED_ORIGINS           = var.cors_allowed_origins
  }

  depends_on = [aws_iam_role_policy_attachment.gitlab_connector_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# -----------------------------------------------------------------------------
# Role 3d: bitbucket-connector (1 Lambda — bitbucket)
# OAuth callback + token storage; no Neptune, no ECS, no Cognito. Mirrors the
# gitlab-connector role (Bitbucket tokens refresh like GitLab's).
# -----------------------------------------------------------------------------
resource "aws_iam_role" "bitbucket_connector" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-bitbucket-connector-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "bitbucket_connector_basic" {
  role       = aws_iam_role.bitbucket_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "bitbucket_connector_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.bitbucket_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "bitbucket_connector" {
  name = "bitbucket-oauth-and-token-storage"
  role = aws_iam_role.bitbucket_connector.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ]
        Resource = compact([
          var.git_connections_table_arn,
          var.git_provider_connections_table_arn,
          var.source_control_bindings_table_arn,
          "${var.source_control_bindings_table_arn}/index/*",
        ])
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [var.bitbucket_oauth_secret_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"]
        Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
      }
    ]
  })
}

module "bitbucket_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/bitbucket"
}

# Bitbucket Lambda
module "bitbucket_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-bitbucket-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.bitbucket_package.filename

  create_role = false
  lambda_role = aws_iam_role.bitbucket_connector.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID              = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME        = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL           = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT    = tostring(var.powertools_log_event)
    BITBUCKET_OAUTH_SECRET_NAME    = var.bitbucket_oauth_secret_name
    GIT_CONNECTIONS_TABLE          = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE = var.git_provider_connections_table_name
    SOURCE_CONTROL_BINDINGS_TABLE  = var.source_control_bindings_table_name
    GIT_TOKEN_SSM_PREFIX           = "${var.project_name}/${var.environment}/git-token"
    BITBUCKET_REDIRECT_URI         = var.bitbucket_redirect_uri
    ENVIRONMENT                    = var.environment
    CORS_ALLOWED_ORIGINS           = var.cors_allowed_origins
  }

  depends_on = [aws_iam_role_policy_attachment.bitbucket_connector_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

resource "aws_iam_role" "azure_devops_connector" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-azure-devops-connector-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "azure_devops_connector_basic" {
  role       = aws_iam_role.azure_devops_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "azure_devops_connector_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.azure_devops_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "azure_devops_connector" {
  name = "azure_devops-oauth-and-token-storage"
  role = aws_iam_role.azure_devops_connector.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ]
        Resource = compact([
          var.git_connections_table_arn,
          var.git_provider_connections_table_arn,
          var.source_control_bindings_table_arn,
          "${var.source_control_bindings_table_arn}/index/*",
        ])
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [var.azure_devops_oauth_secret_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"]
        Resource = "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/git-token/*"
      }
    ]
  })
}

module "azure_devops_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/azure-devops"
}

# Azure Repos Lambda
module "azure_devops_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-azure-devops-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.azure_devops_package.filename

  create_role = false
  lambda_role = aws_iam_role.azure_devops_connector.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID               = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME         = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL            = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT     = tostring(var.powertools_log_event)
    AZURE_DEVOPS_OAUTH_SECRET_NAME  = var.azure_devops_oauth_secret_name
    GIT_CONNECTIONS_TABLE           = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE  = var.git_provider_connections_table_name
    SOURCE_CONTROL_BINDINGS_TABLE   = var.source_control_bindings_table_name
    GIT_TOKEN_SSM_PREFIX            = "${var.project_name}/${var.environment}/git-token"
    AZURE_DEVOPS_OAUTH_REDIRECT_URI = var.azure_devops_redirect_uri
    ENVIRONMENT                     = var.environment
    CORS_ALLOWED_ORIGINS            = var.cors_allowed_origins
  }

  depends_on = [aws_iam_role_policy_attachment.azure_devops_connector_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# -----------------------------------------------------------------------------
# Role 3e: codecommit-connector (1 Lambda — codecommit)
# No OAuth, no token storage, no tables: the only thing this function does with
# AWS is assume a tenant-owned repository access role (discover-only session
# policy) to list repositories while a project is being connected.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "codecommit_connector" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-codecommit-connector-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "codecommit_connector_basic" {
  role       = aws_iam_role.codecommit_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "codecommit_connector_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.codecommit_connector.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "codecommit_connector" {
  name = "codecommit-tenant-role-discovery"
  role = aws_iam_role.codecommit_connector.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sts:AssumeRole"]
        Resource = "arn:${local.partition}:iam::*:role/*"
        Condition = {
          StringLike = { "sts:ExternalId" = "aidlc:*" }
        }
      },
      {
        # The platform CodeCommit connection ({roleArn, region}). The admin
        # route reads it to render the card and writes it on "Test & save";
        # the repo list and status read it. Resource-scoped to this one
        # parameter (least privilege).
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = [var.codecommit_connection_param_arn]
      },
    ]
  })
}

# The execution roles a tenant must trust on their CodeCommit access role. The
# broker mints runtime git/API credentials, source-control verifies bindings
# and runs project operations, codecommit discovers repositories at connect
# time. Rendered into the trust policy shown by the connect flow.
locals {
  codecommit_platform_principals = join(",", [
    aws_iam_role.credential_broker.arn,
    aws_iam_role.source_control.arn,
    aws_iam_role.codecommit_connector.arn,
  ])
}

module "codecommit_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/codecommit"
}

# CodeCommit Lambda
module "codecommit_lambda" {
  #checkov:skip=CKV_TF_1:Terraform Registry module follows the repository-wide version constraint.
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-codecommit-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.codecommit_package.filename

  create_role = false
  lambda_role = aws_iam_role.codecommit_connector.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID              = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME        = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL           = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT    = tostring(var.powertools_log_event)
    CODECOMMIT_PLATFORM_PRINCIPALS = local.codecommit_platform_principals
    CODECOMMIT_EXTERNAL_ID         = var.codecommit_external_id
    CODECOMMIT_CONNECTION_PARAM    = var.codecommit_connection_param_name
    ENVIRONMENT                    = var.environment
    CORS_ALLOWED_ORIGINS           = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "trackers_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/trackers"
}

# Trackers Lambda — provider-agnostic tracker integration. Git-backed providers
# delegate issue operations to the project source-control service.
module "trackers_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-trackers-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 60
  # At the 128 MB default this function ran at its memory limit, and Lambda
  # CPU scales with memory.
  memory_size = 512

  create_package         = false
  local_existing_package = module.trackers_package.filename

  create_role = false
  lambda_role = aws_iam_role.trackers.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"
    GITHUB_INSTANCE_SECRETS           = jsonencode(var.github_instance_secrets)
    GITHUB_INSTANCE_APP_SECRETS       = jsonencode(var.github_instance_app_secrets)

    AWS_SDK_UA_APP_ID              = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME        = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL           = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT    = tostring(var.powertools_log_event)
    ACCESS_TABLE                   = var.access_table_name
    AUDIT_TABLE                    = var.audit_table_name
    NEPTUNE_ENDPOINT               = var.neptune_endpoint
    GIT_CONNECTIONS_TABLE          = var.git_connections_table_name
    GIT_PROVIDER_CONNECTIONS_TABLE = var.git_provider_connections_table_name
    TRACKER_CONNECTIONS_TABLE      = var.tracker_connections_table_name
    JIRA_OAUTH_SECRET_NAME         = var.jira_oauth_secret_name
    JIRA_REDIRECT_URI              = var.jira_redirect_uri
    JIRA_TOKEN_SSM_PREFIX          = "${var.project_name}/${var.environment}/jira-token"
    GITHUB_OAUTH_SECRET_NAME       = var.github_oauth_secret_name
    GITLAB_INSTANCE_SECRETS        = jsonencode(var.gitlab_instance_secrets)
    GITLAB_OAUTH_SECRET_NAME       = var.gitlab_oauth_secret_name
    GITLAB_REDIRECT_URI            = var.gitlab_redirect_uri
    SOURCE_CONTROL_FUNCTION        = module.source_control_lambda.lambda_function_name
    SOURCE_CONTROL_BINDINGS_TABLE  = var.source_control_bindings_table_name
    V2_PROCESS_TABLE               = var.v2_executions_table_name
    APPLICATION_URL                = var.application_url
    CONNECTIONS_TABLE              = var.connections_table_name
    WEBSOCKET_ENDPOINT             = var.websocket_api_endpoint_https
    BITBUCKET_OAUTH_SECRET_NAME    = var.bitbucket_oauth_secret_name
    AZURE_DEVOPS_OAUTH_SECRET_NAME = var.azure_devops_oauth_secret_name
    BITBUCKET_REDIRECT_URI         = var.bitbucket_redirect_uri
    ENVIRONMENT                    = var.environment
    CORS_ALLOWED_ORIGINS           = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

resource "aws_cloudwatch_event_rule" "tracker_delivery_reconciler" {
  name                = "${var.project_name}-tracker-delivery-reconciler-${var.environment}"
  description         = "Reconcile final pull request delivery with originating tracker items"
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "tracker_delivery_reconciler" {
  rule      = aws_cloudwatch_event_rule.tracker_delivery_reconciler.name
  target_id = "tracker-delivery-reconciler"
  arn       = module.trackers_lambda.lambda_function_arn
  input     = jsonencode({ action = "reconcile-tracker-deliveries" })
}

resource "aws_lambda_permission" "tracker_delivery_reconciler" {
  statement_id  = "AllowExecutionFromTrackerDeliveryReconciler"
  action        = "lambda:InvokeFunction"
  function_name = module.trackers_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.tracker_delivery_reconciler.arn
}

module "timeline_events_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/timeline-events"
}

# Timeline Events Lambda
module "timeline_events_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-timeline-events-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.timeline_events_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# -----------------------------------------------------------------------------
# Role: discussions (1 Lambda — discussions)
# Neptune CRUD + read access to the realtime doc-token secret (issues HMAC
# scope tokens after a membership check) + effective agent-credential binding
# lookup for DRAFT Quorum assists + the discussion-locks / read-state tables
# (creation + message/assist guards) + connections-table fan-out (server-driven
# discussion.message broadcasts) + Quorum AgentCore invocation.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "discussions" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-discussions-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "discussions_basic" {
  role       = aws_iam_role.discussions.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "discussions_vpc" {
  role       = aws_iam_role.discussions.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "discussions" {
  name = "neptune-doc-secret-locks-fanout"
  role = aws_iam_role.discussions.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      {
        Effect = "Allow"
        Action = ["ssm:GetParameter"]
        Resource = [
          var.realtime_doc_secret_param_arn,
          var.agent_credential_grant_secret_param_arn,
          # Agent CLIs disabled platform-wide — enforced for DRAFT assists that
          # select a CLI; assists on a started intent use its pinned CLI.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/disabled-clis",
        ]
      },
      {
        # Resolve DRAFT assist credential source without access to values.
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = local.credential_metadata_function_arn
      },
      {
        Effect = "Allow"
        Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
        Resource = [
          var.discussion_locks_table_arn,
          var.discussion_read_state_table_arn,
        ]
      },
      {
        # Started discussion assists stay on the intent's pinned credential
        # binding; read META for the grant and HUMAN# gates for question repair.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = var.v2_executions_table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = ["${var.discussion_read_state_table_arn}", "${var.connections_table_arn}/index/*"]
      },
      # Notifications of discussion messages are published to the event bus of
      # the platform as notification requests. The function does not reach the
      # notification store or the notification settings: the writer on the bus
      # does (notification-ingest.tf).
      local.internal_event_publish_statements.discussions,
      {
        # The recovery pass reads the markers that are due.
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${var.discussion_locks_table_arn}/index/pending-notifications"
      },
      {
        Effect   = "Allow"
        Action   = ["execute-api:ManageConnections"]
        Resource = "${var.websocket_execution_arn}/*"
      },
      {
        # InvokeAgentRuntime: discussion assist and its runtime qualification.
        # StopRuntimeSession: end the qualification probe's session once it
        # answered (shared/runtime-session.js withDisposableSession).
        Effect = "Allow"
        Action = ["bedrock-agentcore:InvokeAgentRuntime", "bedrock-agentcore:StopRuntimeSession"]
        Resource = [
          var.agentcore_runtime_arn,
          "${var.agentcore_runtime_arn}/*",
          local.managed_agentcore_runtime_arn,
          "${local.managed_agentcore_runtime_arn}/*",
        ]
      }
    ]
  })
}

resource "aws_iam_role_policy" "discussion_attachments" {
  name = "discussion-attachments"
  role = aws_iam_role.discussions.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Attachment rows share EXEC#<intentId> with execution state. IAM cannot
        # restrict PutItem by sort key; the store chooses attachment keys and
        # checks intent ownership in the same transaction.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:ConditionCheckItem"]
        Resource = var.v2_executions_table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${var.v2_executions_table_arn}/index/GSI3"
        Condition = {
          "ForAllValues:StringEquals" = {
            "dynamodb:LeadingKeys" = ["DISCUSSION_ATTACHMENTS"]
          }
          Null = { "dynamodb:LeadingKeys" = "false" }
        }
      },
      {
        Effect = "Allow"
        Action = [
          "s3:PutObject", "s3:GetObject", "s3:GetObjectVersion",
          "s3:DeleteObject", "s3:DeleteObjectVersion",
          "s3:PutObjectTagging", "s3:PutObjectVersionTagging",
        ]
        Resource = "${var.artifacts_bucket_arn}/discussion-attachments/*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucketVersions"]
        Resource = var.artifacts_bucket_arn
        Condition = {
          StringLike = { "s3:prefix" = ["discussion-attachments/*"] }
        }
      },
    ]
  })
}

resource "aws_iam_role_policy" "discussion_attachment_deletion" {
  for_each = {
    intents  = aws_iam_role.intents.id
    projects = aws_iam_role.neptune_artifacts.id
  }
  name = "delete-discussion-attachments"
  role = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "${var.artifacts_bucket_arn}/discussion-attachments/*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucketVersions"]
        Resource = var.artifacts_bucket_arn
        Condition = {
          StringLike = { "s3:prefix" = ["discussion-attachments/*"] }
        }
      },
    ]
  })
}

module "discussions_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/discussions"
}

# Discussions Lambda
module "discussions_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-discussions-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30
  # At the 128 MB default this function ran at its memory limit, and Lambda
  # CPU scales with memory.
  memory_size = 512

  create_package         = false
  local_existing_package = module.discussions_package.filename

  create_role = false
  lambda_role = aws_iam_role.discussions.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID                   = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME             = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL                = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT         = tostring(var.powertools_log_event)
    ACCESS_TABLE                        = var.access_table_name
    AUDIT_TABLE                         = var.audit_table_name
    NEPTUNE_ENDPOINT                    = var.neptune_endpoint
    ENVIRONMENT                         = var.environment
    CORS_ALLOWED_ORIGINS                = var.cors_allowed_origins
    REALTIME_SECRET_PARAM               = var.realtime_doc_secret_param_name
    LOCKS_TABLE                         = var.discussion_locks_table_name
    READ_STATE_TABLE                    = var.discussion_read_state_table_name
    NOTIFICATION_REQUEST_BUS            = aws_cloudwatch_event_bus.notifications.name
    ARTIFACTS_BUCKET                    = var.artifacts_bucket_name
    V2_PROCESS_TABLE                    = var.v2_executions_table_name
    CONNECTIONS_TABLE                   = var.connections_table_name
    WEBSOCKET_ENDPOINT                  = var.websocket_api_endpoint_https
    AGENTCORE_RUNTIME_ARN               = var.agentcore_runtime_arn
    AGENT_SETTINGS_SSM_PREFIX           = "/${var.project_name}/${var.environment}"
    AGENT_CREDENTIAL_METADATA_FUNCTION  = local.credential_metadata_function_arn
    AGENT_CREDENTIAL_GRANT_SECRET_PARAM = var.agent_credential_grant_secret_param_name
    # Takeover-safety invariant: must match `timeout` above; the
    # lambda asserts message-guard pending window (120 s) > this at init.
    LAMBDA_TIMEOUT_SECONDS = "30"
  }, var.enable_mcp_gateway ? { GATEWAY_GRANT_KEY_ID = var.gateway_grant_key_arn } : {}, local.notification_event_env)

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

resource "aws_cloudwatch_event_rule" "discussion_attachment_cleanup" {
  name                = "${var.project_name}-discussion-files-${var.environment}"
  schedule_expression = "rate(15 minutes)"
}

resource "aws_cloudwatch_event_target" "discussion_attachment_cleanup" {
  rule  = aws_cloudwatch_event_rule.discussion_attachment_cleanup.name
  arn   = module.discussions_lambda.lambda_function_arn
  input = jsonencode({ source = "discussion-attachment-cleanup" })
  retry_policy {
    maximum_event_age_in_seconds = 900
    maximum_retry_attempts       = 2
  }
}

resource "aws_lambda_permission" "discussion_attachment_cleanup" {
  statement_id  = "AllowDiscussionAttachmentCleanup"
  action        = "lambda:InvokeFunction"
  function_name = module.discussions_lambda.lambda_function_name
  principal     = "events.${local.dns_suffix}"
  source_arn    = aws_cloudwatch_event_rule.discussion_attachment_cleanup.arn
}

resource "aws_cloudwatch_log_metric_filter" "discussion_attachment_cleanup_completed" {
  name           = "DiscussionAttachmentCleanupCompleted"
  log_group_name = module.discussions_lambda.lambda_cloudwatch_log_group_name
  pattern        = "{ $.event = \"DiscussionAttachmentCleanupCompleted\" }"
  metric_transformation {
    name      = "Completed"
    namespace = "${var.project_name}/DiscussionAttachmentCleanup/${var.environment}"
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "discussion_attachment_cleanup_errors" {
  alarm_name          = "${var.project_name}-discussion-cleanup-errors-${var.environment}"
  alarm_description   = "Discussion file cleanup failed. Check the discussions Lambda logs."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.discussions_lambda.lambda_function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "discussion_attachment_cleanup_missed" {
  alarm_name          = "${var.project_name}-discussion-cleanup-missed-${var.environment}"
  alarm_description   = "No successful discussion file cleanup for 30 minutes. Check the scheduled target and Lambda logs."
  namespace           = "${var.project_name}/DiscussionAttachmentCleanup/${var.environment}"
  metric_name         = "Completed"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

# This pass publishes the discussion notifications that no post request
# publishes (lambda/discussions/notifications.js): those of a Quorum answer,
# those of a post that ended before it published, and the requests that take
# the text of a redacted message out of the notification records. A pass
# that fails is not retried: the next one starts a minute later.
resource "aws_cloudwatch_event_rule" "discussion_notification_recovery" {
  name                = "${var.project_name}-discussion-notifications-${var.environment}"
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "discussion_notification_recovery" {
  rule  = aws_cloudwatch_event_rule.discussion_notification_recovery.name
  arn   = module.discussions_lambda.lambda_function_arn
  input = jsonencode({ source = "discussion-notification-recovery" })
  retry_policy {
    maximum_event_age_in_seconds = 60
    maximum_retry_attempts       = 0
  }
}

resource "aws_lambda_permission" "discussion_notification_recovery" {
  statement_id  = "AllowDiscussionNotificationRecovery"
  action        = "lambda:InvokeFunction"
  function_name = module.discussions_lambda.lambda_function_name
  principal     = "events.${local.dns_suffix}"
  source_arn    = aws_cloudwatch_event_rule.discussion_notification_recovery.arn
}

resource "aws_cloudwatch_log_metric_filter" "discussion_notification_recovery_completed" {
  name           = "DiscussionNotificationRecoveryCompleted"
  log_group_name = module.discussions_lambda.lambda_cloudwatch_log_group_name
  pattern        = "{ $.event = \"DiscussionNotificationRecoveryCompleted\" }"
  metric_transformation {
    name      = "Completed"
    namespace = "${var.project_name}/DiscussionNotificationRecovery/${var.environment}"
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "discussion_notification_recovery_missed" {
  alarm_name          = "${var.project_name}-discussion-notifications-missed-${var.environment}"
  alarm_description   = "No completed discussion notification recovery pass for 15 minutes: the notifications of Quorum answers and of posts that ended before they published are not being published, and the text of a redacted message is not taken out of the notification records the redact request did not reach. Check the scheduled target and the discussions Lambda logs for DiscussionNotificationRecoveryFailed."
  namespace           = "${var.project_name}/DiscussionNotificationRecovery/${var.environment}"
  metric_name         = "Completed"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

# A pass that runs out of time leaves the due markers to the next pass. When
# that goes on, a marker waits much longer than its delay.
resource "aws_cloudwatch_log_metric_filter" "discussion_notification_recovery_behind" {
  name           = "DiscussionNotificationRecoveryBehind"
  log_group_name = module.discussions_lambda.lambda_cloudwatch_log_group_name
  pattern        = "{ $.event = \"DiscussionNotificationRecoveryCompleted\" && $.behind IS TRUE }"
  metric_transformation {
    name      = "Behind"
    namespace = "${var.project_name}/DiscussionNotificationRecovery/${var.environment}"
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "discussion_notification_recovery_behind" {
  alarm_name          = "${var.project_name}-discussion-notifications-behind-${var.environment}"
  alarm_description   = "The discussion notification recovery pass ran out of time with markers still due in each of the last 3 periods of 5 minutes: it is behind, so the notifications of Quorum answers, and the requests that take the text of a redacted message out of the notification records, are published later than scheduled. A redaction that keeps failing is then tried less often than scheduled. Check the duration of the publishes to the notifications event bus and of the reads of the discussions Lambda: DiscussionNotificationRecoveryCompleted with behind: true and DiscussionNotificationPublishFailed in its logs."
  namespace           = "${var.project_name}/DiscussionNotificationRecovery/${var.environment}"
  metric_name         = "Behind"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

locals {
  cognito_users_environment = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    NEPTUNE_ENDPOINT              = var.neptune_endpoint
    SOURCE_CONTROL_BINDINGS_TABLE = var.source_control_bindings_table_name
    AWS_SDK_UA_APP_ID             = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME       = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL          = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT   = tostring(var.powertools_log_event)
    COGNITO_USER_POOL_ID          = var.cognito_user_pool_id
    ENVIRONMENT                   = var.environment
    CORS_ALLOWED_ORIGINS          = var.cors_allowed_origins
    SSO_ROLE_CONFIG               = var.sso_role_config
    ACCESS_TABLE                  = var.access_table_name
    AUDIT_TABLE                   = var.audit_table_name
    NOTIFICATION_SETTINGS_TABLE   = var.notification_settings_table_name
  }
}

module "cognito_users_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/cognito-users"
}

# Cognito Users Lambda (lists users from Cognito)
module "cognito_users_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-cognito-users-${var.environment}"
  description   = "Cognito user directory, platform-admin roles and account deletion"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 25

  create_package         = false
  local_existing_package = module.cognito_users_package.filename

  create_role = false
  lambda_role = aws_iam_role.cognito_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = local.cognito_users_environment

  depends_on = [
    aws_iam_role_policy_attachment.cognito_reader_vpc,
    aws_iam_role_policy.user_deletion,
    module.dynamodb_kms_runtime_access,
    # Membership writers must honor the deletion marker before deletion is enabled.
    module.users_lambda,
    module.projects_lambda,
    terraform_data.sso_claims_recorder,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "purge_neptune_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/purge-neptune"
}

# Purge Neptune Lambda (admin utility, invoked directly via CLI)
module "purge_neptune_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-purge-neptune-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 60

  create_package         = false
  local_existing_package = module.purge_neptune_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "migrate_tracker_fields_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/migrate-tracker-fields"
}

# Tracker-fields migration Lambda (admin one-shot, invoked directly via CLI).
# Backfills the polymorphic tracker_* properties on Sprint vertices and the
# synthetic HAS_TRACKER edges on legacy issue-integration Projects (issue
# #194 / phase #195). Idempotent; supports {dryRun:true} payload. Stays
# deployed permanently — OSS forks are on their own upgrade timelines.
module "migrate_tracker_fields_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-migrate-tracker-fields-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 300

  create_package         = false
  local_existing_package = module.migrate_tracker_fields_package.filename

  create_role = false
  lambda_role = aws_iam_role.neptune_reader.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
  }

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "building_blocks_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/building-blocks"
}

# Building Blocks Lambda — CRUD over the reusable-block library. DynamoDB + S3
# only. Generic over all block types; block metadata lives in
# the blocks table, bodies/scripts in the artifacts bucket under blocks/.
module "building_blocks_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-building-blocks-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30

  create_package         = false
  local_existing_package = module.building_blocks_package.filename

  create_role = false
  lambda_role = aws_iam_role.blocks.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    BLOCKS_TABLE                = var.blocks_table_name
    ARTIFACTS_BUCKET            = var.artifacts_bucket_name
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
  }

  depends_on = [aws_iam_role_policy_attachment.blocks_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "seed_blocks_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/seed-blocks"
}

# Seed-blocks Lambda (admin one-shot, invoked directly via CLI). Writes the
# SYSTEM baseline library blocks into the blocks table + artifacts bucket.
# Idempotent (attribute_not_exists guard); supports {dryRun:true}. Mirrors the
# migrate-tracker-fields operational-job pattern. Uses its own seed_blocks IAM
# role (Role 7b) so only this admin job can publish immutable AI-DLC releases.
# Stays deployed permanently — OSS forks are on their own upgrade timelines.
module "seed_blocks_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-seed-blocks-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 300
  memory_size   = 512

  create_package         = false
  local_existing_package = module.seed_blocks_package.filename

  create_role = false
  lambda_role = aws_iam_role.seed_blocks.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    BLOCKS_TABLE                = var.blocks_table_name
    ARTIFACTS_BUCKET            = var.artifacts_bucket_name
    ENVIRONMENT                 = var.environment
    AIDLC_REPO_REF              = var.aidlc_repo_ref
    # gitlab: custom fork releases (importRelease): the instance, and the
    # secret holding a read token for private projects.
    AIDLC_GITLAB_URL              = var.aidlc_custom_source_gitlab_url
    AIDLC_GITLAB_TOKEN_SECRET_ARN = var.aidlc_custom_source_gitlab_token_secret_arn
  }

  depends_on = [aws_iam_role_policy_attachment.blocks_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "workflows_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/workflows"
}

# Workflows Lambda — composition over the block library: a workflow references
# and arranges library blocks (grouping tree + skill placements + scope/
# guardrail refs). Workflows share the blocks table (WF#… partitions) and the
# workflows IAM role (Role 7a). Workflows carry no block bodies and need no
# Neptune, so they join the VPC only when lambda_vpc_scope is "all"; their only
# S3 access is a read of published release content, and the
# separate principal is what keeps the intent pin lookup out of reach of the
# building-blocks API (issue #482).
module "workflows_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-workflows-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 30
  # At the 128 MB default this function ran at its memory limit. Lambda CPU
  # scales with memory; 512 MB cut its warm GET duration 4-8x at about the same
  # cost per invocation.
  memory_size = 512

  create_package         = false
  local_existing_package = module.workflows_package.filename

  create_role = false
  lambda_role = aws_iam_role.workflows.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    BLOCKS_TABLE                = var.blocks_table_name
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
    # Existing-intent release reads ask the intent pin lookup to authorize the
    # project member and return that intent's stored immutable pin.
    INTENT_PIN_LOOKUP_FUNCTION = module.intent_pin_lookup_lambda.lambda_function_name
    # Issue #482 Phase 4: read a published release manifest when registering it
    # in the selection registry. Read-only — the role cannot write releases.
    ARTIFACTS_BUCKET = var.artifacts_bucket_name
    # Reported as `pinningEnabled` on GET /aidlc-release-channels so the admin UI
    # can say whether the pointers are actually consulted. Same variable the
    # intents Lambda gates on; this Lambda never gates on it.
    AIDLC_RELEASE_PINNING = var.aidlc_release_pinning
  }

  depends_on = [
    aws_iam_role_policy_attachment.workflows_vpc,
    aws_iam_role_policy.workflows_intent_lookup,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# -----------------------------------------------------------------------------
# Server-origin realtime fanout.
#
# question.answered (questions + agents lambdas) and sprint.phaseChanged
# (sprints lambda) are emitted server-side via lambda/shared/ws-fanout.js —
# the ws-message client allowlist is EMPTY. These roles gain only the
# narrow fan-out permissions (connections-index query + PostToConnection).
# -----------------------------------------------------------------------------
resource "aws_iam_role_policy" "realtime_fanout" {
  for_each = {
    neptune_reader      = aws_iam_role.neptune_reader.id    # sprints lambda
    neptune_questions   = aws_iam_role.neptune_questions.id # questions lambda
    agents_orchestrator = aws_iam_role.agents_orchestrator.id
    v2_orchestrator     = aws_iam_role.v2_orchestrator.id # durable orchestrator live fan-out
    intents             = aws_iam_role.intents.id         # artifact edit / quorum-edit reload hints
    trackers            = aws_iam_role.trackers.id        # tracker delivery timeline reload hints
  }
  name = "realtime-fanout"
  role = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = ["${var.connections_table_arn}/index/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["execute-api:ManageConnections"]
        Resource = "${var.websocket_execution_arn}/*"
      }
    ]
  })
}

# =============================================================================
# v2 intents API Lambda
#
# CRUD over v2 intents: reads/writes the v2 process table (DynamoDB), reads
# project membership + artifacts from Neptune (VPC), mints intent realtime scope
# tokens (realtime doc secret), reads the blocks table to pin a workflow version,
# starts the orchestrator durable execution (lambda:InvokeFunction), and resumes
# a parked run by completing its durable callback
# (lambda:SendDurableExecutionCallbackSuccess).
# =============================================================================

resource "aws_iam_role" "intents" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-intents-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "intents_basic" {
  role       = aws_iam_role.intents.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "intents_vpc" {
  role       = aws_iam_role.intents.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "intents" {
  name = "v2-intents"
  role = aws_iam_role.intents.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      local.neptune_statement,
      {
        # v2 process table: read/write execution state + GSI1 list. Delete /
        # BatchWrite drain the whole EXEC#<id> partition on intent delete.
        # ConditionCheckItem: gate answers fence run/stage ownership with
        # ConditionCheck entries inside TransactWriteItems.
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:DeleteItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:TransactWriteItems",
          "dynamodb:ConditionCheckItem",
        ]
        Resource = [
          var.v2_executions_table_arn,
          "${var.v2_executions_table_arn}/index/*",
        ]
      },
      {
        # Yjs documents: remove the intent-scoped realtime docs (gate editors,
        # discussion threads, presence) when an intent is deleted.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Scan", "dynamodb:Query"]
        Resource = [var.yjs_documents_table_arn, "${var.yjs_documents_table_arn}/index/cleanup"]
      },
      {
        # Blocks table: resolve a workflow's latest version to pin at create
        # (GetItem on the META row), validate the intent's scope against the
        # pinned workflow snapshot (Query on the base table + GSI1), and read
        # the pinned block versions for the plan (BatchGetItem).
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
        Resource = [var.blocks_table_arn, "${var.blocks_table_arn}/index/*"]
      },
      {
        # GetItem: resolve the assigned environment snapshot. PutItem: an
        # Instances workspace release that fails during the intent-deletion
        # cascade is queued as a SESSION_CLEANUP# record for the environments
        # status poller to retry (shared/session-cleanup-store.js).
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
        Resource = var.environment_registry_table_arn
      },
      {
        # Realtime scope-token signing secret + the Admin global cli-models
        # default (merged under the project selection at intent create, so the
        # runtime model precedence is project > global > agentBlock > env) +
        # the derive-enrichment mode (snapshotted onto the execution META row
        # at intent create so the toggle needs no redeploy).
        Effect = "Allow"
        Action = ["ssm:GetParameter"]
        Resource = [
          var.realtime_doc_secret_param_arn,
          var.agent_credential_grant_secret_param_arn,
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/cli-models",
          # Admin global tier-models config (agent tier → model rows + fallback
          # + quorum), merged under the project's tier_models at intent create.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/tier-models",
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/derive-enrichment",
          # Platform stage-skipping toggle (effective value — project override
          # over this — snapshotted onto the execution META at intent create).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/stage-skipping",
          # Native-execution flag (shared/native-execution.js): read when an
          # intent is created with engine "native". The parameter is not
          # managed here; a deployment that never set it has the feature off.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/native-execution",
          # Platform default for project PR delivery inheritance.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/pr-strategy",
          # Platform default for project lane sync inheritance.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/lane-sync-policy",
          # Composer LLM-bypass toggle (deterministic keyword match vs always-LLM).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/compose-llm-bypass",
          # Agent CLIs disabled platform-wide — enforced when an intent selects
          # its CLI (start / DRAFT compose); pinned runs are unaffected.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/disabled-clis",
          # Global custom MCP servers default (merged under the project's custom
          # MCP servers at intent create, snapshotted onto the execution META).
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/custom-mcp-servers",
          # Token→USD price table (written by the agents lambda) — read to attach
          # cost to the intent's metric samples in the detail/rollup DTOs.
          "arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/model-pricing",
        ]
      },
      {
        # Resolve user > space > platform credential source without access to
        # the underlying values.
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = local.credential_metadata_function_arn
      },
      {
        # Start the orchestrator (Event invoke) + complete a parked durable
        # callback to resume a suspended run.
        Effect = "Allow"
        Action = [
          "lambda:InvokeFunction",
          "lambda:SendDurableExecutionCallbackSuccess",
        ]
        Resource = local.v2_orchestrator_function_arns
      },
      {
        # Validate project bindings before Start and perform authenticated
        # review operations without resolving credentials in this Lambda.
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [local.source_control_function_arn, module.trackers_lambda.lambda_function_arn]
      },
      {
        # Watchdog repair: verify stale local rows against the durable execution
        # service before marking them failed. The authenticated lane repair
        # endpoint also stops an orphaned durable run before relaunching it.
        Effect   = "Allow"
        Action   = ["lambda:GetDurableExecution", "lambda:ListDurableExecutionsByFunction", "lambda:StopDurableExecution"]
        Resource = local.v2_orchestrator_function_arns
      },
      {
        # Compose report uploads: presign the PUT (report-mode composer input)
        # and read the bounded excerpt back at compose dispatch. Namespaced
        # under compose-reports/ so this grant can't touch artifact bodies.
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject"]
        Resource = "${var.artifacts_bucket_arn}/compose-reports/*"
      },
      {
        # Native AI-DLC workflow export: lazily cache the exact commit-pinned
        # harness, then read it for subsequent exports.
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${var.artifacts_bucket_arn}/aidlc-distributions/*"
      },
      {
        # Preserve and lazily rebuild the structured SYSTEM methodology needed
        # to export intents created before a baseline reseed.
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${var.artifacts_bucket_arn}/aidlc-catalogs/*"
      },
      {
        # Read-only: resolve intents pinned to an immutable AI-DLC release.
        # Only the seed-blocks role may publish under this prefix.
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${var.artifacts_bucket_arn}/aidlc-releases/*"
      },
      {
        # Allow cache-prefix listing where S3 evaluates it; cache readers also
        # tolerate GetObject masking a missing key as 403.
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = var.artifacts_bucket_arn
        Condition = {
          StringLike = {
            "s3:prefix" = ["aidlc-distributions/*", "aidlc-catalogs/*"]
          }
        }
      },
      {
        # Native workspace export archives: written on export, and purged (all
        # versions) when the owning intent is deleted.
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:DeleteObjectVersion",
        ]
        Resource = ["${var.artifacts_bucket_arn}/workflow-exports/*", "${var.artifacts_bucket_arn}/yjs-documents/*"]
      },
      {
        # Project-uploaded Markdown rules are copied into the selected native
        # harness's auto-loaded rules directory.
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource = "${var.artifacts_bucket_arn}/custom-rules/*"
      },
      {
        # DRAFT intent prompt attachments: mint browser PUT URLs, validate
        # committed objects, and purge removed/versioned objects.
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "${var.artifacts_bucket_arn}/intent-attachments/*"
      },
      {
        # Async Lambda invocation failures are delivered to this queue after
        # Lambda exhausts its own retry policy.
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.intents_attachment_events_dlq.arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucketVersions"]
        Resource = var.artifacts_bucket_arn
      },
      {
        # Permanent intent deletion removes the intent's Instances sessions so
        # their persistent EBS volumes are released with the intent.
        Effect   = "Allow"
        Action   = ["bedrock-agentcore:DeleteCapacityProviderSession"]
        Resource = "arn:${local.partition}:bedrock-agentcore:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:capacity-provider/*"
      },
      {
        # Manual graph-projection backfill (POST .../intents/{id}/derive):
        # dispatch the derive-artifacts command to the AgentCore runtime.
        # StopRuntimeSession: rewind/cancel/delete stop the intent's live
        # session so a relaunch starts a fresh microVM on the CURRENT image
        # (zombie-session field incident) and a cancelled run frees compute.
        Effect = "Allow"
        Action = ["bedrock-agentcore:InvokeAgentRuntime", "bedrock-agentcore:StopRuntimeSession"]
        Resource = [
          var.agentcore_runtime_arn,
          "${var.agentcore_runtime_arn}/*",
          local.managed_agentcore_runtime_arn,
          "${local.managed_agentcore_runtime_arn}/*",
        ]
      }
    ]
  })
}

locals {
  intents_environment = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    SSO_ROLE_CONFIG             = var.sso_role_config
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    ENVIRONMENT                 = var.environment
    CORS_ALLOWED_ORIGINS        = var.cors_allowed_origins
    V2_PROCESS_TABLE            = var.v2_executions_table_name
    BLOCKS_TABLE                = var.blocks_table_name
    REALTIME_SECRET_PARAM       = var.realtime_doc_secret_param_name
    # Intent-scoped realtime docs are removed on intent delete.
    YJS_DOCUMENTS_TABLE = var.yjs_documents_table_name
    # Admin global cli-models default lives under this SSM prefix; the intents
    # lambda merges it under the project selection at intent create.
    AGENT_SETTINGS_SSM_PREFIX           = "/${var.project_name}/${var.environment}"
    AGENT_CREDENTIAL_METADATA_FUNCTION  = local.credential_metadata_function_arn
    AGENT_CREDENTIAL_GRANT_SECRET_PARAM = var.agent_credential_grant_secret_param_name
    # The AgentCore stage-executor runtime — for the manual derive backfill
    # (POST .../intents/{id}/derive, platform admin).
    AGENTCORE_RUNTIME_ARN         = var.agentcore_runtime_arn
    ENVIRONMENT_REGISTRY_TABLE    = var.environment_registry_table_name
    CORE_IMAGE_DIGEST             = var.core_image_digest
    CORE_RUNTIME_VERSION          = var.core_runtime_version
    RUNTIME_COMPATIBILITY_VERSION = var.runtime_compatibility_version
    # Compose report uploads (presigned PUT + bounded read-back at dispatch).
    ARTIFACTS_BUCKET = var.artifacts_bucket_name
    # Default upstream ref for legacy intents created before the ref was
    # persisted. Native distributions are fetched and cached on export.
    AIDLC_REPO_REF = var.aidlc_repo_ref
    # Issue #482: pin new intents to their published immutable release.
    AIDLC_RELEASE_PINNING = var.aidlc_release_pinning
    # Server-origin realtime reload hints (artifact edited/verified, quorum
    # edit lifecycle) on the intent channel — lambda/shared/ws-fanout.js.
    CONNECTIONS_TABLE  = var.connections_table_name
    WEBSOCKET_ENDPOINT = var.websocket_api_endpoint_https
    # The notification requests of a gate that waits for a person go to the
    # event bus of the platform (gate-notifications.tf).
    NOTIFICATION_REQUEST_BUS = aws_cloudwatch_event_bus.notifications.name
    # Qualified name (function:alias) — durable functions reject $LATEST invokes.
    V2_ORCHESTRATOR_FUNCTION          = "${module.v2_orchestrator_lambda.lambda_function_name}:${module.v2_orchestrator_alias.lambda_alias_name}"
    SOURCE_CONTROL_FUNCTION           = module.source_control_lambda.lambda_function_name
    TRACKERS_FUNCTION                 = module.trackers_lambda.lambda_function_name
    DURABLE_EXECUTION_TIMEOUT_SECONDS = "31622400"
    }, var.enable_engine_data ? { GATEWAY_GRANT_KEY_ID = var.gateway_grant_key_arn } : {},
    var.enable_mcp_gateway ? {
      GATEWAY_GRANT_RETIREMENT_TABLE = var.gateway_grant_retirement_table_name
  } : {}, local.runtime_mcp_policy_env)
}

module "intents_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/intents"
}

module "intents_lambda" {
  depends_on = [aws_lambda_invocation.membership_copy]

  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-intents-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 120
  memory_size   = 512

  create_package         = false
  local_existing_package = module.intents_package.filename

  create_role = false
  lambda_role = aws_iam_role.intents.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = local.intents_environment

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

module "intent_pin_lookup_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/intent-pin-lookup"
}

# Intent pin lookup — the one read the workflows Lambda cannot do itself.
# Workflows holds no Neptune permission, so it cannot query Neptune to check
# that the caller is a member of an existing intent's project. This function is
# VPC-attached, has no API Gateway route, and returns only the intent's
# methodology coordinates (issue #482).
module "intent_pin_lookup_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-intent-pin-lookup-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = 15
  memory_size   = 256

  create_package         = false
  local_existing_package = module.intent_pin_lookup_package.filename

  create_role = false
  lambda_role = aws_iam_role.intent_pin_lookup.arn

  vpc_subnet_ids         = var.private_subnet_ids
  vpc_security_group_ids = [aws_security_group.lambda.id]

  environment_variables = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    ACCESS_TABLE                = var.access_table_name
    AUDIT_TABLE                 = var.audit_table_name
    NEPTUNE_ENDPOINT            = var.neptune_endpoint
    V2_PROCESS_TABLE            = var.v2_executions_table_name
  }

  depends_on = [aws_lambda_invocation.membership_copy, aws_iam_role_policy_attachment.intent_pin_lookup_vpc]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

# Only the workflows principal may invoke the lookup, and only that one function.
# Anything holding this grant can ask about any user's intents, because the
# subject is a parameter rather than the invoker's own identity.
resource "aws_iam_role_policy" "workflows_intent_lookup" {
  name = "workflows-intent-lookup"
  role = aws_iam_role.workflows.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["lambda:InvokeFunction"]
      Resource = module.intent_pin_lookup_lambda.lambda_function_arn
    }]
  })
}

resource "aws_cloudwatch_event_rule" "intents_durable_watchdog" {
  name                = "${var.project_name}-intents-durable-watchdog-${var.environment}"
  description         = "Reconcile parked PR waits and detect terminal durable orchestrators"
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "intents_durable_watchdog" {
  rule      = aws_cloudwatch_event_rule.intents_durable_watchdog.name
  target_id = "intents-durable-watchdog"
  arn       = module.intents_lambda.lambda_function_arn
  input     = jsonencode({ action = "reconcile-provider-state" })
}

resource "aws_lambda_permission" "intents_durable_watchdog" {
  statement_id  = "AllowExecutionFromDurableWatchdog"
  action        = "lambda:InvokeFunction"
  function_name = module.intents_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.intents_durable_watchdog.arn
}

resource "aws_sqs_queue" "intents_attachment_events_dlq" {
  name                      = "${var.project_name}-intents-attachment-events-dlq-${var.environment}"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue_policy" "intents_attachment_events_dlq" {
  queue_url = aws_sqs_queue.intents_attachment_events_dlq.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.intents_attachment_events_dlq.arn
      Condition = {
        ArnEquals = {
          "aws:SourceArn" = [
            aws_cloudwatch_event_rule.intents_attachment_created.arn,
            # Gate notices the bus could not hand over (gate-notifications.tf).
            aws_cloudwatch_event_rule.gate_notifications.arn,
          ]
        }
      }
      }, {
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.intents_attachment_events_dlq.arn
      Condition = {
        ArnEquals = {
          "aws:SourceArn" = module.intents_lambda.lambda_function_arn
        }
      }
    }]
  })
}

resource "aws_cloudwatch_metric_alarm" "intents_dead_letters" {
  alarm_name          = "${var.project_name}-intents-dead-letters-${var.environment}"
  alarm_description   = "An event for the intents function was given up and moved to its dead-letter queue, which nothing reads: an intent attachment upload that was not promoted, a gate notice that was not delivered, or a failed scheduled run (action reconcile-provider-state or cleanup-yjs-deletions, which run again every minute and need no redrive). Check the intents Lambda logs. A message that the event bus could not hand over holds the event as its body; a message that the function gave up holds it as requestPayload of its body. Delete a message once it is handled: the alarm stays on while the queue holds one."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.intents_attachment_events_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}

resource "aws_cloudwatch_event_rule" "intents_attachment_created" {
  name        = "${var.project_name}-intents-attachment-created-${var.environment}"
  description = "Promote intent attachment uploads after S3 confirms object creation"
  event_pattern = jsonencode({
    source        = ["aws.s3"]
    "detail-type" = ["Object Created"]
    detail = {
      bucket = { name = [var.artifacts_bucket_name] }
      object = { key = [{ prefix = "intent-attachments/staging/" }] }
    }
  })
}

resource "aws_cloudwatch_event_target" "intents_attachment_created" {
  rule      = aws_cloudwatch_event_rule.intents_attachment_created.name
  target_id = "intents-attachment-created"
  arn       = module.intents_lambda.lambda_function_arn

  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 12
  }

  dead_letter_config {
    arn = aws_sqs_queue.intents_attachment_events_dlq.arn
  }
}

resource "aws_lambda_permission" "intents_attachment_created" {
  statement_id  = "AllowExecutionFromAttachmentEvents"
  action        = "lambda:InvokeFunction"
  function_name = module.intents_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.intents_attachment_created.arn
}

resource "aws_lambda_function_event_invoke_config" "intents_attachment_created" {
  function_name                = module.intents_lambda.lambda_function_name
  maximum_event_age_in_seconds = 3600
  maximum_retry_attempts       = 2

  destination_config {
    on_failure {
      destination = aws_sqs_queue.intents_attachment_events_dlq.arn
    }
  }
}

# =============================================================================
# v2 orchestrator Lambda (durable function)
#
# Sequences an intent's stages end to end. NOT VPC-attached: it reaches Neptune
# only THROUGH the AgentCore runtime (init-ws/run-stage), and reads the v2
# process + blocks tables over the public DynamoDB endpoint. Durable execution
# checkpoints each run-stage and suspends on human-gate callbacks.
# =============================================================================

resource "aws_iam_role" "v2_orchestrator" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-v2-orchestrator-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "v2_orchestrator_basic" {
  role       = aws_iam_role.v2_orchestrator.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "v2_orchestrator_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.v2_orchestrator.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "v2_orchestrator" {
  name = "v2-orchestrator"
  role = aws_iam_role.v2_orchestrator.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Durable execution: checkpoint + replay state.
        Effect   = "Allow"
        Action   = ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState"]
        Resource = local.v2_orchestrator_function_arns
      },
      {
        # Complete this execution's own callback for a gate answered before its
        # wait began, so no callback stays pending for the rest of the run.
        Effect   = "Allow"
        Action   = ["lambda:SendDurableExecutionCallbackSuccess"]
        Resource = local.v2_orchestrator_function_arns
      },
      {
        # Invoke the AgentCore stage-executor runtime (init-ws / run-stage) and
        # release a parked session's warm compute (D1 release-on-park).
        Effect = "Allow"
        Action = ["bedrock-agentcore:InvokeAgentRuntime", "bedrock-agentcore:StopRuntimeSession"]
        Resource = [
          var.agentcore_runtime_arn,
          "${var.agentcore_runtime_arn}/*",
          local.managed_agentcore_runtime_arn,
          "${local.managed_agentcore_runtime_arn}/*",
        ]
      },
      {
        # v2 process table: drive execution + stage + gate state.
        # ConditionCheckItem: run-ownership and unit-plan fences are
        # ConditionCheck entries inside TransactWriteItems.
        Effect = "Allow"
        Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:ConditionCheckItem"]
        Resource = [
          var.v2_executions_table_arn,
          "${var.v2_executions_table_arn}/index/*",
        ]
      },
      {
        # Blocks table: load the pinned workflow + block metadata for the plan.
        # Pinned block versions are read in batches.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
        Resource = [var.blocks_table_arn, "${var.blocks_table_arn}/index/*"]
      },
      {
        # Release-pinned intents (issue #482): read the intent's immutable AI-DLC
        # release manifest + catalog so the plan resolves from the published
        # closure instead of the reseedable SYSTEM rows. Read-only, releases only.
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = ["${var.artifacts_bucket_arn}/aidlc-releases/*"]
      },
      {
        # Delegate provider API operations to the source-control service.
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [local.source_control_function_arn]
      },
      {
        # Sign a fresh binding-scoped grant immediately before each AgentCore
        # invocation. The runtime can redeem it but cannot mint another.
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = var.agent_credential_grant_secret_param_arn
      },
      {
        # Native-execution flag (shared/native-execution.js): read before every
        # turn of a native intent, so that no new turn starts once the flag is
        # switched off. The parameter is not managed here; unset means off.
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = ["arn:${local.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.project_name}/${var.environment}/native-execution"]
      }
    ]
  })
}

module "v2_orchestrator_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/v2-orchestrator"
}

module "v2_orchestrator_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-v2-orchestrator-${var.environment}"
  handler       = "index.lambdaHandler"
  runtime       = "nodejs24.x"
  # A single run-stage invoke can be long; the durable runtime suspends across
  # waits, but one step (a stage) must fit the function timeout.
  timeout = 900
  # At the 128 MB default this function ran at its memory limit, and Lambda
  # CPU scales with memory.
  memory_size = 512

  # Enable durable execution (checkpoint/replay + zero-compute waits).
  durable_config_execution_timeout = 31622400
  durable_config_retention_period  = 90

  # Durable functions reject invokes against the unqualified ($LATEST) ARN —
  # the caller MUST target a published version or alias. Publish a version on
  # every deploy; the `live` alias below pins the invocable qualified name.
  publish = true

  # Durable functions only support structured (JSON) CloudWatch logs.
  logging_log_format = "JSON"

  create_package         = false
  local_existing_package = module.v2_orchestrator_package.filename

  create_role = false
  lambda_role = aws_iam_role.v2_orchestrator.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = merge({
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID                   = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME             = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL                = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT         = tostring(var.powertools_log_event)
    ENVIRONMENT                         = var.environment
    APPLICATION_URL                     = var.application_url
    V2_PROCESS_TABLE                    = var.v2_executions_table_name
    BLOCKS_TABLE                        = var.blocks_table_name
    ARTIFACTS_BUCKET                    = var.artifacts_bucket_name
    AGENTCORE_RUNTIME_ARN               = var.agentcore_runtime_arn
    SOURCE_CONTROL_FUNCTION             = module.source_control_lambda.lambda_function_name
    AGENT_CREDENTIAL_GRANT_SECRET_PARAM = var.agent_credential_grant_secret_param_name
    # Where the native-execution flag lives; the loop of a native intent reads
    # it before every turn (lambda/v2-orchestrator/native.js).
    AGENT_SETTINGS_SSM_PREFIX = "/${var.project_name}/${var.environment}"
    # Live realtime fan-out (lambda/shared/ws-fanout.js) — the orchestrator emits
    # execution/workspace lifecycle events on the intent:<id> channel itself, since
    # it is the only component that owns those transitions (the runtime broadcasts
    # stage-level events).
    CONNECTIONS_TABLE                    = var.connections_table_name
    WEBSOCKET_ENDPOINT                   = var.websocket_api_endpoint_https
    DURABLE_EXECUTION_TIMEOUT_SECONDS    = "31622400"
    DURABLE_GATE_DEADLINE_MARGIN_SECONDS = "300"
    PR_TITLE_TRACKER_KEY                 = tostring(var.pr_title_tracker_key)
    # The notice of a gate that waits for a person goes to the event bus of
    # the platform (gate-notifications.tf).
    NOTIFICATION_REQUEST_BUS = aws_cloudwatch_event_bus.notifications.name
    },
    var.enable_mcp_gateway ? {
      GATEWAY_GRANT_KEY_ID           = var.gateway_grant_key_arn
      GATEWAY_GRANT_RETIREMENT_TABLE = var.gateway_grant_retirement_table_name
    } : {},
    # Execution-scoped grants authorize engine-data calls only; without engine
    # data the orchestrator signs stage and conflict grants alone.
    var.enable_engine_data ? { ENGINE_DATA_ENABLED = "true" } : {},
    local.notification_event_env,
    local.runtime_mcp_policy_env,
  )

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7

  depends_on = [aws_iam_role_policy_attachment.v2_orchestrator_vpc]
}

# `live` alias for the orchestrator — durable functions are invocable only via a
# qualified name (version or alias). lambda/intents targets this alias so the
# version it invokes tracks each deploy without the caller hardcoding a number.
module "v2_orchestrator_alias" {
  source  = "terraform-aws-modules/lambda/aws//modules/alias"
  version = "8.13.4"

  name             = "live"
  function_name    = module.v2_orchestrator_lambda.lambda_function_name
  function_version = module.v2_orchestrator_lambda.lambda_function_version

  # The function's own resource policy already grants the intents role invoke;
  # no extra alias-scoped triggers needed.
  create_async_event_config = false
}

# Sparse tombstone index: catch late/uncertain uploads after parent deletion.
resource "aws_cloudwatch_event_rule" "yjs_cleanup" {
  name                = "${var.project_name}-yjs-cleanup-${var.environment}"
  schedule_expression = "rate(1 minute)"
}
resource "aws_cloudwatch_event_target" "yjs_cleanup" {
  rule      = aws_cloudwatch_event_rule.yjs_cleanup.name
  target_id = "yjs-cleanup"
  arn       = module.intents_lambda.lambda_function_arn
  input     = jsonencode({ action = "cleanup-yjs-deletions" })
}
resource "aws_lambda_permission" "yjs_cleanup" {
  statement_id  = "AllowYjsCleanup"
  action        = "lambda:InvokeFunction"
  function_name = module.intents_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.yjs_cleanup.arn
}

# MCP Gateway grant issuance (only when the Gateway is enabled). The two
# Lambdas that start MCP-launching runtime commands sign the grant; nothing
# else in the platform can.
resource "aws_iam_role_policy" "gateway_grant_signers" {
  for_each = merge(var.enable_mcp_gateway ? {
    v2_orchestrator = aws_iam_role.v2_orchestrator.id
    discussions     = aws_iam_role.discussions.id
    } : {}, var.enable_engine_data ? {
    intents = aws_iam_role.intents.id
  } : {})

  name = "sign-gateway-grants"
  role = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["kms:Sign"]
      Resource = var.gateway_grant_key_arn
      Condition = {
        StringEquals = { "kms:SigningAlgorithm" = "ECDSA_SHA_256" }
      }
    }]
  })
}

# -----------------------------------------------------------------------------
# The event bus of the platform. The producers of notifications publish their
# requests to it, and a rule hands them to the writer of the notification
# store (notification-ingest.tf).
#
# Outbound notification events (optional) go to the same bus, where
# integrations put their own rules: the publishing Lambdas get permission to
# put the events they publish on it when they are enabled
# (notification_event_types).
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_event_bus" "notifications" {
  name = local.event_bus_name
}

# The bus existed with notification_events_enabled only. A deployment that
# applied it holds the bus under the counted address.
moved {
  from = aws_cloudwatch_event_bus.notifications[0]
  to   = aws_cloudwatch_event_bus.notifications
}

resource "aws_iam_role_policy" "notification_events" {
  for_each = local.notification_event_publishers
  name     = "notification-events"
  role     = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["events:PutEvents"]
      Resource = aws_cloudwatch_event_bus.notifications.arn
      Condition = {
        "ForAllValues:StringEquals" = {
          "events:source"      = [var.notification_event_source]
          "events:detail-type" = local.notification_event_types[each.key]
        }
        Null = { "events:source" = "false", "events:detail-type" = "false" }
      }
    }]
  })
}
