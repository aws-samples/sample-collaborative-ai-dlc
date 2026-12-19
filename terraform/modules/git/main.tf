# Secrets Manager for GitHub OAuth App credentials
resource "aws_secretsmanager_secret" "github_oauth" {
  name_prefix = "${var.project_name}-${var.environment}-github-oauth-"
  description = "GitHub OAuth App credentials (client_id, client_secret)"

  tags = var.tags
}

# Secrets Manager for GitLab OAuth App credentials
resource "aws_secretsmanager_secret" "gitlab_oauth" {
  name_prefix = "${var.project_name}-${var.environment}-gitlab-oauth-"
  description = "GitLab OAuth App credentials (client_id, client_secret)"

  tags = var.tags
}

# Secrets Manager for Bitbucket Cloud OAuth consumer credentials. Sibling to
# github_oauth / gitlab_oauth. Bitbucket access + refresh tokens are JWTs
# (~2800+ chars) stored per-user in SSM by the git-handler (Intelligent-Tiering).
resource "aws_secretsmanager_secret" "bitbucket_oauth" {
  name_prefix = "${var.project_name}-${var.environment}-bitbucket-oauth-"
  description = "Bitbucket OAuth consumer credentials (client_id, client_secret)"

  tags = var.tags
}

# Secrets Manager for Jira Cloud OAuth 2.0 (3LO) App credentials. Sibling to
# github_oauth — kept as a separate secret (not nested under a "tracker-oauth"
# umbrella) so existing operators don't need to migrate their GitHub setup.
resource "aws_secretsmanager_secret" "jira_oauth" {
  name_prefix = "${var.project_name}-${var.environment}-jira-oauth-"
  description = "Jira Cloud OAuth App credentials (client_id, client_secret)"

  tags = var.tags
}

# Value populated out-of-band (console/CLI) like the OAuth secrets above — the
# PEM never lives in code or tfstate. Also writable at runtime from the Admin
# page's "GitHub Integration" card (PUT /github/admin/config).
resource "aws_secretsmanager_secret" "github_app_private_key" {
  name_prefix = "${var.project_name}-${var.environment}-github-app-private-key-"
  description = "GitHub App private key (PEM) for installation-token auth"

  tags = var.tags
}

# GitHub App identity configuration ({"appId": "..."}). Installation IDs are
# discovered and stored on project repository bindings, never globally.
resource "aws_ssm_parameter" "github_app_config" {
  name  = "/${var.project_name}/${var.environment}/github-app-config"
  type  = "String"
  value = "{}"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# One CodeCommit external ID per deployment. The app never writes it: it is a
# stable, deployment-scoped identifier (not a secret: the admin card shows it)
# that the tenant names in the trust policy of their repository access role.
# Rendered into the codecommit/source-control/credential-broker Lambda env as
# "aidlc:<uuid>" (CODECOMMIT_EXTERNAL_ID), and matched against each binding to
# recognise a platform binding at runtime (#531). Rotation is out of scope: the
# value is created once and kept.
resource "random_uuid" "codecommit_external_id" {}

# Platform CodeCommit connection, set by a platform admin from the Admin page's
# "Source Control > CodeCommit" card (PUT /codecommit/admin/config). Same
# pattern as github_app_config above: a single String parameter, created empty
# and never overwritten by Terraform (ignore_changes = [value]). It holds the
# repository access role ARN and region shared by every space:
# {"roleArn": "...", "region": "..."}. Last writer wins; the reader is new and
# fails closed (a failed SSM read is a 5xx, never "not configured") (#531).
resource "aws_ssm_parameter" "codecommit_connection" {
  name  = "/${var.project_name}/${var.environment}/codecommit-connection"
  type  = "String"
  value = "{}"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Legacy DynamoDB table for user git connections, keyed by userId ALONE.
# Superseded by git_provider_connections (composite key userId+provider) so a
# user can connect more than one git provider at once. Kept in place — NOT
# deleted — so connections written before the cutover keep working: readers
# fall back to this table on a miss and lazily move each row into the new table
# (migrate-on-read). Retire in a separate, deliberate step once it has drained.
resource "aws_dynamodb_table" "git_connections" {
  name                        = "${var.project_name}-${var.environment}-git-connections"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "userId"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "userId"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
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

# DynamoDB table for user git connections, keyed by (userId, providerInstance).
# Replaces the single-key git_connections table: the composite key lets one user
# hold a GitHub connection AND a GitLab connection simultaneously (each project
# pins its own git_provider). For github/gitlab the stored OAuth token backs BOTH
# repo operations (clone/push/PR) and issue operations — they share one row.
# Tracker-only providers (Jira) live in tracker_connections, not here.
#
# providerInstance mirrors tracker_connections: '<provider>#<instance>' (e.g.
# 'github#public', 'gitlab#public'). Only the 'public' SaaS instance exists
# today; the composite value is stored now so future self-hosted/enterprise
# instances (e.g. 'gitlab#self-hosted') slot in with no data migration.
#
# The table also holds the one-use records of OAuth states (userId
# 'oauth-state#<hash>', providerInstance 'attempt'; see
# lambda/shared/oauth-state-store.js). They are the items the TTL below
# removes: connection items carry no expiry in seconds.
resource "aws_dynamodb_table" "git_provider_connections" {
  name                        = "${var.project_name}-${var.environment}-git-provider-connections"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "userId"
  range_key                   = "providerInstance"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "providerInstance"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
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

# Project-owned source-control authorization. A binding is one repository on
# one project; it points at an OAuth identity or GitHub App installation by an
# opaque reference. Provider credentials and SSM parameter names never live in
# this table.
resource "aws_dynamodb_table" "source_control_bindings" {
  name                        = "${var.project_name}-${var.environment}-source-control-bindings"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "projectId"
  range_key                   = "bindingKey"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "projectId"
    type = "S"
  }

  attribute {
    name = "bindingKey"
    type = "S"
  }

  attribute {
    name = "credentialRef"
    type = "S"
  }

  attribute {
    name = "credentialBindingKey"
    type = "S"
  }

  global_secondary_index {
    name            = "CredentialRefIndex"
    projection_type = "ALL"
    hash_key        = "credentialRef"
    range_key       = "credentialBindingKey"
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

# DynamoDB table for tracker connections (Jira Cloud, GitHub Issues, …).
# Sibling to git_connections; introduced as the foundation for the tracker
# provider abstraction (parent issue #194). Composite key lets one user
# connect multiple provider instances (e.g. one Jira Cloud site + GitHub
# Issues at the same time).
resource "aws_dynamodb_table" "tracker_connections" {
  name                        = "${var.project_name}-${var.environment}-tracker-connections"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "userId"
  range_key                   = "providerInstance"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "providerInstance"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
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

resource "aws_secretsmanager_secret" "azure_devops_oauth" {
  name_prefix = "${var.project_name}-${var.environment}-azure-devops-oauth-"
  description = "Microsoft Entra app credentials for Azure Repos (tenant, client_id, client_secret)"

  tags = var.tags
}
