# -----------------------------------------------------------------------------
# Notification delivery (lambda/notification-delivery): delivers a new
# notification on the channels of its recipient. The function runs on the
# stream of the notification store, so it sees every record the writer has
# written (notification-ingest.tf), whatever produced it. Before it sends a
# notification it reads the record as it is stored at that time, so a
# notification that was deleted or replaced in the meantime is not sent, and
# text that was taken out of it is not in what is sent.
#
# Two channels are delivered today. In-app: the notification is sent to the
# personal channel of the recipient on the WebSocket API, where the open
# applications of that person show it. Browser push: the notification is sent
# as a Web Push message to every device the recipient registered, through the
# push service of the browser vendor. Both are best effort. A record that
# keeps failing is tried again a few times and then given up, so that it
# cannot hold back the notifications after it: the notification is in the
# inbox either way.
#
# The role of the function holds what it needs and nothing else: it reads the
# stream, a notification record, the notification settings, the devices of a
# recipient, the private key of browser push and the connections of a channel,
# it removes a device that is gone, it records on a notification the channels
# it was sent on, and it sends to connections. It cannot list a notification
# record or change anything else of one, and it cannot write the private key.
#
# It needs no private resource, so it is placed in the VPC only when
# lambda_vpc_scope is "all", like every other Lambda. Browser push needs a way
# out to the push services over HTTPS (fcm.googleapis.com,
# updates.push.services.mozilla.com, *.push.apple.com, *.notify.windows.com):
# outside the VPC the function has one, and inside it the private subnets must
# route to the internet, as the subnets the platform creates do.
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
  count = local.all_lambdas_in_vpc ? 1 : 0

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
        # about to send it. The indexes stay closed.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = var.notification_store_table_arn
      },
      {
        # The channels a notification was sent on, so that a record the
        # stream hands over again is not sent twice on one of them, on the
        # notifications of a person only. The write names the key, the
        # outcomes and what its condition reads (the expiry and the
        # occurrence), so these are the only attributes it may touch: the
        # text, the link and the read state stay out of reach. IAM does not
        # check the condition itself.
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = var.notification_store_table_arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["user#*"] }
          "ForAllValues:StringEquals" = {
            "dynamodb:Attributes" = ["recipientKey", "notificationId", "delivery", "expiresAt", "occurrenceId"]
          }
        }
      },
      {
        # The channels a person chose for a type, and the state of each
        # channel. The function never changes a setting.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = var.notification_settings_table_arn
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
  # A push service is given 5 seconds to answer. One that asks to be tried
  # later is asked once more after 2 seconds, so a notification takes 12
  # seconds at most (lambda/notification-delivery/web-push.js). A batch is
  # delivered ten notifications at a time: a batch of 100 ends within 120
  # seconds, whatever the push services do, plus one read and one write per
  # channel of the notification store for each notification.
  timeout = 150

  create_package         = false
  local_existing_package = module.notification_delivery_package.filename

  create_role = false
  lambda_role = aws_iam_role.notification_delivery.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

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
  batch_size        = 100
  # The function answers with the records that failed: the stream is read
  # again from the first of them.
  function_response_types = ["ReportBatchItemFailures"]

  # A record of a stream that keeps failing holds back every record after it.
  # A message in the open application is of use for a short time only, so a
  # record is tried a few times, for a few minutes, and then left out.
  maximum_retry_attempts         = 3
  maximum_record_age_in_seconds  = 300
  bisect_batch_on_function_error = true

  depends_on = [aws_iam_role_policy.notification_delivery]
}
