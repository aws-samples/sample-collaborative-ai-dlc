# Setup

This guide takes you from zero to a running instance of AIDLC Collaborative. The platform requires AWS infrastructure for authentication, APIs, and agent execution, so setup involves both local configuration and cloud deployment.

!!! warning "V1 sprints in v2"

    V1 sprints are view-only in v2. Continue active v1 work with the frozen [v1.1.0 release](https://github.com/aws-samples/sample-collaborative-ai-dlc/releases/tag/v1.1.0), then upgrade after the sprint is complete.

## Managed installation

Download and inspect the installer, then run it with your AWS profile, region, environment, and first administrator:

```bash
curl -fsSLo /tmp/aidlc-install.sh \
  https://raw.githubusercontent.com/aws-samples/sample-collaborative-ai-dlc/main/scripts/install.sh
less /tmp/aidlc-install.sh
bash /tmp/aidlc-install.sh install \
  --profile <aws-profile> \
  --region <aws-region> \
  --environment dev \
  --admin <administrator-email>
```

For a managed install or update behind an HTTP proxy, export the proxy settings
before downloading or running the installer:

```bash
export HTTP_PROXY=http://proxy.example.com:8080
export HTTPS_PROXY=http://proxy.example.com:8080
export NO_PROXY=localhost,127.0.0.1

curl -fsSLo /tmp/aidlc-install.sh \
  https://raw.githubusercontent.com/aws-samples/sample-collaborative-ai-dlc/main/scripts/install.sh
bash /tmp/aidlc-install.sh install \
  --profile <aws-profile> \
  --region <aws-region> \
  --environment dev \
  --admin <administrator-email>
```

Terraform providers are kept in `terraform-plugin-cache` under the XDG data
directory, so a new checkout does not download them again. Set
`TF_PLUGIN_CACHE_DIR` to use another cache directory. The directory should
not be shared by Terraform runs that happen at the same time. Old provider
versions are not pruned, and the deployed checkout links its providers from
the cache: after deleting it, the installer cannot read that checkout's
Terraform outputs. Initialize the deployed checkout again, with the AWS
credentials of the installation, before the next installer command (drop
`AWS_PROFILE` when it uses the default credentials):

```bash
data="${XDG_DATA_HOME:-$HOME/.local/share}/collaborative-ai-dlc"
mkdir -p "$data/terraform-plugin-cache"
AWS_PROFILE=<aws-profile> TF_PLUGIN_CACHE_DIR="$data/terraform-plugin-cache" \
  terraform -chdir="$(readlink "$data/current")/terraform" init
```

With a custom `TF_PLUGIN_CACHE_DIR`, use that directory instead.

The installer passes non-empty standard proxy variables, including lowercase
variants, to both Docker Buildx builds. It adds no proxy build arguments in a
non-proxy environment. Set `TF_VAR_docker_build_args` to a JSON object to
override auto-detection. These values are hidden in Terraform CLI output but
remain in saved plans and Terraform state, so protect both and keep the backend
encrypted and access-restricted.

The password prompt is silent and the permanent password is never stored. The installer keeps immutable tagged checkouts under the XDG data directory, keeps Terraform configuration under the XDG config directory, and only changes `current` after infrastructure, administrator setup, and frontend deployment all succeed.

The data directory also keeps the last frontend build (`frontend-build`). An update reuses it, without `npm ci` and the build, when the committed frontend sources, the root `package.json` (the version shown in the app), the generated settings, the branding assets, the `VITE_*` environment and the Node.js version are all unchanged; a checkout with local changes always builds. It holds one build, is kept after `destroy`, and is safe to delete. A standalone `scripts/deploy-frontend.sh` run reuses a build only when `AIDLC_FRONTEND_BUILD_CACHE` names such a directory.

Use the same script to inspect or update the deployment:

```bash
bash /tmp/aidlc-install.sh status
bash /tmp/aidlc-install.sh versions
bash /tmp/aidlc-install.sh update
```

Preview and stable tags are listed by default. Install and update select the highest version by SemVer precedence unless `--version` is explicit; stable `2.0.0` supersedes `2.0.0-preview0`. Downgrades still require `--allow-downgrade`.

`update` stops with `Already on AI-DLC v<version>.` when the release is unchanged. To change a Terraform variable of a managed deployment, edit `${XDG_CONFIG_HOME:-~/.config}/collaborative-ai-dlc/terraform/environments/<environment>.tfvars` and deploy it with `--reapply`, which also deploys an unchanged release:

```bash
bash /tmp/aidlc-install.sh update --reapply
```

The installer keeps `environment`, `aws_region` and the custom-domain values in that file equal to its own configuration, so change those through its options.

### Test an unreleased branch

Testers can explicitly track a branch, such as `main`, before a release tag exists. Replace `<branch>` in both places:

```bash
curl -fsSLo /tmp/aidlc-install.sh \
  https://raw.githubusercontent.com/aws-samples/sample-collaborative-ai-dlc/<branch>/scripts/install.sh

bash /tmp/aidlc-install.sh install \
  --ref <branch> \
  --profile <aws-profile> \
  --region <aws-region> \
  --environment branch-test \
  --admin <administrator-email>
```

This is a non-release mode. The installer resolves the branch to an immutable commit snapshot, records the tracked branch, and follows newer branch commits when `update` runs. Normal installations continue to require immutable version tags.

### AWS WAF

[AWS WAF](https://docs.aws.amazon.com/waf/latest/developerguide/waf-chapter.html) (Web Application Firewall) is optional and disabled by default.
To create web ACLs for CloudFront, the REST API Gateway stage, and the Cognito user pool, set:

```hcl
enable_waf = true
```

The ACLs use the AWS-managed Common Rule Set, Known Bad Inputs, and Amazon IP Reputation rule groups.
With `enable_waf = true`, the shared regional ACL also blocks application REST API requests with a missing or incorrect `X-Origin-Verify` header, including direct requests with a valid Cognito JWT. The rule checks URL-decoded paths containing `/api`, which covers every application REST route with or without the stage prefix. Cognito's supported login and token paths do not match this condition, so they do not require the header. CloudFront injects the generated secret for every request to the REST API origin, including OPTIONS preflight and OAuth callbacks. A correct header continues through the managed rules and existing authentication and application authorization checks.

This retains two ACLs: one for CloudFront and one shared by API Gateway and Cognito. The origin check adds one WAF rule (currently $1/month, prorated hourly), with no additional ACL or managed rule groups. New REST routes must remain under `/api` or the rule's path scope must be updated.

With `enable_waf = false` (the default), no WAF ACLs or origin-header restriction are enforced. Direct REST API requests remain available with the existing authentication and authorization controls. The WebSocket API is unaffected by the REST API origin check.

This is a secret-based access restriction: the REST API endpoint remains public, and anyone who obtains the secret can satisfy the origin check. Keep Terraform state and access to the CloudFront/WAF configuration restricted. The secret is not included in the frontend bundle. WAF request sampling is disabled and WAF request logging is not configured; if you enable WAF logging separately, redact the `x-origin-verify` header.

Test them with representative traffic before production and review [AWS WAF pricing](https://aws.amazon.com/waf/pricing/).
A commented IP allow-list rule example is included in `terraform/modules/security/waf/main.tf`.

#### Building-block bodies

Building-block bodies are methodology markdown and sensor scripts. They legitimately contain what two Common Rule Set rules treat as attacks in a request body: relative links such as `../templates/foo.md` (`GenericLFI_BODY`) and HTML comments and tags (`CrossSiteScripting_BODY`). So both ACLs count those two rules and add two rules after the Common Rule Set:

- `LabelBlockWrites` labels a block create (`POST /api/blocks/{type}`) or update (`PUT /api/blocks/{type}/{id}`), with `{type}` matched in any case as the API accepts it. On the regional ACL the API Gateway stage prefix (`/<stage>/api/...`) is allowed too.
- `BlockBodyContentOutsideBlockWrites` blocks any request that matched one of the two rules and isn't labelled.

The two rules still block in every other request body, and the other body rules (`GenericRFI_BODY`, `EC2MetaDataSSRF_BODY`) block everywhere. A block write still goes through every other managed rule, and needs the `platform-admin` group. The two rules add to the ACLs' monthly rule charge.

### API access log identity

API Gateway writes one JSON line per REST API request to the CloudWatch log group `/aws/apigateway/<project_name>-rest-api-<environment>`, kept for 30 days in `prod` and 7 days elsewhere. The default fields are the request ID, source IP, IAM caller and user, request time, method, resource path, status, protocol and response length. The user who made a request is not among them.

Set `api_access_log_identity = true` to add two fields from the Cognito authorizer:

- `sub`: the caller's Cognito user ID, a pseudonymous personal identifier. It links a request to a user without a second log source.
- `clientId`: the app client of an access token, for API clients that use one. It is empty (`-`) for the ID tokens the web application sends, and for routes without the Cognito authorizer.

The default is `null`: enabled when `environment` is `prod`, disabled otherwise, so updating an existing `prod` deployment starts recording `sub`. Set it to `false` to keep the previous format. The flag never adds email addresses, usernames or tokens. The log group uses CloudWatch Logs default encryption, and any principal allowed to read CloudWatch Logs in the account can read it: restrict that access and apply your personal-data retention rules to it.

### VPC flow logs

VPC flow logs are optional and disabled by default. To publish flow logs for all VPC traffic (accepted and rejected) to the CloudWatch Logs group `/aws/vpc/<project_name>-flow-logs-<environment>`, set:

```hcl
enable_vpc_flow_logs = true
```

For a managed installation, add it to the environment `.tfvars` file and deploy it with `update --reapply`, as described above.

The log group keeps records for 7 days (30 in `prod`). CloudWatch Logs bills the ingestion per GB and the stored records until they expire, and the volume grows with the number of flows: a lightly used test deployment produced about 0.08 GB per day, and busier deployments produce more. Review [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) (vended logs) before enabling it. Leave it disabled when the account already collects flow logs centrally. Setting it back to `false` removes the flow log, its delivery role and its log group, including the records already delivered.

### Custom domain

Entirely optional. Without it the application is served on the CloudFront-assigned `*.cloudfront.net` domain, which needs no certificate and no DNS.

Every public path — the SPA, `/api/*`, `/ws` and `/yjs/*` — is served by a single CloudFront distribution, so a custom domain needs exactly one certificate and one distribution change. There is no API Gateway custom domain or load balancer certificate to configure. Enterprise SSO uses a separate Cognito managed-login domain for federation; it does not serve the application.

The certificate **must be in `us-east-1`** regardless of the deployment region, because CloudFront accepts viewer certificates from no other region.

#### Bring your own certificate

For centrally managed, imported, wildcard or private-CA certificates, and for DNS that lives outside Route53 or in another AWS account. The certificate must already be `ISSUED`.

```bash
bash /tmp/aidlc-install.sh install \
  --profile <aws-profile> \
  --region <aws-region> \
  --environment dev \
  --admin <administrator-email> \
  --domain aidlc.example.com \
  --certificate-arn arn:aws:acm:us-east-1:111122223333:certificate/<id>
```

The installer prints the DNS records to create when it finishes. Add `--hosted-zone-id` alongside `--certificate-arn` to keep your own certificate but let Terraform manage the records.

#### Terraform-managed certificate

Requires the Route53 hosted zone to be in the same account. Terraform requests the certificate, publishes the validation records, waits for issuance, and creates the A/AAAA alias records.

```bash
bash /tmp/aidlc-install.sh install \
  --profile <aws-profile> \
  --region <aws-region> \
  --environment dev \
  --admin <administrator-email> \
  --domain aidlc.example.com \
  --hosted-zone-id Z1234567890ABC
```

#### Multiple hostnames

Additional hostnames for the same deployment use `--domain-alias`, repeated as needed:

```bash
  --domain aidlc.example.com \
  --domain-alias www.aidlc.example.com
```

`--domain` is canonical: it is the hostname used for the OAuth redirect URIs and baked into the frontend build, so there can only be one. Aliases are additional names CloudFront answers on. The CloudFront domain also keeps working, which is useful when DNS is misconfigured.

Before touching AWS the installer verifies that the certificate is in `us-east-1`, is `ISSUED`, and covers every hostname (wildcards included); that the hosted zone exists and contains every hostname; and that no other CloudFront distribution already claims the hostnames. Each of these would otherwise fail several minutes into a distribution update.

The same flags work on `update`, and `--no-domain` removes a configured domain.

#### Without the installer

Invoking `deploy-terraform.sh` and `deploy-frontend.sh` directly works the same way — set the variables in your environment's `.tfvars` instead of passing flags:

```hcl
# terraform/environments/dev.tfvars
app_domain         = "aidlc.example.com"
app_domain_aliases = ["www.aidlc.example.com"] # optional

# Supply either of the next two, or both. With only a certificate ARN you
# manage DNS yourself; with only a zone ID Terraform requests the certificate
# as well; with both it uses your certificate and manages the records.
acm_certificate_arn = "arn:aws:acm:us-east-1:111122223333:certificate/<id>"
route53_zone_id     = ""
```

Then apply and rebuild the frontend, **in that order**:

```bash
./scripts/deploy-terraform.sh dev
./scripts/deploy-frontend.sh dev
```

Both steps are required. Terraform updates the distribution, the OAuth redirect URIs and the CORS allowlists; the frontend then has to be rebuilt because its endpoint URLs are inlined into the bundle at build time. `deploy-terraform.sh` prints the DNS records to create when `route53_zone_id` is empty.

To override without editing the file — useful for CI, throwaway environments, or trying a hostname before committing to it — pass `--var`, repeated per variable:

```bash
./scripts/deploy-terraform.sh dev \
  --var app_domain=aidlc.example.com \
  --var route53_zone_id=Z1234567890ABC
```

!!! warning "`TF_VAR_*` environment variables do not work here"

    Terraform ranks `-var-file` **above** `TF_VAR_*`, so any key present in your tfvars silently wins over the environment variable. Since `dev.tfvars.example` ships `app_domain = ""`, a copied tfvars always contains it — `TF_VAR_app_domain=…` would be ignored with no warning. `--var` is passed as `-var`, which does outrank the file.

`--var` applies at plan time only; a saved plan already has its variables resolved, so combining it with `--phase apply` is rejected rather than silently ignored. With `--phase plan` the override is baked into the plan file and carried through to the apply:

```bash
./scripts/deploy-terraform.sh dev --phase plan --plan-file /tmp/aidlc-dev.tfplan \
  --var app_domain=aidlc.example.com --var route53_zone_id=Z1234567890ABC
./scripts/deploy-terraform.sh dev --phase apply --plan-file /tmp/aidlc-dev.tfplan
```

Keep `environment`, `project_name` and `aws_region` in the tfvars. The retired-v1-runtime cleanup step reads those three from the file directly and would not see a `--var` override.

!!! warning "A production environment must be named exactly `prod`"

    Terraform selects production behaviour by comparing `environment` to the literal string `prod`. That single value controls, among others: two NAT gateways for high availability instead of one, 30-day CloudWatch log retention instead of 7, the caller's Cognito user ID in the REST API access log, larger Yjs collaboration containers, immutable ECR repositories, 90-day S3 lifecycle rules, `force_destroy = false` on every bucket, DynamoDB, Neptune and Cognito user pool deletion protection, a required final Neptune snapshot, and the refusal of `scripts/destroy.sh` to run.

    A near-miss name such as `production`, `prd`, or `prod-us` is treated as **non-production**: the hardening is silently disabled and the buckets become force-destroyable. Name the production environment `prod` and nothing else.

Note that `deploy-frontend.sh` takes no `--var`: it reads Terraform outputs, so it always reflects whatever was actually applied.

!!! warning "The installer's preflight checks do not run on this path"

    Terraform verifies that the variable combination is coherent and that the certificate ARN is in `us-east-1`, but it cannot check the certificate's status, what hostnames it covers, or whether another CloudFront distribution already claims your hostname. Those failures surface several minutes into the apply — or, for a certificate still pending validation, never fail and simply never work.

    Verify by hand first:

    ```bash
    # Must be ISSUED, and the names must cover every hostname
    # (a wildcard covers one label: *.example.com matches a.example.com only).
    aws acm describe-certificate \
      --certificate-arn arn:aws:acm:us-east-1:111122223333:certificate/<id> \
      --region us-east-1 \
      --query 'Certificate.{Status:Status,Names:SubjectAlternativeNames}'

    # Your hostname must not appear here — CloudFront aliases are globally unique.
    aws cloudfront list-distributions \
      --query 'DistributionList.Items[].{Id:Id,Aliases:Aliases.Items}' \
      --output table

    # If using route53_zone_id, the zone must contain every hostname.
    aws route53 get-hosted-zone --id Z1234567890ABC --query 'HostedZone.Name'
    ```

To review the plan before applying — worth doing when adding or removing a domain, since it changes the distribution, the environment variables of every Lambda that handles OAuth or returns CORS headers, and the artifacts bucket CORS rules:

```bash
./scripts/deploy-terraform.sh dev --phase plan --plan-file /tmp/aidlc-dev.tfplan
./scripts/deploy-terraform.sh dev --phase apply --plan-file /tmp/aidlc-dev.tfplan
```

Removing a domain is the same edit in reverse: clear all four values back to `""` / `[]`, then run both scripts again. All four have to go together — a leftover certificate ARN or zone ID with an empty `app_domain` is rejected at plan time, on the assumption that it is a half-finished edit rather than an intent to configure a certificate for nothing. Via `--var` that means:

```bash
./scripts/deploy-terraform.sh dev \
  --var app_domain= \
  --var 'app_domain_aliases=[]' \
  --var acm_certificate_arn= \
  --var route53_zone_id=
```

Removing or renaming a domain whose certificate Terraform owns takes about five minutes longer than the distribution update alone. CloudFront releases a certificate asynchronously, so ACM still reports it as in use for a while after the distribution reports `Deployed`, and deleting it too early fails. The apply waits that out before deleting. A supplied `acm_certificate_arn` is never deleted by Terraform and so is not affected.

#### External DNS

Terraform only manages records when `--hosted-zone-id` is given. Otherwise create them yourself, pointing at the value the installer prints:

```bash
terraform -chdir=terraform output -raw dns_target
```

Use an alias/ANAME record where your provider supports it and a CNAME otherwise. Apex domains require alias records — a CNAME is not valid there. Both `A` and `AAAA` are needed because the distribution is IPv6-enabled. CloudFront accepts the hostname as soon as the certificate covers it, so the apply succeeds before the records exist; the deployment is simply unreachable on that hostname until they are published.

#### Adding a domain to a running deployment

Setting the domain at initial install avoids all of the following. On an existing deployment:

1. Obtain a `us-east-1` certificate covering the hostname, `ISSUED`.
2. Run `update` with the domain flags. The CloudFront distribution update takes 5–15 minutes.
3. Create the DNS records if you manage DNS yourself.
4. The frontend is rebuilt and redeployed automatically — the endpoint URLs are inlined at build time, so a Terraform apply alone is not enough.
5. Update the **Authorization callback URL** in every configured OAuth provider to the new hostname. GitHub App mode needs no change.
6. **Every GitLab connection must be reauthorized.** GitLab requires `redirect_uri` on the refresh-token grant and it must match the original authorization request, so changing the canonical hostname invalidates all stored GitLab refresh tokens. GitHub OAuth tokens and Jira connections are unaffected.

`update --no-domain` reverses the change. The CloudFront domain never changes, so it remains a working entry point throughout.

### Enterprise SSO

OIDC and SAML federation, including Microsoft Entra ID and Okta, is configured
at deployment time rather than in the Admin UI. See [Enterprise SSO](enterprise-sso.md)
for the installer bootstrap sequence, provider files, and authoritative role
mapping.

### Adopt an existing v1 deployment

The existing checkout must contain its environment's `.tfvars` and `.s3.tfbackend` files:

```bash
bash /tmp/aidlc-install.sh adopt \
  --source /path/to/existing-v1-checkout \
  --environment dev \
  --profile <aws-profile> \
  --admin <existing-administrator-email>

bash /tmp/aidlc-install.sh update --version 2.1.0
```

The update backs up Terraform state and rejects plans that unexpectedly destroy Cognito, Neptune, S3, or persistent DynamoDB resources. Retiring the v1 ECS agent runtime and agent-pool table is expected. The existing administrator receives `platform-admin`. If an update fails, `current` still points to the previous working release.

## Advanced manual installation

Clone the repository and set the AWS profile and region independently from the logical deployment environment:

```bash
git clone https://github.com/aws-samples/sample-collaborative-ai-dlc.git
cd sample-collaborative-ai-dlc
export AWS_PROFILE=<aws-profile>
export AWS_REGION=<aws-region>
```

Bootstrap creates `terraform/environments/dev.s3.tfbackend`. The environment argument is `dev`, not the AWS profile:

```bash
./scripts/bootstrap.sh dev
cp terraform/environments/dev.tfvars.example terraform/environments/dev.tfvars
# Set aws_region = "<aws-region>" in dev.tfvars.
# For static provider egress IPs, set lambda_vpc_scope = "public-egress".
# To place every Lambda in the VPC, set lambda_vpc_scope = "all".
# For a custom domain, also set app_domain plus either acm_certificate_arn or
# route53_zone_id — see "Custom domain → Without the installer" above.
./scripts/deploy-terraform.sh dev
./scripts/deploy-frontend.sh dev
```

Unlike the managed installer, nothing here rewrites `dev.tfvars` for you — it is yours to edit, and the scripts only read it.

To review a saved plan before applying:

Export proxy variables before running `--phase plan`. Terraform resolves
`TF_VAR_docker_build_args` while planning and stores the value in the saved
plan, so exporting or changing proxy variables before `--phase apply` has no
effect.

```bash
./scripts/deploy-terraform.sh dev --phase plan --plan-file /tmp/aidlc-dev.tfplan
./scripts/deploy-terraform.sh dev --phase apply --plan-file /tmp/aidlc-dev.tfplan
```

The plan is rejected if it would destroy a Cognito user pool, Neptune cluster, S3 bucket, or DynamoDB table. The check runs in both phases, so a saved plan is re-inspected before it is applied.

Manual deployments honor the same proxy variables documented for the managed
installer. You can also define `docker_build_args` in the `.tfvars` file.

The deployment takes 15-30 minutes. Neptune DB cluster creation takes the longest.

These environment variables are useful when iterating:

| Variable              | Effect                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `AIDLC_SKIP_NPM_CI=1` | Skips the root `npm ci` before planning. Saves a lot of time on repeat runs when dependencies are current. |
| `AIDLC_KEEP_PLAN=1`   | Keeps the plan file after a successful apply instead of deleting it.                                       |
| `AIDLC_TFVARS_FILE`   | Path to an alternative `.tfvars`, overriding the `<environment>.tfvars` convention.                        |
| `AIDLC_BACKEND_FILE`  | Path to an alternative `.s3.tfbackend`.                                                                    |
| `AIDLC_CONFIG_DIR`    | Directory holding `environments/`, if you keep Terraform configuration outside the checkout.               |

With `lambda_vpc_scope = "public-egress"` or `"all"`, the deployment summary prints the NAT addresses to add to provider allow-lists. Development environments expose one address and production environments expose two; allow-list every address printed. See [Git and Tracker Integration → Static egress IPs](../using-the-platform/git-integration.md#static-egress-ips) for details.

For infrastructure-only changes that do not modify the upstream AI-DLC pin,
baseline blocks, or default workflow, skip the post-apply reseed:

```bash
./scripts/deploy-terraform.sh dev --skip-seed
```

After Terraform applies, the deployment script initializes the scoped agent
authentication inventory on both fresh installs and upgrades. This idempotent
step also runs with `--skip-seed`; a failure fails deployment. If you apply
Terraform directly, follow the [inventory initialization instructions](../development/agent-authentication-foundation.md#scoped-reviews)
before saving personal or space credentials.

### Public ECR base-image authentication

Container builds use the existing digest-pinned Public ECR Node images.
`deploy-terraform.sh` automatically runs `scripts/with-public-ecr-auth.mjs`
for `--phase all` and `--phase apply`; a separate plan does not request a token.
The wrapper requests a fresh token in `us-east-1` using the current deployment
identity, so that identity needs the
[Public ECR permissions](prerequisites.md#public-ecr-permissions-for-container-builds).

The wrapper creates a temporary Docker config with restrictive permissions and
passes its directory as `DOCKER_CONFIG` for the deployment subprocess. The
locked Terraform Docker provider's Buildx path reads this config for its
BuildKit auth session, covering AgentCore ARM64, optional AgentCore AMD64, and
Yjs AMD64. Terraform's existing private ECR `registry_auth` still handles image
pushes. Existing Docker contexts, proxy settings and other registry helpers are
retained; only Public ECR uses the fresh token. The caller's Docker config is
unchanged. The temporary config is removed on completion, failure, SIGINT or
SIGTERM; a forced kill or host loss can bypass cleanup, so use an ephemeral
runner or clean abandoned `aidlc-public-ecr-*` temporary directories.

Before running the deployment command, the wrapper checks authenticated GET
access to the exact manifests named in both Dockerfiles. This catches missing
permissions, expired/invalid authentication and manifest-access failures before
apply. It does **not** download or verify every layer, validate platform
execution, warm the builder cache, or prove connectivity from a separate builder.
It does not retry Terraform apply.

For direct Terraform use, wrap the saved-plan apply explicitly:

```bash
node scripts/with-public-ecr-auth.mjs "$PWD" -- \
  terraform -chdir=terraform apply /tmp/aidlc-dev.tfplan
```

AWS documents a separate unauthenticated data allowance; a `429 Data limit
exceeded` response is not necessarily a short burst of requests. Authentication
removes reliance on anonymous pulls but cannot guarantee freedom from account
or service limits. If authenticated pulls still encounter limits, record which
identity and build failed, check the applicable
[Public ECR quotas](https://docs.aws.amazon.com/AmazonECR/latest/public/public-service-quotas.html),
and evaluate a separately approved private ECR mirror or pull-through cache.
That requires repository/cache permissions, lifecycle and cost decisions, and
verification of the pinned image digests for each architecture. This deployment
does not provision a mirror or fall back to anonymous Docker Hub pulls.

### Pre-built container images

By default Terraform builds the AgentCore and Yjs images during apply. To build
them elsewhere (for example in CI, so they can be scanned before they deploy),
push them to the deployment's ECR repositories and set their tags:

```hcl
# terraform/environments/dev.tfvars
agentcore_image_tag = "1.2.3"
yjs_image_tag       = "1.2.3"
```

| Image     | Repository                   | Build context        | Dockerfile                     | Platform                                                       |
| --------- | ---------------------------- | -------------------- | ------------------------------ | -------------------------------------------------------------- |
| AgentCore | `<project>-agentcore-<env>`  | `lambda/`            | `lambda/agentcore/Dockerfile`  | `linux/arm64`, plus `linux/amd64` as `<tag>-amd64` (see below) |
| Yjs       | `<project>-yjs-server-<env>` | `lambda/yjs-server/` | `lambda/yjs-server/Dockerfile` | `linux/amd64`                                                  |

- With `enable_instances_compute = true`, also push the AgentCore amd64 image
  as `<tag>-amd64`.
- Each tag is resolved to its digest, and both images deploy by digest, so
  moving a tag later does not change a running deployment. Treat the tags as
  write-once: published environment revisions pin the AgentCore digest, and the
  AgentCore repository has no lifecycle policy (see issue #427).
- Plan fails if a tag is missing from its repository, so push the images
  before planning. Terraform creates the repositories, so a new environment
  needs one apply with the defaults (or a targeted apply of the two
  `aws_ecr_repository` resources) before switching to pre-built images.
- Leaving either variable unset (`null`) keeps the build during apply.

### Bootstrap the first platform administrator

The **Admin** page (user management, agent settings and default models, provider OAuth/App configuration, migrations) and workflow/building-block authoring require the **`platform-admin`** role. For local Cognito users, bootstrap the first administrator via the CLI (users must sign out and back in to pick up the group); afterwards, additional local admins can be granted or revoked in the UI under **Admin → Users**:

```bash
aws cognito-idp admin-add-user-to-group \
  --user-pool-id $(terraform -chdir=terraform output -raw user_pool_id) \
  --username <username> \
  --group-name platform-admin
```

Federated roles are mapped from the external IdP and cannot be changed in this
UI or with downstream Cognito group membership. See
[Enterprise SSO → Role and access mapping](enterprise-sso.md#role-and-access-mapping).

### Local user passwords

Users who sign in with a local Cognito account (`auth_mode` `local` or `hybrid`) manage their own password. Federated users manage theirs at the identity provider: Account Settings does not offer them a password change, and in `hybrid` mode the reset page tells them to use their identity provider.

- **Account Settings → Sign-in password** changes the password of the signed-in user. It requires the current password.
- **Forgot password?** on the sign-in page emails a verification code and sets a new password with it. An unknown address gets the same "code sent" response as an account with a verified email. An account without a verified email address gets an error that says so, which also confirms that the account exists.

New passwords must meet the user pool policy: at least 12 characters with lowercase and uppercase letters, a number, and one of Cognito's special characters.

A reset needs a verified email address. The installer creates the first administrator with one; when you create users with `aws cognito-idp admin-create-user`, set `email_verified=true`. After an operator runs `aws cognito-idp admin-reset-user-password`, Cognito emails the user a code, and their next sign-in with the old password opens the reset flow; **I already have a code** enters that code without requesting another one.

Codes are sent with Cognito's default email sender (`email_sending_account = "COGNITO_DEFAULT"`), which Amazon Cognito limits to 50 messages a day per account, invitations included. The auth module does not configure Amazon SES for the user pool, so that limit applies to every reset; once it is reached, reset requests fail until the quota resets.

### Configure provider OAuth apps

The platform integrates with external providers as code hosts (GitHub, GitLab, Bitbucket, Azure Repos, AWS CodeCommit) and issue trackers (GitHub Issues, GitLab Issues, Azure Boards, Jira Cloud) so an intent can be started from a tracker issue or work item. For each OAuth provider you want to enable, register an OAuth app and paste the credentials into **Admin → Trackers** (GitHub Issues, GitLab, Jira) or **Admin → Source Control** (Bitbucket, Azure Repos, GitHub App) in the deployed app. CodeCommit needs no OAuth app and no secret: a platform admin sets one shared connection to an IAM role in the repository account, and every space uses it (see [CodeCommit](#codecommit-code-host) below).

For GitHub and GitLab a single OAuth app serves both the code host and that provider's issue tracker. Azure Boards uses the space's delegated Azure Repos connection. Bitbucket registers a single OAuth app for repository access (code host only). Jira Cloud is a tracker only. All providers are optional — skip a section if you don't need that provider; the corresponding **Connect** buttons in the UI stay disabled with a hint pointing to this admin panel.

`<your-app-domain>` below is the deployment's canonical hostname: the custom domain when one is configured, otherwise the CloudFront domain. The Admin page shows it at the top and each provider's setup guide shows the exact callback URL to paste, so copying from there is safer than assembling it by hand. Retrieve it directly with:

```bash
terraform -chdir=terraform output -raw application_domain
```

#### GitHub (code host + GitHub Issues)

Configure OAuth and GitHub App independently. They remain enabled simultaneously, and each space chooses its authentication type.

For **GitHub OAuth**:

1. Open [GitHub Developer Settings → OAuth Apps → New OAuth App](https://github.com/settings/developers).
   Choose an **OAuth App**, _not_ a GitHub App — this mode expects OAuth App semantics.
2. Set:
   - **Homepage URL**: `https://<your-app-domain>`
   - **Authorization callback URL**: `https://<your-app-domain>/github/callback`
3. Copy the **Client ID** and generate a **Client Secret**.
4. In the deployed app, sign in and open **Admin → Trackers → GitHub Issues**. Paste both values and click **Save**.

The connection requests `repo`, `workflow`, and `read:user`. Existing users must click **Reauthorize GitHub** after upgrading from a version that did not request `workflow`; GitHub requires that scope before the engine can push changes under `.github/workflows/`.

For **GitHub App**:

1. Create a [GitHub App](https://github.com/settings/apps) with repository permissions **Contents: Read & write**, **Pull requests: Read & write**, **Issues: Read & write**, and metadata read access. No callback URL or webhook is needed. **Workflows: Read & write** is recommended but optional — without it a binding still verifies, but the agent cannot create or modify files under `.github/workflows/` and the space settings page shows a warning.
2. Generate a **private key** (PEM) and note the **App ID**.
3. Install the App on each personal account or organization whose repositories spaces may bind.
4. In the deployed app, open **Admin → Source Control → GitHub**, paste the App ID and private key, then click **Save**. Installation IDs are discovered per repository when a space is bound.

### Space-bound source control

Existing spaces must be explicitly bound by an Owner before intents can run against their repositories. During a credential incident, invalidate the affected space bindings (or revoke the token at the provider) — unbound or invalid bindings block repository-backed starts via the launch guard.

#### GitLab (code host + GitLab Issues)

1. Open [GitLab → User Settings → Applications](https://gitlab.com/-/user_settings/applications) → **Add new application**.
2. Set:
   - **Redirect URI**: `https://<your-app-domain>/gitlab/callback`
   - **Scopes**: `api` and `read_user`
   - Leave **Confidential** enabled.
3. Save, then copy the **Application ID** (Client ID) and **Secret**.
4. In the deployed app, sign in and open **Admin → Trackers → GitLab Issues**. Paste both values and click **Save**.

GitLab's `api` scope includes repository writes, including changes to `.gitlab-ci.yml`; there is no separate workflow-file scope. Connections missing `api` are reported as requiring reauthorization.

#### CodeCommit (code host)

Nothing to register and no secret to store, and no per-user step: one platform admin sets a single shared connection and every space uses it. Two roles are involved.

**The AWS admin, in the repository account**, creates one IAM role the platform assumes, and tags each repository to share. Terraform gives the credential broker, the source-control API and the `codecommit` connector Lambda permission to `sts:AssumeRole` **only when an `aidlc:*` external ID is presented**, and publishes those three execution role ARNs:

```bash
terraform -chdir=terraform output -raw codecommit_platform_principals
```

The principals, the deployment external ID (`aidlc:<uuid>`, created once by Terraform, never by the app), the trust policy and the permissions policy are all shown on **Admin → Source Control → AWS CodeCommit**, each with a copy button. Create the role in the repository account with:

- a **trust policy** naming those three principals and the external ID (same for every space — there is no per-user external ID any more):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "AWS": [
          "<credential-broker-role-arn>",
          "<source-control-role-arn>",
          "<codecommit-connector-role-arn>"
        ]
      },
      "Action": "sts:AssumeRole",
      "Condition": { "StringEquals": { "sts:ExternalId": "aidlc:<uuid>" } }
    }
  ]
}
```

- a **permissions policy** that keeps `codecommit:ListRepositories` on `"*"` (the only resource that action accepts) and gates every repository action on the `aidlc` tag. Do not grant `codecommit:*`: the platform never creates, renames or deletes a repository. The platform also narrows every call to a single repository ARN with a session policy, so the role policy is only the outer bound. The end-user side is described in [Git integration → CodeCommit](../using-the-platform/git-integration.md#codecommit).

<!-- codecommit-permissions-policy: generated by codeCommitTagPermissionsPolicy() in lambda/shared/codecommit-role.js; a test keeps it in sync -->

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListRepositoriesInAccount",
      "Effect": "Allow",
      "Action": "codecommit:ListRepositories",
      "Resource": "*"
    },
    {
      "Sid": "UseTaggedRepositories",
      "Effect": "Allow",
      "Action": [
        "codecommit:GitPull",
        "codecommit:GitPush",
        "codecommit:GetRepository",
        "codecommit:GetBranch",
        "codecommit:ListBranches",
        "codecommit:GetFolder",
        "codecommit:GetFile",
        "codecommit:GetBlob",
        "codecommit:GetCommit",
        "codecommit:GetDifferences",
        "codecommit:GetMergeOptions",
        "codecommit:GetMergeCommit",
        "codecommit:GetMergeConflicts",
        "codecommit:ListPullRequests",
        "codecommit:GetPullRequest",
        "codecommit:GetCommentsForPullRequest",
        "codecommit:DescribePullRequestEvents",
        "codecommit:EvaluatePullRequestApprovalRules",
        "codecommit:GetPullRequestApprovalStates",
        "codecommit:CreatePullRequest",
        "codecommit:UpdatePullRequestStatus",
        "codecommit:UpdatePullRequestTitle",
        "codecommit:UpdatePullRequestDescription",
        "codecommit:PostCommentForPullRequest",
        "codecommit:PostCommentReply",
        "codecommit:MergeBranchesByFastForward",
        "codecommit:MergeBranchesBySquash",
        "codecommit:MergeBranchesByThreeWay",
        "codecommit:MergePullRequestByFastForward",
        "codecommit:MergePullRequestBySquash",
        "codecommit:MergePullRequestByThreeWay",
        "codecommit:DeleteBranch"
      ],
      "Resource": "arn:aws:codecommit:<region>:<account-id>:*",
      "Condition": { "StringEquals": { "aws:ResourceTag/aidlc": "true" } }
    }
  ]
}
```

**Share a repository by tagging it** `aidlc=true`. Written exactly like that: CodeCommit stores tag keys and values case-sensitively (only the IAM context-key name is case-insensitive). No policy edit per repository, and no restart. A new repository stays closed to the platform until it is tagged, unless it is created with the tag. `ListRepositories` has no resource and is not filtered by the tag, so the platform additionally probes each repository with `GetRepository` under the role and lists only the ones it can read. Removing the tag closes a repository again within seconds.

**Equivalent, more locked-down variant** (the most secured): instead of the tag condition, replace `Resource` and drop the `Condition` with an explicit list of repository ARNs:

```json
"Resource": [
  "arn:aws:codecommit:<region>:<account-id>:<repository-name>",
  "arn:aws:codecommit:<region>:<account-id>:<another-repository-name>"
]
```

This uses the same code path. Do not use `NotResource`: it would open every repository not listed, including new ones. Where the deny below cannot be enforced, prefer the explicit list.

**The tag is the access gate.** Anyone who can set the `aidlc` tag can share a repository with every platform user. Restrict that to the repository admins with a deny — in a Service Control Policy, or in the IAM policies of everyone except those admins:

```json
{
  "Sid": "DenyAidlcTagOutsideRepoAdmins",
  "Effect": "Deny",
  "Action": ["codecommit:TagResource", "codecommit:UntagResource", "codecommit:CreateRepository"],
  "Resource": "*",
  "Condition": {
    "ForAnyValue:StringEqualsIgnoreCase": { "aws:TagKeys": ["aidlc"] },
    "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::<account-id>:role/<repo-admin-role>" }
  }
}
```

`aws:TagKeys` covers all three actions, including a tag set at creation. Keep `StringEqualsIgnoreCase`: the allow matches the tag key without case (`aws:ResourceTag/AIDLC` is the same key for IAM), so a case-sensitive deny would let `AIDLC=true` through. (An equivalent form uses a second statement with `"Null": { "aws:RequestTag/aidlc": "false" }` on `CreateRepository` and `TagResource`.)

**The platform admin** then goes to **Admin → Source Control → AWS CodeCommit**, pastes the role ARN and region, and clicks **Test & save**. The platform assumes the role with the deployment external ID, makes one `ListRepositories` call to prove the trust, and stores the connection. A trust failure returns a hint and stores nothing. From then on every space picks CodeCommit repositories from the usual list, with no ARN, region or IAM to supply. The deployment region does not need to match the repositories' region: the git host and API endpoint are derived from each repository's ARN. The connection is one region: a space can bind only repositories in that region, even if the role allows more. Changing the region does not move existing bindings: they keep working in their region. A save that still lists a repository of the old region is refused, and the old binding stays; pick repositories in the new region to move the space.

#### Bitbucket (code host)

1. Open **Bitbucket → Workspace settings → OAuth consumers → Add consumer**.
2. Set:
   - **Callback URL**: `https://<your-cloudfront-domain>/bitbucket/callback`
   - **Permissions**: Account (Read, Email), Repositories (Read & Write), Pull requests (Read & Write).
   - Leave **This is a private consumer** enabled.
3. Save, then copy the **Key** (Client ID) and **Secret**.
4. In the deployed app, sign in and open **Admin → Source Control → Bitbucket**. Paste both values and click **Save**.

Bitbucket OAuth scopes are the singular scope names (`account`, `email`, `repository`, `repository:write`, `pullrequest`, `pullrequest:write`), requested automatically by the platform. The `email` scope is required for commit attribution — enable the **Email** permission on the consumer, otherwise the connection is reported as needing reauthorization. Bitbucket access tokens are short-lived (~2h); the engine refreshes them just-in-time from the stored refresh token, so long-running construction jobs keep a valid token and users don't need to reconnect periodically.

#### Azure Repos (code host)

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com/) and select the tenant your Azure DevOps organization uses. If you need to check which tenant that is, open **Organization settings → Microsoft Entra ID** in Azure DevOps.
2. Go to **Entra ID → App registrations** and open your existing Collab app, or select **New registration** to create one. On the app’s **Overview** page, copy its **Application (client) ID** and **Directory (tenant) ID**.
3. Under **Authentication**, add the URL shown in **Admin → Source Control → Azure Repos** as a **Web** redirect URI. It ends in `/azure-devops/callback`. If you reuse the Collab app, keep its existing sign-in redirect URI as well.
4. Under **API permissions**, select **Azure DevOps** and add the delegated permissions `vso.code_write`, `vso.work_write` and `vso.profile`. Grant consent according to your tenant’s policy. The connector also requests `offline_access` to refresh the user’s token during execution.
5. Create a client secret under **Certificates & secrets**. Enter the secret **value**, client ID and tenant ID in the Azure Repos admin card and save.

Collab users choose **Connect Azure Repos** and authorize access with their work account. Microsoft can reuse an existing Entra browser session, including one used to sign into Collab. The connector obtains a separate Azure DevOps token. The user then selects repositories and confirms delegation for the space. Space owners can use that connection to [add Azure Boards](../using-the-platform/git-integration.md#binding-a-tracker-to-a-space) for the Azure DevOps project.

Entra redirects the browser to `/azure-devops/callback`. That page sends the authorization code and signed state to `POST /api/azure-devops/callback` in the request body because Entra codes can exceed the regional WAF's 2 KB query-string limit.

If Microsoft returns `AADSTS650052`, verify the tenant ID in step 1. In that tenant, search **Entra ID → Enterprise applications → All applications** for the Azure DevOps application ID `499b84ac-1321-427f-aa17-267ca6975798`. If it is missing, ask an Entra administrator to [create the Azure DevOps service principal](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/create-service-principal-cross-tenant) in that tenant. Then choose **Connect Azure Repos** again.

[Microsoft’s Entra OAuth guidance for Azure DevOps](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/entra-oauth)

#### Jira Cloud

1. Open the [Atlassian Developer Console](https://developer.atlassian.com/console/myapps) and create an **OAuth 2.0 integration**.
2. Under **Permissions**, add the **Jira API** with scopes:
   - `read:jira-work`
   - `read:jira-user`
   - `write:jira-work`
   - `offline_access` (required for refresh tokens — don't skip)
3. Under **Authorization**, set the callback URL to `https://<your-app-domain>/trackers/callback/jira-cloud`.
4. Open the **Settings** tab of the app and copy the **Client ID** and **Client Secret**.
5. In the deployed app, sign in and open **Admin → Trackers → Jira Cloud**. Paste both values and click **Save**.

When upgrading from a release before v2.1.0, add `write:jira-work` to the existing OAuth application and reconnect Jira to grant it. This enables delivery comments; Jira task status is not changed automatically.

Rotating credentials later is the same flow — paste new values and **Save** overwrites the stored secret.

??? info "CLI fallback for fully-automated deploys"

    The Admin UI is a wrapper around AWS Secrets Manager. To populate the secrets in your provisioning pipeline:

    ```bash
    aws secretsmanager put-secret-value \
      --secret-id $(terraform -chdir=terraform output -raw github_oauth_secret_name) \
      --secret-string '{"client_id":"...","client_secret":"..."}'

    aws secretsmanager put-secret-value \
      --secret-id $(terraform -chdir=terraform output -raw gitlab_oauth_secret_name) \
      --secret-string '{"client_id":"...","client_secret":"..."}'

    aws secretsmanager put-secret-value \
      --secret-id $(terraform -chdir=terraform output -raw bitbucket_oauth_secret_name) \
      --secret-string '{"client_id":"...","client_secret":"..."}'

    aws secretsmanager put-secret-value \
      --secret-id $(terraform -chdir=terraform output -raw jira_oauth_secret_name) \
      --secret-string '{"client_id":"...","client_secret":"..."}'
    ```

### Create users

Get the User Pool ID and create a user:

```bash
terraform -chdir=terraform output user_pool_id

aws cognito-idp admin-create-user \
  --user-pool-id <user-pool-id> \
  --username user@example.com \
  --user-attributes Name=email,Value=user@example.com Name=email_verified,Value=true

aws cognito-idp admin-add-user-to-group \
  --user-pool-id <user-pool-id> \
  --username user@example.com \
  --group-name member
```

Available Cognito groups:

| Group               | Purpose                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform-admin`    | Platform-wide administration: the **Admin** page (users, agent credentials and models, source control, trackers) and workflow/block authoring |
| `member`            | Regular platform user                                                                                                                         |
| `approver`, `owner` | Legacy v1 groups, kept for existing installs; no longer checked by the v2 authorization model                                                 |

Day-to-day access to a space's intents, discussions, and settings is governed by **space membership** (Owner, Member, and Viewer roles managed per space in **Space Settings → Members**), not by Cognito groups — see [Spaces and settings](../using-the-platform/projects.md).

## Set up the frontend

All commands in this section run from the repository root.

### Install dependencies

Only needed for local development — `deploy-frontend.sh` runs `npm ci` itself.

```bash
npm --prefix frontend install
```

### Configure environment variables

`deploy-frontend.sh` generates `frontend/.env` from Terraform outputs before every build, so there is normally nothing to do here. To generate it without building — which is what you want before `npm run dev` — run it directly:

```bash
./scripts/generate-env.sh dev
```

It requires `terraform/` to be initialized against the environment's backend, and refuses to run if the initialized backend belongs to a different environment.

The generated values all derive from one hostname, `application_domain` — the custom domain when one is configured, otherwise the CloudFront domain:

| Variable                       | Value                              |
| ------------------------------ | ---------------------------------- |
| `VITE_APP_ORIGIN`              | `https://<application_domain>`     |
| `VITE_API_BASE_URL`            | `https://<application_domain>/api` |
| `VITE_WEBSOCKET_URL`           | `wss://<application_domain>/ws`    |
| `VITE_YJS_SERVER_URL`          | `wss://<application_domain>/yjs`   |
| `VITE_AWS_REGION`              | `aws_region` output                |
| `VITE_AWS_USER_POOL_ID`        | `user_pool_id` output              |
| `VITE_AWS_USER_POOL_CLIENT_ID` | `user_pool_client_id` output       |
| `VITE_ENVIRONMENT`             | the environment argument           |

Because these are inlined at build time, changing the domain always requires a rebuild — see [Updating a deployment](#updating-a-deployment). `.env.example` exists for reference and for the rare case of pointing a local build at something Terraform doesn't know about.

### Deploy to S3 and CloudFront

```bash
./scripts/deploy-frontend.sh dev
```

This regenerates `.env`, builds the frontend, uploads it to S3, and invalidates the CloudFront cache.

### Branding

A deployment can carry its own logo, wordmark, colours and fonts without changing the source. Unset, the app looks as it does by default.

1. Put the assets in a folder outside the repository, for example `brand/` holding `brand.css`, `logo.svg`, `wordmark.svg`, `wordmark-dark.svg` and any fonts. Set `AIDLC_BRANDING_DIR` to it, and `deploy-frontend.sh` copies it to `/branding/` in the site.
2. Point the build at the files with these variables, exported when you run `deploy-frontend.sh`:

| Variable                   | Effect                                                                                          | Default           |
| -------------------------- | ----------------------------------------------------------------------------------------------- | ----------------- |
| `VITE_BRAND_STYLESHEET`    | stylesheet loaded after the app's own CSS, before the first paint                               | none              |
| `VITE_BRAND_WORDMARK`      | wordmark in the header and on the sign-in card, replacing the icon                              | none              |
| `VITE_BRAND_WORDMARK_DARK` | wordmark for the dark theme                                                                     | the wordmark      |
| `VITE_BRAND_LOGO`          | the app's mark: header icon when there is no wordmark, the Spaces page header, and the tab icon | `/logo.svg`       |
| `VITE_BRAND_NAME`          | alt text for the logo and wordmark                                                              | `AI-DLC`          |
| `VITE_BRAND_FAVICON`       | browser tab icon                                                                                | the logo          |
| `VITE_BRAND_TITLE`         | browser tab title                                                                               | the default title |

```bash
export AIDLC_BRANDING_DIR="$PWD/../brand"
export VITE_BRAND_STYLESHEET=/branding/brand.css
export VITE_BRAND_WORDMARK=/branding/wordmark.svg
export VITE_BRAND_WORDMARK_DARK=/branding/wordmark-dark.svg
export VITE_BRAND_LOGO=/branding/logo.svg
export VITE_BRAND_NAME="Example Corp"
./scripts/deploy-frontend.sh dev
```

The theme is CSS variables (`--primary`, `--background`, `--radius`, the sidebar and chart colours, and so on, defined on `:root` and `.dark` in `frontend/src/index.css`). A brand stylesheet overrides them with the same selectors: it loads later, so it wins. Tailwind's colour palette is CSS variables too (`--color-blue-500` and so on), so hard-coded colour classes can follow the brand as well. Relative `url()`s and `@import`s in the stylesheet resolve under `/branding/`.

The stylesheet blocks the first render for at most three seconds, so a missing file never stops the app loading. These are build-time settings, so changing them needs a rebuild.

### Access the application

```bash
terraform -chdir=terraform output -raw application_url
```

Open the domain in your browser to reach the sign-in page.

## Local frontend development

For iterating on the frontend locally while connected to the deployed AWS backend:

```bash
./scripts/generate-env.sh dev
npm --prefix frontend run dev
```

This starts the Vite development server on `http://localhost:5173`, calling the deployed API, WebSocket and Yjs endpoints. `http://localhost:5173` is already in the CORS allowlist, alongside the deployment's own hostnames.

`http://localhost:5173` is in the allowlist because `cors_allow_localhost` defaults to `true`. The allowlist covers the responses of the API functions and the artifacts bucket; the API Gateway preflight (`OPTIONS`) responses are not affected by it. On a deployment that does not need local frontend development, which is the recommended setting in production, set `cors_allow_localhost = false` in your `.tfvars` file and apply. Only `http://localhost:5173` is removed from the allowlist.

Two things to expect on a deployment with a custom domain:

- The **Admin** page reports that you are not on the canonical hostname. That is correct and intentional: the OAuth callback URLs it shows are the deployed ones, because those are what the backend actually sends to providers. Paste those, not a `localhost` variant.
- Provider OAuth flows cannot complete against a local dev server, since the provider redirects the browser to the deployed callback URL. Connect your accounts in the deployed app instead; the tokens are stored per user server-side, so your local session picks them up.

## Updating a deployment

For managed installations, run `bash /tmp/aidlc-install.sh update`. It creates a Terraform state backup and applies the release safeguards automatically. Add `--reapply` to deploy an unchanged release again, for example after editing its `.tfvars` file.

For advanced manual installations:

| What changed                    | Command                             |
| ------------------------------- | ----------------------------------- |
| Backend (Lambda, agents, infra) | `./scripts/deploy-terraform.sh dev` |
| Frontend only                   | `./scripts/deploy-frontend.sh dev`  |
| Custom domain                   | both, in that order                 |

A domain change needs both steps: Terraform updates the distribution and the OAuth redirect URIs, then the frontend has to be rebuilt because the endpoint URLs are inlined into the bundle at build time.

### Refresh OS packages

The AgentCore and Yjs images apply the OS package fixes the distribution has
published on top of their pinned base images, but a local Docker or Podman build
cache keeps the packages of the first build, and Terraform rebuilds the images
only when their sources change. To pick up newer fixes for an unchanged
release, refresh them explicitly:

```bash
bash /tmp/aidlc-install.sh update --refresh-os-packages
```

The option implies `--reapply`. It writes the current UTC ISO week, for
example `os_packages_epoch = "2026-W48"`, to the environment's `.tfvars` file,
so later deployments, including a direct `terraform plan`, keep that value. A
new value gives both images a new tag and reruns only their last layer, which
upgrades the OS packages; the tool and dependency layers stay cached. A plain
`update` never changes the value. Every deployment prints
`OS package epoch: <value> (<source>)` and notes when the value is older than
the current week.

A second refresh in the same week writes the same value and rebuilds nothing.
To refresh again within the week, set a custom value in the `.tfvars` file, for
example `os_packages_epoch = "2026-W48.2"`, and run `update --reapply`; the next
`--refresh-os-packages` writes the week again and rebuilds once more.

Share the `.tfvars` file among everyone who deploys the environment. A plan
without the deployed value, for example from another machine, prints a
`WARNING` and would rebuild both images under their source-hash tags.

The first update to a release with this option rebuilds both images once,
because their Dockerfiles change: the AgentCore runtime gets a new version, the
Yjs service rolls out, and Standard stages a core update. That rebuild does not
refresh the OS packages; only a non-empty epoch does.

Treat a refresh like a code update:

- The AgentCore runtime moves to a new version and the Yjs service replaces its
  tasks. Run it outside working hours, with no intents running.
- The new core image stages a Standard revision that reaches new intents only
  after an administrator publishes it. Check its **Image check** first (see
  [Managed tools and environments](../using-the-platform/managed-environments.md)).
- Published environments built from an earlier core image keep its packages
  until they are rebuilt.
- Each refresh adds a core image to ECR; the AgentCore repository keeps them
  (see issue #427).
- If the deployment fails partway, run the same update again: it reuses the
  epoch of the unfinished refresh, even in a later week, and says when that
  refresh started. To start a new refresh instead, delete
  `${XDG_DATA_HOME:-~/.local/share}/collaborative-ai-dlc/os-packages-refresh.pending`.

The epoch is a cache key, not a snapshot: deploying an earlier value does not
restore the earlier images, it builds them again. To be able to roll back, note
the current tags before a refresh, in the deployed checkout (or from the image
lists of both ECR repositories):

```bash
terraform -chdir=terraform output -raw yjs_image_tag
terraform -chdir=terraform output -raw agentcore_image_uri
```

The AgentCore tag is the part after the colon. To roll back, set those tags as
`agentcore_image_tag` and `yjs_image_tag` in the `.tfvars` file and deploy (see
[Pre-built container images](#pre-built-container-images)). With
`enable_instances_compute = true`, the AgentCore repository must also hold
`<tag>-amd64`, which the build created next to the arm64 image. The Yjs
repository keeps only its last 30 images. Pinned tags freeze both images: the
epoch has no effect until the two variables are removed again. The installer
warns about it before and after the deployment, and `deploy-terraform.sh` says
so in its summary.

For an advanced manual installation, pass a new value to
`./scripts/deploy-terraform.sh dev --var os_packages_epoch=2026-W48`, or set it
in the `.tfvars` file. Terraform gives `--var` precedence over the `.tfvars`
file and both over `TF_VAR_os_packages_epoch`, so an exported variable is
ignored once the file sets the key. Values are up to 64 letters, digits, dots,
underscores, colons, or hyphens; empty (the default) rebuilds the images only on
source changes. Pre-built images are not built during apply: refresh them in the
pipeline that builds them.

### Roll back an update

A rollback is an `update` to the previous code, and the previous code plans and checks it: the installer runs that release's `deploy-terraform.sh`, with that release's plan safeguards, then the apply, baseline reseed and frontend deployment.

For a release installation, select the previous version. The installer refuses a lower version without `--allow-downgrade`:

```bash
bash /tmp/aidlc-install.sh update --version <previous-version> --allow-downgrade
```

`--version` without `--ref` also moves a branch-tracking installation back to release tags. When the branch has the same package version as the selected release, as `main` does between releases, the installer reports that it is already on that version and changes nothing; add `--reapply`:

```bash
bash /tmp/aidlc-install.sh update --version <release-version> --reapply
```

A branch-tracking installation resolves `--ref` to the branch head in the repository it tracks (`--repo-url`), so push a branch that points at the previous commit to that repository and update to it. The installer records the tracked branch, and later updates follow it, so switch back once the fix is ready:

```bash
git push origin <previous-commit>:refs/heads/rollback-<previous-commit>
bash /tmp/aidlc-install.sh update --ref rollback-<previous-commit>
bash /tmp/aidlc-install.sh update --ref <original-branch>
```

If the previous commit has a lower root package version, the branch update also needs `--allow-downgrade`.

For an advanced manual installation, check out the previous commit and run `./scripts/deploy-terraform.sh <environment>`, then `./scripts/deploy-frontend.sh <environment>`.

A rollback does not undo everything the newer code did:

- **Data migrations.** Records written or moved by the newer release stay as they are. Read the release notes and the migration guide before going back across a release that migrated data.
- **Persistent resources.** The plan is refused when it would destroy a Cognito user pool, a Neptune cluster or instance, an S3 bucket or a DynamoDB table. A rollback across a release that added one of these stops at the plan, with no override. Release 2.4.0 added the access and audit DynamoDB tables, so this procedure cannot roll back from 2.4.x to 2.3.x or earlier; the [Space membership rollback](../development/membership-migration.md#rollback) is a separate procedure.
- **Baseline.** The reseed rewrites the SYSTEM workflow and building blocks from the previous code. Customer forks, release approvals and the versions pinned by existing intents are not changed.
- **Running intents.** Let executions finish first. From 2.3.0, the plan is refused when it switches the agent runtime's engine-data or MCP Gateway path while executions are created, running or waiting; 2.4.0 adds the Bedrock gateway path. Earlier releases do not check.
- **Terraform state.** Each managed update writes a copy of the state to `${XDG_DATA_HOME:-~/.local/share}/collaborative-ai-dlc/backups/terraform-<UTC timestamp>.tfstate` before planning. It covers Terraform state only, not application data.

### One-time tracker-data migration (only relevant for installs with pre-#194 data)

If you're upgrading an install that ran before issue #194 (tracker provider abstraction) landed, existing spaces keep working without intervention — but to bind Jira (or any future tracker) to them, their sprint and space records need a one-time backfill onto the new polymorphic shape.

Operators have two equivalent paths, both idempotent:

- **Admin UI**: open **Admin → Trackers → Tracker Migration** in the deployed app. The card displays a live count of legacy spaces and sprints; click **Migrate all** when ready.
- **CLI**: invoke the `migrate-tracker-fields` Lambda directly. Supports a dry-run for previewing.

  ```bash
  aws lambda invoke \
    --function-name "$(terraform output -raw migrate_tracker_fields_lambda_name)" \
    --payload '{"dryRun":true}' --cli-binary-format raw-in-base64-out /tmp/out.json
  ```

Both paths share the same shared core, so the result is identical. Migration is **never** automatic — operators run it on demand. See [Git and Tracker Integration → Migrating from legacy issue integration](../using-the-platform/git-integration.md#migrating-from-legacy-issue-integration) for full context, including why nothing is removed and the migration tooling stays deployed permanently.

## Destroy infrastructure

For a managed installation:

```bash
bash /tmp/aidlc-install.sh destroy
```

For a local/manual checkout, pass any environment with matching `.tfvars` and `.s3.tfbackend` files:

```bash
./scripts/destroy.sh dev
./scripts/destroy.sh installer-test
```

!!! danger "Data loss"

    These commands permanently delete all application data including DynamoDB tables, Neptune databases, and S3 buckets. This action cannot be undone. Interactive runs require typing the environment name; use `--yes` only for deliberate non-production automation.

Both paths back up Terraform state before destruction. Managed installs store the backup under the XDG data directory. Standalone runs use `${XDG_DATA_HOME:-~/.local/share}/collaborative-ai-dlc/backups` unless `AIDLC_BACKUP_DIR` is set. The backend state bucket is retained.

Both automated paths refuse an effective `prod` environment, including a differently named tfvars file whose `environment` value is `prod`. Direct `terraform destroy` is intentionally blocked while deletion protection remains enabled.

Production removal is a break-glass operation:

1. Create and verify independent backups of all durable data.
2. Empty every versioned application S3 bucket, including object versions and delete markers.
3. Create a saved Terraform plan with `deletion_protection=false` and `skip_final_snapshot=false`.
4. Have an independent reviewer verify that the plan contains only the intended protection updates, then apply that exact saved plan.
5. Run a separately reviewed Terraform destroy with the same variables.

Emptying the buckets before removing database protection prevents a teardown from deleting DynamoDB and Neptune and then failing on production buckets whose `force_destroy` setting is deliberately disabled.

For standalone deployments whose environment files live outside the checkout:

```bash
AIDLC_CONFIG_DIR=/path/to/terraform-config \
  ./scripts/destroy.sh installer-test
```

To also remove the Terraform state bucket (created during bootstrap):

```bash
grep bucket terraform/environments/dev.s3.tfbackend
aws s3 rb s3://<bucket-name> --force
```

## Troubleshooting

**Terraform init fails with backend errors**

Make sure the bootstrap script completed successfully and that `terraform/environments/dev.s3.tfbackend` contains the correct bucket name.

**Yjs (ECS) tasks fail to start**

Check CloudWatch Logs for the Yjs collaboration server's ECS service. Common issues: missing IAM permissions, ECR image not found, resource limits exceeded.

**AgentCore amd64 image build fails on an arm64 host (`claude --version` aborts)**

With `enable_instances_compute = true`, Terraform also builds the AgentCore image for `linux/amd64`. On an arm64 host such as a Mac with Apple silicon, that build can run under emulation, and `apply` can stop at the `claude --version` step of `lambda/agentcore/Dockerfile` (reported in issue #932 with Podman; the Claude Code binary aborts with `ASSERTION FAILED: MemoryExhaustion` under QEMU). With Podman, the provider's default buildx builder falls back to the `docker-container` driver, whose BuildKit runs amd64 steps with its built-in QEMU, so enabling Rosetta in the Podman machine does not help. Runtimes whose engine serves BuildKit directly (such as Docker Desktop) use the `docker` driver and were not tested.

Build the amd64 image on an amd64 host or in CI and use [pre-built container images](#pre-built-container-images), or leave `enable_instances_compute` off if you only need microVM environments. When `apply` stops at this step, the Lambda updates in the same apply have already been applied and the frontend deploy has not run yet.

**CloudFront VPC Origin fails with `Block Public Access enabled`**

```
Error: waiting for CloudFront VPC Origin (vo_…) create
unexpected state 'Failed : You can't update an endpoint group that has
endpoints in a subnet with Block Public Access enabled. …'
```

The account enables [VPC Block Public Access](https://docs.aws.amazon.com/vpc/latest/userguide/security-vpc-bpa.html), and CloudFront VPC origins cannot reach the internal Yjs ALB in subnets it covers. Check the account mode with `aws ec2 describe-vpc-block-public-access-options`. If `ExclusionsAllowed` is `allowed`:

1. Set the following in your environment's `.tfvars`:

   ```hcl
   vpc_block_public_access_exclusion = true
   ```

2. Delete the failed VPC Origin, as described in the next entry. The failed create left it tainted, and until it is gone every re-run fails with `EntityAlreadyExists`.
3. Re-run the deployment.

This works in both Block Public Access modes (`block-ingress` and `block-bidirectional`) and creates two kinds of exclusion:

- **Bidirectional** for the two private subnets. They route through the NAT gateway, never an internet gateway, and the ALB security group still admits only the CloudFront origin-facing prefix list, so this opens no new path from the internet.
- **Egress-only** for the public subnets that hold the NAT gateways. In `block-bidirectional` mode Block Public Access also blocks NAT gateways, which the private subnets need to pull images and reach AWS APIs. Inbound internet traffic to those subnets stays blocked, and in `block-ingress` mode this exclusion has no effect.

If an organization policy disallows exclusions, ask its administrator for these exclusions.

**Re-running after a failed VPC Origin fails with `EntityAlreadyExists`**

```
Error: creating CloudFront VPC Origin
… EntityAlreadyExists: Another vpc origin with the same name already exists within the aws account.
```

A failed VPC Origin create leaves the resource tainted. Terraform then creates its replacement before deleting the failed one, and VPC Origin names are unique per account, so the replacement collides. Delete the failed origin only when no CloudFront distribution uses it. On a first deployment none does yet.

Run the commands from the repository root with the same AWS credentials (profile and region) as the failed deployment. Set `ENVIRONMENT` to the environment that failed, and keep any `AIDLC_CONFIG_DIR` or `AIDLC_BACKEND_FILE` override it used, so Terraform reads that environment's state:

```bash
ENVIRONMENT=dev
BACKEND_FILE="${AIDLC_BACKEND_FILE:-${AIDLC_CONFIG_DIR:-$PWD/terraform}/environments/${ENVIRONMENT}.s3.tfbackend}"
if ! terraform -chdir=terraform init -reconfigure -backend-config="$BACKEND_FILE"; then
  echo "terraform init failed for ${ENVIRONMENT}; not looking up or deleting anything." >&2
else
  VPC_ORIGIN_ID=$(terraform -chdir=terraform state show -no-color 'module.frontend.aws_cloudfront_vpc_origin.yjs_alb[0]' | awk '$1 == "id" { gsub(/"/, "", $3); print $3 }')
  if [ -z "$VPC_ORIGIN_ID" ]; then
    echo "No VPC origin in the ${ENVIRONMENT} state; nothing to delete." >&2
  elif ! USED_BY=$(aws cloudfront list-distributions --output text \
      --query "(DistributionList.Items || \`[]\`)[?Origins.Items[?VpcOriginConfig.VpcOriginId=='${VPC_ORIGIN_ID}']].Id | join(' ', @)"); then
    echo "Could not list CloudFront distributions; not deleting ${VPC_ORIGIN_ID}." >&2
  elif [ -n "$USED_BY" ]; then
    echo "VPC origin ${VPC_ORIGIN_ID} is still used by distribution ${USED_BY}; not deleting it." >&2
  else
    ETAG=$(aws cloudfront get-vpc-origin --id "$VPC_ORIGIN_ID" --query ETag --output text) &&
      aws cloudfront delete-vpc-origin --id "$VPC_ORIGIN_ID" --if-match "$ETAG"
  fi
fi
```

If the commands report a distribution, the origin is in use and deleting it would break that distribution, so leave it in place. Otherwise, wait until `aws cloudfront get-vpc-origin --id "$VPC_ORIGIN_ID"` returns `EntityNotFound` (several minutes), then re-run the deployment for the same environment, with the same options (`--var`, `--auth-mode`, `--sso-config`) and overrides as the failed run:

```bash
./scripts/deploy-terraform.sh "$ENVIRONMENT"
```

Terraform notices the origin is gone, drops it from state, and creates a fresh one. A permanent fix is tracked in [#648](https://github.com/aws-samples/sample-collaborative-ai-dlc/issues/648).

**Frontend shows authentication errors**

Verify User Pool ID and App Client ID match Terraform outputs, and that the user exists in the correct group.

**Provider integration not working (GitHub, GitLab, or Jira)**

In the deployed app, open **Admin → Trackers**. Each provider should show **Configured**; if it shows **Not configured**, finish the OAuth-app setup and paste the credentials. Also confirm the OAuth app's **Authorization callback URL** matches the value shown in that provider's setup guide — provider apps reject mismatched callbacks at sign-in time.

**Custom domain returns a certificate or DNS error**

The browser showing a certificate warning, or the hostname not resolving, means the deployment applied but DNS is not pointing at the distribution yet. Compare what your DNS returns with:

```bash
terraform -chdir=terraform output -raw dns_target
```

The CloudFront domain keeps working throughout, so use `terraform -chdir=terraform output -raw cloudfront_domain_name` to reach the app while sorting DNS out. Note that requests through the CloudFront domain are still accepted by CORS, but the Admin page will flag that you are not on the canonical hostname.

**Custom domain apply fails with `CNAMEAlreadyExists`**

Another CloudFront distribution, possibly in a different AWS account, already claims the hostname. CloudFront aliases are globally unique. Remove it there first. The installer checks for this before applying; a direct `terraform apply` does not.

**Removing a domain fails with `ResourceInUseException` deleting the ACM certificate**

```
Error: deleting ACM Certificate (arn:aws:acm:us-east-1:…): ResourceInUseException:
Certificate arn:aws:acm:us-east-1:… in account … is in use.
```

CloudFront releases a certificate asynchronously, so ACM can still report it as in use for several minutes after the distribution reports `Deployed`. The apply now waits that out before attempting the delete, so this should not occur on a current version.

If you hit it on an older version, the important part already succeeded: the distribution was updated first, so the aliases are gone and the deployment is back on the CloudFront domain. Only the certificate is left behind. Either wait for the release to propagate and re-run the deployment, which retries just the delete:

```bash
./scripts/deploy-terraform.sh dev
```

Or, if you would rather not wait, drop it from state and delete it out of band later — an unused certificate costs nothing:

```bash
terraform -chdir=terraform state rm 'module.domain.aws_acm_certificate.this[0]'
aws acm delete-certificate --certificate-arn <arn> --region us-east-1   # once released
```

**GitLab connections break after changing the domain**

Expected. GitLab requires `redirect_uri` on the refresh-token grant and it must match the original authorization request, so a changed canonical hostname invalidates every stored GitLab refresh token. Each user has to reconnect GitLab once.
