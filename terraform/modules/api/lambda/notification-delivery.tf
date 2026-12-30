# -----------------------------------------------------------------------------
# Notification delivery (lambda/notification-delivery): delivers a new
# notification on the channels of its recipient. The function runs on the
# stream of the notification store, so it sees every record the writer has
# written (notification-ingest.tf), whatever produced it. Before it sends a
# notification it reads the record as it is stored at that time, so a
# notification that was deleted or replaced in the meantime is not sent, and
# text that was taken out of it is not in what is sent.
#
# Four channels are delivered today. Slack posts to verified accounts or
# configured space channels, and Microsoft Teams to linked accounts or
# configured space channels. In-app: the notification is sent to the personal channel of the
# recipient on the WebSocket API, where the open applications of that person
# show it. Browser push: the notification is sent
# as a Web Push message to every device the recipient registered, through the
# push service of the browser vendor. All four are best effort. A record that
# keeps failing is tried again a few times and then given up, so that it
# cannot hold back the notifications after it: the notification is in the
# personal inbox either way.
#
# The role of the function holds what it needs and nothing else: it reads the
# stream, a notification record, the notification settings, the devices of a
# recipient, the private key of browser push and the connections of a channel,
# it removes a device that is gone, reserves Slack and Teams attempts,
# refreshes the Slack token, reads the Teams bot secret, and sends a batch it
# gave up to its dead-letter queue. It cannot list notifications, write the
# browser-push private key or change the Teams credentials.
#
# It needs no private resource, so it is placed in the VPC only when
# lambda_vpc_scope is "public-egress" or "all". It needs a way out over
# HTTPS: browser push to the push services (fcm.googleapis.com,
# updates.push.services.mozilla.com, *.push.apple.com, *.notify.windows.com),
# Slack to slack.com, and Teams to login.microsoftonline.com and
# smba.trafficmanager.net. Outside the VPC the function has one, and inside
# it the private subnets must route to the internet, as the subnets the
# platform creates do.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "notification_delivery" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-notification-delivery-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "notification_delivery_basic" {
  role       = aws_iam_role.notification_delivery.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "notification_delivery_vpc" {
  count = local.enable_public_egress ? 1 : 0

  role       = aws_iam_role.notification_delivery.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "notification_delivery" {
  name = "notification-stream-to-channels"
  role = aws_iam_role.notification_delivery.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # What the event source mapping needs to read the stream of the
        # notification store.
        Effect = "Allow"
        Action = [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
          "dynamodb:ListStreams",
        ]
        Resource = "${var.notification_store_table_arn}/stream/*"
      },
      {
        # The record of a notification as it is stored when the function is
        # about to send it. The indexes stay closed, and the function never
        # deletes or lists a record. Updates reserve and finish Slack and Teams
        # attempts and record the in-app and browser push channels a
        # notification was sent on.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = var.notification_store_table_arn
      },
      {
        # The channels a person chose for a type, and the state of each
        # channel. Slack and Teams connection updates are scoped to the
        # platform item below.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = var.notification_settings_table_arn
      },
      {
        # Refresh the installed Slack token, or mark the Slack or Teams
        # connection as failing, without changing user or space settings.
        Effect    = "Allow"
        Action    = ["dynamodb:UpdateItem"]
        Resource  = var.notification_settings_table_arn
        Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["platform"] } }
      },
      {
        # Which Slack message was posted for what: to answer below it, and to
        # change it once its gate ended.
        Effect    = "Allow"
        Action    = ["dynamodb:PutItem", "dynamodb:Query"]
        Resource  = var.notification_settings_table_arn
        Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["slack-message#*"] } }
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.slack_app.arn, aws_secretsmanager_secret.slack_tokens.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:PutSecretValue"]
        Resource = aws_secretsmanager_secret.slack_tokens.arn
      },
      {
        # The client secret of the Teams bot, to ask Entra ID for a token.
        # Only Platform Admin stores a new one.
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.teams_app.arn
      },
      {
        # Recheck access immediately before sending a personal Slack or Teams
        # message.
        Effect    = "Allow"
        Action    = ["dynamodb:GetItem"]
        Resource  = var.access_table_arn
        Condition = { "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["SPACE#*"] } }
      },
      {
        # Browser push: the devices of the recipient, which are items in the
        # partition of that person, and the removal of one that is gone. The
        # item of the platform is out of reach of both.
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:DeleteItem"]
        Resource = var.notification_settings_table_arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["user#*"] }
        }
      },
      {
        # Browser push: the private key a message is signed with. The function
        # reads it and cannot write it.
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = local.notification_vapid_private_key_arn
      },
      {
        # In-app channel: the connections of the personal channel of a person.
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${var.connections_table_arn}/index/DocumentIdIndex"
      },
      {
        # In-app channel: send the notification to those connections.
        Effect   = "Allow"
        Action   = ["execute-api:ManageConnections"]
        Resource = "${var.websocket_execution_arn}/*"
      },
      {
        # Lambda sends the description of a batch the function gave up to the
        # dead-letter queue with the role of the function.
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.notification_delivery_dlq.arn
      },
    ]
  })
}

locals {
  notification_delivery_environment = {
    POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

    AWS_SDK_UA_APP_ID           = var.aws_sdk_ua_app_id
    POWERTOOLS_SERVICE_NAME     = local.powertools_service_name
    POWERTOOLS_LOG_LEVEL        = var.powertools_log_level
    POWERTOOLS_LOGGER_LOG_EVENT = tostring(var.powertools_log_event)
    NOTIFICATION_STORE_TABLE    = var.notification_store_table_name
    NOTIFICATION_SETTINGS_TABLE = var.notification_settings_table_name
    ACCESS_TABLE                = var.access_table_name
    PLATFORM_URL                = var.application_url
    SLACK_APP_SECRET_ARN        = aws_secretsmanager_secret.slack_app.arn
    SLACK_TOKEN_SECRET_ARN      = aws_secretsmanager_secret.slack_tokens.arn
    TEAMS_APP_SECRET_ARN        = aws_secretsmanager_secret.teams_app.arn
    CONNECTIONS_TABLE           = var.connections_table_name
    WEBSOCKET_ENDPOINT          = var.websocket_api_endpoint_https

    NOTIFICATION_VAPID_PRIVATE_KEY_PARAMETER = local.notification_vapid_private_key_name
  }
}

module "notification_delivery_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/notification-delivery"
}

module "notification_delivery_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-notification-delivery-${var.environment}"
  description   = "Delivery of notifications: sends each new record of the notification store on the channels of its recipient"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  # Ten notifications are delivered concurrently, but Slack posts to the same
  # conversation are serialized. Ten posts with an eight-second request,
  # one retry and cooldowns can take 190 seconds. Teams sends to the same
  # destination are serialized the same way, with 0.55 seconds after each,
  # and each request to Microsoft is bounded at five seconds
  # (TEAMS_REQUEST_TIMEOUT_MS). A personal Teams message, the longest, opens
  # the chat (5 s), posts and hits a rate limit (5 s), waits (at most 2 s),
  # then opens the chat (5 s) and posts (5 s) again: with the token (5 s),
  # ten of them to one person take about 230 seconds; ten channel posts take
  # about 130 seconds. Slack and Teams run side by side. The records of the
  # next batch wait behind it and are then about 230 seconds old, still below
  # the 300 seconds after which a record of the stream is left out (below);
  # two such batches in a row would lose the records of the third. When
  # Microsoft does not answer at all, a timeout is not retried and ten
  # messages take about 60 seconds. Leave time for settings reads, token
  # refresh and publication as well.
  timeout     = 300
  memory_size = 512

  create_package         = false
  local_existing_package = module.notification_delivery_package.filename

  create_role = false
  lambda_role = aws_iam_role.notification_delivery.arn

  vpc_subnet_ids         = local.enable_public_egress ? var.private_subnet_ids : null
  vpc_security_group_ids = local.enable_public_egress ? [aws_security_group.lambda.id] : null

  environment_variables = local.notification_delivery_environment

  depends_on = [
    aws_iam_role_policy.notification_delivery,
    aws_iam_role_policy_attachment.notification_delivery_basic,
    aws_iam_role_policy_attachment.notification_delivery_vpc,
    module.dynamodb_kms_runtime_access,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}

resource "aws_lambda_event_source_mapping" "notification_delivery" {
  event_source_arn = var.notification_store_stream_arn
  function_name    = module.notification_delivery_lambda.lambda_function_arn
  # Only what is written from now on is delivered: a notification that was
  # written before the function existed is in the inbox.
  starting_position = "LATEST"
  batch_size        = 10
  # The function answers with the records that failed: the stream is read
  # again from the first of them.
  function_response_types = ["ReportBatchItemFailures"]

  # A record of a stream that keeps failing holds back every record after it.
  # A message in the open application is of use for a short time only, so a
  # record is tried a few times, for a few minutes, and then left out.
  maximum_retry_attempts         = 3
  maximum_record_age_in_seconds  = local.notification_delivery_record_age_seconds
  bisect_batch_on_function_error = true

  # What was given up is described in the dead-letter queue, and an alarm
  # reports it (notification-alarms.tf).
  destination_config {
    on_failure {
      destination_arn = aws_sqs_queue.notification_delivery_dlq.arn
    }
  }

  # Only a new notification invokes the function: a record that was created
  # (INSERT), or replaced by a newer occurrence of its source event (a MODIFY
  # whose new image is unread, has no delivery entry and no replaced display).
  # The function's own delivery entries, a read and a redaction are each a
  # MODIFY too; the function would leave them out (newNotificationOf in
  # lambda/notification-delivery/index.js), so Lambda drops them before they
  # take a turn in the stream. A channel the filter does not name only costs
  # an invocation. lambda/notification-delivery/test/stream-filter.test.js
  # checks the filter against the records the store writes.
  filter_criteria {
    dynamic "filter" {
      for_each = jsondecode(file("${path.module}/notification-delivery-stream-filters.json"))
      content {
        pattern = jsonencode(filter.value)
      }
    }
  }

  depends_on = [aws_iam_role_policy.notification_delivery]
}

locals {
  # A record of the stream is left out once it is this old.
  notification_delivery_record_age_seconds = 300
}

# A batch the function gave up (retries or record age) is described here: the
# shard and the range of sequence numbers, never the records. The stream keeps
# the records for 24 hours. Like the other dead-letter queues it is encrypted
# with the key of SQS: a message holds no notification.
#
# A message cannot be replayed once the stream dropped its records. So the
# queue keeps it for 4 days, enough to be read after a weekend, instead of
# the 14 days of the other dead-letter queues. Its alarm counts the messages
# sent to the queue, so it clears by itself.
resource "aws_sqs_queue" "notification_delivery_dlq" {
  name                      = "${var.project_name}-notification-delivery-dlq-${var.environment}"
  message_retention_seconds = 345600
  sqs_managed_sse_enabled   = true
}

# The notice that a gate ended, from the intents function
# (lambda/shared/gate-settled-notice.js, GATE_SETTLED_DETAIL_TYPE): the Slack
# messages about the gate are changed to say so. Best effort: a notice that is
# given up leaves a message that still asks, and its link shows how it ended.
locals {
  gate_settled_detail_type = "notification.gate-settled"
}

resource "aws_cloudwatch_event_rule" "gate_settled" {
  name           = "${var.project_name}-gate-settled-${var.environment}"
  description    = "Hand the notice of a gate that ended to notification delivery, which changes the Slack messages about it"
  event_bus_name = aws_cloudwatch_event_bus.notifications.name
  event_pattern = jsonencode({
    source        = [local.notification_request_source]
    "detail-type" = [local.gate_settled_detail_type]
  })
}

resource "aws_cloudwatch_event_target" "gate_settled" {
  rule           = aws_cloudwatch_event_rule.gate_settled.name
  event_bus_name = aws_cloudwatch_event_bus.notifications.name
  target_id      = "notification-delivery-gate-settled"
  arn            = module.notification_delivery_lambda.lambda_function_arn

  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 10
  }
}

resource "aws_lambda_permission" "gate_settled" {
  statement_id  = "AllowExecutionFromGateSettledNotices"
  action        = "lambda:InvokeFunction"
  function_name = module.notification_delivery_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.gate_settled.arn
}
