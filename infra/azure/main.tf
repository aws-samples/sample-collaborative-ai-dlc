resource "azurerm_resource_group" "platform" {
  name     = "${var.name}-platform"
  location = var.location
  tags     = var.tags
}

resource "azurerm_management_lock" "foundation" {
  count      = var.deletion_protection ? 1 : 0
  name       = "${var.name}-retain-data"
  scope      = azurerm_resource_group.platform.id
  lock_level = "CanNotDelete"
  notes      = "Remove only after a reviewed backup, drain and destruction decision."
}

resource "azurerm_virtual_network" "platform" {
  name                = "${var.name}-network"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  address_space       = [var.address_space]
  tags                = var.tags
}

resource "azurerm_subnet" "private_endpoints" {
  name                              = "private-endpoints"
  resource_group_name               = azurerm_resource_group.platform.name
  virtual_network_name              = azurerm_virtual_network.platform.name
  address_prefixes                  = [cidrsubnet(var.address_space, 3, 0)]
  default_outbound_access_enabled   = false
  private_endpoint_network_policies = "Enabled"
}

resource "azurerm_subnet" "postgres" {
  name                            = "postgres"
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.address_space, 3, 1)]
  default_outbound_access_enabled = false
  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_private_dns_zone" "postgres" {
  name                = "${var.name}.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "postgres" {
  name                = "postgres"
  private_dns_zone_id = azurerm_private_dns_zone.postgres.id
  virtual_network_id  = azurerm_virtual_network.platform.id
}

resource "azurerm_postgresql_flexible_server" "platform" {
  name                          = "${var.name}-postgres"
  resource_group_name           = azurerm_resource_group.platform.name
  location                      = var.location
  version                       = "17"
  sku_name                      = var.postgres_sku
  storage_mb                    = var.postgres_storage_mb
  backup_retention_days         = var.backup_retention_days
  public_network_access_enabled = false
  delegated_subnet_id           = azurerm_subnet.postgres.id
  private_dns_zone_id           = azurerm_private_dns_zone.postgres.id
  tags                          = var.tags
  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = false
    tenant_id                     = var.tenant_id
  }
  depends_on = [azurerm_private_dns_zone_virtual_network_link.postgres]
}

resource "azurerm_postgresql_flexible_server_active_directory_administrator" "bootstrap" {
  server_name         = azurerm_postgresql_flexible_server.platform.name
  resource_group_name = azurerm_resource_group.platform.name
  tenant_id           = var.tenant_id
  object_id           = var.postgres_admin_object_id
  principal_name      = var.postgres_admin_name
  principal_type      = var.postgres_admin_type
}

resource "azurerm_postgresql_flexible_server_database" "platform" {
  name      = "aidlc"
  server_id = azurerm_postgresql_flexible_server.platform.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

resource "azurerm_user_assigned_identity" "control" {
  name                = "${var.name}-control"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_user_assigned_identity" "broker" {
  name                = "${var.name}-broker"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_storage_account" "artifacts" {
  name                             = "${var.name}objects"
  resource_group_name              = azurerm_resource_group.platform.name
  location                         = var.location
  account_tier                     = "Standard"
  account_replication_type         = "ZRS"
  min_tls_version                  = "TLS1_2"
  https_traffic_only_enabled       = true
  public_network_access            = "Disabled"
  shared_access_key_enabled        = false
  default_to_oauth_authentication  = true
  allow_nested_items_to_be_public  = false
  cross_tenant_replication_enabled = false
  tags                             = var.tags
  blob_properties {
    versioning_enabled = true
    delete_retention_policy {
      days = var.backup_retention_days
    }
    container_delete_retention_policy {
      days = var.backup_retention_days
    }
  }
}

resource "azurerm_storage_container" "artifacts" {
  for_each              = toset(["artifacts", "snapshots", "catalog"])
  name                  = each.key
  storage_account_id    = azurerm_storage_account.artifacts.id
  container_access_type = "private"
}

resource "azurerm_key_vault" "broker" {
  name                          = "${var.name}-broker"
  location                      = var.location
  resource_group_name           = azurerm_resource_group.platform.name
  tenant_id                     = var.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = true
  soft_delete_retention_days    = 90
  public_network_access_enabled = false
  tags                          = var.tags
  network_acls {
    default_action = "Deny"
    bypass         = "None"
  }
}

resource "azurerm_role_assignment" "broker_secrets" {
  scope                = azurerm_key_vault.broker.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.broker.principal_id
}

resource "azurerm_role_assignment" "deployer_key_admin" {
  scope                = azurerm_key_vault.broker.id
  role_definition_name = "Key Vault Crypto Officer"
  principal_id         = var.deployer_object_id
}

resource "azurerm_key_vault_key" "gateway" {
  name         = "gateway-grants"
  key_vault_id = azurerm_key_vault.broker.id
  key_type     = "EC"
  curve        = "P-256"
  key_opts     = ["sign", "verify"]
  tags         = var.tags
  depends_on   = [azurerm_role_assignment.deployer_key_admin, azurerm_private_endpoint.services]
}

resource "azurerm_role_assignment" "control_signer" {
  scope                = azurerm_key_vault_key.gateway.resource_versionless_id
  role_definition_name = "Key Vault Crypto User"
  principal_id         = azurerm_user_assigned_identity.control.principal_id
}

resource "azurerm_role_assignment" "broker_verifier" {
  scope                = azurerm_key_vault_key.gateway.resource_versionless_id
  role_definition_name = "Key Vault Reader"
  principal_id         = azurerm_user_assigned_identity.broker.principal_id
}

resource "azurerm_role_assignment" "control_blobs" {
  for_each             = azurerm_storage_container.artifacts
  scope                = each.value.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.control.principal_id
}

resource "azurerm_container_registry" "runtime" {
  name                          = "${var.name}images"
  location                      = var.location
  resource_group_name           = azurerm_resource_group.platform.name
  sku                           = "Premium"
  admin_enabled                 = false
  anonymous_pull_enabled        = false
  public_network_access_enabled = false
  tags                          = var.tags
}

resource "azurerm_log_analytics_workspace" "platform" {
  name                = "${var.name}-logs"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = var.tags
}

resource "azurerm_application_insights" "platform" {
  name                = "${var.name}-telemetry"
  resource_group_name = azurerm_resource_group.platform.name
  location            = var.location
  workspace_id        = azurerm_log_analytics_workspace.platform.id
  application_type    = "web"
  tags                = var.tags
}

locals {
  private_services = {
    blob = {
      resource = azurerm_storage_account.artifacts.id
      zone     = "privatelink.blob.core.windows.net"
      group    = "blob"
    }
    vault = {
      resource = azurerm_key_vault.broker.id
      zone     = "privatelink.vaultcore.azure.net"
      group    = "vault"
    }
    registry = {
      resource = azurerm_container_registry.runtime.id
      zone     = "privatelink.azurecr.io"
      group    = "registry"
    }
  }
}

resource "azurerm_private_dns_zone" "services" {
  for_each            = local.private_services
  name                = each.value.zone
  resource_group_name = azurerm_resource_group.platform.name
  tags                = var.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "services" {
  for_each            = local.private_services
  name                = each.key
  private_dns_zone_id = azurerm_private_dns_zone.services[each.key].id
  virtual_network_id  = azurerm_virtual_network.platform.id
}

resource "azurerm_private_endpoint" "services" {
  for_each            = local.private_services
  name                = "${var.name}-${each.key}"
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  subnet_id           = azurerm_subnet.private_endpoints.id
  tags                = var.tags
  private_service_connection {
    name                           = each.key
    private_connection_resource_id = each.value.resource
    subresource_names              = [each.value.group]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = each.key
    private_dns_zone_ids = [azurerm_private_dns_zone.services[each.key].id]
  }
}
