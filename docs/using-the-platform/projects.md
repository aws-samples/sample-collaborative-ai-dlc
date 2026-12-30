# Spaces and Settings

A space is the workspace where intents run. It represents a product, service, or feature area and groups together:

- One or more **git repositories** (the code host backing the agents' workspace)
- **Members** with space-level roles
- **Tracker bindings** (GitHub Issues, GitLab Issues, Azure Boards, Jira Cloud)
- A published **managed environment** for new intents
- **Runtime settings** — which agent CLI runs, which models, how parallel construction behaves
- The space's **intents** and their history

!!! note "Earlier name"

    Spaces were called projects in earlier releases. API routes and stored identifiers keep that name, for example `/projects/{projectId}/…` and the `projectId` field, so you will still see it in API calls, logs, and the [data model](../concepts/data-model.md). Old `/project/…` links in the application redirect to the matching `/space/…` page.

## Finding your way

You land on the **Spaces** dashboard after signing in. Each card shows what needs someone and puts the activity date beside the expandable list of active intents. A space you own also shows how many people asked to join it, for example **2 access requests**, with a link to the space's Members settings. Switch to the table to see repositories. The dashboard remembers your chosen view. Space owners delete a space from the card's menu.

On large screens the sidebar has a **My work** entry and two sections:

- **My work** lists every intent that needs you, across your spaces: questions and resumes first, then failed runs, then runs that have stalled. Each row says what it waits on and in which space, and opens the intent where you are needed. Spaces where you are a Viewer are not listed.
- **Pinned** appears once you **Pin** a space from its row; the pin is remembered for your account in this browser.
- **Spaces** lists the rest of your spaces. Its label opens the Spaces dashboard; click it again there to fold or unfold the list. The chevron next to the label folds or unfolds the list without leaving the page you are on. The right end of the row holds the sort menu and **New space**. Expand a space to see its active intents and its failed runs, most recent first, five at a time with **Show more**; completed and cancelled intents stay on the space page. Hover a space for its work status counts.

To hide the sidebar, click the grip next to its right edge, or press **⌘B** (**Ctrl+B** on Windows and Linux). A slim strip stays on the screen edge: click it or the grip to bring the sidebar back. To resize the sidebar, drag the grip or the divider line it sits on, or press **←** and **→** while the grip has keyboard focus. Double-click the line to return to the default width.

On narrow screens the sidebar is a drawer that offers **My work**, **Spaces**, and the intents that need you or are running. Tap the grip on the left screen edge, or swipe it towards the page, to open the drawer. The grip on the drawer's edge, a tap outside the drawer, or **Esc** closes it.

Open a space to see its intents in one list ordered by what to do next: failures come first, then decisions and runs that need resuming, then running work, then finished intents. The list shows 20 at a time. Select anywhere on an intent row to open it; **New intent** sits by the list. Use the filters or the search for a narrower list; the filter, the search and the page are kept in the address, so Back returns to them and a link shares them. An intent in an automatic wait does not ask for your input. **Activity & cost** counts the intents and the average time to completion from the list; owners can compute the total and average tokens and cost, a read of every run that can take up to a minute.

When the space returns 100 intents, the page also checks for additional waiting runs. Loaded intents stay visible while the check runs. If it fails, select **Retry** to check again.

## Creating a space

Choose **New space** on the Spaces dashboard or at the end of the sidebar's **Spaces** row. Creation opens a page with three or four steps, depending on the available integrations:

1. **Git Provider** — choose a configured provider and connect if prompted. Available choices can include GitHub, GitLab, Bitbucket, Azure Repos, and AWS CodeCommit. GitHub and GitLab show their configured public or self-managed instances. GitHub.com and GitHub Enterprise Server offer the GitHub App and OAuth options configured for the selected host. CodeCommit uses the connection configured by a platform admin.
2. **Git Repositories** — select one or more repositories. The first selection becomes the primary repository; you can choose another when selecting multiple repositories. Its name supplies the initial space name, and its issues are used for GitHub or GitLab issue integration. Under **Access**, confirm delegation when using your OAuth identity. Changing the selected repositories requires confirmation again.
3. **Issue Trackers**, when available — optionally enable GitHub Issues, GitLab Issues, or available Azure Boards projects for the selected provider. When Jira is configured in Platform Admin, select **Enable Jira issue integration** to use a Jira project with any Git provider, including Bitbucket and CodeCommit. Search for the Jira project and check **Allow all space members…** to confirm account delegation, then choose **Next**. There is no separate Add action. Uncheck **Enable Jira issue integration** to remove the Jira selection. **Connect Jira** appears only when authorization is needed and preserves your wizard choices while you authorize; on return, select the project and confirm Jira delegation. Choose **Next** without enabling a tracker to continue.
4. **Details** — enter the space name and an optional description (up to 500 characters). Under **Workflow settings**, choose the workflow and a published environment, or keep the environment marked **(default)**. An explicit environment must still be published and compatible when you create the space; an unavailable choice leaves the form open so you can choose another.

If no tracker is available, the wizard omits **Issue Trackers** and **Details** becomes step 3. For example, Bitbucket without configured Jira goes directly from repositories to details. A configuration-loading failure offers **Retry** before you can continue.

**Cancel** is available on every step and returns to the page you came from. **Back** and completed step labels or circles let you review earlier choices without losing the form. No space is created until you choose **Create space** on the final step. See [Git and Tracker Integration](git-integration.md) for connection and authentication details.

Repository lists are reused for five minutes when you move between steps. Use the **Refresh repositories** icon beside search to reload immediately, for example after creating a repository or changing its access. The current list stays visible while it refreshes. Each provider, GitHub or GitLab instance, and GitHub App or OAuth connection has its own cached results; reconnecting clears the affected personal connection's list.

## Roles and permissions

Two independent layers govern access:

### Space roles

Every space has members with one of three roles, managed in **Space Settings → Members**:

| Role       | Can do                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------ |
| **Owner**  | Everything, including managing all members, all settings, and deleting the space           |
| **Member** | Create and start intents, answer gates, steer runs, participate in discussions             |
| **Viewer** | Read content, questions, reviews, discussions, and history; cannot change work or settings |

Non-members have no access to a space's intents, discussions, or real-time channels.
Viewers see “You have view-only access to this space.” Editing and execution
controls are disabled.

An Owner can make a space [discoverable](#browse-spaces-and-access-requests) so
other people can find it and ask to join.

Existing space Admins become Owners during update. Space Owner and Platform Admin
remain separate roles. Several Owners are allowed; removing or demoting an Owner
requires another Owner in the space.

### The platform-admin role

Platform-wide administration is gated by the Cognito **`platform-admin`** group — separate from space roles. Platform admins see two extra entries in the sidebar:

- **Workflows** — the [block library and workflow composer](workflows.md). Reading workflows is open to everyone; creating, forking, and editing requires `platform-admin`.
- **Admin** — the [Platform Admin page](platform-settings.md): user management, agent credentials and default models, source-control configuration, and tracker OAuth apps.

The first platform admin is bootstrapped via the CLI during [setup](../getting-started/setup.md#bootstrap-the-first-platform-administrator); after that, admins grant or revoke the role in **Admin → Users** (changes apply at the user's next sign-in, and self-demotion is blocked).

## Space settings

**Space Settings** (gear icon on the space page) is a tabbed page. Viewing is open to members; editing requires the Owner space role.

### General

- **Space Name** and **Description** — rename the space and say what it is for (up to 500 characters). Spaces created before descriptions existed start with none.
- **Discovery** — **Discoverable** lists the space, with its description, in [Browse spaces](#browse-spaces-and-access-requests). Off by default. Turning it off cancels any pending access requests.
- **Runtime** — the space's execution profile. A badge shows the pinned workflow (default `aidlc-v2`). Settings:
  - **Park release (seconds)** — how long an agent session stays warm after parking on a human question before it is stopped (0–900, default 300). Lower values save compute; higher values make near-instant answers resume faster.
  - **Max parallel units** — concurrency cap for parallel construction lanes (0 = unbounded, limited only by the unit dependency graph).
  - **PR strategy** — **Platform default**, **Intent PR**, or **PR per unit**. Existing spaces remain on explicit Intent PR until changed; new spaces inherit the platform default.
  - **Lane sync** — **Platform default**, **At merge-back only**, or **Before each stage**. With **Before each stage**, the engine merges the intent branch into a unit lane before each fresh stage, so the lane sees work that reached the intent branch after it started. See [Execution → Engine-owned git](../concepts/execution.md).

### Notifications

The **Notifications** tab shows shared-channel settings for **Gates**,
**Questions** and **New space members**. All three start off. These choices are
separate from [personal notification settings](notifications.md#notification-settings)
and do not depend on whether business roles are assigned.

Each kind has an on/off switch and a choice of delivery channels, like personal
notification settings. Only providers configured by a platform administrator
appear as choices and destination cards. The page reads the provider list and
destination fields from the API. Slack and Microsoft Teams are the supported
providers; each channel ID belongs to the space.

First, a Platform Admin connects a workspace in
[Platform Admin → Notifications → Slack](platform-settings.md#notifications).
Saving app credentials alone does not enable space settings: the administrator
must complete **Add to Slack**. Until a provider is connected, all three kinds
stay visible with their switches and **Save notifications** disabled. No
provider option or destination card is shown.

Once Slack is configured, a Space Owner can turn on notification kinds, select
Slack for each kind and select **Save notifications**. In the separate Slack
card, they enter the channel ID from its details in Slack and select
**Save Slack channel**. Delivery needs a saved destination. Each card saves
independently.

Add the Slack app to each destination channel, whether public or private:

1. Open the channel in Slack and click its name to open **Channel information**.
2. Select **Agents and applications → Add**.
3. Find the app connected by your Platform Admin and add it to the channel.

Connecting the workspace does not add the app to individual channels. Without
this step, personal messages can work while channel messages fail with
`channel_not_found` or `not_in_channel`. After adding the app, trigger a new
question or gate to test delivery; failed messages are not sent again automatically.

Other members can view the settings; Platform Admin access alone does not grant
permission to change a space's choices.

Disconnecting Slack or detecting a revoked token hides the Slack choices and
destination card. Saved choices and channel IDs remain, and return when the
administrator reconnects Slack. The page refreshes after admin connection
changes and when you return to it.

Selected gates, questions and new members post a short summary and a link to
the saved channel. The channel receives one post per event, independently of
assigned roles and personal notification choices. New members include people
added directly and people whose access request is approved. The app must be a
member of the Slack channel.

Once a Platform Admin has connected the bot in
[Platform Admin → Notifications → Microsoft Teams](platform-settings.md#notifications),
a **Microsoft Teams** card appears as well, and Microsoft Teams becomes a
delivery choice for each kind. To find the channel ID:

1. In Teams, open the menu of the channel (**⋯**) and select **Get link to channel**.
2. In the link, find the part after `/channel/`: it begins with `19:` and ends
   with `@thread.tacv2`; channels of older teams end with `@thread.skype`
   instead. The address of the link depends on your Teams, for example
   `https://teams.cloud.microsoft/...` (as Teams showed it in December 2026)
   or `https://teams.microsoft.com/...`;
   only the part after `/channel/` matters. In the link, `:` is written `%3A`
   and `@` is written `%40`: replace them. For example, a link like
   `https://teams.cloud.microsoft/l/channel/19%3Aabc123%40thread.tacv2/General?groupId=…`
   holds the ID `19:abc123@thread.tacv2`.
3. Enter the ID in the Microsoft Teams card and select **Save Microsoft Teams
   channel**. The link itself and the channel name are refused.

To remove the channel, clear the field and save. Disconnecting the bot, or
Microsoft refusing its credentials or the bot itself, hides the Microsoft Teams
choices and card; the saved choices and channel ID remain for when the bot is
connected again.

Selected gates, questions and new members start a new post in the Teams
channel, with a short summary and an **Open in AI-DLC** button, one post per
event. The Teams app of the bot must be installed in the team that holds the
channel, because Teams accepts a message a bot sends on its own only in a team
where its app is installed
([Microsoft documentation](https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages)).
For a private or shared channel, the app must also be added to that channel.
Without the app, nothing appears in the channel and the space settings do not
say why yet: ask a Platform Admin to check the logs. Personal Teams messages of
the members are separate and do not depend on the channel of the space.
See [Microsoft Teams setup](../getting-started/setup.md#configure-microsoft-teams-notifications).

### Members

Add or remove members and assign their space access (Owner / Member / Viewer).
Enterprise users appear after their first successful sign-in. The picker labels
accounts by provider and includes only enabled accounts that can sign in.

Removing a member revokes API access immediately. An open stage editor can accept
edits for up to 30 more seconds. Reconnecting checks access again, including
before syncing offline edits. Existing notification sessions expire within ten
minutes. Re-adding someone does not restore their locally assigned roles or
delegated integration access.

Owners see an **Access requests** card above the member list while anyone is
waiting. Pick the role (Member by default) and choose **Approve** to add the
person, or **Decline**. Adding someone directly also settles their request.
The Spaces dashboard and the space page also show Owners how many requests are
waiting, for example **2 access requests** next to the space name. Both
link to this tab, and **Needs attention first** sorts such a space with the
spaces that wait for a decision. The number is read with the list of spaces,
which is refreshed every 30 seconds.

#### Business roles

Business roles describe responsibilities, such as Developer, Architect, or
Product Owner. A stage uses these roles to determine who can edit and decide
among the space's Owners and Members. The same person can have different roles
in each space.

Everyone can see roles in the member list. Owners can select a member's roles
to edit them:

- Add or **Remove** roles assigned in this space.
- **Exclude** a role inherited from [enterprise SSO](../getting-started/enterprise-sso.md#business-role-mappings),
  or **Restore** it later. Exclusions apply only to this space and survive sign-in.
  A role added locally stays active even if the same SSO role is excluded.

The editor shows inherited roles, local assignments, and the resulting roles.

#### Stage responsibilities

The **Stage responsibilities** table below **Members** shows **Decision Makers**
and **Contributors** for the space's workflow. It updates when you save member
roles. Click the crossed-out user icon or unassigned-role count to see missing
assignments.

**Enforce business roles** follows the [platform default](platform-settings.md#users) until a Space Owner
turns the switch on or off in this space. That choice applies to new and in-progress intents and
persists when the platform default changes. Select **Use platform default** to follow it again.
With enforcement off, Owners and Members can edit and decide.
Viewers retain read-only access, and Owner-only actions still require an Owner.

With enforcement on, when no Decision Makers are assigned, Contributors decide; if neither group is
assigned, Owners decide. Viewers are excluded.

Decision Makers and Contributors can edit the shared draft. The people who can
decide can also submit answers, revise a previous answer, and change saved
documents for that stage. Other Members can still participate in discussions.
Open **Who can act?** on a question or stage review to see who can help.

When a stage has no role mapping, including on older intents, Owners and Members
can edit and decide. Only an Owner can grant autonomy or accept an option to
override a blocking finding when the workflow offers it.

Owners and Members can start a new intent with any selected stages, even if
they have no business roles. If several units fail and Collab asks whether
to retry, skip, or stop the section, an Owner or someone who can decide for
all affected stages can answer. A question from a single stage uses that
stage’s own responsibilities.

Owners and Members can also recover failed work without a business role:
**Resume run** for an answer that was saved, **Retry** or **Restart workflow**
on a failed run, **Retry** when Collab asks about failed units, **Repair
execution**, and retrying or checking pull requests. Retrying with guidance,
Skip, Abort, approvals and other decisions keep their stage permissions.

With enforcement on, rewinding or reshaping a run needs decide on every stage
it resets or reshapes. All three of rewind, reshape and cancel also need decide
on the stage the run is parked on and on every pending question, because the
run's open questions are withdrawn. A **Retry** of a
failed run without guidance still needs decide on every pending question. An
Owner is not affected.

### Agent

- **Space Agent Credentials** — optional shared Bedrock and Kiro credentials for members without personal credentials. Personal credentials take precedence; platform credentials remain the fallback.
- **Recommended CLI** — marks **Kiro**, **Claude Code**, **OpenCode**, or **Codex** as the space recommendation on the intent compose page. Each user still explicitly selects an available CLI for every new intent. CLIs a platform admin disabled in [Admin → Agents → Agent CLIs](platform-settings.md#agents) cannot be chosen. A new space recommends Kiro, or the first enabled CLI when Kiro is disabled.
- **Model Override** — pin a specific model per CLI for this space. When unset, the platform-wide default model from **Admin → Agents → Default Models** applies. Space overrides take precedence over the stage/agent-level model hints in the workflow.
- **Output Language** — the natural language agents use for prose: artifact content, gate questions and answer options, summaries and review findings. Pick a language from the list (each is shown in English and in itself, for example `Korean — 한국어`; a regional variant names the region in both, for example `Portuguese (Brazil) — português (Brasil)`), or choose **Other** to enter any other BCP 47 tag (for example `ca` or `pt-AO`); the field previews the resolved name the same way, and the intent timeline uses that name when an intent overrides the language. Code, identifiers, file paths, branch names, commit messages, keys and ids in structured YAML/JSON blocks, and upstream's preserved literals (answer tags and options, sentinels, the headings sensors and templates match, register tags, reviewer verdicts) stay in English so machine-parsed structure is unchanged. Unset (the default) keeps the current behaviour — no language instruction, so agents infer the language from the intent text (releases from v2.6.18 also consult project memory first). The value is snapshotted when a business draft is first configured in the AI-DLC step (or when an API request creates a configured draft) and can be overridden per intent on the compose page while the intent is a draft; it locks when the run starts. Release-authored script sensors that match English prose may need checking before adopting a non-English language for a space.

### Environment

- **Environment** — select the published toolchain used by newly created
  intents. The panel shows the exact published revision, image digest, runtime
  compatibility version, and included tools.
- **Compatibility warnings** — detected repository stacks are compared with
  the selected tools. Warnings are advisory and do not block assignment.
- **Standard fallback** — spaces without an explicit assignment use the
  protected Standard Node.js/Python environment.

Choose **Assign Environment** before completing the intent's initial AI-DLC
configuration. Changing the assignment does not move an already configured
intent to another runtime.
See [Managed tools and environments](managed-environments.md#select-an-environment-for-a-space)
for publication, selection, and snapshot behavior.

### Source Control

- **Repositories** — add or remove the repositories that agents check out. Multi-repository spaces are supported; at intent creation you can pick a base branch per repository. For CodeCommit, repositories come from the shared platform connection; a space created before the connection existed (or before a connection change) keeps working on its original role and moves to the current connection the next time an owner runs **Rebind and verify**.
- **PR strategy** — select whether the space inherits the platform delivery default or explicitly uses Intent PR / PR per unit.

### Trackers

- **Tracker bindings** — connect GitHub Issues, GitLab Issues, Azure Boards, or Jira Cloud to start intents from issues and work items. Azure Boards uses the delegated connection of a repository attached to the space. See [Binding a tracker to a space](git-integration.md#binding-a-tracker-to-a-space).

## Browse spaces and access requests

**Browse spaces** in the sidebar lists every discoverable space, for anyone
signed in. Each entry shows the space's name, description and Owners' email
addresses, and nothing else: its intents, workflows, knowledge and discussions
stay members-only. Spaces you belong to are marked **Joined**.

Choose **Request access** to ask the Owners to add you, with an optional
message of up to 500 characters. They see your email address and message in
**Space Settings → Members**, and the Spaces dashboard and the space page show
them how many requests are waiting. You can have one open request per space,
and you can withdraw it while it is pending. If it is declined, you can ask
again.

With [notification events](notification-events.md) on, a request publishes
`space.access.requested` and a decision publishes `space.access.decided`.

## Settings snapshots

Runtime-relevant settings (CLI, models, environment revision, park release,
max parallel units, PR strategy, lane sync, and output language) are
**snapshotted when a business draft is first configured in the AI-DLC step**.
API requests that create an already configured draft capture them at creation.
Changing a setting affects the next intent to be configured, never a run already
in flight.

## Deleting

- **Intents** can be deleted by space owners when they are not running. Deletion cascades through the whole footprint: graph artifacts, process state, and collaboration threads.
- **Spaces** support deep delete — the space and all of its intents and their data are removed. This cannot be undone, unless your platform archives deleted spaces.

### Archived spaces

A platform admin can choose to [archive spaces instead of deleting them](platform-settings.md#space-deletion). The delete dialog then says that the space will be archived:

- The space disappears for everyone, its Owners included. Its intents, history, settings and members are kept.
- A space with a run in progress cannot be archived. Wait until the run finishes or needs input. Waiting work stays paused.
- To get the space back, ask a platform admin to restore it. Everyone who was a member has the same access as before.
