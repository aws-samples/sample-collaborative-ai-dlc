# Platform Settings

The **Admin** page holds all platform-wide settings: users, agents, source control, and issue trackers. It is visible in the sidebar only to members of the Cognito **`platform-admin`** group (see [Setup](../getting-started/setup.md#bootstrap-the-first-platform-administrator) for bootstrapping the first admin); every underlying API is independently gated on the same group.

The page is organized into tabs.

A read-only **Deployment** strip sits above the tabs, showing the canonical application URL, environment, and region. The hostname it reports is the one the backend puts in its OAuth redirect URIs, so it is what every provider's callback URL must match. If you are browsing a hostname other than the canonical one — a deployment with a custom domain still answers on the CloudFront domain and on every alias — the strip says so, because the callback URLs shown further down deliberately use the canonical hostname rather than the one in the address bar.

The hostname itself is not editable here. It is set by the `app_domain` Terraform variable, and changing it needs a certificate, a CloudFront update, and a frontend rebuild. See [Setup → Custom domain](../getting-started/setup.md#custom-domain).

## Users

**User Management** — grant or revoke the platform-admin role for local Cognito
users. Changes apply at the user's next sign-in. Self-demotion is blocked, so
an installation cannot remove its current local administrator by accident.
Federated users show their identity provider and effective mapped roles, but
their role control is read-only because the external IdP is authoritative. See
[Enterprise SSO](../getting-started/enterprise-sso.md#role-and-access-mapping).

Day-to-day space access is _not_ managed here — it lives in each space's [Members tab](projects.md#members).

### Delete a user

Platform Admins can select the **trash icon** beside a local or SSO account and
confirm the deletion. The dialog shows the user's spaces when available.
You cannot delete yourself or a space's last Owner; assign another Owner first.

Deletion removes the account, all space memberships and any pending access
requests. Existing work and audit history remain. For SSO users, also revoke
access at the identity provider to prevent them from signing in again as a new
account.

Accounts deleted directly in Cognito have their space memberships and pending
access requests cleaned up after two consecutive hourly checks, normally within
one to two hours.

### Business roles

**Business roles → Enforce business roles** sets the default for stage edits and decisions, with or without SSO. New installations start with enforcement on. On the first upgrade that introduces this setting, existing installations start with it off so Owners and Members can continue their work. A Space Owner can turn enforcement on or off for their own space in **Space Settings → Members → Stage responsibilities**. Later changes to the platform default apply only to spaces that follow it. The effective setting applies to the next action, including on questions already open. Connected read-only stage editors and stage action controls refresh access every 30 seconds, so granting a role or disabling enforcement does not require a reload. Active editors recheck access on the next sync or save after the 30-second permission cache expires.

Space Owners can assign business roles in **Space Settings → Members**. When an enterprise SSO connection is configured, the **SSO mappings** section also lets platform admins map company groups or roles to business roles.

Terraform checks for the environment's existing DynamoDB sessions table when planning the installation. This requires `dynamodb:ListTables` for the deployment role and works even when the table is empty. Terraform initializes the setting once and preserves the admin's choice on later deployments.

### Space deletion

**Archive spaces instead of deleting them** decides what happens when a Space Owner deletes a space. It is off by default: a delete is permanent. When it is on, the space is hidden from everyone and listed under **Archived spaces**, with who archived it and when.

- **Restore** brings the space back with its members, settings and intents.
- **Delete permanently** removes the space and all of its data. This cannot be undone. If it fails partway, some data may already be gone: repeat it instead of restoring the space.

Archived spaces are kept, with their storage, until an admin deletes them. Turning the setting off affects later deletes only. An archived space still counts for the rule that a space's last Owner cannot be deleted: restore the space and assign another Owner, or delete it permanently.

## Agents

Everything the agent runtime needs to run:

The **General** tab contains the settings below. **Sandboxing** provides the
platform-wide SRT toggle and JSON policy editor; see [Agent sandboxing](agent-sandboxing.md).

- **Platform Agent Credentials** — fallback **Bedrock Bearer Token** (used by Claude Code, OpenCode, and Codex) and **Kiro API Key** values. Platform admins manage these SecureString parameters; a personal or space credential takes precedence. On a deployment with a [Bedrock gateway](bedrock-gateway.md) the first field is **Bedrock Gateway Key** and enables Claude Code only. See [Credential hierarchy](#credential-hierarchy) and [Prerequisites → Agent authentication](../getting-started/prerequisites.md#agent-authentication).
- **Agent CLIs** — enable or disable each agent CLI (Kiro, Claude Code, OpenCode, Codex) for the whole platform. A disabled CLI is greyed out on the intent compose page and in **Space Settings → Agent**, and the API rejects selecting it (`agent_cli_disabled`) when an intent starts, when you compose a draft with AI, or when a draft discussion assist runs. At least one CLI must stay enabled. Intents that already started on a CLI keep using it after it is disabled. All CLIs are enabled by default. Operators can pre-seed the set for a new deployment with the `disabled_clis` Terraform variable. Terraform applies that value only on first creation; after that, this switch owns it. A default model (including the `codex_model` Terraform default) only pins which model a CLI uses; it does not enable the CLI.
- **Default Models** — the platform-wide default model per CLI (Kiro, Claude Code, OpenCode, Codex), selected from a dropdown of models discovered at run time (or "No default — use CLI built-in"). The lists come from AWS and the agent runtime: Bedrock inference profiles for Claude Code and OpenCode, the inference region's Bedrock Mantle catalogue for Codex, and the Kiro CLI for Kiro. There is no built-in list. The platform stores the lists it read and the pickers show the stored ones (see Capability discovery under [Agent runtime](../concepts/architecture.md#agent-runtime)). When the stored lists are more than an hour old, the page still shows them and the platform reads them again in the background, so a model that became available in AWS, for example one you just enabled in Bedrock, can take up to an hour to appear, and appears after you reload the page. The Kiro list is read only when a Kiro key applies: the platform's on this page, and in a space the member's own, the space's or the platform's. Without one the Kiro field is a text input for a model ID. If a list cannot be read, the last list read is shown when there is one, with the note "Could not read the current model list — showing the last list read." in the default, per-tier and space pickers; otherwise the field becomes a text input for a model ID. Codex uses Bedrock's OpenAI models with exact `openai.*` IDs (e.g. `openai.gpt-5.5`) — the chosen model must be available in the deployment Region. With no Codex default, runs use `openai.gpt-6.1-sol`, the default of the pinned Codex CLI. When the selected model has no published price, "Cost estimate unavailable for this model" appears below the field; the model can still be used, and its usage is recorded without a cost. See [Where prices come from](intent-observability.md#where-prices-come-from). Spaces can override these per-CLI in [Space Settings → Agent](projects.md#agent). A default model applies to the main session of each run and to the subagents that inherit it. A Claude Code subagent that asks for `opus`, `sonnet` or `haiku` in a run on a model of the same family, such as `sonnet` in a run on a Sonnet model, keeps the run's model. Other subagents that name `opus`, `sonnet` or `haiku`, and Claude Code's background calls, use Claude Code's own targets for those aliases unless the `bedrock_model_aliases` Terraform variable pins them; see [Model aliases](bedrock-gateway.md#model-aliases).
- **Graph Enrichment** — a switch controlling whether the platform adds LLM-generated summaries to derived artifacts in the knowledge graph (`llm` or `off`). The setting takes effect for the _next_ intent, never mid-run; enrichment spend is metered and surfaced on each intent's Audit page.

### Credential hierarchy

Bedrock and Kiro credentials are resolved independently with this precedence:

```text
personal > space > platform
```

- Users manage personal credentials in **Account Settings**.
- Space Owners manage shared credentials in **Space Settings → Agent**.
- Platform admins manage fallback credentials in **Admin → Agents**.

The APIs return configured state and the effective source, never secret values. When a user selects a CLI for draft AI composition, a Quorum discussion assist, or intent start, the backend resolves that user's effective credential and sends only an opaque binding to AgentCore. AgentCore reads the bound SecureString for each invocation rather than retaining secrets in the long-lived process environment.

Starting an intent pins the selected CLI and credential binding for the run's lifetime. Rotating the value at that same scope takes effect on the next invocation; clearing or invalidating it fails the run instead of falling through to another scope.

Before a key is saved or cleared, the server checks which work already uses it. If nothing that has already started is affected, the change is saved straight away and the card says what it now means. Otherwise the card asks you to confirm and names, in plain words, the work that would lose access, needs reconnecting, or could not be checked, with **Show details** for the specifics. The server rejects the save if work or configuration changed after that check; save again to repeat it.

There is no intent-level credential store in this feature. An intent binds to one of the three managed scopes above but never owns a separate API key. Dedicated per-intent secrets would require a separate lifecycle and authorization design.

## Environments

The environment area contains two administrator views:

- **Environments** — compose exact published tool versions over a protected
  base, build and scan the resulting ARM64 image, validate its AgentCore
  runtime, and publish it for space assignment.
- **Tools** — import, verify, publish, and recommend immutable tool versions.
  Java, Go, Rust, Maven, and Gradle are shipped as tool definitions rather than
  predefined environments. Administrators can add other tools such as .NET.

Only Standard is published as a system environment. Existing intents remain
pinned to their exact environment revision when assignments, bases, or
recommended tool versions change.

See [Managed tools and environments](managed-environments.md) for the complete
administrator workflow: adding a tool, source provenance, build verification,
security review, publication and recommendation, environment composition and
updates, space assignment, and intent pinning.

## Source Control

Platform-wide code-host configuration:

- **GitHub** — GitHub OAuth app status and GitHub App identity/private-key configuration are shown simultaneously. Spaces choose OAuth or App independently; there is no global mode or installation ID. See [Git integration → Space-bound authentication](../development/git-integration.md#space-bound-authentication).
- **GitLab** — the GitLab OAuth app credentials.
- **AWS CodeCommit** — one shared connection for the whole deployment: the IAM role ARN and region every space uses. The card shows the platform principals, the deployment external ID, and the trust and permissions policies to hand to the AWS admin who owns the repositories; paste the role ARN and region and click **Test & save** to verify the trust and store the connection. Spaces then pick CodeCommit repositories from the usual list, with no ARN or IAM to supply. There is no per-user external ID. See [Git integration → CodeCommit](git-integration.md#codecommit) and [Setup → CodeCommit](../getting-started/setup.md#codecommit-code-host).
- **Default PR strategy** — **Intent PR** opens only the final intent-to-base review; **PR per unit** also opens draft unit-to-intent reviews and integrates them in dependency order. Spaces may inherit or override this default. The default is **Intent PR**.
- **Lane sync** — **At merge-back only** keeps each unit lane on the intent head it was cut from; **Before each stage** merges the intent branch into the lane before each fresh stage. Spaces may inherit or override this default. Its initial value comes from the Terraform variable `lane_sync_policy` (default `none`, shown as **At merge-back only**).

## Trackers

Issue-tracker OAuth apps and data migrations:

- **Jira Cloud** — the Atlassian OAuth 2.0 integration credentials.
- **Source-control trackers** — configuration status of GitHub Issues and GitLab Issues (these reuse the Source Control OAuth apps).
- **Tracker Migration** — the one-time bulk migration for installs with pre-#194 data; shows a live count of legacy records and a **Migrate all** action. See [Git integration → Migrating from legacy issue integration](../development/git-integration.md#migrating-from-legacy-issue-integration).

Until a provider shows **Configured** here, its **Connect** buttons across the product stay disabled with a hint pointing back to this page.

## Notifications

Settings of the [notifications](notifications.md) every person finds behind the bell:

- **Retention** — how many days a notification is kept before it expires: a whole number from 7 to 90, and 30 until it is changed. A new period applies to the notifications written after it, within a few minutes; a notification that already exists keeps the expiry it was written with. Each change is logged with the administrator who made it.
- **Slack** — configure the app's Client ID and Client Secret, then select **Add to Slack** to connect a workspace. Saving app credentials alone does not connect the workspace. The card shows **Configured**, **Needs attention** or **Not configured**. **Check connection** verifies the saved token without sending a message. **Rotate** replaces app credentials; **Reconnect** repeats Slack authorization; **Disconnect** stops using the connection while keeping app credentials and notification choices. See [Slack setup](../getting-started/setup.md#configure-slack-notifications).
- **Microsoft Teams** — enter the directory (tenant) ID, the app (client) ID and the client secret of a single-tenant bot, then select **Save and connect**. The credentials are stored only after Microsoft Entra ID accepted them. **Check connection** asks Entra ID again without sending a message. **Replace credentials** stores new ones; **Disconnect** stops using the bot while keeping its credentials. Once the bot is connected, Space Owners can save a Teams channel in **Space Settings → Notifications**, and the selected notifications of the space are posted there. Once the account redirect URI from the setup guide is registered in the app of the bot, members can connect their Microsoft account in **Account settings → Microsoft Teams** and then choose Teams for their own notifications, which the bot sends to their chat with it. A refusal of the bot by Teams also shows as **Needs attention**. See [Microsoft Teams setup](../getting-started/setup.md#configure-microsoft-teams-notifications).
- **Delivery channels** — the channels the platform can deliver a notification on besides the bell, each with its state: **Configured**, **Needs attention** or **Not configured**. People can select a channel in their account settings only while it is configured and delivers to a person. **In-app**, the toasts in the open application, needs no set-up and is always **Configured**. **Browser push** is **Not configured** until its key pair exists. **Slack** and **Microsoft Teams** reach a person only through an account the person linked: after Slack is connected, members can verify their Slack account in **Account settings → Slack**, and after Teams is connected, connect their Microsoft account in **Account settings → Microsoft Teams**. This makes the channel available in their personal notification choices. Selected notifications are sent to linked members and configured space channels.

### Browser push

Browser push delivers a notification to the browsers and devices of a person, also while the application is closed (see [Browser push](notifications.md#browser-push) in the guide for users). To send a push message, the platform needs a key pair that identifies it to the push services of the browser vendors (a VAPID key pair). The platform generates the pair itself: no other website, tool or account is involved.

To set it up:

1. Open **Platform Admin → Notifications → Browser push**.
2. Check the **Contact**. It is an address that starts with `mailto:` or `https://`. Every push message gives it to the push service, which can use it to reach the operator of this platform when something is wrong. Your own address is offered; a shared mailbox or a page is the better choice.
3. Select **Generate key pair**.

The channel then shows **Configured**, and every person can turn push on under **Account settings → Browser push**. Nobody is subscribed by the set-up itself.

- **Where the keys are.** The public key is a platform setting and is given to every browser that subscribes. The private key is stored encrypted as a `SecureString` parameter of AWS Systems Manager Parameter Store, `/<project_name>/<environment>/notifications/web-push/vapid-private-key`. It is never sent to a browser, shown or logged. The function behind this page can write the parameter and cannot read it; the function that sends push messages can read it and cannot write it.
- **Changing the contact.** Change it and select **Save contact**. The key pair and the devices stay as they are.
- **Generating a new key pair.** Do this when the private key may have become known to somebody. The page asks first, because every device that has push turned on stops receiving it: a device works only with the key pair it subscribed with. Each browser subscribes again by itself the next time its person opens the application; until then that person gets no push notification there. Notifications still arrive behind the bell.
- **Without a key pair** nobody can turn push on and nothing is sent.
- **What a message holds.** What the toast shows: the line of the notification, the start of the message for a mention or a reply, and the path it opens. A message is encrypted for the browser it goes to, so a push service passes it on and cannot read it.
- **Network.** The platform sends each message over HTTPS to the push service of the vendor of the browser: `fcm.googleapis.com` (Chrome and the browsers built on it), `updates.push.services.mozilla.com` (Firefox), `*.push.apple.com` (Safari, and the application on the Home Screen of an iPhone or iPad) and `*.notify.windows.com` (Edge on Windows). An address of any other host is refused when a browser registers and when a message is sent. With [`lambda_vpc_scope`](../getting-started/setup.md#lambda_vpc_scope) set to `all` in a network of your own, the private subnets must have a way out to these hosts.
- **Logs.** Generating a key pair and changing the contact are logged with the administrator who did it, without the keys.

## Related operator surfaces

Not everything operator-facing lives on the Admin page:

- **Workflow and block authoring** — the [Workflows](workflows.md) area, also gated on `platform-admin`.
- **Infrastructure-level settings** — the upstream methodology pin (`aidlc_repo_ref`), the custom domain (`app_domain`), and the rest of the deployment configuration live in Terraform; see [Setup](../getting-started/setup.md).
