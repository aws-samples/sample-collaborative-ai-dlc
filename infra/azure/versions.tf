terraform {
  required_version = ">= 1.12.0, < 2.0.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 5.16.0"
    }
  }

  # Supply a reviewed, separate Azure backend configuration at init time.
  backend "azurerm" {}
}

provider "azurerm" {
  features {}
  subscription_id                 = var.subscription_id
  tenant_id                       = var.tenant_id
  client_id                       = var.deployer_client_id
  use_oidc                        = true
  use_cli                         = false
  storage_use_azuread             = true
  resource_provider_registrations = "none"
}
