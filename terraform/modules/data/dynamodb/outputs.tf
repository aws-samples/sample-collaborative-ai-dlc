output "sessions_table_name" {
  description = "Name of the sessions table"
  value       = aws_dynamodb_table.sessions.name
}

output "sessions_table_arn" {
  description = "ARN of the sessions table"
  value       = aws_dynamodb_table.sessions.arn
}

output "notifications_table_name" {
  description = "Name of the unused notifications table: no code reads or writes it, and no role has access to it"
  value       = aws_dynamodb_table.notifications.name
}

output "notifications_table_arn" {
  description = "ARN of the unused notifications table: no code reads or writes it, and no role has access to it"
  value       = aws_dynamodb_table.notifications.arn
}

output "notification_store_table_name" {
  description = "Name of the notification store table"
  value       = aws_dynamodb_table.notification_store.name
}

output "notification_store_table_arn" {
  description = "ARN of the notification store table"
  value       = aws_dynamodb_table.notification_store.arn
}

output "notification_store_stream_arn" {
  description = "ARN of the stream of the notification store table"
  value       = aws_dynamodb_table.notification_store.stream_arn
}

output "notification_settings_table_name" {
  description = "Name of the notification settings table"
  value       = aws_dynamodb_table.notification_settings.name
}

output "notification_settings_table_arn" {
  description = "ARN of the notification settings table"
  value       = aws_dynamodb_table.notification_settings.arn
}

output "agent_questions_table_name" {
  description = "Name of the agent questions table"
  value       = aws_dynamodb_table.agent_questions.name
}

output "agent_questions_table_arn" {
  description = "ARN of the agent questions table"
  value       = aws_dynamodb_table.agent_questions.arn
}

output "yjs_documents_table_name" {
  description = "Name of the YJS documents table"
  value       = aws_dynamodb_table.yjs_documents.name
}

output "yjs_documents_table_arn" {
  description = "ARN of the YJS documents table"
  value       = aws_dynamodb_table.yjs_documents.arn
}

output "connections_table_name" {
  description = "Name of the WebSocket connections table"
  value       = aws_dynamodb_table.connections.name
}

output "connections_table_arn" {
  description = "ARN of the WebSocket connections table"
  value       = aws_dynamodb_table.connections.arn
}


output "agent_outputs_table_name" {
  description = "Name of the agent outputs table"
  value       = aws_dynamodb_table.agent_outputs.name
}

output "agent_outputs_table_arn" {
  description = "ARN of the agent outputs table"
  value       = aws_dynamodb_table.agent_outputs.arn
}

output "discussion_locks_table_name" {
  value = aws_dynamodb_table.discussion_locks.name
}

output "discussion_locks_table_arn" {
  value = aws_dynamodb_table.discussion_locks.arn
}

output "discussion_read_state_table_name" {
  value = aws_dynamodb_table.discussion_read_state.name
}

output "discussion_read_state_table_arn" {
  value = aws_dynamodb_table.discussion_read_state.arn
}

output "blocks_table_name" {
  description = "Name of the building-blocks table"
  value       = aws_dynamodb_table.blocks.name
}

output "blocks_table_arn" {
  description = "ARN of the building-blocks table"
  value       = aws_dynamodb_table.blocks.arn
}

output "environment_registry_table_name" {
  description = "Name of the managed environment registry table"
  value       = aws_dynamodb_table.environment_registry.name
}

output "environment_registry_table_arn" {
  description = "ARN of the managed environment registry table"
  value       = aws_dynamodb_table.environment_registry.arn
}

output "access_table_name" {
  value      = aws_dynamodb_table.access.name
  depends_on = [aws_dynamodb_table_item.stage_role_enforcement]
}

output "access_table_arn" {
  value = aws_dynamodb_table.access.arn
}

output "audit_table_name" {
  value = aws_dynamodb_table.audit.name
}

output "audit_table_arn" {
  value = aws_dynamodb_table.audit.arn
}
