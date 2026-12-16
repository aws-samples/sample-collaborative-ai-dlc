# -----------------------------------------------------------------------------
# Alarms of the delivery of notifications. A notification that is not
# delivered is still in the inbox of its recipient: these alarms say that
# toasts, push notifications or Slack messages are missing, late or may
# arrive twice. Like every alarm of the platform they have no action; a
# deployment subscribes to them as it needs.
# -----------------------------------------------------------------------------
locals {
  # The metrics of the log lines of the notification services.
  notification_metrics_namespace = "${var.project_name}/Notifications/${var.environment}"

  # Log lines that mean a notification may be lost or sent twice. Each one is
  # a metric, and one occurrence raises its alarm, unless the entry sets
  # periods: then the line must be logged in `breaching` of the last
  # `evaluated` periods of 5 minutes.
  notification_log_alarms = {
    delivery-failed = {
      log_group = module.notification_delivery_lambda.lambda_cloudwatch_log_group_name
      event     = "NotificationDeliveryFailed"
      metric    = "DeliveryFailed"
      # A failed record is tried again and is often delivered then, so one
      # failure does not raise the alarm: failures that go on do.
      periods     = { evaluated = 3, breaching = 2 }
      description = "Notifications keep failing to be delivered: NotificationDeliveryFailed was logged in 2 of the last 3 periods of 5 minutes. A single failure is passing, because the record is tried again; a notification that is actually left out (after 3 attempts or 5 minutes) raises delivery-dead-letters, and a batch that fails as a whole raises delivery-errors. Check the notification-delivery Lambda logs for NotificationDeliveryFailed: the error names what could not be read."
    }
    delivery-not-recorded = {
      log_group   = module.notification_delivery_lambda.lambda_cloudwatch_log_group_name
      event       = "NotificationDeliveryNotRecorded"
      metric      = "DeliveryNotRecorded"
      description = "A notification was sent in the application or as browser push, but the store did not record it: if its record comes back, it is sent again on that channel. Check the notification-delivery Lambda logs for NotificationDeliveryNotRecorded and the errors of the notification store table."
    }
    slack-failed = {
      log_group   = module.notification_delivery_lambda.lambda_cloudwatch_log_group_name
      event       = "NotificationSlackFailed"
      metric      = "SlackFailed"
      description = "Slack did not confirm the message of a notification (an error, a timeout or a refusal). Its Slack entry stays failed and is not tried again, so that a message cannot be posted twice: the person or the Slack channel of the space got no Slack message, and the notification is in the inbox. Check the notification-delivery Lambda logs for NotificationSlackFailed, whose code names the reason, and the Slack connection in the administration."
    }
    slack-connection-failed = {
      log_group   = module.notification_delivery_lambda.lambda_cloudwatch_log_group_name
      event       = "NotificationSlackConnectionFailed"
      metric      = "SlackConnectionFailed"
      description = "The Slack connection could not be used for the message of a notification (its token could not be read or refreshed), so the message was not posted and is not tried again: the person or the Slack channel of the space got no Slack message, and the notification is in the inbox. Check the notification-delivery Lambda logs for NotificationSlackConnectionFailed, whose code names the reason, and the Slack connection in the administration."
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "notification_log" {
  for_each = local.notification_log_alarms

  name           = each.value.event
  log_group_name = each.value.log_group
  pattern        = "{ $.event = \"${each.value.event}\" }"
  metric_transformation {
    name      = each.value.metric
    namespace = local.notification_metrics_namespace
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "notification_log" {
  for_each = local.notification_log_alarms

  alarm_name          = "${var.project_name}-notification-${each.key}-${var.environment}"
  alarm_description   = each.value.description
  namespace           = local.notification_metrics_namespace
  metric_name         = each.value.metric
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = try(each.value.periods.evaluated, 1)
  datapoints_to_alarm = try(each.value.periods.breaching, 1)
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "notification_delivery_dead_letters" {
  alarm_name          = "${var.project_name}-notification-delivery-dead-letters-${var.environment}"
  alarm_description   = "The notification delivery function gave up records of the stream of the notification store: their recipients got no toast and no push notification, and the notifications are in their inbox. Check the notification-delivery Lambda logs for NotificationDeliveryFailed. A message of the queue names the shard and the range of sequence numbers; the stream keeps the records for 24 hours, so the message cannot be replayed later. The alarm counts the messages sent to the queue, so each batch given up raises it again and it clears by itself; the queue keeps a message for 4 days."
  namespace           = "AWS/SQS"
  metric_name         = "NumberOfMessagesSent"
  dimensions          = { QueueName = aws_sqs_queue.notification_delivery_dlq.name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "notification_delivery_iterator_age" {
  alarm_name          = "${var.project_name}-notification-delivery-iterator-age-${var.environment}"
  alarm_description   = "The notification delivery function is behind the stream of the notification store by more than half of the time after which a record is left out: toasts and push notifications arrive late, and may soon be dropped. Check the duration, throttles and errors of the notification-delivery Lambda."
  namespace           = "AWS/Lambda"
  metric_name         = "IteratorAge"
  dimensions          = { FunctionName = module.notification_delivery_lambda.lambda_function_name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = local.notification_delivery_record_age_seconds * 1000 / 2
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "notification_delivery_errors" {
  alarm_name          = "${var.project_name}-notification-delivery-errors-${var.environment}"
  alarm_description   = "A whole batch of the notification delivery function failed (an error or a timeout): its records are tried again and may be given up. Check the notification-delivery Lambda logs."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.notification_delivery_lambda.lambda_function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
}
