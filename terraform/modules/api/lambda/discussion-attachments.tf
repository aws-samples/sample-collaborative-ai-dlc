resource "aws_iam_role_policy" "discussion_attachments" {
  name = "discussion-attachments"
  role = aws_iam_role.discussions.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:ConditionCheckItem"]
        Resource = var.v2_executions_table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${var.v2_executions_table_arn}/index/GSI3"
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

resource "aws_cloudwatch_event_rule" "discussion_attachment_cleanup" {
  name                = "${var.project_name}-discussion-files-${var.environment}"
  schedule_expression = "rate(15 minutes)"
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

resource "aws_cloudwatch_event_target" "discussion_attachment_cleanup" {
  rule  = aws_cloudwatch_event_rule.discussion_attachment_cleanup.name
  arn   = module.discussions_lambda.lambda_function_arn
  input = jsonencode({ source = "discussion-attachment-cleanup" })
}

resource "aws_lambda_permission" "discussion_attachment_cleanup" {
  statement_id  = "AllowDiscussionAttachmentCleanup"
  action        = "lambda:InvokeFunction"
  function_name = module.discussions_lambda.lambda_function_name
  principal     = "events.${local.dns_suffix}"
  source_arn    = aws_cloudwatch_event_rule.discussion_attachment_cleanup.arn
}
