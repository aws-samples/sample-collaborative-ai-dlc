# Builds one Lambda workspace at plan time and names its zip after the files
# it ships (scripts/package-lambda.mjs). A Lambda module call takes the result
# with create_package = false and local_existing_package = filename.
#
# Call this module only from modules whose own module block has no
# depends_on: Terraform defers the data sources of such a module to apply,
# and the package name would be unknown at plan time.
terraform {
  required_providers {
    external = {
      source  = "hashicorp/external"
      version = ">= 1.0"
    }
  }
}

variable "source_dir" {
  description = "Lambda workspace directory relative to project_root, for example lambda/ws-message."
  type        = string
}

variable "project_root" {
  description = "Directory of the root package.json. Defaults to this repository."
  type        = string
  default     = null
}

variable "artifacts_dir" {
  description = "Directory for the zips, relative to the Terraform working directory."
  type        = string
  default     = "builds"
}

# No try() around it: a failing build fails the plan.
data "external" "package" {
  program = ["node", "${path.module}/../../../scripts/package-lambda.mjs"]
  query = {
    source_dir    = var.source_dir
    project_root  = coalesce(var.project_root, "${path.module}/../../..")
    artifacts_dir = var.artifacts_dir
  }
}

output "filename" {
  description = "Zip to deploy, named by content_sha256."
  value       = data.external.package.result.filename
}

output "content_sha256" {
  description = "sha256 of the shipped files (path, mode and sha256 of each)."
  value       = data.external.package.result.content_sha256
}
