variable "aws_region" {
  description = "AWS region"
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Project name"
  type        = string
  default     = "collaborative-ai-dlc"
}

variable "environment" {
  description = "Environment (dev/prod)"
  type        = string
  default     = "dev"
}

variable "powertools_log_level" {
  description = "Log level for Powertools structured logging. Some alarms of lost notifications count warnings and need WARN or below; SILENT quiets every alarm that counts a log line."
  type        = string
  default     = "INFO"

  validation {
    condition     = contains(["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL", "SILENT"], var.powertools_log_level)
    error_message = "powertools_log_level must be one of DEBUG, INFO, WARN, ERROR, CRITICAL or SILENT."
  }
}

variable "powertools_log_event" {
  description = "When true, Powertools logs sanitized incoming API events"
  type        = bool
  default     = false
}

variable "api_access_log_identity" {
  description = "Record the caller's Cognito subject (sub, a pseudonymous personal identifier) and the access-token client_id in the REST API access log. Defaults to true when environment is \"prod\" and false otherwise."
  type        = bool
  default     = null
}

variable "kms_key_arn" {
  description = "Optional existing customer-managed KMS key ARN for DynamoDB, a new Neptune cluster and Instances root and workspace volumes. Leave empty to use service-owned encryption (Instances volumes follow the account's EBS encryption settings)."
  type        = string
  default     = ""

  validation {
    condition     = var.kms_key_arn == "" || can(regex("^arn:aws[a-zA-Z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]+$", var.kms_key_arn))
    error_message = "kms_key_arn must be a full KMS key ARN (aliases are not accepted)."
  }
}

variable "deletion_protection" {
  description = "Protect durable DynamoDB tables and the Neptune cluster from deletion"
  type        = bool
  default     = true
}

variable "backup_retention_period" {
  description = "Number of days to retain automated Neptune backups"
  type        = number
  default     = 7

  validation {
    condition     = var.backup_retention_period >= 7 && var.backup_retention_period <= 35
    error_message = "backup_retention_period must be between 7 and 35 days."
  }
}

variable "neptune_instance_class" {
  description = "Neptune instance class. A change modifies the only instance in place and restarts it."
  type        = string
  default     = "db.t3.medium"

  validation {
    condition     = can(regex("^db\\.[a-z0-9]+\\.[a-z0-9]+$", var.neptune_instance_class))
    error_message = "neptune_instance_class must be a Neptune instance class such as db.t4g.medium or db.r7g.large."
  }
}

variable "neptune_apply_immediately" {
  description = "Apply a Neptune instance class change during the apply instead of the next maintenance window. Until the window, every plan shows the pending change again."
  type        = bool
  default     = false
}

variable "skip_final_snapshot" {
  description = "Skip the final Neptune snapshot during deletion. Keep false for recoverable teardown."
  type        = bool
  default     = false
}

variable "github_instance_secrets" {
  description = "GitHub Enterprise Server HTTPS hostnames mapped to existing Secrets Manager OAuth application secret ARNs (client_id and client_secret)."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([for host, arn in var.github_instance_secrets :
      length(split(":", host)[0]) <= 253 && !contains(["github.com", "public"], split(":", host)[0]) &&
      (length(split(":", host)) == 1 || (can(regex(":[1-9][0-9]{0,4}$", host)) && length(split(":", host)) == 2 && try(tonumber(split(":", host)[1]) <= 65535 && tonumber(split(":", host)[1]) != 443, false))) &&
      alltrue([for label in split(".", split(":", host)[0]) : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", label))]) &&
      can(regex("^arn:[a-z0-9-]+:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+$", arn))
    ])
    error_message = "Use lowercase DNS hostnames and exact Secrets Manager ARNs, one OAuth application per host."
  }
}

variable "github_instance_app_secrets" {
  description = "GitHub Enterprise Server HTTPS hostnames mapped to existing Secrets Manager GitHub App secret ARNs (app_id and private_key)."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([for host, arn in var.github_instance_app_secrets :
      length(split(":", host)[0]) <= 253 && !contains(["github.com", "public"], split(":", host)[0]) &&
      (length(split(":", host)) == 1 || (can(regex(":[1-9][0-9]{0,4}$", host)) && length(split(":", host)) == 2 && try(tonumber(split(":", host)[1]) <= 65535 && tonumber(split(":", host)[1]) != 443, false))) &&
      alltrue([for label in split(".", split(":", host)[0]) : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", label))]) &&
      can(regex("^arn:[a-z0-9-]+:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+$", arn))
    ])
    error_message = "Use lowercase DNS hostnames and exact Secrets Manager ARNs, one GitHub App per host."
  }
}

variable "gitlab_platform_identity_secrets" {
  description = "GitLab hosts (gitlab.com, or a self-managed hostname from gitlab_instance_secrets) mapped to existing Secrets Manager secret ARNs holding the access token of a GitLab platform identity, such as a service account. Spaces can then bind GitLab repositories as that identity instead of a member's OAuth connection. The secret must be in the deployment's own account and Region and encrypted with the default aws/secretsmanager key. It holds the token, or JSON with an accessToken field; keep it current outside Terraform and rotate it before the token expires."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([for host, arn in var.gitlab_platform_identity_secrets :
      length(split(":", host)[0]) <= 253 && split(":", host)[0] != "public" &&
      (length(split(":", host)) == 1 || (can(regex(":[1-9][0-9]{0,4}$", host)) && length(split(":", host)) == 2 && try(tonumber(split(":", host)[1]) <= 65535 && tonumber(split(":", host)[1]) != 443, false))) &&
      alltrue([for label in split(".", split(":", host)[0]) : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", label))]) &&
      can(regex("^arn:[a-z0-9-]+:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+$", arn))
    ])
    error_message = "Use gitlab.com or a lowercase self-managed GitLab hostname, mapped to an exact Secrets Manager ARN."
  }
}

variable "gitlab_default_auth_type" {
  description = "How new GitLab repository bindings authenticate by default: gitlab-oauth (a member's own connection) or gitlab-platform (the identity in gitlab_platform_identity_secrets, on hosts that have one). Space Owners can still choose either."
  type        = string
  default     = "gitlab-oauth"

  validation {
    condition     = contains(["gitlab-oauth", "gitlab-platform"], var.gitlab_default_auth_type)
    error_message = "gitlab_default_auth_type must be gitlab-oauth or gitlab-platform."
  }
}

variable "gitlab_instance_secrets" {
  description = "Self-managed GitLab HTTPS hostnames mapped to existing Secrets Manager OAuth application secret ARNs (client_id and client_secret)."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([for host, arn in var.gitlab_instance_secrets :
      length(split(":", host)[0]) <= 253 && !contains(["gitlab.com", "public"], split(":", host)[0]) &&
      (length(split(":", host)) == 1 || (can(regex(":[1-9][0-9]{0,4}$", host)) && length(split(":", host)) == 2 && try(tonumber(split(":", host)[1]) <= 65535 && tonumber(split(":", host)[1]) != 443, false))) &&
      alltrue([for label in split(".", split(":", host)[0]) : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", label))]) &&
      can(regex("^arn:[a-z0-9-]+:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+$", arn))
    ])
    error_message = "Use lowercase DNS hostnames and exact Secrets Manager ARNs, one OAuth application per host."
  }
}

variable "lambda_vpc_scope" {
  description = "Lambda VPC placement scope: required keeps only private-resource Lambdas in the VPC; public-egress adds selected public-service Lambdas; all places every Lambda in the VPC"
  type        = string
  default     = "required"

  validation {
    condition     = contains(["required", "public-egress", "all"], var.lambda_vpc_scope)
    error_message = "lambda_vpc_scope must be one of: required, public-egress, all."
  }
}

variable "existing_vpc_id" {
  description = "ID of an existing VPC to deploy into instead of creating one (null or empty creates one). When set, the platform creates no VPC, subnets, internet or NAT gateways or route tables, and AgentCore uses existing_private_subnet_ids rather than carving its own subnets. The VPC must have an internet gateway attached, which CloudFront VPC origins require (no routes to it are needed); planning fails otherwise. Set together with existing_private_subnet_ids"
  type        = string
  default     = null
}

variable "existing_private_subnet_ids" {
  description = "Private subnet IDs in existing_vpc_id, in at least two Availability Zones (both checked at plan time). Each needs an explicit route table association with internet egress (for example a NAT gateway); AgentCore uses up to two of them in its supported Availability Zones"
  type        = list(string)
  default     = []
}

variable "enable_vpc_gateway_endpoints" {
  description = "Create the S3 and DynamoDB gateway VPC endpoints on the private route tables. Set to false when the VPC already has them (for example an existing_vpc_id whose owner provides them)"
  type        = bool
  default     = true
}

variable "vpc_block_public_access_exclusion" {
  description = "Exclude the private subnets (bidirectional) and the NAT gateway subnets (egress-only) from account-level VPC Block Public Access. Required when the account enables Block Public Access in either mode: CloudFront VPC origins cannot reach the internal Yjs ALB otherwise, and in bidirectional mode the NAT gateways lose internet egress."
  type        = bool
  default     = false
}

variable "enable_vpc_flow_logs" {
  description = "Publish flow logs for all VPC traffic to a CloudWatch Logs group (7-day retention, 30 in prod). Off by default: log ingestion adds cost proportional to the traffic, and some accounts already collect flow logs centrally. Applies only to a VPC the platform creates: with existing_vpc_id no flow log is created, as the VPC owner may already capture its traffic."
  type        = bool
  default     = false
}

variable "bedrock_model" {
  description = "Bedrock inference profile ID for the primary model. E.g. us.anthropic.claude-sonnet-4-6"
  type        = string
  default     = "us.anthropic.claude-sonnet-4-6"
}

variable "bedrock_region" {
  description = "AWS region for Bedrock inference and model discovery. Empty uses aws_region. Bedrock API keys are regional, so set this when the key or model access lives outside the deployment region; bedrock_model and model selections must then use this region's geo prefix (us./eu./apac.) or global."
  type        = string
  default     = ""

  validation {
    condition     = var.bedrock_region == "" || can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.bedrock_region))
    error_message = "bedrock_region must be empty or an AWS region name such as us-east-1."
  }
}

variable "bedrock_gateway_url" {
  description = "HTTPS URL of a Bedrock gateway: a gateway that accepts Bedrock InvokeModel requests and authenticates them with a Bearer key in place of AWS credentials. Empty sends inference to Amazon Bedrock. When set, every Bedrock key saved in Keys mode (platform, space or personal) is a gateway key: Claude Code sends inference to this URL with the key as Authorization: Bearer, and OpenCode and Codex are unavailable with a key because they can only call AWS endpoints. bedrock_region, bedrock_model and model selections must name what the gateway serves. IAM mode is not affected."
  type        = string
  default     = ""

  validation {
    condition     = var.bedrock_gateway_url == "" || can(regex("^https://[^\\s/?#@:]+(:[0-9]{1,5})?(/[^\\s?#]*)?$", var.bedrock_gateway_url))
    error_message = "bedrock_gateway_url must be empty or an HTTPS URL with a host name, an optional numeric port and an optional path, without credentials, query or fragment."
  }
}

variable "bedrock_gateway_disable_content_type_guard" {
  description = "Set true only when the Bedrock gateway changes the Content-Type of streamed responses. Claude Code then skips its check that a stream is application/vnd.amazon.eventstream (CLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_GUARD). Prefer a gateway that forwards the header unchanged. Ignored without bedrock_gateway_url."
  type        = bool
  default     = false
}

variable "bedrock_model_aliases" {
  description = "Bedrock model IDs for the aliases opus, sonnet and haiku, for example { haiku = \"eu.anthropic.claude-haiku-5-5\" }. Overrides the built-in targets that workflow blocks naming an alias resolve to, and pins the same aliases in Claude Code for its subagents and background calls. Set every alias your account or gateway does not serve with its default target. An ID that starts with anthropic. gets the geo prefix of the inference region; any other ID, such as one with a global. prefix, is used as written."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for alias in keys(var.bedrock_model_aliases) : contains(["opus", "sonnet", "haiku"], alias)])
    error_message = "bedrock_model_aliases keys must be opus, sonnet or haiku."
  }

  validation {
    condition     = alltrue([for model in values(var.bedrock_model_aliases) : can(regex("^[^\\s]+$", model))])
    error_message = "bedrock_model_aliases values must be non-empty model IDs without whitespace."
  }
}

variable "codex_model" {
  description = "Default Codex-on-Bedrock model id (exact openai.* id, e.g. openai.gpt-5.5) seeded into the cli-models SSM parameter (empty = no pinned default). This only pins a model; it does not enable or select the Codex CLI — use disabled_clis or Admin → Agents to control which CLIs are selectable."
  type        = string
  default     = "openai.gpt-5.5"
}

variable "disabled_clis" {
  description = "Agent CLIs (kiro, claude, opencode, codex) that cannot be selected for new intents. Seeds the disabled-clis SSM parameter on first apply only; afterwards platform admins manage it in Admin → Agents. Empty = every CLI enabled."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for cli in var.disabled_clis : contains(["kiro", "claude", "opencode", "codex"], cli)])
    error_message = "disabled_clis may only contain kiro, claude, opencode, or codex."
  }

  validation {
    condition     = length(distinct(var.disabled_clis)) < 4
    error_message = "At least one agent CLI must stay enabled."
  }
}

variable "aidlc_repo_ref" {
  description = "Pinned ref (commit SHA/tag/branch) of awslabs/aidlc-workflows the seed + AgentCore runtime use. Keep in sync with the seed-blocks lambda."
  type        = string
  default     = "83ed7a812c4024904f2c5e4d744e28077e0a5acd"
}

variable "aidlc_custom_source_gitlab_url" {
  description = "GitLab instance a custom AI-DLC fork release named \"gitlab:<namespace>/<project>\" is imported from (seed-blocks importRelease). An https origin."
  type        = string
  default     = "https://gitlab.com"
  validation {
    condition     = can(regex("^https://[^/?#@]+/?$", var.aidlc_custom_source_gitlab_url))
    error_message = "aidlc_custom_source_gitlab_url must be an https origin, such as https://gitlab.com."
  }
}
variable "aidlc_custom_source_gitlab_token_secret_arn" {
  description = "Optional Secrets Manager secret ARN whose value is a GitLab token with read_api, used to import a custom AI-DLC fork release from a private GitLab project. Empty: only public GitLab projects can be imported."
  type        = string
  default     = ""
  validation {
    condition     = var.aidlc_custom_source_gitlab_token_secret_arn == "" || can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+$", var.aidlc_custom_source_gitlab_token_secret_arn))
    error_message = "aidlc_custom_source_gitlab_token_secret_arn must be empty or a Secrets Manager secret ARN."
  }
}
variable "aidlc_release_pinning" {
  description = "Enable AI-DLC version selection for new intents. Standard deployment prepares the supported catalogs; an explicit \"off\" opts out. Until Stable is selected, the configured baseline remains in use. Existing intents are unaffected."
  type        = string
  default     = "on"

  validation {
    condition     = contains(["on", "off"], var.aidlc_release_pinning)
    error_message = "aidlc_release_pinning must be \"on\" or \"off\"."
  }
}

variable "lane_sync_policy" {
  description = "Initial platform default for when the engine brings the intent branch's latest head into a unit lane: \"none\" (only at merge-back or reconciliation) or \"before-stage\" (merged into the unit branch before each fresh stage of the lane; a conflict leaves the lane as it was). Applied when the setting is first created; afterwards it is managed in Admin settings, and each space may override it."
  type        = string
  default     = "none"
  validation {
    condition     = contains(["none", "before-stage"], var.lane_sync_policy)
    error_message = "lane_sync_policy must be \"none\" or \"before-stage\"."
  }
}
variable "pr_title_tracker_key" {
  description = "Add the Jira issue key of the tracker issue the intent was started from to each intent pull request title: at the end of a Conventional Commits title, as engine commit headers do (\"fix(billing): round invoice totals [ABC-12]\"), and at the start of a title without one (\"[ABC-12] Fix invoice rounding\"). Intents started without a Jira issue have no key."
  type        = bool
  default     = false
}

variable "docker_build_args" {
  description = "Optional arguments for local Docker image builds, such as HTTP_PROXY, HTTPS_PROXY, and NO_PROXY. Sensitive values are hidden in CLI output but remain stored in Terraform state."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "os_packages_epoch" {
  description = "Set to a new value to rebuild the AgentCore and Yjs images built during apply with the distribution's current OS packages, which a local build cache would otherwise keep from the first build. Empty (the default) rebuilds them only when their sources change. The installer's update --refresh-os-packages writes the current UTC ISO week, for example 2026-W48."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = can(regex("^[A-Za-z0-9._:-]{0,64}$", var.os_packages_epoch))
    error_message = "os_packages_epoch must be at most 64 letters, digits, dots, underscores, colons or hyphens."
  }
}

variable "agentcore_image_tag" {
  description = "Tag of a pre-built AgentCore image in its ECR repository (plus <tag>-amd64 when enable_instances_compute is true), built outside OpenTofu. Null builds it during apply."
  type        = string
  default     = null
}

variable "yjs_image_tag" {
  description = "Tag of a pre-built yjs-server image in its ECR repository, built outside OpenTofu. Null builds it during apply."
  type        = string
  default     = null
}

# ---------------------------------------------------------------------------
# AWS WAF (optional)
# ---------------------------------------------------------------------------

variable "enable_waf" {
  description = "Create AWS WAF web ACLs for CloudFront, API Gateway, and Cognito; require the CloudFront origin secret on REST API requests"
  type        = bool
  default     = false
}

variable "waf_allowed_ipv4_cidrs" {
  description = <<-EOT
    IPv4 CIDRs allowed to reach the CloudFront distribution (the app and its API).
    Empty (the default) allows every source. When set, the CloudFront web ACL
    blocks every other source before any other rule, so confirm every user's
    stable egress address first (for example a VPN's). Requires enable_waf.
    IPv6 sources are blocked while it is set.
  EOT
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for cidr in var.waf_allowed_ipv4_cidrs :
      can(cidrhost(cidr, 0)) && !strcontains(cidr, ":")
    ])
    error_message = "Every waf_allowed_ipv4_cidrs entry must be an IPv4 CIDR, such as 203.0.113.10/32."
  }
}

# ---------------------------------------------------------------------------
# Authentication and enterprise federation
# ---------------------------------------------------------------------------

variable "auth_mode" {
  description = "Login methods exposed by the deployment: local Cognito credentials, local plus enterprise SSO, or SSO only."
  type        = string
  default     = "local"

  validation {
    condition     = contains(["local", "hybrid", "sso-only"], var.auth_mode)
    error_message = "auth_mode must be one of: local, hybrid, sso-only."
  }
}

variable "sso_providers" {
  description = "Named OIDC or SAML identity providers federated through the Cognito User Pool."
  type = map(object({
    display_name          = string
    type                  = string
    issuer_url            = optional(string, "")
    client_id             = optional(string, "")
    client_secret_arn     = optional(string, "")
    scopes                = optional(list(string), ["openid", "email", "profile"])
    metadata_url          = optional(string, "")
    metadata_xml          = optional(string, "")
    email_claim           = string
    name_claim            = optional(string, "")
    role_claim            = optional(string, "")
    role_mappings         = optional(map(list(string)), {})
    required_claim_values = optional(list(string), [])
  }))
  default   = {}
  sensitive = true

  validation {
    condition = alltrue([
      for name, provider in var.sso_providers :
      can(regex("^[A-Za-z][A-Za-z0-9_-]{0,31}$", name)) && upper(name) != "COGNITO"
    ])
    error_message = "Every SSO provider name must be 1-32 alphanumeric, underscore, or hyphen characters, start with a letter, and not be COGNITO."
  }

  validation {
    condition = alltrue([
      for provider in values(var.sso_providers) :
      contains(["oidc", "saml"], lower(provider.type))
    ])
    error_message = "Every SSO provider type must be oidc or saml."
  }

}

# Lifetimes of the tokens Cognito issues to the web app after every sign-in,
# local or federated. Lower them when an identity policy caps session length.
variable "auth_access_token_validity_minutes" {
  description = "Lifetime of Cognito access tokens, in whole minutes from 5 to 1440."
  type        = number
  default     = 60
  nullable    = false
}

variable "auth_id_token_validity_minutes" {
  description = "Lifetime of the Cognito ID tokens the web app sends to the REST API and realtime servers, in whole minutes from 5 to 1440."
  type        = number
  default     = 60
  nullable    = false
}

variable "auth_refresh_token_validity_hours" {
  description = "Lifetime of Cognito refresh tokens, in whole hours from 1 to 87600: how long after a sign-in Cognito permits refreshes. It is not a hard session cap: the last ID token stays valid until it expires, so a session, including one of a user removed at the identity provider, can last up to this value plus auth_id_token_validity_minutes (see docs/getting-started/enterprise-sso.md). Null keeps 24 hours when enterprise SSO is enabled and 168 hours (7 days) in local mode."
  type        = number
  default     = null
}

# ---------------------------------------------------------------------------
# Custom domain (optional)
#
# Every public request path — the SPA, /api/*, /ws and /yjs/* — is served by a
# single CloudFront distribution, so a custom domain needs exactly one
# certificate and one distribution change. No API Gateway custom domain is
# involved.
# Enterprise SSO uses a separate Cognito managed-login domain for redirects;
# it does not serve the application. No ALB certificate is involved.
#
# Leaving app_domain empty keeps the deployment on the CloudFront-assigned
# *.cloudfront.net domain and creates no additional resources.
# ---------------------------------------------------------------------------

variable "app_domain" {
  description = "Canonical custom hostname for the application (e.g. aidlc.example.com). Empty serves on the CloudFront *.cloudfront.net domain. Drives the OAuth redirect URIs and the frontend build, so it must be a single value."
  type        = string
  default     = ""

  validation {
    condition     = var.app_domain == "" || can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.app_domain))
    error_message = "app_domain must be a bare lowercase hostname without scheme, port or path (e.g. aidlc.example.com)."
  }
}

variable "app_domain_aliases" {
  description = "Additional hostnames served by the same distribution (e.g. www.aidlc.example.com). Added to the CloudFront aliases and the CORS allowlist, but never used for OAuth redirect URIs — providers match redirect_uri exactly, so only app_domain can be canonical."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.app_domain_aliases : can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", a))])
    error_message = "Every app_domain_aliases entry must be a bare lowercase hostname without scheme, port or path."
  }
}

variable "cors_allow_localhost" {
  description = "Include http://localhost:5173 in the CORS allowlist of the API function responses and the artifacts bucket so the frontend dev server (npm run dev) can call a deployed stack. Defaults to true to keep existing deployments unchanged; false is recommended in production, where nothing needs local frontend development."
  type        = bool
  default     = true
}

variable "acm_certificate_arn" {
  description = "ARN of an existing ACM certificate in us-east-1 covering app_domain and app_domain_aliases. Use this when certificates are managed centrally, imported, or issued from a private CA. Leave empty to have Terraform request and DNS-validate one, which requires route53_zone_id."
  type        = string
  default     = ""

  validation {
    condition     = var.acm_certificate_arn == "" || can(regex("^arn:aws[a-z-]*:acm:us-east-1:[0-9]{12}:certificate/", var.acm_certificate_arn))
    error_message = "acm_certificate_arn must be an ACM certificate ARN in us-east-1 — CloudFront only accepts certificates from that region."
  }
}

variable "route53_zone_id" {
  description = "Route53 hosted zone ID, in this account or, with dns_role_arn, another one. When set, Terraform creates the A/AAAA alias records for app_domain plus app_domain_aliases and, if acm_certificate_arn is empty, the certificate validation records. Leave empty to manage DNS externally and use the dns_target output."
  type        = string
  default     = ""
}

variable "dns_role_arn" {
  description = "IAM role to assume for the Route53 records when route53_zone_id or auth_route53_zone_id is in another account. Empty uses the deployment account's credentials."
  type        = string
  default     = ""

  validation {
    condition     = var.dns_role_arn == "" || can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:role/.+$", var.dns_role_arn))
    error_message = "dns_role_arn must be an IAM role ARN or empty."
  }
}

# ---------------------------------------------------------------------------
# Cognito managed-login domain (optional)
#
# Enterprise SSO redirects through the Cognito managed-login domain, which
# defaults to a generated *.amazoncognito.com prefix. auth_domain provisions a
# custom hostname; auth_domain_active selects it after DNS and IdP preparation.
# Cognito requires the parent of auth_domain to resolve through a DNS A record
# before it accepts the domain; a subdomain of app_domain satisfies that.
# ---------------------------------------------------------------------------

variable "auth_domain" {
  description = "Custom hostname to provision for Cognito managed login (e.g. auth.aidlc.example.com). The generated domain remains active until auth_domain_active is true."
  type        = string
  default     = ""

  validation {
    condition     = var.auth_domain == "" || can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.auth_domain))
    error_message = "auth_domain must be a bare lowercase hostname without scheme, port or path (e.g. auth.aidlc.example.com)."
  }
}

variable "auth_domain_active" {
  description = "Use the provisioned custom domain for login and federation outputs. Set true only after its DNS resolves and the custom OIDC/SAML callback URLs are registered with the IdP. False keeps the generated domain active."
  type        = bool
  default     = false
}

variable "auth_route53_zone_id" {
  description = "Public Route53 hosted zone containing auth_domain. Creates its A/AAAA alias records when both values are set. Independent of the application's route53_zone_id; empty leaves auth DNS externally managed."
  type        = string
  default     = ""
}

variable "auth_certificate_arn" {
  description = "ARN of an issued us-east-1 ACM certificate covering auth_domain. Empty reuses acm_certificate_arn, which must then cover auth_domain as well."
  type        = string
  default     = ""

  validation {
    condition     = var.auth_certificate_arn == "" || can(regex("^arn:aws[a-z-]*:acm:us-east-1:[0-9]{12}:certificate/", var.auth_certificate_arn))
    error_message = "auth_certificate_arn must be an ACM certificate ARN in us-east-1 — Cognito custom domains only accept certificates from that region."
  }
}

variable "enable_native_workspace_storage" {
  description = "Create the encrypted EFS file system for native intent workspaces and mount it on the core AgentCore runtime at /mnt/aidlc. Every session of that runtime sees the mount, and a mount that fails makes every invocation of the runtime fail. Setting it back to false deletes the file system with every workspace on it, and new sessions of that runtime fail while that apply runs"
  type        = bool
  default     = false
}

variable "enable_instances_compute" {
  description = "Enable the AgentCore Instances compute type for managed environments (x86_64 support, EC2 managed instances in this account via capacity providers)"
  type        = bool
  default     = false
}

variable "instances_allowed_instance_types" {
  description = "x86_64 EC2 instance types allowed on the platform-managed capacity providers (burstable t-family is not supported)"
  type        = list(string)
  default     = ["m6i.large"] # burstable (t-family) is not supported by AgentCore Instances
}

variable "instances_allowed_instance_types_arm64" {
  description = "arm64 (Graviton) EC2 instance types allowed on the platform-managed capacity providers. An instance family is built for one architecture only, so arm64 Instances environments need their own list."
  type        = list(string)
  default     = ["m7g.large"]
}

variable "instances_workspace_gib" {
  description = "Size in GiB of the persistent EBS workspace volume attached to every AgentCore Instances session (replaces the fixed 1 GiB session storage of microVMs). Changing it produces a new capacity provider; existing runtimes keep theirs."
  type        = number
  default     = 50

  validation {
    condition     = var.instances_workspace_gib > 0 && floor(var.instances_workspace_gib) == var.instances_workspace_gib
    error_message = "instances_workspace_gib must be a positive whole number of GiB."
  }
}

variable "extra_tags" {
  description = "Additional tags applied to every resource through the providers' default_tags (e.g. organisation-mandated cost allocation, backup or compliance tags). Environment and Project always win."
  type        = map(string)
  default     = {}
}

variable "iam_role_path" {
  description = "Path for every IAM role this deployment creates (e.g. /org/product/), for accounts that require one."
  type        = string
  default     = "/"

  validation {
    condition     = can(regex("^/([A-Za-z0-9+=,.@_-]+/)*$", var.iam_role_path))
    error_message = "iam_role_path must start and end with / (e.g. /org/product/)."
  }
}

variable "iam_permissions_boundary_arn" {
  description = "Permissions boundary for every IAM role this deployment creates, for accounts that require one. Empty sets none."
  type        = string
  default     = ""
}

variable "enable_mcp_gateway" {
  description = "Serve the built-in aidlc MCP tools through AgentCore Gateway (grant-verified per call) instead of the in-runtime MCP server. Requires network_mode = VPC."
  type        = bool
  default     = false
}

variable "notification_events_enabled" {
  description = "Publish best-effort notification events (discussion.message, discussion.resolved, gate.pending, space.created) to the event bus of the platform, for integrations such as chat notifications. See docs/using-the-platform/notification-events.md."
  type        = bool
  default     = false
}

variable "notification_event_bus_name" {
  description = "Name of the event bus of the platform, which every deployment creates and notification events are published to. Empty uses <project_name>-<environment>-events."
  type        = string
  default     = ""

  validation {
    condition     = var.notification_event_bus_name == "" || can(regex("^[A-Za-z0-9._-]{1,256}$", var.notification_event_bus_name))
    error_message = "notification_event_bus_name must be empty or 1-256 characters of A-Z, a-z, 0-9, ., _ and -."
  }
}

variable "notification_event_source" {
  description = "With notification_events_enabled: the EventBridge source the events carry, for rule patterns."
  type        = string
  default     = "collaborative-ai-dlc"

  validation {
    condition     = can(regex("^[A-Za-z0-9._-]{1,256}$", var.notification_event_source)) && !startswith(var.notification_event_source, "aws.")
    error_message = "notification_event_source must be 1-256 characters of A-Z, a-z, 0-9, ., _ and -, and must not start with aws."
  }

  validation {
    condition     = var.notification_event_source != "collaborative-ai-dlc.internal"
    error_message = "notification_event_source must not be collaborative-ai-dlc.internal: the platform publishes its own events to the bus with that source."
  }
}

variable "enable_engine_data" {
  description = "Route the AgentCore engine's data access through grant-verifying services: process state, knowledge graph, methodology catalog, custom-rule and attachment blobs, and intent broadcasts through the engine-data Lambda; Git credentials and custom MCP secrets through the credential broker; provider review operations through the source-control runtime alias. The intents Lambda also signs execution grants. Requires enable_mcp_gateway."
  type        = bool
  default     = false
}

variable "enforce_runtime_grants" {
  description = "Retire the pre-engine-data runtime request shapes at the credential broker: Git credential and agent credential requests then always require the Gateway grant (and invocation accounting). While false, requests that carry the new authority fields are still fully verified, and legacy-shape requests from runtimes started before enable_engine_data are served the legacy way and logged as LEGACY_RUNTIME_REQUEST. Also removes the AgentCore runtime role's direct Neptune, DynamoDB, S3, SSM, websocket and DynamoDB KMS access, its direct-client environment and its grant on the unqualified source-control function (managed environments share the role); turning it off restores them. Turn on only after that count has drained to zero and every core and managed runtime image carries the engine-data client. Requires enable_engine_data."
  type        = bool
  default     = false
}

variable "runtime_mcp_credentials" {
  description = "Custom MCP credential profile. \"allow\" (default) keeps today's behaviour: space and platform custom MCP servers run from the agent runtime with their secrets resolved into it. \"gateway_only\" keeps every custom MCP credential and every direct custom MCP connection out of the runtime microVM: direct servers and their secrets are refused when saved, at launch, at dispatch, by the credential broker and by the runtime, and customer MCP servers are served only as mcp_gateway_custom_targets. Requires enable_mcp_gateway, enable_engine_data and enforce_runtime_grants. Git tokens and model credentials still reach the runtime."
  type        = string
  default     = "allow"

  validation {
    condition     = contains(["allow", "gateway_only"], var.runtime_mcp_credentials)
    error_message = "runtime_mcp_credentials must be \"allow\" or \"gateway_only\"."
  }
}

variable "mcp_gateway_custom_targets" {
  description = "Customer MCP servers (for example Confluence) served behind the AgentCore Gateway as remote MCP targets, keyed by an immutable target name. The Gateway injects each target's credential from an AgentCore Identity credential provider created out of band; the interceptor allows a call only from a stage session whose signed grant matches the target's allow rule (spaces, optional stages, optional tools). Requires enable_mcp_gateway. Field reference and validation: modules/compute/agentcore/variables.tf; how-to: docs/using-the-platform/customer-mcp-servers.md."
  type = map(object({
    endpoint    = string
    description = optional(string)
    auth = object({
      type                    = string
      credential_provider_arn = string
      secret_arn              = string
      scopes                  = optional(list(string), [])
      custom_parameters       = optional(map(string))
      credential_location     = optional(string)
      parameter_name          = optional(string)
      prefix                  = optional(string)
    })
    private_endpoint = optional(object({
      managed_vpc_resource = optional(object({
        vpc_identifier           = string
        subnet_ids               = list(string)
        endpoint_ip_address_type = string
        security_group_ids       = optional(list(string))
        routing_domain           = optional(string)
      }))
      self_managed_lattice_resource = optional(object({
        resource_configuration_identifier = string
      }))
    }))
    allow = object({
      project_ids = list(string)
      stage_ids   = optional(list(string))
      tools       = optional(list(string))
    })
  }))
  default  = {}
  nullable = false
}

variable "alarm_actions" {
  description = "Existing CloudWatch alarm-action ARNs, typically SNS topics, that every platform alarm notifies when it fires and when it recovers. [] sends no alarm notifications. yjs_scaling.alarm_actions, when set, overrides it for the Yjs worker alarm."
  type        = list(string)
  default     = []
  nullable    = false
}
