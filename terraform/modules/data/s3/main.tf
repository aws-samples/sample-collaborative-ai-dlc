data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

resource "random_id" "bucket_suffix" {
  byte_length = 4
}

# Artifacts bucket for Yjs docs and artifact content
resource "aws_s3_bucket" "artifacts" {
  bucket        = "${var.project_name}-artifacts-${var.environment}-${random_id.bucket_suffix.hex}"
  force_destroy = var.environment != "prod"
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_logging" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  # PutBucketLogging checks that the target bucket accepts log delivery.
  depends_on = [aws_s3_bucket_policy.access_logs, aws_s3_bucket_acl.access_logs]

  target_bucket = aws_s3_bucket.access_logs.id
  target_prefix = "s3/artifacts/"
}

resource "aws_s3_bucket_notification" "artifacts" {
  bucket      = aws_s3_bucket.artifacts.id
  eventbridge = true
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  rule {
    id     = "glacier_transition"
    status = "Enabled"

    filter {}

    noncurrent_version_transition {
      noncurrent_days = 90
      storage_class   = "GLACIER_IR"
    }
  }

  # Browser attachment uploads land under this staging prefix before the
  # intents Lambda validates and promotes them. Expire abandoned current
  # objects as well as their noncurrent versions; committed references live
  # outside this prefix and remain available for the intent lifetime.
  rule {
    id     = "expire_attachment_staging"
    status = "Enabled"

    filter {
      prefix = "intent-attachments/staging/"
    }

    expiration {
      days = 1
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  rule {
    id     = "expire_discussion_attachment_staging"
    status = "Enabled"
    filter {
      prefix = "discussion-attachments/staging/"
    }
    expiration {
      days = 1
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  # Copies that finish after cancellation or intent deletion expire unless a
  # durable message claim retains the exact committed version.
  rule {
    id     = "expire_unreferenced_discussion_files"
    status = "Enabled"
    filter {
      and {
        prefix = "discussion-attachments/committed/"
        tags   = { retention = "temporary" }
      }
    }
    expiration {
      days = 1
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }

  rule {
    id     = "expire_workflow_exports"
    status = "Enabled"

    filter {
      prefix = "workflow-exports/"
    }

    expiration {
      days = 1
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }
}

# Code snapshots bucket for agent code outputs
resource "aws_s3_bucket" "code_snapshots" {
  bucket        = "${var.project_name}-code-snapshots-${var.environment}-${random_id.bucket_suffix.hex}"
  force_destroy = var.environment != "prod"
}

resource "aws_s3_bucket_versioning" "code_snapshots" {
  bucket = aws_s3_bucket.code_snapshots.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "code_snapshots" {
  bucket = aws_s3_bucket.code_snapshots.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_logging" "code_snapshots" {
  bucket = aws_s3_bucket.code_snapshots.id
  # PutBucketLogging checks that the target bucket accepts log delivery.
  depends_on = [aws_s3_bucket_policy.access_logs, aws_s3_bucket_acl.access_logs]

  target_bucket = aws_s3_bucket.access_logs.id
  target_prefix = "s3/code-snapshots/"
}

resource "aws_s3_bucket_lifecycle_configuration" "code_snapshots" {
  bucket = aws_s3_bucket.code_snapshots.id

  rule {
    id     = "glacier_transition"
    status = "Enabled"

    filter {}

    noncurrent_version_transition {
      noncurrent_days = 90
      storage_class   = "GLACIER"
    }
  }
}

# Shared access logging bucket: CloudFront standard logs under cloudfront/
# (delivered through the log-delivery-write ACL) and S3 server access logs of
# the project's buckets under s3/<bucket>/ (delivered through the bucket
# policy below).
resource "aws_s3_bucket" "access_logs" {
  bucket        = "${var.project_name}-access-logs-${var.environment}-${random_id.bucket_suffix.hex}"
  force_destroy = var.environment != "prod"
}

resource "aws_s3_bucket_public_access_block" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id

  rule {
    id     = "expire_old_logs"
    status = "Enabled"

    filter {}

    expiration {
      days = var.environment == "prod" ? 90 : 30
    }
  }
}

resource "aws_s3_bucket_ownership_controls" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id

  rule {
    object_ownership = "BucketOwnerPreferred"
  }
}

resource "aws_s3_bucket_acl" "access_logs" {
  depends_on = [aws_s3_bucket_ownership_controls.access_logs]
  bucket     = aws_s3_bucket.access_logs.id
  acl        = "log-delivery-write"
}

# -----------------------------------------------------------------------------
# Enforce TLS on every request (CKV_AWS_93 / CKV2_AWS_6 / AWS Foundational SBP).
# Denies any s3:* action when the request is not made over HTTPS.
# -----------------------------------------------------------------------------
data "aws_iam_policy_document" "deny_insecure_transport_artifacts" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.artifacts.arn,
      "${aws_s3_bucket.artifacts.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  policy = data.aws_iam_policy_document.deny_insecure_transport_artifacts.json
}

data "aws_iam_policy_document" "deny_insecure_transport_code_snapshots" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.code_snapshots.arn,
      "${aws_s3_bucket.code_snapshots.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "code_snapshots" {
  bucket = aws_s3_bucket.code_snapshots.id
  policy = data.aws_iam_policy_document.deny_insecure_transport_code_snapshots.json
}

data "aws_iam_policy_document" "access_logs" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.access_logs.arn,
      "${aws_s3_bucket.access_logs.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # S3 server access logs: the logging service may write under s3/ for the
  # four source buckets of this installation (the frontend and build-context
  # buckets live in other modules, so they are matched by their name pattern).
  # The existing log-delivery-write ACL, used by CloudFront, is unchanged.
  statement {
    sid       = "AllowS3ServerAccessLogs"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.access_logs.arn}/s3/*"]
    principals {
      type        = "Service"
      identifiers = ["logging.s3.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values = [
        aws_s3_bucket.artifacts.arn,
        aws_s3_bucket.code_snapshots.arn,
        "arn:${data.aws_partition.current.partition}:s3:::${var.project_name}-${var.environment}-frontend-*",
        "arn:${data.aws_partition.current.partition}:s3:::${var.project_name}-environment-builds-${var.environment}-*",
      ]
    }
  }
}

resource "aws_s3_bucket_policy" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id
  policy = data.aws_iam_policy_document.access_logs.json
}
