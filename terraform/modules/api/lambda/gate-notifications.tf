# -----------------------------------------------------------------------------
# Gate notifications: the people who may answer a gate of an intent are
# notified when a run parks on it.
#
# The orchestrator publishes a gate notice to the event bus of the platform
# (lambda/shared/gate-pending-notice.js). The rule below hands the notice to
# the intents function, which owns the rule of who may act on a gate: it reads
# the gate, works out those people and publishes their notification request to
# the same bus (lambda/intents/gate-notifications.js), where the writer of the
# notification store takes it (notification-ingest.tf).
#
# The orchestrator therefore reads no membership, no business role and no
# notification setting. Its role and the role of the intents function gain one
# permission each: to put events on the bus.
#
# A notice that is not handled is tried again: by the bus while it cannot hand
# the event to the function, and by Lambda while the function fails. A notice
# that is given up ends in the dead-letter queue of the intents function. The
# function reads the gate when it handles a notice, so a notice that is handled
# late notifies nobody about a gate that was answered in between.
# -----------------------------------------------------------------------------
locals {
  # The event of a gate notice, as lambda/shared/gate-pending-notice.js
  # publishes it (GATE_PENDING_DETAIL_TYPE), with the source of the
  # notification requests; scripts/test/terraform-hardening.test.mjs compares
  # both sides. It is not the outbound `gate.pending` event, which has the
  # source of the deployment (var.notification_event_source) and another
  # detail type.
  gate_pending_detail_type = "notification.gate-pending"

  # How long the bus tries to hand a notice to the function.
  gate_notification_delivery_seconds = 3600

  gate_notification_publishers = {
    # The gate notice.
    v2_orchestrator = aws_iam_role.v2_orchestrator.id
    # The notification requests of the people who may act on the gate.
    intents = aws_iam_role.intents.id
  }
}

resource "aws_iam_role_policy" "gate_notifications" {
  for_each = local.gate_notification_publishers
  name     = "gate-notifications"
  role     = each.value
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["events:PutEvents"]
      Resource = aws_cloudwatch_event_bus.notifications.arn
    }]
  })
}

resource "aws_cloudwatch_event_rule" "gate_notifications" {
  name           = "${var.project_name}-gate-notifications-${var.environment}"
  description    = "Hand the notice of a gate that waits for a person to the intents function, which notifies the people who may act on it"
  event_bus_name = aws_cloudwatch_event_bus.notifications.name
  event_pattern = jsonencode({
    source        = [local.notification_request_source]
    "detail-type" = [local.gate_pending_detail_type]
  })
}

resource "aws_cloudwatch_event_target" "gate_notifications" {
  rule           = aws_cloudwatch_event_rule.gate_notifications.name
  event_bus_name = aws_cloudwatch_event_bus.notifications.name
  target_id      = "intents-gate-notifications"
  arn            = module.intents_lambda.lambda_function_arn

  # The time is the limit: the number of attempts is the most the service
  # allows.
  retry_policy {
    maximum_event_age_in_seconds = local.gate_notification_delivery_seconds
    maximum_retry_attempts       = 185
  }

  dead_letter_config {
    arn = aws_sqs_queue.intents_attachment_events_dlq.arn
  }
}

resource "aws_lambda_permission" "gate_notifications" {
  statement_id  = "AllowExecutionFromGateNotices"
  action        = "lambda:InvokeFunction"
  function_name = module.intents_lambda.lambda_function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.gate_notifications.arn
}
