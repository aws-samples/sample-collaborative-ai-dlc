# -----------------------------------------------------------------------------
# Alarms of notifications that may be lost. A notification that is not
# delivered is still in the inbox of its recipient: the delivery alarms say
# that toasts, push notifications or Slack messages are missing, late or may
# arrive twice. A gate notice or a discussion request that is not published
# gives no notification at all, and a redaction that is not published leaves
# an excerpt of the redacted text in the notifications. Like every alarm of
# the platform they notify alarm_actions when they fire and when they recover.
# -----------------------------------------------------------------------------
locals {
  # The metrics of the log lines of the notification services.
  notification_metrics_namespace = "${var.project_name}/Notifications/${var.environment}"

  # Log lines that mean a notification may be lost or sent twice. Each one is
  # a metric, and one occurrence raises its alarm, unless the entry sets
  # periods: then the line must be logged in `breaching` of the last
  # `evaluated` periods of 5 minutes. An entry with `when` counts only the
  # lines where that field has that value; a line without the field is not
  # counted.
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
    gate-notice-not-published = {
      log_group   = module.v2_orchestrator_lambda.lambda_cloudwatch_log_group_name
      event       = "GatePendingNoticeNotPublished"
      metric      = "GateNoticeNotPublished"
      description = "The orchestrator could not publish the notice of a gate that waits for a person to the event bus, and does not publish it later: nobody is notified about that gate. Check the v2-orchestrator Lambda logs for GatePendingNoticeNotPublished, which names the gate."
    }
    gate-notifications-failed = {
      log_group   = module.intents_lambda.lambda_cloudwatch_log_group_name
      event       = "GateNotificationsFailed"
      metric      = "GateNotificationsFailed"
      when        = { field = "rejected", is = true }
      description = "The intents function could not request the notifications of a gate and gave the request up (GateNotificationsFailed with rejected: true): the request is not valid, so nobody is notified about that gate. A failure with rejected: false is tried again and does not raise this alarm; a notice whose attempts all fail lands in the dead-letter queue of the intents function. Check the intents Lambda logs for GateNotificationsFailed."
    }
    gate-notice-rejected = {
      log_group   = module.intents_lambda.lambda_cloudwatch_log_group_name
      event       = "GateNotificationNoticeRejected"
      metric      = "GateNoticeRejected"
      description = "The intents function received a gate notice of a version it does not read, and gave it up: nobody is notified about that gate. The orchestrator and the intents function run different versions; check the last deployment."
    }
    discussion-publish-failed = {
      log_group   = module.discussions_lambda.lambda_cloudwatch_log_group_name
      event       = "DiscussionNotificationPublishFailed"
      metric      = "DiscussionPublishFailed"
      when        = { field = "dropped", is = true }
      description = "The discussions service could not publish the notification requests of a message and gave them up (DiscussionNotificationPublishFailed with dropped: true): its recipients have no notification. The requests of a redaction (dropped: false) raise discussion-redaction-publish-failed instead, and a failed step of the recovery pass (a line without dropped) raises neither. Check the discussions Lambda logs for DiscussionNotificationPublishFailed."
    }
    discussion-redaction-publish-failed = {
      log_group = module.discussions_lambda.lambda_cloudwatch_log_group_name
      event     = "DiscussionNotificationPublishFailed"
      metric    = "DiscussionRedactionPublishFailed"
      when      = { field = "dropped", is = false }
      # The requests of a redaction are published again by the recovery pass,
      # with no limit, so one failure does not raise the alarm: failures that
      # go on do. The pass tries them again at most 15 minutes apart, plus
      # the minute between two passes, so the 45 minutes looked at always
      # hold two failures while they go on, and the alarm stays raised.
      periods     = { evaluated = 9, breaching = 2 }
      description = "The discussions service keeps failing to publish the requests that take the text of a redacted message out of its notifications (DiscussionNotificationPublishFailed with dropped: false in 2 of the last 9 periods of 5 minutes): until one is published, the notification records still hold an excerpt of the redacted text. The recovery pass tries again about 16 minutes apart (more while many markers are due), so the alarm stays raised while the failures go on, and clears about 30 minutes after the last one. Check the notifications event bus of the platform and the discussions Lambda logs for DiscussionNotificationPublishFailed, whose error names the reason."
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "notification_log" {
  for_each = local.notification_log_alarms

  # Two entries may count the same event, so the filter takes the metric name.
  name           = each.value.metric
  log_group_name = each.value.log_group
  pattern = (
    can(each.value.when)
    ? "{ $.event = \"${each.value.event}\" && $.${each.value.when.field} IS ${each.value.when.is ? "TRUE" : "FALSE"} }"
    : "{ $.event = \"${each.value.event}\" }"
  )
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
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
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
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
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
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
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
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
}
