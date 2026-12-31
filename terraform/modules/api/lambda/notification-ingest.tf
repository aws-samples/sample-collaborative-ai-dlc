# -----------------------------------------------------------------------------
# Notification ingestion: the rule of the event bus that hands the notification
# requests of the producers to the one writer of the notification store
# (lambda/notification-ingest). Every producer publishes its requests to the
# bus; the writer leaves out the recipients who are no longer members of the
# space and those who switched the type off, and writes the records.
#
# A request that is not written is tried again: by the bus while it cannot
# hand the event to the function, and by Lambda while the function fails. A
# request that is given up is moved to the dead-letter queue, where it stays
# for 14 days and raises the alarm below.
#
# The role of the writer holds what it needs and nothing else: it creates a
# record and reads it back, it replaces the display content of a record, it
# reads the notification settings and whether the recipients are members of
# the space, and it sends a request it gave up to the dead-letter queue. It needs no private resource, so it is placed in the VPC
# only when lambda_vpc_scope is "all", like every other Lambda.
# -----------------------------------------------------------------------------
locals {
  notification_ingest_timeout_seconds = 30

  # The event of a notification request, as
  # lambda/shared/notification-publisher.js publishes it
  # (NOTIFICATION_REQUEST_SOURCE, NOTIFICATION_REQUEST_DETAIL_TYPE);
  # scripts/test/terraform-hardening.test.mjs compares both sides. The source is
  # not the one of the outbound notification events, so a rule of an
  # integration on that source gets no request.
  notification_request_source      = "collaborative-ai-dlc.internal"
  notification_request_detail_type = "notification.requested"

  # How long a request is tried: while the bus cannot hand it to the function,
  # and then while the function fails or is throttled. With the timeout of the
  # function, a request is written or given up within 16 minutes. The writer
  # stores a request with its excerpt for that long
  # (NOTIFICATION_MESSAGE_FRESH_SECONDS of lambda/shared/notification-ingest.js),
  # which must stay the longer time, and lambda/discussions repeats the
  # requests of a redaction after 20 minutes
  # (NOTIFICATION_REDACTION_REPEAT_SECONDS), which must stay longer still.
  notification_ingest_delivery_seconds = 300
  notification_ingest_retry_seconds    = 600
}

resource "aws_sqs_queue" "notification_ingest_dlq" {
  name                      = "${var.project_name}-notification-ingest-dlq-${var.environment}"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

# The bus sends the events it could not hand to the function. The function
# sends the ones it gave up with its own role (below).
resource "aws_sqs_queue_policy" "notification_ingest_dlq" {
  queue_url = aws_sqs_queue.notification_ingest_dlq.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.notification_ingest_dlq.arn
      Condition = {
        ArnEquals = {
          "aws:SourceArn" = aws_cloudwatch_event_rule.notification_ingest.arn
        }
      }
    }]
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
  name = "notification-requests-to-store"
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
        # Which recipients of a request are still members of its space: a
        # person who was removed gets no record from a request that is handled
        # afterwards. The writer never changes a membership.
        Effect   = "Allow"
        Action   = ["dynamodb:BatchGetItem"]
        Resource = var.access_table_arn
      },
      {
        # Lambda sends a request the function gave up to the dead-letter queue
        # with the role of the function.
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.notification_ingest_dlq.arn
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
    ACCESS_TABLE                = var.access_table_name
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
  description   = "Writer of the notification store: takes notification requests from the event bus and writes the records"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  timeout       = local.notification_ingest_timeout_seconds
  memory_size   = 512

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

resource "aws_cloudwatch_event_rule" "notification_ingest" {
  name           = "${var.project_name}-notification-ingest-${var.environment}"
  description    = "Hand the notification requests of the producers to the writer of the notification store"
  event_bus_name = aws_cloudwatch_event_bus.notifications.name
  event_pattern = jsonencode({
    source        = [local.notification_request_source]
    "detail-type" = [local.notification_request_detail_type]
  })
}

resource "aws_cloudwatch_event_target" "notification_ingest" {
  rule           = aws_cloudwatch_event_rule.notification_ingest.name
  event_bus_name = aws_cloudwatch_event_bus.notifications.name
  target_id      = "notification-ingest"
  arn            = module.notification_ingest_lambda.lambda_function_arn

  # The time is the limit: the number of attempts is the most the service
  # allows.
  retry_policy {
    maximum_event_age_in_seconds = local.notification_ingest_delivery_seconds
    maximum_retry_attempts       = 185
  }

  dead_letter_config {
    arn = aws_sqs_queue.notification_ingest_dlq.arn
  }
}

resource "aws_lambda_permission" "notification_ingest" {
  statement_id  = "AllowExecutionFromNotificationRequests"
  action        = "lambda:InvokeFunction"
  function_name = module.notification_ingest_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.notification_ingest.arn
}

# The bus invokes the function asynchronously, one request per invocation. A
# request the function fails on is run two more times, and a request that is
# older than the retry time is not run again; both end in the dead-letter
# queue.
resource "aws_lambda_function_event_invoke_config" "notification_ingest" {
  function_name                = module.notification_ingest_lambda.lambda_function_name
  maximum_event_age_in_seconds = local.notification_ingest_retry_seconds
  maximum_retry_attempts       = 2

  destination_config {
    on_failure {
      destination = aws_sqs_queue.notification_ingest_dlq.arn
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "notification_ingest_dead_letters" {
  alarm_name          = "${var.project_name}-notification-ingest-dead-letters-${var.environment}"
  alarm_description   = "A notification request could not be written to the notification store and was moved to the dead-letter queue: its recipients have no notification. Check the notification-ingest Lambda logs for NotificationIngestFailed. Each message of the queue holds the event of a request: as its body when the bus could not hand it over, and as requestPayload of its body when the function gave it up. Invoke the function with that event, unchanged, to write the records. A request that is older than 16 minutes is written without its excerpt, because the message it quotes may have been redacted since."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.notification_ingest_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}
