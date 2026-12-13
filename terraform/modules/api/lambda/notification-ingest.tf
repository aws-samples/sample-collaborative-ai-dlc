# -----------------------------------------------------------------------------
# Notification ingestion: the notification queue and the one writer of the
# notification store (lambda/notification-ingest). Every producer publishes
# its notification requests to the queue; the writer takes them from there,
# leaves out the recipients who switched the type off, and writes the records.
#
# A message the writer cannot handle is returned to the queue and handled
# again. After maxReceiveCount attempts it is moved to the dead-letter queue,
# where it stays for 14 days and raises the alarm below.
#
# The role of the writer holds what it needs and nothing else: it creates a
# record and reads it back, it replaces the display content of a record, it
# reads the notification settings, and it takes messages from the queue. It needs no private resource, so it is placed in the
# VPC only when lambda_vpc_scope is "all", like every other Lambda.
# -----------------------------------------------------------------------------
locals {
  notification_ingest_timeout_seconds = 30
}

resource "aws_sqs_queue" "notification_ingest_dlq" {
  name                      = "${var.project_name}-notification-ingest-dlq-${var.environment}"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "notification_ingest" {
  name                    = "${var.project_name}-notification-ingest-${var.environment}"
  sqs_managed_sse_enabled = true
  # A message stays hidden while a writer handles it. Six times the timeout of
  # the function keeps a batch that is still being handled from being handed
  # to a second writer. With maxReceiveCount below, a message that keeps
  # failing leaves this queue within 15 minutes: lambda/discussions repeats the
  # requests of a redaction after 20 minutes
  # (NOTIFICATION_REDACTION_REPEAT_SECONDS), which must stay the longer time.
  visibility_timeout_seconds = 6 * local.notification_ingest_timeout_seconds
  message_retention_seconds  = 345600

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.notification_ingest_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "notification_ingest_dlq" {
  queue_url = aws_sqs_queue.notification_ingest_dlq.id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.notification_ingest.arn]
  })
}

resource "aws_iam_role" "notification_ingest" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-notification-ingest-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "notification_ingest_basic" {
  role       = aws_iam_role.notification_ingest.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "notification_ingest_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.notification_ingest.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "notification_ingest" {
  name = "notification-queue-to-store"
  role = aws_iam_role.notification_ingest.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # A record is one conditional write, and a read of the stored record
        # when the write is refused. A display replacement is one conditional
        # update (the text of a redacted message). No delete, query or scan.
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = var.notification_store_table_arn
      },
      {
        # The retention period of the platform, and who has switched a type
        # off. The writer never changes a setting.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:BatchGetItem"]
        Resource = var.notification_settings_table_arn
      },
      {
        # What the event source mapping needs to take messages from the queue.
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.notification_ingest.arn
      },
    ]
  })
}

locals {
  notification_ingest_environment = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    NOTIFICATION_STORE_TABLE    = var.notification_store_table_name
    NOTIFICATION_SETTINGS_TABLE = var.notification_settings_table_name
  }
}

module "notification_ingest_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/notification-ingest"
}

module "notification_ingest_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-notification-ingest-${var.environment}"
  description   = "Writer of the notification store: takes notification requests from the queue and writes the records"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = local.notification_ingest_timeout_seconds

  create_package         = false
  local_existing_package = module.notification_ingest_package.filename

  create_role = false
  lambda_role = aws_iam_role.notification_ingest.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = local.notification_ingest_environment

  depends_on = [
    aws_iam_role_policy.notification_ingest,
    aws_iam_role_policy_attachment.notification_ingest_basic,
    aws_iam_role_policy_attachment.notification_ingest_vpc,
    module.dynamodb_kms_runtime_access,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

resource "aws_lambda_event_source_mapping" "notification_ingest" {
  event_source_arn = aws_sqs_queue.notification_ingest.arn
  function_name    = module.notification_ingest_lambda.lambda_function_arn
  batch_size       = 10
  # The function answers with the messages that failed: only those return to
  # the queue.
  function_response_types = ["ReportBatchItemFailures"]

  # A backlog must not take the concurrency of the account from the functions
  # that answer requests.
  scaling_config {
    maximum_concurrency = 10
  }

  depends_on = [aws_iam_role_policy.notification_ingest]
}

resource "aws_cloudwatch_metric_alarm" "notification_ingest_dead_letters" {
  alarm_name          = "${var.project_name}-notification-ingest-dead-letters-${var.environment}"
  alarm_description   = "A notification message could not be written to the notification store and was moved to the dead-letter queue: its recipients have no notification. Check the notification-ingest Lambda logs for NotificationIngestFailed, then redrive the dead-letter queue."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.notification_ingest_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}
