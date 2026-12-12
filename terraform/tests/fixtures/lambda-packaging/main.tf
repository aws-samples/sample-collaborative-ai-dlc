# Two Lambdas deployed from one modules/lambda-package zip, which the real
# packager builds from project/bundled at plan time. AWS is mocked by
# lambda-packaging.tftest.hcl. The second Lambda has a module-level
# depends_on, as 40 of the 45 real Lambda module calls do.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}
variable "app_id" { default = "before" }
variable "source_version" { default = "one" }
variable "clean_runner" { default = false }
# Writes the Lambda source of this run (and on a clean runner removes the
# zips and the build output) before the package is built.
data "external" "workspace" {
  program = ["python3", "${path.module}/workspace.py"]
  query   = { version = var.source_version, clean = tostring(var.clean_runner) }
}
module "package" {
  source        = "../../../modules/lambda-package"
  source_dir    = "bundled"
  project_root  = data.external.workspace.result.project_root
  artifacts_dir = "builds/lambda-packaging"
}
module "lookup" {
  source                 = "terraform-aws-modules/lambda/aws"
  version                = "~> 8.0"
  function_name          = "inert-lookup"
  runtime                = "nodejs24.x"
  handler                = "index.handler"
  create_role            = false
  lambda_role            = "arn:aws:iam::123456789012:role/inert"
  create_package         = false
  local_existing_package = module.package.filename
  environment_variables  = { AWS_SDK_UA_APP_ID = var.app_id }
}
resource "aws_iam_role_policy" "invoke_lookup" {
  name   = "inert-invoke-lookup"
  role   = "inert-role"
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = module.lookup.lambda_function_arn }] })
}
module "workflows" {
  source                 = "terraform-aws-modules/lambda/aws"
  version                = "~> 8.0"
  function_name          = "inert-workflows"
  runtime                = "nodejs24.x"
  handler                = "index.handler"
  create_role            = false
  lambda_role            = "arn:aws:iam::123456789012:role/inert"
  create_package         = false
  local_existing_package = module.package.filename
  environment_variables  = { AWS_SDK_UA_APP_ID = var.app_id, INTENT_PIN_LOOKUP_FUNCTION = module.lookup.lambda_function_name }
  depends_on             = [aws_iam_role_policy.invoke_lookup]
}
output "package_zip" { value = module.package.filename }
output "package_zip_sha256" { value = filesha256(module.package.filename) }
output "lookup_zip" { value = module.lookup.local_filename }
output "workflows_zip" { value = module.workflows.local_filename }
