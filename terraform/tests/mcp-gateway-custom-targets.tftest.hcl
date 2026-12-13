# Customer MCP servers behind the AgentCore Gateway: one remote MCP target per
# entry, credentials from AgentCore Identity on the Gateway role only, the
# interceptor's caller envelope as the only forwarded header, and the allow
# rules (never endpoints or credentials) handed to the interceptor. Plus the
# runtime_mcp_credentials = gateway_only profile's runtime wiring. Mock
# providers only.
# Lambda zips come from modules/lambda-package, which builds them at plan time;
# lambda-packaging.tftest.hcl runs the real builds.
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { filename = "builds/mock.zip", content_sha256 = "mock" } }
  }
}

mock_provider "aws" {
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_region" { defaults = { region = "eu-central-1", name = "eu-central-1" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_availability_zones" {
    defaults = {
      zone_ids = ["euc1-az1", "euc1-az2"]
      names    = ["eu-central-1a", "eu-central-1b"]
    }
  }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::123456789012:role/test" } }
  mock_resource "aws_kms_key" { defaults = { arn = "arn:aws:kms:eu-central-1:123456789012:key/grant" } }
  mock_resource "aws_dynamodb_table" { defaults = { arn = "arn:aws:dynamodb:eu-central-1:123456789012:table/test" } }
  mock_resource "aws_ecr_repository" {
    defaults = {
      arn            = "arn:aws:ecr:eu-central-1:123456789012:repository/test"
      repository_url = "123456789012.dkr.ecr.eu-central-1.amazonaws.com/test"
    }
  }
  mock_resource "aws_security_group" { defaults = { id = "sg-0123456789abcdef0" } }
  mock_resource "aws_subnet" { defaults = { id = "subnet-0123456789abcdef0" } }
  mock_resource "aws_bedrockagentcore_gateway" {
    defaults = { gateway_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:gateway/test-mcp-test-abc" }
  }
  mock_data "aws_ecr_image" {
    defaults = { image_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000" }
  }
}
mock_provider "awscc" {}
mock_provider "docker" {}

variables {
  aws_sdk_ua_app_id           = "Collaborative_AI-DLC-test"
  project_name                = "test"
  environment                 = "test"
  powertools_service_name     = "test"
  powertools_log_level        = "INFO"
  aws_region                  = "eu-central-1"
  neptune_endpoint            = "neptune.example"
  neptune_cluster_resource_id = "cluster-ABC"
  artifacts_bucket_name       = "artifacts"
  artifacts_bucket_arn        = "arn:aws:s3:::artifacts"
  blocks_table_name           = "blocks"
  aidlc_repo_ref              = "main"
  bedrock_model               = "model"
  bedrock_region              = "eu-central-1"
  network_mode                = "VPC"
  vpc_id                      = "vpc-1"
  vpc_cidr                    = "10.0.0.0/16"
  private_route_table_ids     = ["rtb-1"]
  kms_key_arn                 = "arn:aws:kms:eu-central-1:123456789012:key/data"
  enable_mcp_gateway          = true

  mcp_gateway_custom_targets = {
    confluence = {
      endpoint = "https://mcp.confluence.example.com/mcp"
      auth = {
        type                    = "oauth"
        credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/confluence"
        secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/oauth2/confluence-AbCdEf"
        scopes                  = ["read:confluence-content.all"]
      }
      private_endpoint = {
        managed_vpc_resource = {
          vpc_identifier           = "vpc-1"
          subnet_ids               = ["subnet-1", "subnet-2"]
          endpoint_ip_address_type = "IPV4"
        }
      }
      allow = {
        project_ids = ["p-1"]
        stage_ids   = ["requirements-analysis"]
        tools       = ["search"]
      }
    }
    jira = {
      endpoint = "https://mcp.jira.example.com/mcp"
      auth = {
        type                    = "api_key"
        credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/jira"
        secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/apikey/jira-GhIjKl"
        credential_location     = "HEADER"
        parameter_name          = "X-Api-Key"
      }
      allow = {
        project_ids = ["p-1", "p-2"]
      }
    }
  }
}

override_module {
  target  = module.agentcore_docker_build
  outputs = { image_uri = "123456789012.dkr.ecr.eu-central-1.amazonaws.com/agentcore:test" }
}
override_module {
  target  = module.mcp_tools_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:test-mcp-tools-test", lambda_function_name = "test-mcp-tools-test" }
}
override_module {
  target  = module.mcp_interceptor_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:test-mcp-interceptor-test", lambda_function_name = "test-mcp-interceptor-test" }
}


override_module {
  target  = module.engine_data_lambda
  outputs = { lambda_function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:test-engine-data-test", lambda_function_name = "test-engine-data-test" }
}

run "customer_targets_behind_the_gateway" {
  command = apply
  module {
    source = "./modules/compute/agentcore"
  }

  assert {
    condition = (
      toset(keys(aws_bedrockagentcore_gateway_target.custom)) == toset(["confluence", "jira"]) &&
      aws_bedrockagentcore_gateway_target.custom["confluence"].target_configuration[0].mcp[0].mcp_server[0].endpoint == "https://mcp.confluence.example.com/mcp" &&
      aws_bedrockagentcore_gateway_target.custom["confluence"].credential_provider_configuration[0].oauth[0].grant_type == "CLIENT_CREDENTIALS" &&
      length(aws_bedrockagentcore_gateway_target.custom["confluence"].credential_provider_configuration[0].api_key) == 0 &&
      aws_bedrockagentcore_gateway_target.custom["jira"].credential_provider_configuration[0].api_key[0].credential_parameter_name == "X-Api-Key" &&
      length(aws_bedrockagentcore_gateway_target.custom["jira"].credential_provider_configuration[0].oauth) == 0
    )
    error_message = "Each customer target is a remote MCP target with its own AgentCore Identity credential provider."
  }
  assert {
    condition = alltrue([
      for t in values(aws_bedrockagentcore_gateway_target.custom) :
      toset(t.metadata_configuration[0].allowed_request_headers) == toset(["x-aidlc-caller"])
    ])
    error_message = "A customer target may only receive the interceptor's caller envelope."
  }
  assert {
    condition = (
      aws_bedrockagentcore_gateway_target.custom["confluence"].private_endpoint[0].managed_vpc_resource[0].vpc_identifier == "vpc-1" &&
      length(aws_bedrockagentcore_gateway_target.custom["jira"].private_endpoint) == 0
    )
    error_message = "private_endpoint is passed through only where configured."
  }
  assert {
    condition = (
      { for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Sid => s.Resource if contains(flatten([s.Action]), "bedrock-agentcore:GetResourceOauth2Token") } ==
      {
        CustomTargetOauthTokens = [
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/confluence",
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default",
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:workload-identity-directory/default",
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:workload-identity-directory/default/workload-identity/test-mcp-test-*",
        ]
      } &&
      { for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Sid => s.Resource if contains(flatten([s.Action]), "bedrock-agentcore:GetResourceApiKey") } ==
      {
        CustomTargetApiKeys = [
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/jira",
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default",
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:workload-identity-directory/default",
          "arn:aws:bedrock-agentcore:eu-central-1:123456789012:workload-identity-directory/default/workload-identity/test-mcp-test-*",
        ]
      } &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Resource if contains(flatten([s.Action]), "secretsmanager:GetSecretValue")])) == toset([
        "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/oauth2/confluence-AbCdEf",
        "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/apikey/jira-GhIjKl",
      ]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Resource if contains(flatten([s.Action]), "bedrock-agentcore:GetWorkloadAccessToken")])) == toset([
        "arn:aws:bedrock-agentcore:eu-central-1:123456789012:workload-identity-directory/default",
        "arn:aws:bedrock-agentcore:eu-central-1:123456789012:workload-identity-directory/default/workload-identity/test-mcp-test-*",
      ])
    )
    error_message = "The Gateway role may fetch exactly the configured providers' tokens, API keys and secrets, through its own workload identity and the default token vault."
  }
  assert {
    condition = (
      aws_iam_role_policy.mcp_gateway_custom_targets[0].role == aws_iam_role.mcp_gateway[0].id &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Action])) == toset([
        "bedrock-agentcore:GetWorkloadAccessToken",
        "bedrock-agentcore:GetResourceOauth2Token",
        "bedrock-agentcore:GetResourceApiKey",
        "secretsmanager:GetSecretValue",
      ]) &&
      alltrue([for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Effect == "Allow" && !contains(flatten([s.Resource]), "*")])
    )
    error_message = "Only the Gateway role holds the Identity permissions, with no wildcard resource."
  }
  assert {
    condition = jsondecode(local.mcp_gateway_custom_targets_registry) == {
      confluence = { projectIds = ["p-1"], stageIds = ["requirements-analysis"], tools = ["search"] }
      jira       = { projectIds = ["p-1", "p-2"], stageIds = null, tools = null }
    }
    error_message = "The interceptor registry carries the allow rules and nothing else (no endpoint, no credential)."
  }
  assert {
    condition     = join(",", keys(local.mcp_interceptor_custom_targets_env)) == "MCP_GATEWAY_CUSTOM_TARGETS"
    error_message = "Without Lambda targets the interceptor gets the registry and no Lambda target list."
  }
  assert {
    condition = (
      output.runtime_environment_variables["AIDLC_MCP_GATEWAY_CUSTOM_TARGETS"] == "true" &&
      !contains(keys(output.runtime_environment_variables), "AIDLC_MCP_GATEWAY_LAMBDA_TARGETS") &&
      !anytrue([for v in values(output.runtime_environment_variables) : strcontains(v, "mcp.confluence.example.com") || strcontains(v, "token-vault") || strcontains(v, "secretsmanager")])
    )
    error_message = "The runtime only learns that customer targets exist, never their endpoints or credential providers."
  }
  assert {
    condition = alltrue([
      for policy in [aws_iam_role_policy.agentcore.policy, aws_iam_role_policy.agentcore_invoke_mcp_gateway[0].policy] : !anytrue([
        for s in jsondecode(policy).Statement : s.Effect == "Allow" && anytrue([
          for a in flatten([s.Action]) : contains(["bedrock-agentcore:GetResourceOauth2Token", "bedrock-agentcore:GetResourceApiKey", "secretsmanager:GetSecretValue"], a)
        ])
      ])
    ])
    error_message = "The runtime role must not be able to fetch a customer target credential."
  }
}

run "no_customer_targets_by_default" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {}
  }

  assert {
    condition = (
      length(aws_bedrockagentcore_gateway_target.custom) == 0 &&
      length(aws_iam_role_policy.mcp_gateway_custom_targets) == 0 &&
      !contains(keys(output.runtime_environment_variables), "AIDLC_MCP_GATEWAY_CUSTOM_TARGETS") &&
      !contains(keys(output.runtime_environment_variables), "AIDLC_MCP_GATEWAY_LAMBDA_TARGETS") &&
      length(local.mcp_interceptor_custom_targets_env) == 0
    )
    error_message = "Without customer targets nothing changes."
  }
}

run "customer_targets_require_the_gateway" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    enable_mcp_gateway = false
  }
  expect_failures = [terraform_data.mcp_gateway_custom_targets_preconditions]
}

run "registry_must_fit_the_interceptor_environment" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      big = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "api_key"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/big"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:big"
        }
        allow = { project_ids = [for i in range(120) : format("project-%020d", i)] }
      }
    }
  }
  expect_failures = [terraform_data.mcp_gateway_custom_targets_preconditions]
}

# The interceptor limits the registry in UTF-8 bytes: 700 CJK characters are
# 755 characters but 2155 bytes once encoded.
run "registry_limit_counts_utf8_bytes" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      t = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "api_key"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/t"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:t"
        }
        allow = { project_ids = ["p"], tools = [join("", [for i in range(700) : "工"])] }
      }
    }
  }
  expect_failures = [terraform_data.mcp_gateway_custom_targets_preconditions]
}

# Exactly 2048 bytes: {"t":{"projectIds":["p"],"stageIds":null,"tools":["a工…"]}}
# with 664 three-byte characters.
run "registry_at_the_byte_limit_is_accepted" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      t = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "api_key"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/t"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:t"
        }
        allow = { project_ids = ["p"], tools = [join("", ["a", join("", [for i in range(664) : "工"])])] }
      }
    }
  }

  assert {
    condition = (
      local.mcp_gateway_custom_targets_registry_bytes == 2048 &&
      length(local.mcp_gateway_custom_targets_registry) == 720 &&
      length(terraform_data.mcp_gateway_custom_targets_preconditions) == 1
    )
    error_message = "A registry of exactly 2048 UTF-8 bytes fits the interceptor's limit."
  }
}

run "rejects_reserved_name" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "aidlc" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"], tools = null }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_separator_in_name" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "a___b" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"], tools = null }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_plain_http_endpoint" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "http://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"], tools = null }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_provider_type_mismatch" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"], tools = null }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_no_space_allowed" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = [], tools = null }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_qualified_tool_name" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"], tools = ["wiki___search"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

# Auth0 needs `audience`, Entra ID v1 and AD FS `resource` on the token request.
run "oauth_custom_parameters_reach_the_target" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          scopes                  = ["kb.read"]
          custom_parameters       = { audience = "https://api.example.com" }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }

  assert {
    condition = (
      aws_bedrockagentcore_gateway_target.custom["wiki"].credential_provider_configuration[0].oauth[0].custom_parameters == tomap({ audience = "https://api.example.com" }) &&
      jsondecode(local.mcp_gateway_custom_targets_registry) == { wiki = { projectIds = ["p-1"], stageIds = null, tools = null } }
    )
    error_message = "OAuth custom parameters are passed to the target's credential provider configuration and never to the interceptor."
  }
}

run "rejects_custom_parameters_on_api_key" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "api_key"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          custom_parameters       = { audience = "https://api.example.com" }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_more_than_ten_custom_parameters" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          custom_parameters       = { for i in range(11) : "p${i}" => "v" }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "accepts_custom_parameters_at_the_length_limits" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          custom_parameters       = { (format("k%0255d", 0)) = format("v%02047d", 0) }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
}

run "rejects_a_custom_parameter_key_over_256_characters" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          custom_parameters       = { (format("k%0256d", 0)) = "v" }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_a_custom_parameter_value_over_2048_characters" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          custom_parameters       = { audience = format("v%02048d", 0) }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_a_scope_over_64_characters" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          scopes                  = [join("", [for i in range(65) : "s"])]
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_more_than_100_scopes" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          scopes                  = [for i in range(101) : "scope-${i}"]
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

# IAM only matches the bedrock-agentcore form, so an acps ARN would yield a
# Gateway role grant that never applies.
run "rejects_an_acps_provider_arn" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      "wiki" = {
        endpoint = "https://mcp.example.com/mcp"
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:acps:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
          scopes                  = ["kb.read"]
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "gateway_only_keeps_custom_mcp_credentials_out_of_the_runtime" {
  command = apply
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    enable_engine_data      = true
    runtime_mcp_credentials = "gateway_only"
  }

  assert {
    condition     = output.runtime_environment_variables["RUNTIME_MCP_CREDENTIALS"] == "gateway_only"
    error_message = "The runtime (and managed environments, which share its environment) must know the strict profile."
  }
  assert {
    condition = !anytrue([
      for s in jsondecode(aws_iam_role_policy.agentcore.policy).Statement :
      s.Effect == "Allow" && anytrue([for r in flatten([s.Resource]) : strcontains(r, "mcp-secrets")])
    ])
    error_message = "The runtime role must not read MCP secrets in the strict profile."
  }
  assert {
    condition = (
      aws_iam_role_policy.agentcore_deny_custom_mcp_credentials[0].role == aws_iam_role.agentcore.id &&
      alltrue([for s in jsondecode(aws_iam_role_policy.agentcore_deny_custom_mcp_credentials[0].policy).Statement : s.Effect == "Deny"]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.agentcore_deny_custom_mcp_credentials[0].policy).Statement : s.Action])) == toset([
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
        "bedrock-agentcore:GetResourceOauth2Token",
        "bedrock-agentcore:GetResourceApiKey",
        "secretsmanager:GetSecretValue",
      ]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.agentcore_deny_custom_mcp_credentials[0].policy).Statement : s.Resource if s.Sid == "DenyCustomTargetProviderSecrets"])) == toset([
        "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/oauth2/confluence-AbCdEf",
        "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/apikey/jira-GhIjKl",
      ])
    )
    error_message = "An explicit Deny keeps MCP secrets, Identity credentials and the providers' secrets away from the runtime role."
  }
}

run "allow_keeps_todays_runtime_mcp_secret_access" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }

  assert {
    condition = (
      anytrue([
        for s in jsondecode(aws_iam_role_policy.agentcore.policy).Statement :
        s.Effect == "Allow" && anytrue([for r in flatten([s.Resource]) : strcontains(r, "/mcp-secrets/*")])
      ]) &&
      length(aws_iam_role_policy.agentcore_deny_custom_mcp_credentials) == 0 &&
      !contains(keys(output.runtime_environment_variables), "RUNTIME_MCP_CREDENTIALS")
    )
    error_message = "The default profile keeps the runtime's MCP secret read and sets no strict environment."
  }
}

run "gateway_only_requires_engine_data" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    runtime_mcp_credentials = "gateway_only"
  }
  expect_failures = [terraform_data.runtime_mcp_credentials_preconditions]
}

run "rejects_an_unknown_runtime_mcp_profile" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    runtime_mcp_credentials = "deny"
  }
  expect_failures = [var.runtime_mcp_credentials]
}

# A customer Lambda target sits next to a remote one: the Gateway invokes it
# with its own role, reads its tool schema from the artifacts bucket, and it
# receives the same caller envelope. It carries no Identity credential.
run "customer_lambda_target_behind_the_gateway" {
  command = apply
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      jira = {
        endpoint = "https://mcp.jira.example.com/mcp"
        auth = {
          type                    = "api_key"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/apikeycredentialprovider/jira"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/apikey/jira-GhIjKl"
          credential_location     = "HEADER"
          parameter_name          = "X-Api-Key"
        }
        allow = { project_ids = ["p-1"] }
      }
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"space_id\":{\"type\":\"string\"}},\"required\":[\"space_id\"]}}]"
        }
        allow = { project_ids = ["p-1", "p-2"] }
      }
    }
  }

  assert {
    condition = (
      aws_bedrockagentcore_gateway_target.custom["codekb"].target_configuration[0].mcp[0].lambda[0].lambda_arn == "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools" &&
      length(aws_bedrockagentcore_gateway_target.custom["codekb"].target_configuration[0].mcp[0].mcp_server) == 0 &&
      length(aws_bedrockagentcore_gateway_target.custom["codekb"].credential_provider_configuration[0].gateway_iam_role) == 1 &&
      length(aws_bedrockagentcore_gateway_target.custom["codekb"].credential_provider_configuration[0].oauth) == 0 &&
      length(aws_bedrockagentcore_gateway_target.custom["codekb"].credential_provider_configuration[0].api_key) == 0 &&
      length(aws_bedrockagentcore_gateway_target.custom["jira"].target_configuration[0].mcp[0].lambda) == 0 &&
      length(aws_bedrockagentcore_gateway_target.custom["jira"].credential_provider_configuration[0].gateway_iam_role) == 0
    )
    error_message = "A Lambda target is invoked with the Gateway role and carries no Identity credential; remote targets are unchanged."
  }
  assert {
    condition = (
      aws_bedrockagentcore_gateway_target.custom["codekb"].target_configuration[0].mcp[0].lambda[0].tool_schema[0].s3[0].uri ==
      "s3://artifacts/${aws_s3_object.mcp_gateway_custom_tool_schema["codekb"].key}" &&
      startswith(aws_s3_object.mcp_gateway_custom_tool_schema["codekb"].key, "mcp-gateway/custom-codekb-") &&
      jsondecode(aws_s3_object.mcp_gateway_custom_tool_schema["codekb"].content)[0].name == "get_stats" &&
      toset(keys(aws_s3_object.mcp_gateway_custom_tool_schema)) == toset(["codekb"])
    )
    error_message = "The Lambda target's tool schema is published under mcp-gateway/, which the Gateway role may read."
  }
  assert {
    condition = (
      jsondecode(aws_iam_role_policy.mcp_gateway_custom_lambda_targets[0].policy).Statement == [{
        Sid      = "InvokeCustomTargetLambdas"
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = ["arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"]
      }] &&
      aws_iam_role_policy.mcp_gateway_custom_lambda_targets[0].role == aws_iam_role.mcp_gateway[0].id
    )
    error_message = "Only the Gateway role may invoke the customer function, and nothing else is granted for it."
  }
  assert {
    condition = (
      jsondecode(aws_iam_role_policy.agentcore_deny_custom_lambda_targets[0].policy).Statement == [{
        Sid    = "DenyCustomTargetLambdas"
        Effect = "Deny"
        Action = ["lambda:InvokeAsync", "lambda:InvokeFunction", "lambda:InvokeFunctionUrl"]
        Resource = [
          "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools",
          "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:*",
        ]
      }] &&
      aws_iam_role_policy.agentcore_deny_custom_lambda_targets[0].role == aws_iam_role.agentcore.id
    )
    error_message = "The agent runtime may never invoke a customer function directly, in any profile, whatever its resource policy allows."
  }
  assert {
    condition = (
      toset(flatten([for s in jsondecode(aws_iam_role_policy.mcp_gateway_custom_targets[0].policy).Statement : s.Resource if contains(flatten([s.Action]), "secretsmanager:GetSecretValue")])) == toset([
        "arn:aws:secretsmanager:eu-central-1:123456789012:secret:bedrock-agentcore-identity!default/apikey/jira-GhIjKl",
      ]) &&
      toset(aws_bedrockagentcore_gateway_target.custom["codekb"].metadata_configuration[0].allowed_request_headers) == toset(["x-aidlc-caller"])
    )
    error_message = "Credentials are granted for remote targets only, and the Lambda target receives only the caller envelope."
  }
  assert {
    condition     = jsondecode(local.mcp_gateway_custom_targets_registry).codekb == { projectIds = ["p-1", "p-2"], stageIds = null, tools = null }
    error_message = "The interceptor enforces the Lambda target's allow rule like any customer target."
  }
  assert {
    condition = (
      join(",", keys(local.mcp_interceptor_custom_targets_env)) == "MCP_GATEWAY_CUSTOM_TARGETS" &&
      !strcontains(local.mcp_interceptor_custom_targets_env.MCP_GATEWAY_CUSTOM_TARGETS, "arn:aws:lambda")
    )
    error_message = "The interceptor gets the allow rules of a Lambda target like any customer target, and never its function ARN."
  }
  assert {
    condition = (
      !contains(keys(output.runtime_environment_variables), "AIDLC_MCP_GATEWAY_LAMBDA_TARGETS") &&
      !anytrue([for v in values(output.runtime_environment_variables) : strcontains(v, "arn:aws:lambda:eu-central-1:123456789012:function:codekb")])
    )
    error_message = "The runtime needs nothing for a Lambda target: the Gateway returns the function's MCP tool result, so managed environment revisions built earlier serve it too."
  }
}

run "lambda_only_targets_need_no_credential_policy" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }

  assert {
    condition     = length(aws_iam_role_policy.mcp_gateway_custom_targets) == 0 && length(aws_iam_role_policy.mcp_gateway_custom_lambda_targets) == 1
    error_message = "With only Lambda targets the Gateway role gets the invoke grant and no Identity permission."
  }
}

run "rejects_lambda_with_endpoint" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        endpoint = "https://mcp.example.com/mcp"
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_with_auth" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_remote_target_without_auth" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      wiki = {
        endpoint = "https://mcp.example.com/mcp"
        allow    = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_invalid_lambda_tool_schema" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"bad___name\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_schema_that_is_an_object" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "{\"get_stats\":{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}}"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_with_private_endpoint" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        private_endpoint = {
          self_managed_lattice_resource = { resource_configuration_identifier = "rcfg-1" }
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_target_with_neither_endpoint_nor_lambda" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      wiki = {
        auth = {
          type                    = "oauth"
          credential_provider_arn = "arn:aws:bedrock-agentcore:eu-central-1:123456789012:token-vault/default/oauth2credentialprovider/x"
          secret_arn              = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_without_description" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_with_non_string_description" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":5,\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_with_non_string_name" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":123,\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_with_unsupported_input_type" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"map\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_with_non_object_input_schema" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_with_non_object_output_schema" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"},\"outputSchema\":{\"type\":\"string\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "rejects_lambda_tool_with_null_output_schema" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"},\"outputSchema\":null}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "accepts_object_schemas_with_nested_property_types" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools"
          tool_schema  = "[{\"name\":\"search\",\"description\":\"Search\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\"},\"limit\":{\"type\":\"integer\"},\"score\":{\"type\":\"number\"},\"exact\":{\"type\":\"boolean\"},\"spaces\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}},\"filter\":{\"type\":\"object\",\"properties\":{\"kind\":{\"type\":\"string\"}}}},\"required\":[\"query\"]},\"outputSchema\":{\"type\":\"object\",\"properties\":{\"components\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}}}}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }

  assert {
    condition     = length(aws_bedrockagentcore_gateway_target.custom) == 1
    error_message = "An object-root schema with nested array, boolean, integer, number, object and string properties is accepted."
  }
}

run "rejects_non_lambda_function_arn" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:iam::123456789012:role/codekb"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}

run "qualified_lambda_arn_is_denied_to_the_runtime_in_every_form" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:live"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
      codekb-latest = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:$LATEST"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.mcp_gateway_custom_lambda_targets[0].policy).Statement[0].Resource == [
        "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:$LATEST",
        "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:live",
      ] &&
      jsondecode(aws_iam_role_policy.agentcore_deny_custom_lambda_targets[0].policy).Statement[0].Resource == [
        "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools",
        "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:*",
      ]
    )
    error_message = "The Gateway invokes the qualifiers it names ($LATEST is accepted); the runtime is denied the function once, with every version and alias."
  }
}

run "no_runtime_lambda_deny_without_lambda_targets" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }

  assert {
    condition     = length(aws_iam_role_policy.agentcore_deny_custom_lambda_targets) == 0
    error_message = "Without Lambda targets the runtime role gets no extra policy."
  }
}

run "rejects_lambda_arn_with_an_invalid_qualifier" {
  command = plan
  module {
    source = "./modules/compute/agentcore"
  }
  variables {
    mcp_gateway_custom_targets = {
      codekb = {
        lambda = {
          function_arn = "arn:aws:lambda:eu-central-1:123456789012:function:codekb-tools:a$b"
          tool_schema  = "[{\"name\":\"get_stats\",\"description\":\"Stats\",\"inputSchema\":{\"type\":\"object\"}}]"
        }
        allow = { project_ids = ["p-1"] }
      }
    }
  }
  expect_failures = [var.mcp_gateway_custom_targets]
}
