# Internal testing

This guide covers contributor-facing integration tests that are intentionally
separate from the managed installation documentation.

For collaboration transport, DynamoDB ownership transactions, and deployed
workload measurements, see [Yjs operations](yjs-operations.md#reproducible-validation).

## Slack connection

Use a separate workspace to test the admin connection without changing your
team's app. A free Slack workspace
([create one](https://slack.com/help/articles/206845317-Create-a-Slack-workspace))
supports this test; the free plan allows ten custom or third-party apps. Its
creator becomes the Workspace Primary Owner.

1. Create the workspace and a Slack app for it, then follow
   [Slack setup](../getting-started/setup.md#configure-slack-notifications).
   No Marketplace publication is needed for the app's own workspace.
2. Use the development platform's HTTPS URL for the callback. A local frontend
   needs an HTTPS development endpoint with the platform origin, sign-in
   callbacks and API CORS configured consistently. Plain `http://localhost`
   is not a valid Slack callback.
3. Save the Client ID and Client Secret. Confirm the app credentials are stored
   but the workspace is still **Not configured**.
4. Select **Add to Slack**, approve the test workspace, and confirm its name
   appears with **Configured**. Reload, then select **Check connection**.
5. Select **Reconnect** and cancel in Slack. The existing connection must remain.
   Test that a signed-in non-admin cannot configure the app or authorize a
   workspace installation.
6. Disconnect, then reconnect. App credentials must remain, while the workspace
   disappears until the new authorization succeeds.
7. Uninstall the app in Slack, then check the connection. The platform must
   show the credential failure and offer reconnection.
8. To test rotating tokens, enable token rotation on the disposable app before
   installation. After the access token's twelve-hour expiry, check again and
   verify automatic refresh. An immediate successful check does not test refresh.

Automated tests use DynamoDB Local, mocked Secrets Manager and an injected Slack
client/clock. They cover authorization, single-use OAuth state, failed exchanges,
secret publication, concurrent refresh, recovery and disconnect. They make no
real Slack calls.

To check space settings with the same connection:

1. Before connecting Slack, open a space's **Settings → Notifications** as an
   Owner. Gates, Questions and New space members must all be off and disabled.
   Slack must not appear.
2. Connect Slack in Platform Admin, then return to the space. The switches must
   be enabled and the Slack destination card must appear.
3. Create `#aidlc-test`. Open **Channel information → Agents and applications → Add**
   in Slack and add the connected app. Save the channel ID in the space.
   Turn on Gates and select Slack, then save notifications. Reload and verify
   both cards retain their saved values.
4. As a Member or Viewer, verify that the settings are visible but cannot be
   changed. Platform Admin access without space membership must not grant access.
5. Disconnect Slack and return to the space. Gates must remain checked but
   disabled; the Slack option and destination card must disappear. Reconnect
   and confirm that both the channel ID and choices return.
6. Confirm that saving a space destination does not link a member's personal
   Slack account or change their notification choices.

These checks cover connection management and saved space choices. Test actual
delivery after linking a personal account, as described below.

To check personal account linking and settings:

1. Register `https://<your-platform-host>/slack/account/callback` in the same
   Slack app's Redirect URLs. Keep the admin callback registered too.
2. With the platform connected, sign in as an ordinary member and open
   **Account settings**. The Slack card must offer **Sign in with Slack**;
   the notification kinds must not yet offer Slack checkboxes.
3. Sign in to the connected Slack workspace and approve access. Confirm that
   the card shows your Slack name and **Linked**, and that Slack checkboxes
   appear under Mentions, Replies, Questions and Gates. Change a choice, save and reload.
4. Cancel a new authorization, then try choosing a different workspace.
   Neither attempt must replace a valid link. A different workspace must be
   rejected; no form should let you type another person's Slack user ID.
5. Unlink your account. The Slack checkboxes must disappear, and the space
   destination must remain unchanged. Link again and verify your saved
   personal choices return.
6. Disconnect Slack in Platform Admin. Personal Slack choices become
   unavailable. Reconnect the same app/workspace and verify they return.
   A different app or workspace must require a new personal sign-in.
7. Sign out and use a different platform account. It must not see the previous
   person's Slack identity or choices.

Account-link tests use real signature
verification with generated signing keys, DynamoDB Local and mocked Slack HTTP
responses. They cover invalid signatures and claims, wrong workspace, replay,
expiry, unlink/deletion during exchange, and preservation of preferences.

To test delivery in the deployed environment:

1. Link two platform members to their Slack accounts. Enable Slack for Mentions,
   Replies, Questions and Gates. From another account, mention one of them in
   an intent discussion, then reply. Verify the selected personal messages and
   links, and that clearing a Slack checkbox stops only that channel.
2. Enable Gates, Questions and New space members for `#aidlc-test`. Run an
   intent until it asks a question or reaches an approval. Expect one channel
   post and personal messages only for the people who can answer. Repeat with
   business roles enforced and disabled. Turning off the space type must leave
   personal delivery working, and turning off a personal type must leave the
   space post working.
3. Add a member directly, then approve another person's request to join. Each
   action must post once. Changing an existing member's role must not post a
   new-member notification.
4. Send a long message with a heading, a list and a code block, and run an
   intent until it asks several questions with options. The personal messages
   must show the formatting and all questions; the channel post only an excerpt.
5. [Turn on replies](../getting-started/setup.md#let-people-reply-from-slack) and
   mention a member again. Reply from the Slack message. The reply must appear
   once in the open discussion under that member's name, notify the others, and
   be confirmed in the Slack thread. Make the member a Viewer and reply from the
   same message: it must be refused, with the text given back. Unlink the
   account: the button must say so.
6. Answer a question with several options from Slack, and approve a stage review.
   The run must continue, and the platform must show your name on the answer. Open
   the form of a gate, answer it in the platform as somebody else, then submit the
   form: the app must say it is settled. A review with findings must have no
   **Decide** button.
7. Mention a member twice in one discussion. The second message must be in the
   Slack thread of the first, and still notify the member. Answer a question in
   the platform, and cancel a run that waits: the personal messages and the
   channel post must change to say how the gate ended.
8. Turn on [typed replies](../getting-started/setup.md#let-people-reply-from-slack)
   and reconnect. Write in the Slack thread of a discussion: the text must appear
   once in the discussion. Write outside a thread: the app must say that it was
   not posted.
9. Unlink a personal account and produce another event. It must get no Slack
   message. Disconnect the platform and confirm both personal and shared Slack
   delivery stop. Reconnect and verify the saved choices resume.
10. Remove the app from the destination channel, then produce an event. Verify
    a `NotificationSlackFailed` log with `not_in_channel` or `channel_not_found`,
    with no token or message content. Other channels must continue working.
11. With token rotation enabled, produce a notification after the bot token
    expires. Delivery must refresh it without an administrator clicking
    **Check connection**. Test links from the resulting messages while signed out.

Automated delivery tests use DynamoDB Local for settings, notification records
and conditional attempt writes, and injected Slack HTTP responses. They cover
all selected event kinds, replay and concurrent claims, changed destinations,
opt-outs, unlinking, redaction, rate limits, token refresh and refused messages.
They do not prove delivery to a real Slack workspace.

After testing, disconnect the platform and uninstall the test app. Do not put
credentials or authorization codes in test reports.

## Microsoft Teams account

Use a test tenant with a single-tenant bot connected as described in
[Microsoft Teams setup](../getting-started/setup.md#configure-microsoft-teams-notifications),
and a second tenant with one user who is not a guest in the first.

1. Register `https://<your-platform-host>/teams/account/callback` as a **Web**
   redirect URI in the app registration of the bot.
2. Sign in as an ordinary member and open **Account settings**. The Microsoft
   Teams card must show **Not linked** and offer **Connect Microsoft Teams**.
   Connect, pick your account in the Microsoft account picker, and confirm
   that the card shows your name and **Linked**.
3. Connect again and sign in with the user of the second tenant. Microsoft must
   refuse the sign-in or the platform must answer that the account could not
   be verified; the previous link must stay.
4. Unlink. The card must show **Not linked**, and your notification choices
   must be unchanged.
5. Link again, then replace the credentials in Platform Admin with another
   app or tenant. The card must show **Not linked** until you connect again.

Automated tests use real signature verification with generated signing keys,
DynamoDB Local and mocked Microsoft HTTP responses. They do not prove the
consent and sign-in flow of a real tenant. Do not put authorization codes or
tokens in test reports.

## Microsoft Teams delivery

Use the test tenant of the account test, with the Teams app of the bot
created as described in
[Set up the Microsoft side](../getting-started/setup.md#set-up-the-microsoft-side).
To test delivery in the deployed environment:

1. Add the app to a test team, save one of its channel IDs for a space, and
   enable Gates, Questions and New space members for Teams. Run an intent
   until it reaches a gate. Expect one new post in the channel, with an
   **Open in AI-DLC** button that opens the gate.
2. Install the app for a linked member, choose Microsoft Teams for Mentions
   and mention them in an intent discussion. Expect one message in their chat
   with the bot. Clearing the Teams checkbox must stop only that channel.
3. Save a channel of a team without the app and produce an event. Nothing must
   appear, and the delivery logs must show `NotificationTeamsFailed` with the
   code `TEAMS_APP_NOT_IN_TEAM` and `destination: "space"`, with no token,
   channel ID or message content. Other channels must keep working.
4. Mention a linked member for whom the app is not installed. Expect
   `NotificationTeamsFailed` with `TEAMS_APP_NOT_INSTALLED_FOR_PERSON` and
   `destination: "person"`, and an in-app notification as usual.
5. Remove the Microsoft Teams channel from the Azure Bot and produce an event.
   The card in Platform Admin must show **Needs attention**. Add the channel
   again, select **Check connection**, and the next event must be posted.
6. **Replace credentials** with another app. Linked members must show **Not
   linked** and get no personal message until they connect again; the space
   channel must keep getting posts once the Teams app of the new bot is in
   its team.

Automated delivery tests use DynamoDB Local for settings, notification records
and conditional attempt writes, and injected Microsoft HTTP responses. They
cover replay and concurrent claims, changed destinations, opt-outs, unlinking,
rate limits, the spacing of sends to one conversation, refused messages and
refused credentials. They do not prove delivery to a real Teams tenant.

After testing, disconnect the platform and remove the test app from the test
team. Do not put credentials or tokens in test reports.

## Local Git tests

Run `npm run test:git` for verbose Git tests (requires Docker), or
`npm run test:git -- --maxWorkers=1` for a serial run.

Tests ignore personal Git configuration, including GPG signing. Tests of Git
configuration supply explicit settings. Normal commits keep their hooks and signing.

Local test runs default to two workers; CI uses the runners' normal parallelism.
Run full suites and commits sequentially, since limits apply per invocation.
Override Vitest's limit with `--maxWorkers` or `VITEST_MAX_WORKERS`.

The commit hook normally runs affected backend tests. Shared test setup changes
run the full backend suite; changes to scripts, the hook, or the Git test environment
also run tooling tests.

## AWS SDK application identity

Terraform sets `AWS_SDK_UA_APP_ID` to `Collaborative_AI-DLC-<release version>` and
`POWERTOOLS_SDK_UA_APP_ID_DISABLED=true` in the Lambda, AgentCore, and Yjs
environments. Powertools 2.37.0 or later reads the opt-out at import time and
preserves the application ID within the AWS SDK's 50-character limit. Deploy the
updated Lambda packages and runtime images together with this configuration;
older Powertools versions ignore the opt-out. Existing pinned managed runtime
revisions retain their captured configuration until replaced.

After `npm ci` and `npm --prefix lambda/yjs-server ci`, run
`npx vitest run --project=shared lambda/shared/test/sdk-user-agent.test.js`.
The test imports the installed Logger in fresh processes for both dependency
trees and inspects real SDK headers and warnings through an in-memory request
handler; it sends no requests to AWS. The root test runner still requires Docker.

## Managed build environment deployed-stack test

Use a disposable AWS account or logical environment for this test. Managed
environment image builds use CodeBuild, ECR scanning, S3, DynamoDB, Lambda,
EventBridge, and Bedrock AgentCore resources that incur charges until they are
removed.

Start from a checkout with AWS credentials for the test account. Create the
backend and variable files if this logical environment does not already exist.
The example below uses `managed-env-demo`; substitute your configured name
consistently:

```bash
export AIDLC_TEST_ENV=managed-env-demo
./scripts/bootstrap.sh "$AIDLC_TEST_ENV"
cp terraform/environments/dev.tfvars.example \
  "terraform/environments/$AIDLC_TEST_ENV.tfvars"
```

Set `environment` and `aws_region` in the new tfvars file, then deploy the
infrastructure and frontend:

```bash
./scripts/deploy-terraform.sh "$AIDLC_TEST_ENV"
./scripts/deploy-frontend.sh "$AIDLC_TEST_ENV"
```

The following outputs identify the managed environment resources used during
diagnosis:

```bash
terraform -chdir=terraform output -raw environment_registry_table_name
terraform -chdir=terraform output -raw managed_environment_repository_name
terraform -chdir=terraform output -raw managed_environment_codebuild_project_name
terraform -chdir=terraform output -raw managed_environment_control_lambda_name
terraform -chdir=terraform output -raw managed_environment_status_lambda_name
terraform -chdir=terraform output -raw managed_environment_build_context_bucket_name
terraform -chdir=terraform output -raw managed_tool_repository_name
terraform -chdir=terraform output -raw managed_tool_codebuild_project_name
terraform -chdir=terraform output -raw managed_tool_control_lambda_name
terraform -chdir=terraform output -raw managed_tool_status_lambda_name
```

Sign in as a platform administrator and open **Platform Settings ->
Environments**. The deployment publishes only Standard. Within five minutes,
the catalog bootstrap creates Java, Go, Rust, Maven, and Gradle tool families
and queues their initial versions for import.
When the deployment enables Instances compute (and so publishes the x86_64
core image), the bootstrap also creates an x86_64 version of each of the five
tools and starts the Java, Go, and Rust x86_64 builds. They are not published
or recommended automatically.

This test covers three distinct paths:

1. **Protected baseline:** Standard supplies Node.js and Python without catalog
   imports.
2. **Shipped catalog tools:** Java, Go, Rust, Maven, and Gradle exercise the
   bootstrap and import path.
3. **Administrator-created tools:** `.NET SDK` is a representative custom tool
   used to exercise tool creation and presets. It is not otherwise privileged
   or required by the platform.

### Verify shipped catalog tools

For each shipped tool:

1. Follow its CodeBuild log.
2. Confirm the source URL, retained source digest, publisher evidence, OCI
   digest, SBOM, compressed size, and core compatibility evidence are visible.
3. Confirm the version command and representative build run as the non-root
   runtime user.
4. Review ECR findings. Accept Critical or High findings only for this
   disposable deployment. If ECR reports the normalized artifact as
   unsupported, confirm the status shows the reason ECR gave, then either
   rebuild it or explicitly accept that scan limitation and confirm the
   acceptance remains visible.
5. Publish the version. Mark Java as recommended before publishing Maven or
   Gradle. Recommendations are per architecture: on an Instances-enabled
   deployment, repeat this for the x86_64 versions, recommending x86_64 Java
   before building x86_64 Maven or Gradle.

### Verify custom tool creation

Create a `.NET SDK` tool using an official Linux ARM64 SDK archive and the
`.NET` preset. Confirm source inspection, normalization, scanning, `dotnet
--version`, and a real console build succeed, then publish it.

On an Instances-enabled deployment, also select an arm64 Rust version, choose
**Add x86_64 build**, enter the x86_64 archive URL, and confirm the installer
script targets `x86_64-unknown-linux-gnu` and the build succeeds.

### Verify environment composition

Create and publish the following environments based on Standard:

| Environment | Selected tools                                 | Path under test            |
| ----------- | ---------------------------------------------- | -------------------------- |
| Go          | Go                                             | A standalone shipped tool  |
| Maven       | Maven; recommended Java is added automatically | Tool dependency resolution |
| .NET        | The administrator-created `.NET SDK`           | Custom tool composition    |

For each environment, confirm the generated Dockerfile copies tools from exact
OCI digests and retains the protected base entrypoint, command, user, port, and
health behavior. Confirm the projected and actual compressed image sizes stay
below the configured AgentCore image limit.

Create spaces with small repositories that exercise each selected toolchain.
In **Space Settings -> Environment**, assign each published environment and
start a new intent. Confirm the intent detail and audit views show the exact
environment revision, image digest, runtime version, endpoint, compatibility
version, tool snapshots, and passed verification result.

To verify immutable intent targeting:

1. Start an intent and record its environment revision and runtime endpoint.
2. Change the space's environment assignment.
3. Resume, rewind, cancel, and stop the original intent.
4. Confirm its detail and audit views retain the original revision and
   endpoint, while a newly created intent uses the new assignment.

To verify updates:

1. Publish a second Go tool version and leave the original recommended.
2. Confirm existing environments remain unchanged.
3. Mark the new Go version recommended and confirm affected environments show a
   structured tool update warning.
4. Edit one affected environment to select the new exact version, then build
   and publish it.
5. Publish a new Standard revision and confirm dependent environments retain
   their published revisions until **Rebuild on latest base** is used.

Inspect failures through the UI or the resource outputs above. Critical and
High findings must stop at security review until a platform administrator
accepts them. The findings and acceptance record must remain visible after
publication. Image build, container validation, and AgentCore endpoint failures
must leave the previous published revision and space assignments unchanged.

When testing is complete, delete the test intents and retire the catalog-backed
test environments in the UI. Environment and tool images are retained while
the stack exists; the non-production repositories are force-deleted with the
stack. Managed AgentCore runtimes and endpoints are created by the control
plane rather than Terraform, so delete remaining test endpoints and runtimes
in the AgentCore console before destroying the logical deployment. Use the
revision details in **Platform Settings -> Environments** to identify the
runtime ID, version, and endpoint. The resources are also tagged with
`ManagedEnvironment` and `ManagedEnvironmentRevision`.

After those resources are removed, destroy the logical deployment:

```bash
./scripts/destroy.sh "$AIDLC_TEST_ENV"
unset AIDLC_TEST_ENV
```

The script refuses production environments and performs the required deletion-protection update for non-production data stores.
A bare `terraform destroy` remains blocked by those protections.

## WAF origin verification

Run the credential-free Terraform configuration tests from the module directory:

```sh
cp terraform/.terraform.lock.hcl terraform/modules/security/waf/.terraform.lock.hcl
terraform -chdir=terraform/modules/security/waf init -backend=false
terraform -chdir=terraform/modules/security/waf test
```

The copied lock file pins the module tests to the provider versions of `terraform/.terraform.lock.hcl`. Git ignores it, so copy it again after the root lock file changes. This works with or without a Terraform plugin cache (`TF_PLUGIN_CACHE_DIR` or `plugin_cache_dir`).

CI instead points the module init at the root's providers with `-plugin-dir`, because its runners have no plugin cache. Do not use `-plugin-dir` locally when a plugin cache is configured: the init fails and replaces the cached provider with a symlink into your checkout, and later inits that use the cache fail. If that happened, delete the provider version directory from the cache (for example `<cache>/registry.terraform.io/hashicorp/aws/<version>`) and run the root init again.

The tests live in `terraform/modules/security/waf/tests/` because the module needs an `aws.us_east_1` provider from its caller, and `terraform validate` cannot pass one to a test run that plans the module on its own ([hashicorp/terraform#28490](https://github.com/hashicorp/terraform/issues/28490)). A test for another module that declares `configuration_aliases` goes in that module's `tests/` directory too, with its own step in `.github/workflows/terraform.yml`. For the same reason, `terraform validate` inside the module directory fails; validate from `terraform/`. A plain `terraform -chdir=terraform test` does not run the WAF tests; run them from the module directory as above.

The tests check the API path scope, blocking rule, managed-rule preservation, disabled sampling, WAF-disabled configuration, and the building-block exemption (the counted body-content rules, the labelling and blocking rules, and which methods and paths the exemption matches), and the optional CloudFront IP allowlist (no IP set and no rule by default; with allowed CIDRs, an IP set in CloudFront scope, a blocking rule at priority 0, and nothing on the regional web ACL). These tests inspect planned configuration; they do not execute the AWS WAF engine.

For a deployed non-production environment, verify both `enable_waf` settings after Terraform apply and WAF propagation. Use a current Cognito JWT and an authenticated REST route such as `/api/projects`:

| Request                                                                | `enable_waf = true`        | `enable_waf = false`                               |
| ---------------------------------------------------------------------- | -------------------------- | -------------------------------------------------- |
| CloudFront URL, valid JWT                                              | Normal authorized response | Normal authorized response                         |
| Direct API Gateway stage URL, valid JWT, no origin header              | WAF 403                    | Normal authorized response                         |
| Direct stage URL, valid JWT, incorrect origin header                   | WAF 403                    | Normal authorized response                         |
| Direct stage URL, valid JWT, URL-encoded `/api` path, no origin header | WAF 403                    | Normal response if the API routes the encoded path |
| CloudFront URL, missing or invalid JWT                                 | Authentication rejection   | Authentication rejection                           |
| CloudFront OPTIONS preflight and configured OAuth callback             | Existing flow works        | Existing flow works                                |
| Cognito local login and configured SSO login                           | Existing flow works        | Existing flow works                                |

Also verify in a controlled test that the correct origin header with a missing or invalid JWT still fails authentication, and that a request matching an existing blocking managed rule remains blocked with the correct header.

Also check that saving a building block whose body contains `../templates/foo.md` and an HTML comment succeeds, and that the same body sent to another write route (for example `POST /api/projects`) is still blocked with a WAF 403.

Retrieve the secret securely from `/{project}/{environment}/cloudfront-origin-secret` in SSM; do not print it, record it in test output, or paste it into shell history. Check that WAF request sampling remains disabled and any separately configured WAF logs redact the header.

## Enterprise SSO integration test

The repository includes a disposable Cognito User Pool that behaves as an
upstream OIDC provider. Contributors can use it to validate the browser
redirect, claim mapping, access gate, authoritative role behavior, and
`sso-only` UI without an Entra or Okta tenant.

This workflow intentionally uses `deploy-terraform.sh` and
`deploy-frontend.sh` against a contributor test deployment. Product
installations should use `install.sh` as documented in the
[Enterprise SSO guide](../getting-started/enterprise-sso.md).

The main stack and disposable identity provider create billable AWS resources.
Use a non-production environment, keep both Terraform states, and complete the
cleanup step.

### 1. Deploy the test stack in local mode

Start from a repository checkout with a direct deployment already configured:

- AWS credentials select the test account.
- `terraform/environments/<environment>.tfvars` and the matching
  `.s3.tfbackend` file exist.
- The tfvars region matches the account and environment being tested.

The commands below use `dev`; substitute the configured test environment
consistently:

```bash
./scripts/deploy-terraform.sh dev --auth-mode local
./scripts/deploy-frontend.sh dev

export AIDLC_OIDC_CALLBACK="$(
  terraform -chdir=terraform output -raw oidc_idp_callback_url
)"
export AIDLC_TEST_REGION="$(
  terraform -chdir=terraform output -raw aws_region
)"
```

### 2. Deploy the disposable identity provider

Use the same AWS profile and region as the main deployment:

```bash
terraform -chdir=test/fixtures/oidc-idp init
terraform -chdir=test/fixtures/oidc-idp apply \
  -var "aws_region=$AIDLC_TEST_REGION" \
  -var "downstream_callback_url=$AIDLC_OIDC_CALLBACK"

terraform -chdir=test/fixtures/oidc-idp output -json provider_config \
  > /tmp/aidlc-test-idp.json

export TEST_IDP_POOL="$(
  terraform -chdir=test/fixtures/oidc-idp output -raw user_pool_id
)"
```

The fixture state contains a generated OIDC client secret. Treat that state as
sensitive and destroy the fixture after testing.

### 3. Create test identities

Create three users with separate email addresses and strong disposable
passwords. The following commands create the member:

```bash
aws cognito-idp admin-create-user \
  --region "$AIDLC_TEST_REGION" \
  --user-pool-id "$TEST_IDP_POOL" \
  --username member@example.com \
  --message-action SUPPRESS \
  --user-attributes \
    Name=email,Value=member@example.com \
    Name=email_verified,Value=true \
    Name=name,Value="Test Member"

aws cognito-idp admin-set-user-password \
  --region "$AIDLC_TEST_REGION" \
  --user-pool-id "$TEST_IDP_POOL" \
  --username member@example.com \
  --password '<disposable-strong-password>' \
  --permanent
```

Repeat both commands for `admin@example.com` and `denied@example.com`, changing
the email, username, display name, and password. Assign the member and
administrator groups:

```bash
aws cognito-idp admin-add-user-to-group \
  --region "$AIDLC_TEST_REGION" \
  --user-pool-id "$TEST_IDP_POOL" \
  --username member@example.com \
  --group-name aidlc-user

aws cognito-idp admin-add-user-to-group \
  --region "$AIDLC_TEST_REGION" \
  --user-pool-id "$TEST_IDP_POOL" \
  --username admin@example.com \
  --group-name aidlc-user
aws cognito-idp admin-add-user-to-group \
  --region "$AIDLC_TEST_REGION" \
  --user-pool-id "$TEST_IDP_POOL" \
  --username admin@example.com \
  --group-name aidlc-admin
```

Leave `denied@example.com` out of `aidlc-user`.

### 4. Verify hybrid login and role mapping

```bash
./scripts/deploy-terraform.sh dev \
  --auth-mode hybrid \
  --sso-config /tmp/aidlc-test-idp.json
./scripts/deploy-frontend.sh dev
```

Create a separate browser profile or isolated browser context for the local
administrator, test member, test administrator, and denied user before signing
in. Different tabs and additional private windows in the same browser can
share the upstream IdP cookie and are not isolated. Separate browser profiles,
different browsers, Firefox containers, or separate Playwright browser
contexts are suitable.

This isolation is intentional. AI-DLC logout clears the application and
federation-broker session, but an application cannot portably terminate both
OIDC and SAML IdP sessions. The disposable IdP therefore reuses the identity
already authenticated in a browser context. It receives no fixture-specific
account-switch behavior; this is the same upstream-session boundary used for
every configured identity provider.

Verify each path in its assigned context:

| User                 | Expected result                                    |
| -------------------- | -------------------------------------------------- |
| Existing local admin | Cognito account form still works                   |
| Test member          | Can sign in; cannot see platform Admin             |
| Test admin           | Can sign in; sees platform Admin                   |
| Denied user          | Sees a sign-in failure; no platform session exists |

Cognito can reduce a pre-token access-gate rejection to a bare `invalid_grant`,
the same error used for expired or replayed authorization codes. The callback
only shows **Access denied** when Cognito or the upstream provider preserves an
explicit `SSO_ACCESS_DENIED` or `access_denied` marker; otherwise it offers a
generic retry.

In **Admin -> Users**, both admitted federated users should say
**Managed by DisposableCognito** and have no role-edit button. The denied
identity also remains in this administrative directory because Cognito creates
its user record before the access gate runs. It must be marked **access denied**,
must not have an effective Admin badge, and must not appear in a space's
**Add member** user list.

As a space owner, open **Space Settings -> Members** and verify:

1. Both admitted federated users appear as **DisposableCognito** identities.
2. The local administrator appears separately as a **Cognito account**.
3. The denied user does not appear.
4. Adding the test member allows that identity to open the space after sign-in.
5. The assigned space role is reflected in the available settings and
   discussion controls.
6. A discussion message posted by the test member is rendered as that user's
   own message, not as another member's message.

In the test administrator's browser context, remove `aidlc-admin`, log out of
AI-DLC, and sign in again. Reusing that context for the same identity is
expected here. The Admin entry must disappear:

```bash
aws cognito-idp admin-remove-user-from-group \
  --region "$AIDLC_TEST_REGION" \
  --user-pool-id "$TEST_IDP_POOL" \
  --username admin@example.com \
  --group-name aidlc-admin
```

Add the group back before testing `sso-only`. To verify that external roles are
authoritative, manually add the downstream federated username to its Cognito
`platform-admin` group. After a fresh SSO login, the token must still contain
only roles mapped from the upstream claim.

### 5. Verify SSO-only and clean up

After the SSO administrator works:

```bash
./scripts/deploy-terraform.sh dev \
  --auth-mode sso-only \
  --sso-config /tmp/aidlc-test-idp.json
./scripts/deploy-frontend.sh dev
```

The Cognito account form must be absent. Restore local mode before deleting the
fixture because the main Terraform configuration still reads its client
secret:

```bash
./scripts/deploy-terraform.sh dev --auth-mode local
./scripts/deploy-frontend.sh dev

terraform -chdir=test/fixtures/oidc-idp destroy \
  -var "aws_region=$AIDLC_TEST_REGION" \
  -var "downstream_callback_url=$AIDLC_OIDC_CALLBACK"

rm -f /tmp/aidlc-test-idp.json
unset AIDLC_OIDC_CALLBACK AIDLC_TEST_REGION TEST_IDP_POOL
```

## AgentCore tests

AgentCore has two separate test layers:

1. The deterministic AgentCore test project, which uses local test containers
   and does not call a model.
2. The credentialed local E2E, which runs the real Claude, Kiro, OpenCode, and
   Codex CLIs against real models.

Neither test requires a deployed AI-DLC stack.

### Deterministic AgentCore tests

Run the AgentCore project from the repository root:

```bash
npx vitest run --project=agentcore
```

These tests are suitable for normal pull request validation. They require a
running Docker daemon because the Vitest global setup starts DynamoDB Local and
Gremlin Server with Testcontainers. They do not require model credentials and
do not incur model usage.

Run the repository checks before opening a pull request:

```bash
npm run lint
npm run format:check
npm run secretlint
npx vitest run --project=agentcore
```

### SRT image integration tests

Requires Node 22/24 and Docker with ARM64 support (native or emulated).
Run from the repository root; no AWS or model credentials are needed:

```bash
./scripts/agent-e2e-testing.sh --sandbox
```

The runner builds the AgentCore image and tests the actual starter configuration,
restrictive settings and sandboxing disabled, through both process launch helpers.
The test fixture is mounted only for testing and is excluded from the production image.

| Operation                                 | Disabled | Starter  | Restrictive settings                            |
| ----------------------------------------- | -------- | -------- | ----------------------------------------------- |
| Workspace write/read                      | Succeeds | Succeeds | Succeeds                                        |
| Claude session write on a fresh workspace | Succeeds | Succeeds | Succeeds                                        |
| Credential-file read                      | Succeeds | Blocked  | Succeeds                                        |
| Original credential-file modification     | Succeeds | Blocked  | Blocked                                         |
| Protected test-file read/write            | Succeeds | Succeeds | Blocked; original file remains unchanged        |
| Write allowed beneath a denied directory  | Succeeds | Succeeds | Blocked; parent deny takes precedence           |
| Engine credential directory read/write    | Succeeds | Blocked  | Blocked                                         |
| Create nested user/mount namespaces       | Succeeds | Blocked  | Blocked                                         |
| Direct connection to the test server      | Succeeds | Blocked  | Blocked                                         |
| HTTP request to the test server           | Succeeds | Succeeds | Proxy returns 403; destination receives nothing |
| SRT denial event                          | None     | None     | Destination and port logged                     |
| Round trip through the runtime MCP bridge | Succeeds | Succeeds | Succeeds when Unix sockets are allowed          |

The restrictive policy also runs with Unix sockets disabled, verifying that the
MCP bridge is then blocked. Credential checks use dummy files at the four paths
listed in the starter. The restrictive test policy denies reads elsewhere.
The starter also runs with `filesystem.disabled: true`: the other file operations
of the table succeed, and the engine credential directory stays blocked.

The tests also check stdin delivery, exit status, temporary-file cleanup and the
installed SRT version. Set `AGENTCORE_IMAGE` to reuse a local image or `KEEP_E2E=1`
to retain containers and logs on failure. The runner supplies
`seccomp=unconfined` and `systempaths=unconfined` for local Docker testing only.
Timeout and credential-cancellation cases also verify that SRT removes its
temporary filesystem mount points before returning.

The runner repeats every case in a container that has a file system of its own
mounted at `/mnt/aidlc`, which stands for the workspace storage of native intents.
The results must be the same. It then runs the workspace scope fixture in such a
container. The fixture starts processes through the runtime's own launch code, as
a platform intent and as a native intent, with sandboxing disabled, with the
starter configuration and with restrictive settings:

| Operation                                               | Platform intent                   | Native intent                      |
| ------------------------------------------------------- | --------------------------------- | ---------------------------------- |
| List the storage root                                   | Empty                             | Only the path to its own workspace |
| Read and write its own workspace                        | Not applicable                    | Succeeds                           |
| List, read or write another workspace or a cache        | Blocked                           | Blocked                            |
| Follow a link into another workspace, or use `..`       | Blocked                           | Blocked                            |
| Reach the storage through `/proc` of another process    | Blocked                           | Blocked                            |
| Remove the cover from a nested user and mount namespace | Blocked                           | Blocked                            |
| Write to the storage root                               | Blocked                           | Blocked                            |
| Write to the runtime's own code                         | Blocked                           | Blocked                            |
| Read the engine credential directory                    | Succeeds with sandboxing disabled | Blocked                            |
| Direct connection to port 2049 of the test server       | Succeeds with sandboxing disabled | Blocked                            |
| Tunnel to port 2049 through the sandbox proxy           | Blocked when sandboxed            | Blocked                            |
| Tunnel to another port through the sandbox proxy        | Follows the sandbox policy        | Follows the sandbox policy         |

A native intent is sandboxed in all three runs: with sandboxing disabled it gets
the starter configuration. The fixture also checks:

- a program that engine Git starts from a checkout's configuration. It sees what a
  process of the same intent sees. For a platform intent engine Git is not
  sandboxed, so that program still reaches port 2049 of the test server. In the
  workspace of a native intent, engine Git that reads a checkout runs in the
  sandbox: the program has no such connection and cannot read the engine
  credential directory. A Git command that holds a credential is not started in a
  native checkout;
- the runtime-owned MCP server, and an MCP server under a connection check, with
  sandboxing disabled, with the starter configuration, and with a policy that
  denies reading `/mnt/aidlc` itself;
- exit codes and a timeout with sandboxing disabled: a command that is stopped does
  not outlive its launch, and Git that cannot be started is not read as an answer
  of Git. Inside the sandbox of a native workspace it reports exit code 1, as any
  command that cannot be started does there;
- a process of a native intent that leaves its process group: it ends with its
  launch;
- `native-prepare` against a Git server in the container. The clone runs through
  the engine's credential path behind the cover. Each repository holds more than
  the 100 files from which Git uses its parallel checkout, so the workers that
  prepare asks for start there as well. Afterwards the checkouts lie
  below `<owner>/<repo>/` on the intent branch, the start commits are recorded,
  the attachments are in place, and no file of the workspace holds the credential.
  Engine Git on the prepared checkout runs in the sandbox and sees the work tree
  as it is. It reads the parallel checkout setting that prepare left in the
  checkout, and writes 150 removed files back with eight workers. A second run
  keeps local work;
- the install of a methodology at the end of that prepare, with a methodology of
  the fixture in the place of AI-DLC: a repository at the Git server with a
  script that packages an installer. Its source is fetched with a read credential
  that the broker is asked for on behalf of the methodology. The packaging runs
  on the container's own disk and the installer in the workspace; asked from
  inside, both reach their own workspace and nothing else of the storage, not
  port 2049 and not the engine credential directory. The package lies in the
  cache of the space afterwards, without the credential, the install is recorded
  once, and the second run installs nothing again. A step of the packaging and
  one of the installer try to write the package they were given and a file above
  the directories of the run, and cannot. The whole of it runs twice: with
  sandboxing disabled, and with restrictive settings that name neither the
  workspace nor the directory the packaging writes to;
- a turn in that prepared workspace, as `native-turn` runs it, under the same two
  policies. The fixture stands in for Claude Code with a script of its own and for
  the methodology with an adapter of its own. The stand-in runs in the primary
  repository and is given the adapter's input. The sandbox starts beside the
  repositories, so the placeholders of the sandbox are in the workspace and not in
  the checkout. Asked from inside, the stand-in reaches its own workspace and
  nothing else of the storage, not port 2049 and not the engine credential
  directory. It holds the model credential and none for a remote: its commit is in
  the checkout afterwards, and its push does not arrive at the Git server. The
  conversation is kept in the workspace, and the MCP configuration of the run lay
  outside it and is removed;
- that a scope is refused for an unsafe id and for a workspace path that is a link.

The install of AI-DLC itself needs Bun and two hosts outside the container, so it
is not part of this fixture. Two scripts run it in the same image, and the header
of each says how to start it:

- `scripts/native-prepare-probe.mjs` prepares a workspace with the code of the
  image, which fetches AI-DLC from upstream, packages it and sets it up. It checks
  what the checkout holds afterwards, and that a second intent of the space is
  served from the cache.
- `scripts/native-plugins-probe.mjs` installs AI-DLC with two plugins from a Git
  server in the container, and with one that AI-DLC holds back, which has to fail
  the install.

A turn of AI-DLC needs a model. The deterministic tests run the real adapter with
a scripted stand-in for Claude Code (`lambda/agentcore/test/fixtures/scripted-claude.mjs`),
which leaves the records that AI-DLC 2.11.5 wrote at the same point of a real run
(`lambda/agentcore/test/fixtures/aidlc-records/`). One script makes real model
calls, and its header names the credential it needs:

- `scripts/native-turn-probe.mjs` prepares a workspace as the first script does,
  then runs a first turn and an answer with the code of the image: the real Claude
  Code, AI-DLC and a model. It checks that the turn ends as the report of the run
  and AI-DLC's records say, that the answer reaches the same conversation, and
  what the turn left behind.

Docker cannot provide an NFS mount, so the deny of the local port of an NFS mount
is covered by unit tests only.

These checks do not exercise live harness/model calls or full intent execution.
See [Agent sandboxing](../using-the-platform/agent-sandboxing.md) for configuring
policies in the application.

### Harness tool logs

Both launch helpers log `cli.tool` events from Claude, Kiro, Codex and OpenCode's
JSON output, with or without SRT. Each reported tool result includes its name,
call ID when available, status, paths or command, and bounded, redacted failure
details. Failures use `WARN`, successes use `INFO`, even when the harness exits
zero. `cli.error` records recognized harness error events at `WARN`. Stage harness
exits use `INFO` for zero and `ERROR` for nonzero.

SRT denials, cleanup failures, dropped observations (`sandbox.log_gap`) and
unclassified violations use `WARN`; sandbox setup failures use `ERROR`.
Startup and optional file-write observations use `INFO` (a file observation alone
does not confirm a denial). Set the existing Terraform `powertools_log_level`
to `"WARN"` (`POWERTOOLS_LOG_LEVEL` in the runtime) to hide successful tool calls
and other `INFO` logs while keeping warnings and errors. Raw stderr and plain
console output bypass this setting.

The `invocationId` links these records to SRT events; stage and persona launches
also supply execution context. A tool failure alone is not proof of an SRT
denial. Conversation events, write contents and successful tool output are
excluded from these logs. Full stdout still reaches existing UI/capture callers;
JSON conversation output is no longer duplicated into runtime logs. Stderr
logging is unchanged. Tools that never report a result are not covered.

### Local multi-CLI E2E

[`scripts/agent-e2e-testing.sh`](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/main/scripts/agent-e2e-testing.sh)
is the only user-facing runtime E2E command. It builds and runs the production
AgentCore container locally, using DynamoDB Local and Gremlin Server instead of
deployed AWS resources.

The E2E makes real model calls and can incur usage charges. Claude, Kiro,
OpenCode, and Codex run sequentially to limit spend and avoid shared
conversation-store races.

#### Prerequisites

- Docker with Buildx
- Native ARM64 execution or working `linux/arm64` emulation
- Outbound HTTPS access from Docker containers
- A Bedrock API key for Claude, OpenCode, and Codex
- A Kiro API key for Kiro
- For Codex, the OpenAI models (`openai.gpt-5.*`) enabled in Bedrock for the
  chosen `AWS_REGION`

Before making model calls, the script checks Docker, Buildx, ARM64 execution,
key presence, model syntax, and outbound connectivity. It supplies inert AWS
credentials to DynamoDB Local and does not require an AWS profile, Terraform
state, Cognito login, or deployed stack.

When running behind an HTTP proxy, export the standard proxy variables before
starting the E2E:

```bash
export HTTP_PROXY=http://proxy.example.com:8080
export HTTPS_PROXY=http://proxy.example.com:8080
export NO_PROXY=localhost,127.0.0.1
./scripts/agent-e2e-testing.sh
```

The harness forwards non-empty standard proxy variables, including lowercase
variants, to the Buildx build, outbound-connectivity check, and AgentCore test
containers. No proxy flags or container variables are added when none are set.
The Docker daemon still needs its own proxy configuration to pull base and test
images.

#### Run all CLIs

To avoid placing credentials directly in shell history, enter them in a Bash
session without echo:

```bash
read -rsp 'Bedrock API key: ' BEDROCK_API_KEY; printf '\n'
read -rsp 'Kiro API key: ' KIRO_API_KEY; printf '\n'
export BEDROCK_API_KEY KIRO_API_KEY

./scripts/agent-e2e-testing.sh

unset BEDROCK_API_KEY KIRO_API_KEY
```

For non-interactive use, the equivalent command is:

```bash
BEDROCK_API_KEY=... KIRO_API_KEY=... ./scripts/agent-e2e-testing.sh
```

`AWS_BEARER_TOKEN_BEDROCK` is accepted when `BEDROCK_API_KEY` is absent.

#### Run selected CLIs

`E2E_CLIS` is a comma-separated list. Only credentials needed by the selected
CLIs are required:

```bash
# Claude, OpenCode, and Codex use the same Bedrock key.
E2E_CLIS=claude,opencode,codex ./scripts/agent-e2e-testing.sh

# Kiro only.
E2E_CLIS=kiro ./scripts/agent-e2e-testing.sh

# Codex only.
E2E_CLIS=codex ./scripts/agent-e2e-testing.sh

# Claude through a Bedrock gateway. BEDROCK_API_KEY is then the gateway key.
BEDROCK_GATEWAY_URL=https://gateway.example.com E2E_CLIS=claude ./scripts/agent-e2e-testing.sh
```

The examples assume the corresponding key was already exported.

#### Configuration

| Variable                   | Default                                              | Purpose                                            |
| -------------------------- | ---------------------------------------------------- | -------------------------------------------------- |
| `BEDROCK_API_KEY`          | none                                                 | Bedrock authentication for Claude, OpenCode, Codex |
| `AWS_BEARER_TOKEN_BEDROCK` | none                                                 | Alias used when `BEDROCK_API_KEY` is absent        |
| `KIRO_API_KEY`             | none                                                 | Kiro authentication                                |
| `AWS_REGION`               | `us-east-1`                                          | Bedrock region                                     |
| `BEDROCK_MODEL`            | `us.anthropic.claude-sonnet-4-6`                     | Bare Bedrock model or inference-profile ID         |
| `KIRO_MODEL`               | `auto`                                               | Kiro model ID                                      |
| `CODEX_MODEL`              | `openai.gpt-5.5`                                     | Exact Codex-on-Bedrock model ID (`openai.*`)       |
| `E2E_CLIS`                 | `claude,kiro,opencode,codex`                         | CLIs to run, in execution order                    |
| `BEDROCK_GATEWAY_URL`      | none                                                 | Bedrock gateway that Claude calls instead of AWS   |
| `AGENTCORE_IMAGE`          | none                                                 | Existing local ARM64 image; skips the image build  |
| `KEEP_E2E`                 | `0`                                                  | Set to `1` to retain resources after a failed run  |
| `E2E_OUTPUT_DIR`           | per-run path under `test/e2e/artifacts/agent-output` | Normalized output reports                          |

With `BEDROCK_GATEWAY_URL`, `BEDROCK_API_KEY` is the key of that
[Bedrock gateway](../using-the-platform/bedrock-gateway.md), and OpenCode and Codex
cannot be selected because they can only call AWS endpoints. Set
`BEDROCK_GATEWAY_DISABLE_CONTENT_TYPE_GUARD=true` for a gateway that changes the
stream `Content-Type`.

Do not prefix `BEDROCK_MODEL` with `amazon-bedrock/`. The harness adds that
provider prefix for OpenCode and passes the bare value to Claude.

To reuse an image:

```bash
docker buildx build \
  --platform linux/arm64 \
  --load \
  --tag aidlc-agentcore:e2e \
  --file lambda/agentcore/Dockerfile \
  lambda

AGENTCORE_IMAGE=aidlc-agentcore:e2e ./scripts/agent-e2e-testing.sh
```

#### What the E2E verifies

For each selected CLI, the harness:

1. Seeds an isolated DynamoDB execution, Gremlin Intent, stage, and workspace.
2. Starts a fresh AgentCore container and runs the real CLI through `runStage`.
3. Requires the agent to call `ask_question` and park.
4. Verifies the pending gate and persisted CLI session ID.
5. Removes the container, answers the gate directly in the process store, and
   starts a new container with the same workspace volume.
6. Resumes the same CLI session.
7. Requires `create_artifact` and `send_output`.
8. Verifies the successful stage, graph edge, output, measured CLI usage, session identity,
   native edit parsing, output timestamps, and Git runtime exclusions.

Starting fresh and resume legs in separate containers exercises Claude's and
Codex's durable JSONL state, OpenCode's SQLite restore and persistence, and
Kiro's SQLite and v2 session-file restore and persistence.

The script continues after an individual CLI failure and prints a flat summary:

```text
Claude:   PASS
Kiro:     PASS
OpenCode: PASS
Codex:    PASS
```

It exits nonzero if any selected CLI fails.

Each run also writes one normalized transcript report per selected CLI and
refreshes the standalone frontend fixture at
`/agent-output-preview.html`. Start it without model calls with:

```bash
npm run dev:agent-output
```

#### Credentials and cleanup

Keys are written to a mode-`0600` temporary file, mounted read-only into local
test containers, and deleted by the exit trap. Key values are not passed through
Docker command arguments or `--env`, stored in container metadata, written to
SSM, or sent to a deployed stack.

Successful runs remove their containers, named volumes, private network, local
fixtures, and logs. To retain a failed run:

```bash
KEEP_E2E=1 ./scripts/agent-e2e-testing.sh
```

The failure output prints the resource label and log directory. Inspect retained
resources with:

```bash
docker ps -a --filter 'label=aidlc.e2e=<run-id>'
docker volume ls --filter 'label=aidlc.e2e=<run-id>'
ls -la '<log-directory>'
```

After inspection, remove retained resources:

```bash
docker ps -aq --filter 'label=aidlc.e2e=<run-id>' |
  while read -r id; do docker rm -f "$id"; done
docker volume ls -q --filter 'label=aidlc.e2e=<run-id>' |
  while read -r id; do docker volume rm -f "$id"; done
docker network rm 'aidlc-e2e-<run-id>'
rm -rf '<log-directory>'
```

The temporary credential file is deleted even when `KEEP_E2E=1`.

### Deployed-stack diagnostics

[`scripts/phaseb.sh`](https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/main/scripts/phaseb.sh)
remains a diagnostic tool for an already deployed AgentCore stack. It reads
Terraform outputs and exercises deployed routing and persistence. The local E2E
does not invoke it.

Use `agent-e2e-testing.sh` for local container lifecycle coverage. Use `phaseb.sh` only
when diagnosing deployed infrastructure or routing behavior.

The credentialed E2E is intentionally local and manual; it is not a GitHub
Actions workflow.

## Native intent loop

A native intent (`engine: "native"`) is run by its own loop in the orchestrator
(`lambda/v2-orchestrator/native.js`): it prepares the workspace, runs turns of
the coding CLI, and opens a gate when a turn waits for a member. Two suites
drive it, both with the production process store on DynamoDB Local
(`test/fixtures/native-world.js`), the runtime and the member scripted:

- `test/native-loop.test.js` runs the control flow with a durable context that
  never replays, and scripted results of every kind: a wait, work left,
  completion, a failure, and an end that could not be read. It also covers the
  flag switched off, a cancel at a gate and during a turn, the mark of a long
  turn, and the grants of a job.
- `test/native-loop-replay.test.js` runs the same handler on the local durable
  runner, where each job reports after the execution has suspended, so every
  step forward is a new invocation that replays the earlier ones.

```bash
npx vitest run --project=v2-orchestrator test/native-loop.test.js test/native-loop-replay.test.js
```

On the local runner, complete a callback either before the handler starts to
wait or once the execution has suspended. A callback that is raced against a
timer and completed in the moment of the suspension is not picked up before
the timer fires; the replay suite says how it stays clear of that moment.

The first run of a real native intent in a deployment, with a model, is the dev
journey of PR 11 in `docs/development/native-execution-plan.md`.

## Question and gate attachments

The deterministic suites cover upload validation and promotion, answer/file
transactions (including competing answers and stale run/stage ownership),
engine-data reads, and resumed agent context. For a deployed-stack check:

1. Start an intent and wait for an agent question. Attach a PDF and an image,
   wait for processing, then submit the answer. Verify their names and downloads
   in question history and that the resumed agent can read both files.
2. At a stage review, attach a file and request changes. Repeat with **Approve**
   and feedback at a later review; verify the next invocation can read the file.
   Use a stage with collaborators and a reviewer, and verify their fresh sessions
   receive the file paths and can read the references as well as the lead.
3. Upload and remove a file without answering. Verify it never becomes an input.
   Switch between parallel questions and verify files stay with their question.
4. Try an unsupported format, an empty file, and a file larger than 5 MB.
   Verify an unauthorized user cannot upload or download the files.
5. Have two users attach files to the same question. Verify both see the full
   list and uploader names, and a third decision maker can submit both files.
   Remove another person's file as a decision maker; verify a reader cannot.
6. Approve a stage review with feedback and files. Verify the next stage and
   each unit lane receive the approval guidance on their next start. Repeat
   with override-and-approve and grant-autonomy. Verify request-changes and
   loop-back still return feedback to the stage being revised.
7. Rewind past that approval. Verify its guidance is absent until the stage
   runs and is reviewed again. Approve the new review without feedback and
   verify the old text does not return.
8. Open an execution started before gate-file support was confirmed. Its
   question and review attachment pickers must be hidden, while text answers
   and existing file downloads still work. Direct upload reservations and
   file-bearing answers must return `gate_attachments_unsupported`. Restart
   onto an updated orchestrator and runtime and verify the pickers appear.

Deploy the intents, orchestrator, and MCP tools Lambdas, AgentCore image,
engine-data Lambda (when enabled), and frontend together for this feature.
It adds optional persisted fields and
uses existing attachment routes, bucket prefixes, and permissions; no migration
or orchestrator replay-step changes are needed. No credentialed E2E is required
for the deterministic checks above.
Approval guidance is derived from existing HUMAN and STAGE rows. Executions
already in progress whose old UI did not send approval feedback need no data
migration. Construction engine approval feedback is outside this change.

## Frontend design-system guards

Two deterministic tests in the frontend suite (`npm --prefix frontend test`)
protect the [UI conventions](ui-conventions.md). They read source files only
and need neither Docker nor credentials.

### Guard ratchet

`frontend/src/test/dsGuards.test.ts` counts known anti-patterns in each source
file and compares the counts with `frontend/src/test/dsGuards.baseline.json`.
A file may never exceed its baseline count, and a file that is absent from the
baseline must have none. Existing occurrences are tolerated until they are
removed; new ones fail the test.

| Guard                   | Counts                                                         |
| ----------------------- | -------------------------------------------------------------- |
| `details-element`       | The HTML `<details>` element                                   |
| `window-confirm`        | Calls to `window.confirm(`                                     |
| `font-size-below-11px`  | `text-[8px]`, `text-[9px]`, and `text-[10px]`                  |
| `amber-text-workaround` | `text-amber-500` and `text-amber-600`                          |
| `indigo-palette`        | Any `indigo-` palette class                                    |
| `raw-status-jsx-text`   | An uppercase backend status, such as `FAILED`, as element text |

The scan covers `frontend/src/**/*.ts` and `*.tsx`, excluding test files,
`src/test/`, and the design-system primitives in `src/components/ui/`.
`lib/statusModel.ts` is exempt from the status guard. The scan is textual, so a
pattern inside a comment or a string also counts.

When the test fails, replace the flagged pattern with the primitive named in
the UI conventions. When a file drops below its baseline, the test prints it;
tighten the baseline in the same change:

```bash
cd frontend
UPDATE_DS_BASELINE=1 npx vitest run src/test/dsGuards.test.ts
```

This rewrites the baseline with the current counts, increases included. Review
the diff before committing it: counts should only go down.

### Token contrast

`frontend/src/test/tokens.contrast.test.ts` parses the light (`:root`) and dark
(`.dark`) token blocks of `frontend/src/index.css`, resolves `var()` chains,
converts the colors to sRGB, and checks WCAG contrast ratios:

- Every `--agent-*-fg` status text token reads at 4.5:1 or better on
  `--background`, on `--card`, and on a 15 % tint of its own base color over
  the card, in both themes. The tint is the status pill pattern.
- `--warning` is a different color family from `--agent-waiting`, and
  `--warning-fg` meets the same three ratios.
- `--muted-foreground-on-tint` reads at 4.5:1 or better on the card and on a
  10 % primary tint over the card.
- Phase tokens (the colour-blind-safe Okabe-Ito palette) differ from every
  status color and from one another, and their foreground reads at 4.5:1 or
  better on its fill.
- `text-2xs` is 11 px on a 16 px line, and no font-size token is smaller than
  11 px.
- The animation plugin is registered and a global `prefers-reduced-motion`
  rule exists.

A failing case names the token and the theme. Fix the token value in
`index.css`; do not relax the threshold.

## Progressive repository discovery

Run `npx vitest run --project=shared lambda/shared/test/repository-discovery.test.js`
for deterministic coverage of large inventories, bounded requests, access
filtering, continuation, retries, timeouts and token refresh.

Before release, measure deployed discovery with more than 5,000 repositories
across multiple workspaces, organizations or installations. Use the configured
Lambda memory (current defaults: GitLab 512 MB; other connectors 128 MB).
Record provider, inventory size, memory, date, cold/warm duration, peak memory,
first-page time and total request count. Include slow and throttled responses;
verify pages return before the API Gateway deadline and retries preserve
completeness. Mock timing does not replace live measurements.
