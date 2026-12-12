# No AWS calls: AWS is mocked, while scripts/package-lambda.mjs really builds
# and zips the fixture workspace at plan time (it needs node and npm).
mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "eu-central-1", name = "eu-central-1" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_resource "aws_lambda_function" { defaults = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:inert-lookup" } }
}
run "initial_build" {
  module {
    source = "./tests/fixtures/lambda-packaging"
  }
  command = apply
  variables { clean_runner = true }
  assert {
    condition     = fileexists(output.package_zip)
    error_message = "The package must be built at plan time."
  }
  assert {
    condition     = output.lookup_zip == output.package_zip && output.workflows_zip == output.package_zip
    error_message = "Both Lambdas must deploy the package zip."
  }
}
run "unchanged_plan" {
  module {
    source = "./tests/fixtures/lambda-packaging"
  }
  command = plan
  assert {
    condition     = output.workflows_zip == run.initial_build.package_zip
    error_message = "With nothing changed, a Lambda with depends_on must know its package at plan time."
  }
}
run "configuration_change" {
  module {
    source = "./tests/fixtures/lambda-packaging"
  }
  command = apply
  variables { app_id = "after" }
  assert {
    condition     = output.package_zip == run.initial_build.package_zip
    error_message = "A configuration change must not rename the package."
  }
}
run "clean_runner_unchanged" {
  module {
    source = "./tests/fixtures/lambda-packaging"
  }
  command = plan
  variables {
    app_id       = "after"
    clean_runner = true
  }
  assert {
    condition     = output.workflows_zip == run.initial_build.package_zip
    error_message = "A fresh checkout of unchanged source must keep the package name."
  }
  assert {
    condition     = output.package_zip_sha256 == run.initial_build.package_zip_sha256
    error_message = "A fresh checkout must rebuild the same zip bytes."
  }
}
run "code_change" {
  module {
    source = "./tests/fixtures/lambda-packaging"
  }
  command = apply
  variables {
    app_id         = "after"
    source_version = "two"
  }
  assert {
    condition     = output.package_zip != run.initial_build.package_zip
    error_message = "A change to the shipped code must rename the package."
  }
  assert {
    condition     = output.workflows_zip == output.package_zip
    error_message = "The Lambda must deploy the renamed package."
  }
}
run "clean_runner_code_reverted" {
  module {
    source = "./tests/fixtures/lambda-packaging"
  }
  command = plan
  variables {
    app_id       = "after"
    clean_runner = true
  }
  assert {
    condition     = output.workflows_zip == run.initial_build.package_zip
    error_message = "The same shipped code must get back its first package name."
  }
}
