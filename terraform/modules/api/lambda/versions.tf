# modules/lambda-package builds the Lambda zips of this module with the
# external provider. Declared here so that terraform test can mock it.
terraform {
  required_providers {
    external = {
      source  = "hashicorp/external"
      version = ">= 1.0"
    }
  }
}
