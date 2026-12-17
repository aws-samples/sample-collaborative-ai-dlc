output "postgres_host" {
  value = azurerm_postgresql_flexible_server.platform.fqdn
}
output "database_name" {
  value = azurerm_postgresql_flexible_server_database.platform.name
}
output "blob_endpoint" {
  value = azurerm_storage_account.artifacts.primary_blob_endpoint
}
output "key_vault_url" {
  value = azurerm_key_vault.broker.vault_uri
}
output "control_identity_client_id" {
  value = azurerm_user_assigned_identity.control.client_id
}
output "control_identity_object_id" {
  value = azurerm_user_assigned_identity.control.principal_id
}
output "broker_identity_object_id" {
  value = azurerm_user_assigned_identity.broker.principal_id
}
output "gateway_grant_key_id" {
  value = azurerm_key_vault_key.gateway.id
}
output "broker_identity_client_id" {
  value = azurerm_user_assigned_identity.broker.client_id
}
output "container_registry" {
  value = azurerm_container_registry.runtime.login_server
}
output "network_id" {
  value = azurerm_virtual_network.platform.id
}
