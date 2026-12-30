# Git integration reference

Configuration, authorization, compatibility and recovery details for operators
and contributors. For an overview of the features, see
[Git and tracker integration](../using-the-platform/git-integration.md).

## Operator setup (one time per deployment)

Before users can connect their accounts, an administrator registers OAuth apps with each provider and pastes the credentials into the platform. See [Setup → Configure provider OAuth apps](../getting-started/setup.md#configure-provider-oauth-apps) for the full walkthrough. Admin pages require the Cognito `platform-admin` group.

Git provider configuration is visible in **Platform Admin → Source Control**; Jira configuration is in **Platform Admin → Trackers**. Until a provider shows **Configured**, the corresponding **Connect** button in Space Settings stays disabled with a hint pointing back to the admin panel.

New space creation shows only configured Git providers and authentication methods. Jira is offered only when its platform OAuth app is configured. If the selected Git provider has no available issue tracker and Jira is not configured, the wizard goes directly from **Git Repositories** to **Details** as step 3.

A saved personal OAuth connection does not replace the platform OAuth app configuration. If its credentials are missing or incomplete, connection status reports the provider as unconfigured and space creation blocks the OAuth path. Existing personal connection records are preserved. Ordinary personal Git requests use the stored access token without reading the platform app secret; they need that secret only when refreshing an expired token. Bitbucket reports `OAUTH_NOT_CONFIGURED` if a refresh needs missing app credentials. Restore the platform app credentials first, then reauthorize the personal connection if necessary. Removing the app credentials does not revoke existing access tokens; revoke them at the Git provider to stop their use. GitHub App access is configured independently and remains available when GitHub OAuth is not configured.

### Static egress IPs

`lambda_vpc_scope` defaults to `"required"`. In this mode, only Lambdas that require access to private resources are attached to the VPC. Repository and tracker operations from `source-control` and `trackers`, along with the AgentCore runtime in its default VPC mode, already use NAT egress regardless of this setting.

Deployments that require provider IP allow-listing can set it to `"public-egress"` in the environment's `.tfvars` file. This also routes the OAuth connectors, credential broker, and seed-blocks through the NAT gateways.

Set it to `"all"` to place every Lambda function in the private subnets. This includes the `"public-egress"` functions, so all outbound Lambda traffic uses the NAT gateways. Use this only when your network policy requires it: every Lambda then depends on NAT availability, and VPC attachment can increase cold-start latency.

Development environments have one address; production environments have two, and both must be allow-listed to avoid intermittent provider failures. The deployment summary prints these addresses on its `NAT egress IPs` line, and so does `install.sh status` for a managed installation; `terraform output nat_egress_public_ips` lists them too.

### Register a GitHub Enterprise Server instance

GitHub Enterprise Server (GHES) uses the GitHub provider and supports **personal OAuth**, **GitHub Apps**, or both. Each host has its own credentials. GitHub.com keeps its existing OAuth connections and App configuration; registering a private host does not change them.

Register credentials through the deployment `.tfvars`. The two maps are independent and default to `{}`. Use one secret per host and authentication method, in the **Collab deployment account and Region**. Terraform references existing secret ARNs; credential values stay in Secrets Manager.

#### OAuth setup

1. Register an **OAuth app on the GHES instance**, with homepage `https://<your-collab-domain>` and authorization callback URL `https://<your-collab-domain>/github/callback`. See GitHub's [OAuth authorization documentation](https://docs.github.com/en/enterprise-server@3.19/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps).
2. Store the application's credentials as a Secrets Manager JSON secret:

   ```json
   {
     "client_id": "<OAuth app client ID>",
     "client_secret": "<OAuth app client secret>"
   }
   ```

3. Add its ARN to `.tfvars`:

   ```hcl
   github_instance_secrets = {
     "github.example.com" = "arn:aws:secretsmanager:eu-central-1:111122223333:secret:collab/ghes-oauth-AbCdEf"
   }
   ```

The connection requests `repo`, `workflow`, `read:user`, and `user:email`. The last scope lets the engine use the account's verified primary email when its profile has no public email, rather than constructing a GitHub.com noreply address. See GitHub's [OAuth scopes](https://docs.github.com/en/enterprise-server@3.19/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) and [email API](https://docs.github.com/en/enterprise-server@3.19/rest/users/emails).

Before connecting, set a verified primary email in the GHES account's **Settings → Emails**. The Connect control links to that host's email settings. Collab reads the account after OAuth authorization and requires an email for commit attribution; it cannot check the account's email before authorization.

#### GitHub App setup

1. On the GHES instance, open your account or organization's **Settings → Developer settings → GitHub Apps → New GitHub App**. Follow GitHub's [registration guide](https://docs.github.com/en/enterprise-server@3.23/apps/creating-github-apps/setting-up-a-github-app/creating-a-github-app).
2. Set repository permissions to **Contents: Read & write**, **Pull requests: Read & write**, **Issues: Read & write**, and metadata read access. **Workflows: Read & write** is optional; without it, the agent cannot modify `.github/workflows/` files.
3. Leave user authorization disabled and the callback URL empty. Deselect **Active** under webhooks; this integration does not require a webhook.
4. Generate a private key and note the **App ID**. GitHub downloads a `.pem` file; keep the complete file, including its `BEGIN` and `END` lines. See GitHub's [private-key guide](https://docs.github.com/en/enterprise-server@3.23/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps). Install the App on the personal account or organization that owns your test repositories, granting access to those repositories.
5. In Secrets Manager, create a separate **Other type of secret**. Use **Key/value** entries: set `app_id` to the numeric App ID and paste the **entire contents** of the downloaded `.pem` file into `private_key`. Collab accepts real line breaks, literal `\n`, and spaces introduced by a single-line paste. It restores PEM formatting and validates the RSA key before using it. The secret has this JSON structure:

   ```json
   {
     "app_id": "<numeric App ID>",
     "private_key": "<paste the complete PEM file, including BEGIN and END lines>"
   }
   ```

6. Add its ARN to `.tfvars`:

   ```hcl
   github_instance_app_secrets = {
     "github.example.com" = "arn:aws:secretsmanager:eu-central-1:111122223333:secret:collab/ghes-app-GhIjKl"
   }
   ```

Use the App ID, not its OAuth client ID. No client secret or personal OAuth connection is needed for this mode. Collab discovers installation IDs and mints repository-scoped installation tokens. GitHub documents this flow, including REST, GraphQL and HTTPS Git access, in [authentication as an App installation](https://docs.github.com/en/enterprise-server@3.23/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation). API actions appear as the App; GHES Git commits use the engine's neutral committer because the App API does not supply a bot email address.

If repository discovery reports an invalid private key, replace `private_key` with the complete downloaded file. A client secret, public key, or incomplete PEM cannot sign App requests. Allow up to 60 seconds for a corrected GHES secret to leave the cache, then retry; changing the secret value does not require redeploying Collab.

#### Deploy and test each method

Use a lowercase HTTPS hostname, optionally with a non-default port, with GHES at the site root. Omit `https://`, `:443`, and any path from map keys.

For a private endpoint or an IP allowlist, set `lambda_vpc_scope = "public-egress"` (or use an existing `"all"` deployment). Supply DNS and routes from the platform's private subnets to the instance. The user's browser needs access for OAuth consent; the OAuth connector, source-control API and credential broker need API access; the agent runtime needs HTTPS Git access. Use a TLS chain trusted by those clients. Private CA distribution, SSH-only Git, and proxies requiring interactive login for every API request are outside this integration.

Deploy the frontend, updated Lambdas and Terraform together. Existing GitHub.com records need no migration or reauthorization for this change.

| Configuration                                        | GHES choices in **New space → GitHub → GitHub instance**                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| Only `github_instance_secrets` contains the host     | **My GitHub OAuth identity**; connect and confirm delegation                |
| Only `github_instance_app_secrets` contains the host | **GitHub App**; select an installed repository, with no personal connection |
| Both maps contain the host                           | Both methods; choose one for the space                                      |

To test independently, set the unused GHES map to `{}` and deploy, or configure both and create a separate test space for each method. Keep the existing GitHub.com settings throughout. For each method, select a private repository, enable GitHub Issues, import an issue with a file in its description and an image in a comment, and verify both attachments arrive in the intent. Run an intent that pushes a branch, opens a pull request and posts a delivery comment. For the App test, verify that a repository excluded from the installation is not listed. Also open an existing GitHub.com OAuth space and an existing GitHub.com App space to verify repository access.

GitHub.com does not need to be configured to use GHES. Repository identities include the host (`github:github.example.com/owner/repo`), so same-name repositories and installation IDs on different hosts remain separate. A space uses one GitHub authentication type for its code repositories; methodology and plugin repositories can select their own method.

During space creation, only authentication methods configured for the selected GitHub host are offered.

Disconnecting one OAuth host invalidates only bindings delegated to that connection, including when an App is configured on the same host. Disconnect OAuth users before removing their host from `github_instance_secrets`. Removing an App host or changing its App ID requires rebinding its spaces; it does not retarget them to the public App.

### Register a self-managed GitLab instance

Register a confidential OAuth application on your GitLab instance with the `api` and `read_user` scopes and redirect URI `https://<your-collab-domain>/gitlab/callback`. Create a Secrets Manager secret in the deployment account and Region containing the application's `client_id` and `client_secret` as JSON strings. Use one secret per instance. In the deployment `.tfvars`, map each lowercase hostname to its secret ARN, then apply Terraform:

```hcl
gitlab_instance_secrets = {
  "gitlab.example.com" = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:collab/gitlab-example-AbCdEf"
}
```

For a private endpoint or an IP allowlist, also set `lambda_vpc_scope = "public-egress"` (or use an existing `"all"` deployment). Supply DNS and routes from the platform's private subnets to GitLab, including any VPN or Transit Gateway connections your network requires. The user's browser must reach GitLab for consent. The OAuth connector, source-control Lambda, and credential broker need HTTPS access for the API and token exchanges. The agent runtime needs HTTPS Git access for clone and push. Use an HTTPS hostname with GitLab at the site root. Include the port when it differs from 443. Use a TLS chain trusted by the browser and workloads. Browser SSO is supported when subsequent requests accept GitLab tokens. SSH-only Git, per-request proxy credentials, and private CA distribution are outside this integration.

In **Create New Space**, select **GitLab**, select the instance, then connect and delegate access. Existing GitLab.com spaces continue to use their original connection. Disconnecting an instance affects spaces delegated to that connection. Disconnect users before removing an instance from the Terraform map. To verify the setup, select a private subgroup repository, enable its issue tracker, and run an intent that pushes a branch and opens a merge request. The release import setting `AIDLC_GITLAB_URL` configures workflow imports separately.

### Space-bound authentication

GitHub OAuth and GitHub App configuration remain available at the same time. There is no platform-wide runtime mode:

- A Space Owner selects **GitHub OAuth** or **GitHub App** for that space's GitHub.com or GHES repositories, from the methods configured for the selected host.
- A space may use only one GitHub authentication type, but different spaces may choose differently.
- OAuth delegation is explicit. The Owner can delegate only their own connected identity and must confirm that the space may act through it.
- For GitHub App bindings, the platform discovers and stores the installation for each repository. No global installation ID is configured.
- GitLab repositories use an explicitly delegated GitLab OAuth connection.
- CodeCommit repositories use one shared **IAM role** in the repository account, set by a platform admin as a single connection (no OAuth, no personal connection, nothing per user). The platform assumes it per request with a session policy narrowed to the one repository and the actions that request needs. See [CodeCommit](#codecommit) below.

Every repository is verified before any binding is written. Existing repository-backed spaces remain unbound after upgrade and cannot start until an Owner completes this step. Repository-free spaces are unaffected.

## Connecting your account

Each user connects their own account on each provider instance they use. A personal connection is available for repository discovery, but a space uses it only after an Owner explicitly delegates it.

Approve the authorization in the browser in which you are signed in. The provider sends that browser back to the platform, and the platform stores the grant only when the person who comes back is signed in as the account that started the connection. An authorization link that another person started ends with **connection incomplete** for whoever approves it, and nothing is stored for either account. If you are asked to sign in on the way back, the connection completes after the sign-in while the authorization is still valid, at most ten minutes after you started it; otherwise start the connection again.

An authorization link works once. When the provider has sent you back, the platform uses the link up, whether the connection was stored or refused; a second return with the same link, for example from the browser history or another tab, ends with **connection incomplete**. Start the connection again to get a new link.

During space creation, connecting and reauthorizing happen in **Git Provider** (step 1). A repository authorization error in step 2 offers **Review connection** to return there. Successful authorization resumes **Git Repositories** with your choices preserved; confirm repository delegation again before continuing. Cancelling authorization returns to the Git Provider step with your choices retained. Saved choices expire after ten minutes.

- **GitHub**: in the space-creation flow, choose GitHub and the configured instance, then click **Connect GitHub** and approve the OAuth flow. The connection requests `repo`, `workflow`, and `read:user` so the engine can also push workflow-file changes. GHES also requests `user:email` for commit attribution. After upgrading an older connection that lacks `workflow`, click **Reauthorize GitHub** when prompted. The button stays disabled if your administrator hasn't configured OAuth credentials for that host yet.
- **GitLab**: choose **GitLab** as the provider in the space-creation flow, then click **Connect GitLab** and approve the OAuth flow. The required `api` scope covers repository writes, including `.gitlab-ci.yml`; GitLab has no separate workflow-file scope. The button stays disabled until your administrator has configured GitLab OAuth credentials. GitLab access tokens are short-lived; the platform refreshes them automatically using the stored refresh token, so you don't need to reconnect periodically.
- **Bitbucket**: choose **Bitbucket** as the provider in the space-creation flow, then click **Connect Bitbucket** and approve the OAuth flow. The connection requests the `account`, `email`, `repository`, `repository:write`, `pullrequest` and `pullrequest:write` scopes (the `email` scope is used for commit attribution). The button stays disabled until your administrator has configured Bitbucket OAuth credentials. Bitbucket access tokens are short-lived (~2h); the platform refreshes them automatically from the stored refresh token, so you don't need to reconnect periodically.
- **Azure Repos**: choose **Connect Azure Repos** and authorize the Entra application. Select an `organization/project/repository` and confirm personal delegation. The connection requires repository write access. Pull requests, drafts and review threads appear in Azure DevOps Services. The platform periodically checks pull request state. [Entra app setup](../getting-started/setup.md#azure-repos-code-host)
- **AWS CodeCommit**: there is nothing to connect on your account, and no role to supply. Once a platform admin has set the CodeCommit connection, choose **AWS CodeCommit** in the space-creation flow and pick repositories from the usual list, like any other provider. See [CodeCommit](#codecommit).
- **Jira Cloud**: add a Jira project in the **Issue Trackers** step when creating a space, or open **Space Settings → Trackers → Connect Jira Cloud**. After the Atlassian consent screen, if your account has access to multiple Atlassian sites you'll be asked to pick one. The chosen site is remembered; you can disconnect and reconnect later to change it.

A connection is scoped to its provider and instance: connecting GitHub does not satisfy a GitLab-backed space (and vice versa). Each space uses the connection matching its selected code host.

## CodeCommit

CodeCommit has no OAuth, and nothing to connect per user. A platform admin sets **one** connection — a single IAM role in the AWS account that owns the repositories — and every space uses it. As a space creator you only pick repositories.

The admin side (once per deployment, in **Admin → Source Control → AWS CodeCommit**):

1. An AWS admin creates the role in the repository account from the trust policy and permissions policy the admin card shows, and tags each repository to share with `aidlc=true`. The trust policy names the three platform principals (credential broker, source-control API, CodeCommit connector) and the deployment external ID `aidlc:<uuid>` — one per deployment, the same for every space, created by Terraform and never by the app. The full walkthrough, including the tag and a deny that limits who may set it, is in [Setup → CodeCommit](../getting-started/setup.md#codecommit-code-host).
2. The platform admin pastes the role ARN and region and clicks **Test & save**. The platform assumes the role with the deployment external ID, makes one `ListRepositories` call to prove the trust, and stores the connection. A trust failure returns a hint and stores nothing.

When creating a space or rebinding under **Space Settings → Repositories**, choose **AWS CodeCommit** and pick repositories. The platform checks access in name order and lists only repositories the role can read. Failed requests remain retryable. An empty page can still have more repositories to check; use **Load more repositories** to continue. If discovery finishes with an empty list, ask your AWS admin to grant access.

The external ID is deployment-wide and the app never takes it from a request, so knowing the role ARN does not let anyone outside this deployment assume the role. A binding keeps the role it was verified with: if an admin later changes the connection to a different role, existing spaces keep working on their original role until an owner re-runs **Rebind and verify**, which moves them to the new connection. The platform's own IAM policy also refuses to assume any role unless an `aidlc:*` external ID is presented. If the trust later breaks, every CodeCommit operation fails until the admin fixes it, but bindings stay active — there is nothing to rebind. When changing the connection to a new role, keep the old role and its trust until every space has run **Rebind and verify**: a space still on the old role keeps an active binding, so it shows no error until it fails at run time. A save of a space's source control verifies every CodeCommit repository against the current connection, so the new role must reach them. The same holds for the region: a bind or rebind accepts only repositories in the connection region (the region the list shows), even when the role allows more. A binding made before a region change keeps working in its region; a save that still lists a repository of the old region is refused and leaves that binding as it was.

Repository identity is the **ARN** (region and account are part of it), so CodeCommit repositories appear as `name (region)` and link to the regional console. Commits made by the engine carry the committer configured on the binding (CodeCommit has no user-identity API to discover one).

What CodeCommit cannot do, declared by the provider so the engine never attempts it: no draft pull requests, no reopening a closed pull request (closed is terminal — a new execution can open a replacement; final delivery retry refuses only a closed pull request that its own run created), no issues tracker, no CI check statuses (approval rules are read instead). Because **PR per unit** relies on draft pull requests to keep each unit review unmergeable while its lane reconciles or revises it, that strategy (and its feedback revisions) is not available for a space with CodeCommit repositories: intent creation is refused with `PR_STRATEGY_UNSUPPORTED`; choose one PR per intent for such a space instead. Pull request state is picked up by the same one-minute reconciler as every other provider; no webhook is needed.

## Branches

All git operations are owned by the engine — agents never run git and never hold credentials:

- Each intent works on its own branch, `<type>/aidlc-<title-slug>`, for example `feat/aidlc-add-user-authentication`. The type is one of `feat`, `fix`, `chore` and `hotfix`, and the slug is derived from the intent title. [Intent branch names](#intent-branch-names) has the rules, and [Intents from before branch types](#intents-from-before-branch-types) says what an intent that already has an `aidlc/<title-slug>` branch keeps.
- The branch is created off the **base branch** — by default each repository's own default branch, overridable per repository at intent creation (see [Creating intents → Base branch](../using-the-platform/creating-intents.md#base-branch)). The base branch picker lists the first 1,000 branches.
- During parallel construction, each unit of work gets a section-specific per-unit branch, `<intent-branch>-s<k>-unit-<unit-slug>` (see [Unit branch names](#unit-branch-names)). Intent PR delivery merges it through the engine; PR-per-unit delivery opens draft unit-to-intent reviews and serializes readiness in dependency order.
- The engine commits and pushes after every stage, so work is durable even if a run is cancelled. Its commit messages are Conventional Commits (see [Engine-owned git](../concepts/execution.md#engine-owned-git)).
- On success, the pull/merge request opens from the intent branch onto the base branch. Its title is a Conventional Commits header built from the agents' descriptions of the branch's commits, such as `feat(billing)!: add invoice export`, so squash-merging keeps the type and breaking marker release tooling reads (see [Engine-owned git](../concepts/execution.md#engine-owned-git)).
- The intent branch is pushed to every repository of the space when the workspace is set up, and each unit branch to every repository when its lane starts, so a repository the intent never changes keeps branches that point only at commits already on its base branch. The engine deletes them when a run ends, whether it succeeded, failed or was cancelled. A repository keeps all of the intent's branches (the intent branch and every unit branch of it) if any of them has a commit its base branch lacks or an open pull/merge request. A rewind or restart creates the intent branch again; while the cleanup runs, which usually takes seconds, a restart, rewind or cancel of that intent is refused with `branch_cleanup_in_progress` so a new run's branches can't be deleted. Deleting needs a credential that may delete branches; a refused deletion, for example of a protected branch, leaves the branch where it is.

### Intent branch names

A new intent works on `<type>/aidlc-<title-slug>`. The name follows [Conventional Branch](https://conventionalbranch.org/): a type, one slash, then lower-case letters and digits in words joined by single hyphens. The part `aidlc-` marks the branch as one the platform made.

- **Type.** One of `feat`, `fix`, `chore` and `hotfix`. [How the type is chosen](#how-the-type-is-chosen) describes the choice.
- **Slug.** The first 200 characters of the title in lower case, without accents, with every run of other characters turned into one hyphen, cut to 60 characters. "Add user authentication" gives `add-user-authentication`. A title that gives no slug, for example one written in a script without Latin letters or digits, takes the slug of the description, and when that gives none either, the first 8 characters of the intent id.
- **Short id suffix.** The name gets the first 8 characters of the intent id as a suffix (`feat/aidlc-add-user-authentication-1a2b3c4d`) when another intent of the space has recorded the name, or a branch with that name already exists in one of the space's repositories. A new intent therefore never continues a branch that an earlier intent left behind. If a repository cannot be asked, or the repositories have not all answered within 5 seconds, the suffix is added as well.
- **When the name is chosen.** In a step of the run, once per execution and before the first Git operation. A draft has no branch. The step records the name and its naming rule on the execution; a restart, a rewind, a delivery retry and the cleanup read that record and never derive the name again.
- **No name from the caller.** A create request cannot set the branch. A request that carries `branch`, with any value, is refused with `400` and the code `parameter_removed`; remove the key from the request. `baseBranch` and `baseBranches` work as before.

A generated intent branch is at most about 80 characters long and a unit branch at most about 160; the platform never generates a name longer than 200. The limits the Git providers set on the length of a branch name were not checked against their documentation.

### How the type is chosen

When an intent first starts, the platform asks a model once which type fits what the intent asks for:

| Type     | Meaning                                                                                                  |
| -------- | -------------------------------------------------------------------------------------------------------- |
| `feat`   | New behaviour, or an extension of existing behaviour                                                     |
| `fix`    | The correction of a defect                                                                               |
| `hotfix` | The urgent correction of a defect in production                                                          |
| `chore`  | Work that changes no behaviour, such as maintenance, dependencies, documentation, refactoring or tooling |

The model gets the title, the description, the scope, the file names of the attachments and the content of the attachments it can read: text files, PDF files and images. A file beyond a limit (20,000 characters of a text file and 100,000 characters of text in total; 5 PDF files of 4.5 MB each; 5 images of 3.75 MB each; 12 MB of PDF files and images in total), or one that is not read within 5 seconds, is passed by its file name only. The text of the intent is data for the model, not an instruction to it, and the answer counts only when it is exactly one of the four types.

Without such an answer within 20 seconds, the type comes from the scope of the intent. There is one attempt and no retry, so the choice never fails a run and never holds one up for longer than that:

| Scope                           | Type     |
| ------------------------------- | -------- |
| `bugfix`                        | `fix`    |
| `security-patch`                | `hotfix` |
| `refactor`, `infra`             | `chore`  |
| Every other scope, and no scope | `feat`   |

An intent with composed stages takes the type of the scope its selection is based on, and `feat` when it is based on none.

The orchestrator writes one log entry per choice, `branch type chosen`, with the execution id, the type and the way it was chosen: `classified` (the model's answer), `fallback-scope` (a scope from the table) or `fallback-default` (`feat`). A fallback names its reason: `timeout`, `denied` (no permission or no access to the model), `unavailable` (throttling, a network or service error), `rejected` (the request was not accepted, or the answer was not one of the four types) or `failed`. `inputCut` says whether a file was cut or passed by name only. The entry holds no title, no description, no file name and no file content.

The choice uses the model behind the `haiku` alias, which [`bedrock_model_aliases`](../getting-started/setup.md#bedrock_model_aliases) can point at another model. It has no setting of its own and cannot be turned off.

### Where intent content goes

To choose the type, the platform sends content of every new intent to a model:

- The title, the description, the scope, the file names and the readable attachment content of a new intent are sent to Amazon Bedrock, to the model behind the `haiku` alias.
- The call goes through the inference profile the alias resolves to. The request is sent to the configured Bedrock region ([`bedrock_region`](../getting-started/setup.md#bedrock_region), otherwise the deployment region).
- The request can be processed in any destination region AWS defines for that profile from that region. It is not bound to one region, and the prefix of the profile alone does not say which regions these are.
- The destination can lie outside the geography of the source region: the `us.` profile called from `ca-central-1` routes to US regions.
- The destination can be an opt-in region that is not enabled in the account.
- For a `global.` profile the destination can be every commercial region.
- An organisation policy that blocks one of the destination regions makes the call fail. The type then comes from the scope.
- The platform always makes this call directly to Amazon Bedrock, with the IAM role of the function that chooses the type. This also holds for an installation that sends the inference of its agents through a [Bedrock gateway](../using-the-platform/bedrock-gateway.md) or with keys: the call uses neither the gateway nor a key. In such an installation it succeeds only when the AWS account itself has access to the model; otherwise the type comes from the scope.

The function that makes the call has no API route; the orchestrator invokes it. Its role allows reading committed intent attachments and calling this one model, and nothing else: no table, no secret and no repository. It logs counts and error names, never text of the intent.

### Unit branch names

A unit of a new intent works on `<intent-branch>-s<k>-unit-<unit-slug>`, where `k` is the number of the section: `feat/aidlc-add-login-s1-unit-cart-badge`. The name has no double hyphen, so it stays a Conventional Branch name.

- A unit name that is already a slug is used as it is.
- Any other unit name is turned into a slug by the rule for titles. When another unit of the same section has the same slug, the slug gets 6 characters of a hash of the exact unit name (`cart-badge-3f9a1c`), so the two units keep branches of their own. A name that gives no slug is named by the hash alone.
- No two units of a section get the same slug. When the slug a unit would get is already the name of another unit of the section, or is also the slug another unit would get, it gets a further hash of its exact name instead, of the same length. A unit whose name is already a slug always keeps it. The slugs depend only on the names of the units of the section, not on their order.
- The slug of an intent branch never contains `s<number>-unit` as words of their own: a title such as "Fix s1 unit tests" gives `fix-s1unit-tests`. An intent branch therefore never looks like the unit branch of another intent, and the cleanup of one intent never claims a branch of another.

### Intents from before branch types

An execution that recorded its branch before this naming rule keeps it: the intent branch `aidlc/<title-slug>` and the unit branches `aidlc/<title-slug>--s<k>-unit-<unit-name>`. Nothing is renamed and there is no migration. Which rule an execution follows is recorded on the execution; it is never guessed from the look of a name. Resume, restart, rewind, delivery retries and the cleanup of such an execution use its recorded name and the earlier rule, and its cleanup still treats every branch under `aidlc/<title-slug>--` as part of the intent.

### Upgrading to Conventional Branch names

- **Branch rules and CI filters.** A branch protection rule, a ruleset, a push rule or a CI trigger that matches `aidlc/**` does not match the new names. Add `feat/aidlc-*`, `fix/aidlc-*`, `chore/aidlc-*` and `hotfix/aidlc-*`, and keep `aidlc/**` for as long as earlier intents are open. The new names also fall under any rule the repository already has for `feat/**`, `fix/**`, `chore/**` or `hotfix/**`; check that such a rule lets the platform's credential create, push and delete these branches. A protected `hotfix/**` rule, for example, can refuse the first push of an intent.
- **Start no intents until the Terraform apply has succeeded.** The apply updates several functions one after the other, and an intent that starts in between can meet two of them in different versions. A failed apply leaves this state until a later apply succeeds.
- **What can happen otherwise, first case.** With the new intents service and the earlier orchestrator, the intent starts without a branch name.
- **What can happen otherwise, second case.** With the new orchestrator and the earlier source-control service, the cleanup of a new intent does not see its unit branches. In a repository where the intent branch has no commit of its own and no open pull/merge request from it, the cleanup deletes the intent branch, and the provider can then close open unit pull/merge requests that target it (confirmed for GitHub from its documentation, assumed for the other providers). No branch that holds work is deleted, and a restart or rewind creates the intent branch again.
- **API clients.** Remove `branch` from create requests; a request that still carries it is refused with `400` and `parameter_removed`.
- **The `haiku` model id.** The built-in target of the `haiku` alias changes from `anthropic.claude-haiku-4-5-20251001` to `anthropic.claude-haiku-4-5-20251001-v1:0`, the id AWS documents, and agents send the new id. An installation with a Bedrock gateway and no `haiku` entry in `bedrock_model_aliases` must check that its gateway serves that id, or set the entry.
- **Model access.** The type is chosen by a model only when the AWS account has access to the model behind `haiku` and the alias resolves to an inference profile that exists for the Bedrock region; see [`bedrock_model_aliases`](../getting-started/setup.md#bedrock_model_aliases). Without it nothing fails: every intent takes the type of its scope, and the log entry names the reason.
- **Terraform.** The plan runs `node` to work out which inference profile the function may call, as the packaging of the Lambda functions already does.

### Known limits of branch naming

- Two intents with the same title that start at the same moment can both find the name free and record the same name.
- The check against other intents reads at most 1,000 executions of the space.
- The check against the repositories looks for the intent branch only, not for branches that would later collide with one of its unit branches.
- A unit whose name is not already a slug can move to another branch when a later plan adds or removes a unit with the same slug in its section. Two different unit names can, rarely, give the same 6 characters of hash.
- A second start of an intent while its name is being chosen can ask the model twice. One name is recorded, and both runs use it.

## Binding a tracker to a space

A tracker binding tells the platform which external project to list issues from when starting an intent. The same space can be bound to multiple trackers — for example, GitHub Issues for the platform's own bug tracker plus Jira Cloud for the team's product backlog.

In **Space Settings → Trackers**:

- **GitHub Issues**: click **Add GitHub Issues for `<owner>/<repo>`**. The repository name comes from the space's code-host setting. Shown for GitHub-backed spaces.
- **GitLab Issues**: click **Add GitLab Issues for `<group>/<project>`**. The project path comes from the space's code-host setting. Shown for GitLab-backed spaces.
- **Azure Boards** — click **Add Azure Boards** next to the Azure DevOps project you want to connect. The option appears once per project with Boards enabled and an attached Azure Repos repository with an active source-control connection. The binding uses that connection and follows the Azure project GUID across renames. If a rename requires updating a space's repository reference, update it in **Space Settings → Repositories**.
- **Jira Cloud**: click **Add Jira project**, pick the Jira project, and confirm that the space may use your Jira account. All space members then use that binding to read issues and post comments, without connecting their own accounts. Automated delivery uses the same account. You can bind multiple Jira projects to the same space.

Jira bindings belong to the space. A Space Owner delegates an account to each bound Jira project; ordinary members never need a personal Jira connection. Reads and comments are limited to that project and, for Product Discovery, its directly linked issues. Comments appear in Jira under the delegating account.

The binding records the Jira site and stable project ID. Renaming a Jira project key preserves access and reconnection to the same project. Reconnecting an account to another site cannot silently redirect existing intents. Disconnecting the account or removing its owner from the space invalidates its bindings. A Space Owner can use **Reconnect**, select the same Jira project, and confirm delegation using their account. Use **Connect another Jira account** in the dialog if a different account or site is needed. Reconnection preserves the binding ID and existing intent references. A different site requires a new binding.

Bindings created before space delegation was introduced show **Needs reconnection**. A Space Owner must confirm delegation once through **Reconnect**; the platform does not infer consent from the old binding creator. Until then, browsing requires reconnection and delivery synchronization stays queued without consuming write retries. After a Space Owner reconnects, the next scheduled run resumes delivery, including comments for intents already in progress. Missing Jira write scope also pauses delivery without disabling reads. Deploy the projects, trackers, and users Lambdas together with the frontend; there is no table migration.

Personal Jira account authorization is shared across your spaces. **Add Jira project** refreshes expired access tokens automatically. If an administrator has changed the OAuth client ID, or your authorization has been revoked, this action starts Atlassian authorization and returns you to the same space with the project picker open. Atlassian may require consent or site selection.

Cancelling Atlassian site selection returns you to the originating space and clears the saved OAuth return path. If that path is missing or invalid, you return to the **Spaces** page.

When using **Add Jira project**, connections created before the platform recorded their OAuth client ID require this authorization once per user, even if their access token has not expired. Bindings that already have explicit delegation continue using and refreshing these older connections without requiring the OAuth-client migration. The new authorization records the issuing client ID for future reuse. Rotating only the client secret keeps the existing connection and uses the new secret on the next token refresh. Existing project bindings are preserved. An authorization already in progress when the app credentials change may need to be started again.

You can also enable the matching git-issues tracker in one step at space creation by checking **Enable GitHub/GitLab issue integration**.
For Azure Repos, choose **Enable Azure Boards issues** to add a tracker for each eligible project among the selected repositories.

When a space has more than one tracker bound, the space page renders a tab strip above the issue list — one tab per binding, labeled with the provider and external project key.

## Starting an intent from an issue

On the **New Intent** page, use the **Import from tracker** panel to browse open issues and import one into your intent. Selecting an issue clears the prompt and shows a spinner next to **Prompt** until the import finishes. You can then edit the imported text and continue to compose.

- The issue title becomes the intent title
- The issue body and any comments are imported into the intent prompt (Jira's ADF body is converted to Markdown server-side; comments are appended in chronological order)
- Azure Boards imports the work item description, acceptance criteria, reproduction steps, and comments as Markdown. **All types** includes the project's available Epic, Feature, Story (including User Story), Product Backlog Item, Requirement, Task, Issue, and Bug work items. Filter by type and state, search by title or ID, and use the chevron before a card to expand or collapse its children in place. Select the card itself to import that work item. Expanded children keep the state filter but ignore the search and type filters. **Open** includes every state outside the Completed and Removed categories.
- A polymorphic link back to the originating tracker resource is stored so the intent can reference it
- Supported issue attachments are imported when the draft opens, with a result
  for each file and a retry control. See [tracker attachment support and
  limitations](../using-the-platform/creating-intents.md#import-from-tracker).

Issues that were already linked to a read-only v1 sprint keep their **Open sprint** link, scoped per binding so the same numeric ID across two trackers (`PROJ-1` vs `OTHER-1`) doesn't collide. New sprints can no longer be started from issues.

### Delivery updates

When an intent imported from a tracker completes and opens final delivery pull/merge requests, the platform comments on the originating GitHub issue, GitLab issue, or Jira task with links to the intent, branches, and delivery requests. After every final delivery request has merged, it adds a merge confirmation and closes GitHub or GitLab issues. Jira receives the comments without changing the task's status.

Azure Boards receives the delivery links and merge confirmation on the originating work item. Its state stays the same. The delegated Azure Repos identity needs permission to read work items and add comments in the Azure project.

Synchronization waits until all delivery requests have merged. Closing a delivery request without merging blocks synchronization; authorization failures and exhausted write retries are recorded in the intent's activity. Tracker write failures do not change a successfully completed intent to failed.

Jira delivery comments require `write:jira-work`. For connections created before v2.1.0, add that scope to the Atlassian OAuth application and reconnect Jira to grant it. The existing `read:jira-work`, `read:jira-user`, and `offline_access` scopes remain required.

## Reconnecting a tracker

If an OAuth token or refresh token is revoked, every dependent space source-control binding is marked invalid. Reconnect the personal account, then have a Space Owner explicitly rebind the affected repositories. Removing the delegating member or uninstalling a GitHub App installation also invalidates dependent bindings.

For GitLab, Bitbucket and Azure Repos, the platform automatically refreshes expired access tokens. If personal Git repository discovery reports that authorization is required, use **Review connection** in the wizard to return to **Git Provider**, then **Reauthorize** for that provider. Repository pickers in Space Settings offer reauthorization for GitHub OAuth, GitLab, Bitbucket, and Azure Repos beside the error. Authorization returns to the **Source Control** settings tab, or **General** when choosing an AI-DLC source or plugin repository. GitHub App and CodeCommit access are managed by the platform administrator and do not use personal OAuth reauthorization.

A 403 from Bitbucket means workspace access was denied; if reauthorization does not resolve it, ask an administrator to check **Account: Read** on the OAuth consumer. These responses do not establish that a repository-scoped token was used. **Retry loading repositories** retries discovery without leaving the picker. If Microsoft Entra requires you to sign in again or renew consent during an Azure Repos refresh, reconnect your personal account and have a Space Owner rebind the affected repositories.

## Migrating from legacy issue integration

If your install pre-dates the tracker provider abstraction (issue #194), some spaces may still carry the old `issue_integration_enabled` boolean and the GitHub-specific `issue_number` / `issue_url` fields on their sprints. The platform reads both shapes side-by-side, so legacy spaces keep rendering exactly as before — but they cannot bind a Jira project (or any future provider) until they're migrated onto the new shape.

Migration is **always optional** and **fully reversible-by-omission**: nothing is deleted. The legacy fields, the dual-shape readers, the migration banner, the per-space endpoint, and the bulk Lambda all stay deployed indefinitely. There is no deprecation cycle.

Three paths exist, all idempotent and equivalent:

- **Per space, in-product**: open the affected space's page or settings. A "Migrate to the new tracker data model" banner appears for Owners. Click **Migrate now**. The banner self-dismisses on success.
- **Bulk, from the Admin page**: open **Admin → Trackers → Tracker Migration**. The card displays a count of spaces and sprints still on the legacy shape; click **Migrate all** to convert everything in one shot. Re-clicking is a no-op.
- **Bulk, from the CLI**: invoke the `migrate-tracker-fields` Lambda directly for installs that prefer shell access. Supports a `{"dryRun": true}` payload for previewing.

  ```bash
  aws lambda invoke \
    --function-name "$(terraform output -raw migrate_tracker_fields_lambda_name)" \
    --payload '{"dryRun":true}' --cli-binary-format raw-in-base64-out /tmp/out.json
  ```

All three paths share the same shared core (`lambda/shared/tracker-migration.js`), so they cannot drift. After migrating, [GitHub Issues](#binding-a-tracker-to-a-space) and [Jira Cloud](#binding-a-tracker-to-a-space) bindings can be added on the affected space's settings page like any other.

Why nothing is removed: this is open source. Downstream forks are on their own upgrade timelines, and we cannot tell when (or whether) a fork has finished migrating its own data. Removing the safety nets would risk silently emptying sprint pages on installs that haven't yet caught up, so they stay forever.

## Reviews

The platform supports two delivery strategies:

- **Intent PR** — completed unit branches are engine-merged into the intent branch. After shared stages pass, one pull request (GitHub / Bitbucket / Azure Repos / CodeCommit) or merge request (GitLab) opens from intent to base.
- **PR per unit** — every changed repository gets a draft unit-to-intent PR/MR. Draft reviews may happen concurrently, but the platform promotes one dependency-ready unit at a time after reconciling it with the latest intent branch. The final intent-to-base PR/MR still opens after all units and shared stages complete.

In the intent view, each unit card shows repository-specific review state and links. Space members can open **Address feedback**, select up to 20 current human-authored comments, and queue a targeted revision. The backend refetches selected comments by provider ID, records their versions, and ignores provider comments unless a member explicitly selects them. The agent does not automatically resolve discussion threads.

Unit PRs can be merged with a merge commit or a squash, or on GitHub with a rebase. A merged unit integrates once its merge result is on the intent branch and the PR still points at the head the platform promoted. A fast-forward merge works when the PR is up to date with the intent branch. Rebasing the PR on the provider before merging (GitLab's **Rebase**) changes that head, so the platform reconciles the unit again; if the rebased PR merges before the platform sees the change, or the merged changes can't be found on the intent branch, the unit fails with `ready_head_not_on_intent`, which a retry can't change.
If a unit PR closes without merging, or only part of a multi-repository unit merges, the run enters halt-and-ask with retry, skip, and abort outcomes. Already merged work is preserved.

## Check for pull requests

After the work finishes, the intent shows a pull request link for each repository with a recorded request. When the app knows a request was closed or merged, it shows that beside the link. A repository with no changes shows **No code changes to review**.

If a pull request is missing or its status is unclear, a Space Owner can choose **Check for pull requests**. Ready branches offer **Open pull request**. After a retryable failure, **Retry opening pull request** checks the repository before opening a request from the existing changes.

An uncertain previous create request is reconciled with the code host before
another request is made. Successfully published repositories are preserved.
An open PR from the intent branch is reconciled as the current PR. A closed or
merged PR that this run created (for example after its create response was lost),
a changed intent branch or a missing branch is shown with an actionable refusal;
retry does not recreate closed work or choose a different target. Rewind and
relaunch keep the intent branch: a PR that an earlier run opened and a reviewer
closed or merged is history, and the new run publishes a new PR. Restore a
missing captured branch, fix repository access, or review a separate
execution/recovery plan as the displayed reason directs.

Each PR that final delivery creates ends with a delivery marker, an HTML
comment such as `<!-- aidlc-delivery: aidlc-delivery-… -->`. GitHub and GitLab
hide it; Bitbucket and CodeCommit may show it as a line of text. Leave it in
place: it is how a later check recognizes this run's own closed or merged PR. When a
create response was lost and a closed or merged PR on the branch has no marker
(for example because its description was edited), the repository shows
**Check which pull request contains these changes.**. Delivery neither adopts that PR nor
opens a duplicate. Check the branch's PRs at the provider: reopen the PR if it
holds this run's work (the next check reconciles the open PR), or start a new
run, which publishes a new PR. On CodeCommit a closed PR cannot be reopened, so
there the only option is a new run.

This state needs a create request whose outcome is unknown: the request threw
or timed out. A create that the provider or the platform refused without
creating anything (unintegrated task branches, a changed intent branch, a
missing base branch, no changes) leaves no request behind, so after the cause is
fixed **Retry opening pull requests** publishes even when the branch has older closed PRs
without a marker.

CodeCommit cannot filter PRs by branch, so delivery reads open PRs only, from
any author. It reads closed and merged PRs only after an unknown create
outcome, and then only those opened by the platform role, the only author of
PRs with a delivery marker.

PR-per-unit workflows keep their existing unit review process; this action
covers their final intent-to-base publication only.

For older runs, the page also looks for pull requests saved by the issue tracker or linked to the intent. If those records disagree, it shows the links so you can check them. After a rewind, the app checks the new run separately because both runs can use the same branch. An older serial run without a pinned workflow
version can be checked when all of its stages succeeded or were skipped; one with
unit work stays unverified because its historical sections cannot be proven. Checking shows the current result for this visit. Missing ownership or unfinished
workflow/unit records require execution recovery first.

Only one delivery attempt owns an intent at a time. The page refreshes while it
is publishing. If an attempt stops responding, its lease expires after 20
minutes; check delivery again to reconcile before retrying. Rewind, relaunch and
other recovery actions wait for publication ownership to end.

## Final publication recovery

`DELIVERY#<orchestratorRunId>` stores final intent-to-base publication separately
from `META.status`. Repository entries preserve captured provider, branch, target,
head SHA and remote PR identity. Current attempt metadata is mutable; prior-run
delivery rows, unit PR rows, events and human decisions are retained. Publication
success means the PR was created or reconciled, not that it was merged. Graph
projection failure does not erase the durable remote identity.

`POST .../intents/{intentId}/delivery` requires Space Owner membership and
entity scope. `{"preview":true}` resolves the original methodology/plan and
reads provider state. A run finalized under the completion policy carries a
`completionValidation` receipt: when it names the current run, unit plan identity
and the plan's expected sections, it is the completion decision and is not
re-assessed. Older runs without a receipt are assessed from their records,
including missing rows, once: in the preview for a retry, or immediately before
the claim for initial publication. A subsequent `{"previewToken":"..."}` must
match the refreshed preview. Unknown legacy runs
are never automatically migrated. Accepted omission receipts and section-scoped
legacy halt decisions are honored; unfinished work requires ordinary execution recovery or a new intent.

The process store claims publication with one transaction over META, the checked
UNITPLAN snapshot and the run's delivery row, which records that snapshot's
identity. Publication confirms the identity and fences the UNITPLAN snapshot
again in the write that records each create request; a changed plan or lost
ownership withholds the repository as non-retryable with a readable reason. It
compares the current success status, run, META timestamp and delivery revision; only an expired or absent lease can be claimed. Progress
and result writes require the same run, attempt and revision. Status/run changes
in `updateExecution` refuse an active delivery lease, preventing rewind or a new
run from racing publication. A provider mutation requires at least 150 seconds
of lease remaining. The 20-minute lease exceeds the orchestrator invocation's
900-second maximum plus the source-control Lambda's 120-second maximum. Preserve
that bound if either timeout changes. An uncertain launch keeps the lease since
the invocation might already be accepted; a later check recovers abandonment.

Retry invokes a separate durable `retry-delivery` history through the configured
orchestrator target. It only uses the shared publication logic and the existing
source-control service. It never invokes AgentCore, stages, Git integration or
models. A failed or incomplete provider lookup blocks creation. Strict lookup
lists the complete relevant PR set from the intent branch on every page, reduced to
number, state, branches, head SHA and the delivery markers its description
carries; descriptions do not leave the source-control service. Ownership is
decided over the whole list by exact identity, never by timestamps or list
order. Before `create-pr`, the fenced write that records the create request
stores `createRequestedAt` and a random `deliveryMarker` on the repository
entry; the PR description carries the same marker, and retries in the run reuse
it. CodeCommit additionally keeps its per-run idempotency token.

CodeCommit completes its bounded open-PR scan first. If any open PR uses the
intent branch, the selection rules below decide the result without reading
terminal history. Otherwise, a recorded create request requires a bounded scan
of the platform session's closed PRs. A truncated scan refuses publication and
reports the inspection limit; it does not suggest that fixing credentials will
resolve the missing evidence.

A definitive refusal that created nothing withdraws only this attempt's newly
recorded request. GitHub's direct HTTP 422 create refusal is carried through
source-control as `PR_CREATE_REJECTED`; existing classified no-change and branch
refusals keep their result contract on all providers. Timeouts, lost responses,
server failures and unclassified exceptions remain unknown outcomes. A request
from an earlier uncertain attempt is always retained, even if a later attempt
is definitively refused.

| PR on the intent branch (any target unless stated)     | No create request recorded | Create request recorded         |
| ------------------------------------------------------ | -------------------------- | ------------------------------- |
| Open, onto the captured target                         | Reused as the current PR   | Reused as the current PR        |
| Open, onto another target only                         | Refused (no retarget)      | Refused (no retarget)           |
| Closed or merged, this entry's marker, captured target | Not applicable             | This run's: refused             |
| Closed or merged, this entry's marker, other target    | Not applicable             | This run's, retargeted: refused |
| Closed or merged, this marker on two or more PRs       | Not applicable             | Uncertain                       |
| Closed or merged, another run's marker                 | Ignored                    | Ignored                         |
| Closed or merged, no marker                            | Ignored                    | Uncertain                       |
| None of the above                                      | Published                  | Published                       |

Rows apply top to bottom. The target branch never decides ownership: a reviewer
can retarget this run's PR and it keeps its marker, so a retargeted, closed or
merged PR of this run is refused rather than published again. Only PRs from this
repository count; a fork's branch with the same name is not a candidate. A
GitLab merge request that is `locked` while it merges counts as open. An
uncertain entry is not retryable and never blocks a new run: a new run has no
recorded request. Entries written before markers existed (`createRequestedAt`
without `deliveryMarker`) can prove no closed PR, so an unmarked one is
uncertain. The delivery view links only a published or reconciled PR, or one
proven by this run's marker. A changed source SHA, missing branch, retargeted PR
or this run's closed work requires review instead of implicit replacement.

Deploy source-control first (strict lookup, branch preconditions and refusal
classification), then the
orchestrator and intents API with the delivery route, then the frontend. Install
all parts from the same release before offering retry. New orchestrator histories
capture `deliveryPolicyVersion: 1` in the existing `load-meta` step. Frozen
pre-change results retain the previous `open-pr` sequence, including #534's
completion marker. Changing an alias does not upgrade their durable checkpoints.
The new API can assess a completed old history without changing its execution
pins; publication retry creates its own history on the configured fixed target.
An older source-control service does not preserve the new refusal code, so the
publisher conservatively retains the request as unknown. Updating the service
does not retroactively clear an existing uncertain request.
This release requires no status migration, production recovery or model E2E as
part of deployment. The existing tracker handoff is scheduled after complete
publication, including a successful retry; while only some repositories are
published, the intent's activity records a `v2.tracker.blocked` note naming how
many are published, and the tracker receives nothing until the rest are. Graph
projection retains its owner. Publication recovery
exposes durable PR links directly. Existing historical tracker rows are not
rewritten.

## Repository discovery API compatibility

Add `pagination=cursor` to any authenticated repository-list route, including `/github/app/repos` for GitHub App:

```text
GET /github/repos?pagination=cursor
```

The response is `{ "repos": [GitRepo], "nextCursor": "opaque value" }`. Send `nextCursor` as `cursor` with the same route, connection, instance and search query. Continue until `nextCursor` is `null`, even when `repos` is empty. Cursors are opaque, versioned and scoped to the caller and request; every page is authorized. An invalid cursor returns HTTP 400 and requires restarting discovery. Refresh after provider inventory changes.

Requests have a 20-second deadline and bounded upstream calls, retries and access checks. Each upstream call, including reading its response body, may use the time left in that deadline. Credential resolution, token refresh and earlier calls consume the same budget. A timeout or provider failure leaves the cursor unchanged; retry that page. Authentication errors may require reconnecting.

Requests without the opt-in retain their bare-array responses and limits; GitHub's numeric `page` requests retain `{ repos, nextPage }`. Deploy all five connector Lambdas before the frontend. During rollout, the new picker accepts legacy arrays but cannot continue beyond their limits. No data migration, new routes or IAM permissions are needed.
