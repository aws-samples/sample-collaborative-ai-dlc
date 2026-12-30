locals {
  sessions_table_name = "${var.project_name}-sessions-${var.environment}"
  # Keep billing independent from the environment name. Capacity attributes set to
  # null are omitted by Terraform when PAY_PER_REQUEST is active.
  billing_mode   = "PAY_PER_REQUEST"
  read_capacity  = null
  write_capacity = null
}

resource "aws_dynamodb_table" "sessions" {
  depends_on                  = [aws_dynamodb_table_item.stage_role_enforcement]
  name                        = local.sessions_table_name
  billing_mode                = local.billing_mode
  hash_key                    = "sessionId"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "sessionId"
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

# No code has read or written this table since the first release, and no role
# has access to it. It stays so that removing it is a separate, explicit step.
resource "aws_dynamodb_table" "notifications" {
  name                        = "${var.project_name}-notifications-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "userId"
  range_key                   = "timestamp"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "timestamp"
    type = "N"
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

# Durable notification records: one item per recipient and notification. The
# key, index and attribute names are the ones that
# lambda/shared/notification-store-record.js exports. A local secondary index
# can only be created together with its table.
resource "aws_dynamodb_table" "notification_store" {
  name                        = "${var.project_name}-notification-store-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "recipientKey"
  range_key                   = "notificationId"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  # Every change of a record with its new content, for the delivery of new
  # notifications to their channels.
  stream_enabled   = true
  stream_view_type = "NEW_IMAGE"

  attribute {
    name = "recipientKey"
    type = "S"
  }

  attribute {
    name = "notificationId"
    type = "S"
  }

  attribute {
    name = "createdAt"
    type = "N"
  }

  attribute {
    name = "unreadCreatedAt"
    type = "N"
  }

  # Every record of a recipient by creation time: the listing.
  local_secondary_index {
    name            = "by-created-at"
    range_key       = "createdAt"
    projection_type = "ALL"
  }

  # The unread records of a recipient only: the unread count.
  local_secondary_index {
    name               = "unread-by-created-at"
    range_key          = "unreadCreatedAt"
    projection_type    = "INCLUDE"
    non_key_attributes = ["expiresAt"]
  }

  ttl {
    attribute_name = "ttl"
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

# Notification settings: one item for the platform and one per person. The
# key names are the ones that lambda/shared/notification-settings.js exports.
# Slack OAuth attempts and the index of posted Slack messages carry expiresAt;
# permanent settings do not.
resource "aws_dynamodb_table" "notification_settings" {
  name                        = "${var.project_name}-notification-settings-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "pk"
  range_key                   = "sk"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  ttl {
    attribute_name = "expiresAt"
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

  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "agent_questions" {
  name                        = "${var.project_name}-agent-questions-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "questionId"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "questionId"
    type = "S"
  }

  attribute {
    name = "agentTaskId"
    type = "S"
  }

  global_secondary_index {
    name            = "AgentTaskIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "agentTaskId"
      key_type       = "HASH"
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

resource "aws_dynamodb_table" "yjs_documents" {
  name                        = "${var.project_name}-yjs-documents-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "documentId"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "documentId"
    type = "S"
  }

  attribute {
    name = "cleanupPartition"
    type = "S"
  }
  attribute {
    name = "cleanupAfter"
    type = "N"
  }
  global_secondary_index {
    name            = "cleanup"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "cleanupPartition"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "cleanupAfter"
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

resource "aws_dynamodb_table" "connections" {
  name           = "${var.project_name}-connections-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "connectionId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "connectionId"
    type = "S"
  }

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "documentId"
    type = "S"
  }

  global_secondary_index {
    name            = "UserIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "userId"
      key_type       = "HASH"
    }
  }

  global_secondary_index {
    name            = "DocumentIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "documentId"
      key_type       = "HASH"
    }
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }

  tags = var.tags
}


resource "aws_dynamodb_table" "agent_outputs" {
  name                        = "${var.project_name}-agent-outputs-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "executionId"
  range_key                   = "agentType"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "executionId"
    type = "S"
  }

  attribute {
    name = "agentType"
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

# Discussions feature: one table, four record kinds —
# assist locks (`assist:{discussionId}`), creation guards
# (`create:{sprintId}:{entityType}:{entityId}`), stateful message guards
# (`msg:{discussionId}:{messageId}`, pending|complete), and the markers of
# messages whose notification records are not written yet
# (`notify:{discussionId}:{messageId}`). All access is via
# conditional writes with in-condition expiry checks — lazy TTL deletion is
# never trusted. A marker has no expiry: it is deleted when its records are
# written.
resource "aws_dynamodb_table" "discussion_locks" {
  name           = "${var.project_name}-discussion-locks-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "lockId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "lockId"
    type = "S"
  }

  attribute {
    name = "pendingNotification"
    type = "S"
  }

  attribute {
    name = "dueAt"
    type = "N"
  }

  # The markers by the time they are due, for the recovery pass. Only a marker
  # has these two attributes, so the index holds nothing else. The names are
  # the ones lambda/discussions/constants.js exports.
  global_secondary_index {
    name            = "pending-notifications"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "pendingNotification"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "dueAt"
      key_type       = "RANGE"
    }
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }

  tags = var.tags
}

# Reusable workflow building blocks — single-table design. Unlike the other
# tables here this holds DOMAIN data, not infra: imported SYSTEM definitions plus
# the shared default user-owned library of reusable blocks and the workflows that
# compose them.
#   PK = BLOCK#<tenant>#<TYPE>#<id>   SK = V#latest | V#<n> (immutable versions)
# GSI1 is the catalog browse index (list blocks of a type for a tenant). Large
# bodies/scripts live in the artifacts S3 bucket under blocks/, referenced by a
# content-addressed pointer — never inline.
resource "aws_dynamodb_table" "blocks" {
  name                        = "${var.project_name}-blocks-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "pk"
  range_key                   = "sk"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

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

  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "environment_registry" {
  name                        = "${var.project_name}-environment-registry-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "pk"
  range_key                   = "sk"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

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

  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = var.tags
}

# Per-user composite read cursors: {lastReadAt,
# lastReadMessageId, sprintId}. High-churn per-user KV — wrong shape for the
# graph.
resource "aws_dynamodb_table" "discussion_read_state" {
  name                        = "${var.project_name}-discussion-read-state-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "userId"
  range_key                   = "discussionId"
  read_capacity               = local.read_capacity
  write_capacity              = local.write_capacity
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "discussionId"
    type = "S"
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

# Sessions exist on every supported release, including v1. Read their table name
# before creating it so a new instance is recognizable even on a split plan/apply.
data "aws_dynamodb_tables" "before_deployment" {}

resource "aws_dynamodb_table_item" "stage_role_enforcement" {
  table_name = aws_dynamodb_table.access.name
  hash_key   = "pk"
  range_key  = "sk"
  item = jsonencode({
    pk      = { S = "SETTINGS#STAGE_ROLES" }
    sk      = { S = "CURRENT" }
    enabled = { BOOL = !contains(coalesce(data.aws_dynamodb_tables.before_deployment.names, []), local.sessions_table_name) }
  })

  # After initialization the platform admin owns the value.
  lifecycle { ignore_changes = [item] }
}

# Current access and append-only permission history. Neither uses TTL.
resource "aws_dynamodb_table" "access" {
  name                        = "${var.project_name}-access-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = var.deletion_protection
  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  attribute {
    name = "userId"
    type = "S"
  }
  global_secondary_index {
    name            = "by-user"
    projection_type = "ALL"
    key_schema {
      attribute_name = "userId"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "pk"
      key_type       = "RANGE"
    }
  }
  point_in_time_recovery {
    enabled = true
  }
  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }
  tags = var.tags
}
resource "aws_dynamodb_table" "audit" {
  name                        = "${var.project_name}-audit-${var.environment}"
  billing_mode                = local.billing_mode
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = var.deletion_protection
  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  point_in_time_recovery {
    enabled = true
  }
  server_side_encryption {
    enabled     = var.kms_key_arn != ""
    kms_key_arn = var.kms_key_arn != "" ? var.kms_key_arn : null
  }
  tags = var.tags
}
