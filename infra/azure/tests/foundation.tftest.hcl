mock_provider "azurerm" {}

variables {
  subscription_id          = "11111111-1111-1111-1111-111111111111"
  tenant_id                = "22222222-2222-2222-2222-222222222222"
  deployer_client_id       = "33333333-3333-3333-3333-333333333333"
  deployer_object_id       = "55555555-5555-5555-5555-555555555555"
  location                 = "test-region"
  name                     = "aidlctest"
  postgres_admin_object_id = "44444444-4444-4444-4444-444444444444"
  postgres_admin_name      = "test-bootstrap"
  postgres_admin_type      = "ServicePrincipal"
  address_space            = "10.240.0.0/20"
  tags                     = { environment = "test", owner = "fixture" }
  postgres_sku             = "GP_Standard_D2s_v3"
  postgres_storage_mb      = 32768
  backup_retention_days    = 14
}

run "foundation_is_private_and_passwordless" {
  command = plan
  assert {
    condition = (
      azurerm_postgresql_flexible_server.platform.public_network_access_enabled == false &&
      azurerm_postgresql_flexible_server.platform.authentication[0].password_auth_enabled == false &&
      azurerm_postgresql_flexible_server.platform.authentication[0].active_directory_auth_enabled == true
    )
    error_message = "PostgreSQL must be private and Entra-only."
  }
  assert {
    condition = (
      azurerm_storage_account.artifacts.public_network_access == "Disabled" &&
      azurerm_storage_account.artifacts.shared_access_key_enabled == false &&
      azurerm_storage_account.artifacts.allow_nested_items_to_be_public == false &&
      azurerm_storage_account.artifacts.blob_properties[0].versioning_enabled == true
    )
    error_message = "Artifact storage must be private, versioned and use identity rather than account keys."
  }
  assert {
    condition = (
      azurerm_key_vault.broker.public_network_access_enabled == false &&
      azurerm_key_vault.broker.purge_protection_enabled == true &&
      azurerm_key_vault.broker.rbac_authorization_enabled == true
    )
    error_message = "Broker secrets require private, purge-protected RBAC storage."
  }
  assert {
    condition     = length(azurerm_management_lock.foundation) == 1
    error_message = "Foundation deletion protection must default on."
  }
  assert {
    condition = (
      azurerm_key_vault_key.gateway.key_type == "EC" &&
      azurerm_key_vault_key.gateway.curve == "P-256" &&
      azurerm_role_assignment.broker_verifier.role_definition_name == "Key Vault Reader"
    )
    error_message = "Grant signing must match ES256 and the broker must only verify, not sign."
  }
  assert {
    condition = (
      azurerm_container_registry.runtime.admin_enabled == false &&
      azurerm_container_registry.runtime.public_network_access_enabled == false
    )
    error_message = "The image registry must not expose admin passwords or public access."
  }
}
