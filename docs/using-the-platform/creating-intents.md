# Creating Intents

An **intent** is the unit of agent work: a title and a prompt, scoped to a space, executed by the space's workflow. This page covers creating, starting, and managing intents. For what happens after you start one, see [Observing intents](intent-observability.md).

The **New Intent** wizard has three steps: **Intent definition**, **AI-DLC configuration**, and **Git (optional)**. Start with the business request; no workflow version, runtime, or Git settings are needed to save that draft. Once saved, teammates can edit the title, description, and plan with you live.

The right panel stays hidden until you open a discussion. On a saved draft, use
**Discuss** beside **Description** to open the intent's conversation, including
existing messages from earlier sessions. The panel shows only the discussion
during the wizard; closing it returns the form to its full width.

## Step 1: Intent definition

Inside a space, choose **New Intent**. This page has these fields:

**Title** and **Description** are both required. Blank or whitespace-only values
must be filled in before choosing **Next** or **Start Intent**, including when
reopening a saved draft. Required controls expose their required state to
assistive technologies as well as showing an asterisk.

### Title

A short human name, for example "Add user authentication". The title also names the intent's git branch: the platform derives a readable slug, so this intent works on `aidlc/add-user-authentication`. If another intent of the space already uses that name, or a branch with that name already exists in one of the space's repositories, a short id is appended so the intent gets a branch of its own.

### Description

What you want built, in free-form text. This is the brief every stage receives, so make it count:

- **What** the feature or system does
- **Who** it is for (users, roles)
- **Constraints** or technical decisions
- **Scope** — what is in and what is out

You can return to this step to refine the title and description with your teammates before starting. Click a previous step's circle or label in the wizard header to return directly to it; your inputs and selections are kept.

Choosing **Next**, **Previous**, or a previous step in the header moves keyboard
focus to the destination step's heading, including after the draft is first saved.

**Cancel** on the first step returns to the space immediately. If you are a space owner
and created the draft, it is deleted in the background, including when you reopen it
in a later session. Drafts created by someone else, drafts whose creator cannot be
determined, and drafts cancelled by members without deletion rights remain available.
If background deletion fails, the draft also remains available.

### Import from tracker

If the space has one or more trackers bound (GitHub Issues, GitLab Issues, Jira Cloud, Azure Boards), **Start from an issue** opens by default. Browse open issues and pick one to seed the intent. The picker collapses after selection:

- The issue title becomes the intent title.
- The issue body and all comments are imported into the prompt (Jira's rich-text body is converted to Markdown; comments are appended chronologically). For GitHub Issues the first 1,000 comments are read, one page of 100 per request; if a later page fails, the comments already read are kept.
- Jira attachment references are replaced with their corresponding filenames in
  the original text position when they can be resolved. Unresolved references
  keep a placeholder. Azure Boards images embedded in work item fields also
  appear by filename in the prompt.
- A source badge links back to the originating issue, and the link is stored on the intent.
- After the draft opens, supported issue attachments are imported automatically.
  Imported files appear in the attachment list. **Files from the source issue**
  shows pending, skipped, or failed files and disappears when every file has
  imported successfully, including after reopening the draft. **Retry import**
  checks again and imports only files missing from the draft.

You can edit the imported prompt freely before starting.

The issue lookup checks the space's 200 most recently created intents. If another
intent in that window is linked to the same issue, a confirmation lists the
matching intents and lets you choose **Cancel** or **Start anyway**.
**Cancel** is focused initially and closes the dialog while keeping your brief and attachments.
Each match shows its status and update time. The list uses the space's ordering:
work needing attention, other active work, drafts, then completed intents, with
the most recent activity first within each group. Cancelled and failed intents
do not trigger the warning.
The intent title links open in a new tab, on Overview unless human action is needed.
The duplicate check is advisory. If part of the lookup fails, any matches already
found still trigger the confirmation. If no matches could be found, the issue is
imported normally. Intents outside the recent window do not trigger the warning.

Reopen **Start from an issue** to see the linked issue number and original title.
The pencil button opens issue selection again. Selecting another issue replaces
the source, title, and description in the same draft, keeping your AI-DLC and Git
choices. Its supported attachments are imported too; files already attached to
the draft remain available and can be removed individually.

File imports use the same [formats and limits](#attachments) as manual
uploads. A file failure leaves the imported title, prompt, and comments intact.
Each imported file retains the source issue, attachment URL, and, where the
provider exposes it, the comment that referenced it. Stay on the draft while
import runs; if you leave, the remaining files are shown when you return and can
be retried manually. Previous error messages are not stored; missing files show
as **not imported** until retried.

| Tracker       | Attachment support                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub Issues | Uploaded files and images referenced in the description or comments, including older `/files/` URLs from the bound repository; links to another repository's uploads are skipped. Private images use temporary signed URLs from GitHub's rendered issue/comment content when available, including with GitHub App connections. Other files must be accessible with the space's connected credential. |
| GitLab Issues | Project Markdown uploads (`/uploads/<secret>/<filename>`) in the description or comments, downloaded through the project's authenticated uploads API.                                                                                                                                                                                                                                                |
| Jira Cloud    | Native issue attachments, including files embedded in the description or comments, using the Jira account delegated to the binding. Jira does not identify the originating comment in its attachment list.                                                                                                                                                                                           |
| Azure Boards  | Work item attachments and Azure-hosted images embedded in Description, Acceptance Criteria, or Repro Steps. The importer uses the space's Azure DevOps connection to download them.                                                                                                                                                                                                                  |

Links to arbitrary external storage are not downloaded. Links to supported file
formats outside GitHub's and GitLab's upload locations are shown as skipped;
Jira import uses its native attachment list. Legacy Office files (`.doc`, `.xls`) and
OpenDocument files remain unsupported. The importer copies original files; it
does not convert them.

GitHub Enterprise Server uses the space's connection to its configured host,
including that instance's `uploads` subdomain when subdomain isolation is enabled.
Downloads use the same formats and limits as GitHub.com, and never forward the
repository credential when following an attachment redirect.

#### Finding a Jira issue

For a Jira Cloud binding the panel follows the bound project's own issue types and hierarchy:

- **Search** matches whole words in any text field, the start of a word in the summary (`auth` finds "authentication"), and an issue key such as `PROJ-7`, which is listed first. Results are newest-updated first.
- **Issue type** lists the project's types grouped by level: **Parent level** (for example Initiative and Epic), **Standard** (Story, Task, Bug) and **Sub-task level**. **All types** lists every issue, as before.
- **State** offers **All** next to **Open** and **Closed**.
- In Jira and Azure Boards, use the chevron to browse children in place and select a card to import it. Jira Product Discovery shows linked items.

GitHub and GitLab bindings are unchanged.

### Attachments

Choose **Attach files** to provide reference material
for the agents. Supported formats are PDF, DOCX, XLSX, TXT, Markdown, CSV,
HTML, PNG, JPEG, WebP, and SVG. You can attach up to **50 files**, each at most
**5 MB**, with **25 MB** combined (limits use 1 MB = 1,048,576 bytes).

You can select files before typing a title or description. They stay in the browser
until you continue or select an issue, then upload to the saved draft.

Click an uploaded file to open it. PNG, JPEG, WebP, and SVG images open in a preview
with a **Download** button; documents download directly. This also
works for files attached to a question or the whole batch before submitting an answer.

The original files are made available read-only in the agent workspace.
Agents decide when to read them; the platform does not automatically convert
them. For PDF, DOCX, and XLSX, the runtime includes MarkItDown to extract text
and tables. This does not include OCR for scanned PDFs or guarantee extraction
of images, charts, or visual layout. Attach important visuals separately as
images and explain their relevance in the prompt.

MarkItDown requires an updated runtime image. For custom environments created
before it was included, an administrator must rebuild on the updated Standard
base and publish the new revision before you configure the intent. Existing
intents keep their pinned environment.

#### Attach files to answers and reviews

- **One question:** use the paperclip at the top-right of its answer field to add
  documents or images. A file can serve as the answer without text.
- **Whole batch:** use **Attach files** under **Attachments (optional)** for shared
  context. These files do not replace individual answers.
- **Review:** attach files in the **Decision** section.

The formats and limits above apply across the intent's original inputs and later
answers. Wait for all uploads to finish, including collaborators' uploads, then
submit to share the files with the agent. Accepted files remain downloadable
from question history and completed reviews.

Choose **Next** to save the draft and continue. Selecting an issue also saves a draft while keeping you on the Intent definition step. Attachments are optional.

## Step 2: AI-DLC configuration

Choose the agent CLI and AI-DLC version, then **Use this configuration** to prepare the scope and stage choices. This pins the workflow version and the space's runtime, environment, repository list, and other execution defaults to the draft. Later space changes do not retarget it. While it is a draft, use the pen beside the version to select another release. The existing scope and stages are validated before saving; an incompatible selection leaves the current version unchanged. Editing the version preserves the business inputs, attachments, Git choices, and captured runtime settings. Opening a saved draft from the space list returns to this step, and **Previous** returns to its business inputs.

**Agent CLI**, **AI-DLC version**, and **Scope** are required. The selected version
and scope defaults satisfy those requirements; you can keep them. Attachments,
AI-DLC options, and Git overrides remain optional.

Scope, **Compose with AI**, and stages share one block. Expand **AI-DLC options** to change the methodology settings or output language. It starts collapsed when using defaults, and opens for existing overrides.

### Repositories

When the space has more than one repository, the configuration step lists them under **Repositories**. All of them start selected, and the intent works on the selected ones only: it clones them, creates the intent branch in them, pushes to them and opens pull requests in them. Repositories you clear are not touched. The primary repository, which holds the framework files and records, is always included and cannot be cleared. With the native engine it is the repository you pick as **Primary repository**.

The selection is saved on the draft and applies to the Git step too, so base branches and directories are offered for the selected repositories only.

To change the repositories of an existing draft, open the draft and go to the Git step. The **Intent repositories** list shows the saved selection, with every repository marked when none was saved and the primary repository locked. Change the marks and select **Save repositories**; the button is enabled only when the selection differs from the saved one. Base branches and directories already chosen for a repository you clear are dropped. The selection is fixed once the intent starts: the list becomes read-only, shows the saved repositories only, and the API refuses a change with `settings_locked`. A space with a single repository shows no list, and a request that sends no selection works on every repository of the space, as before.

Select the desired published environment in **Space Settings -> Environment** before using the configuration. See [Managed tools and environments](managed-environments.md#select-an-environment-for-a-space).

### Agent CLI

Explicitly choose one of the CLIs available to you through your effective personal, space, or platform credentials. The space recommendation is labeled **recommended** but is not selected for you. Unavailable CLIs show why: disabled by an admin, not installed, no credential, or not supported by the [Bedrock gateway](bedrock-gateway.md).

### AI-DLC version

Shown when the platform offers selectable AI-DLC releases. Pick a release, or keep the default. The intent stays on the chosen version and is never migrated automatically. When the chosen release supports it, an **Autonomous construction** checkbox lets the remaining construction stages run without stopping for approval; the first construction stage, plan approvals, and failures still stop and ask.

When editing a version, choosing a release without autonomy support or selecting
**Platform default** saves gated construction instead. Switching to another compatible
release requires a new autonomy grant: a space owner can keep **Autonomous construction**
selected when saving the version. If a contributor changes the version, construction
returns to gated mode until an owner enables autonomy again.

### Scope

The scope decides **which workflow stages execute**. The **Predefined** picker offers the pinned workflow's built-in scopes ("Built-in stage sets for common work"). Alternatively, **Compose with AI** proposes a scope or a custom stage selection from your prompt (see [AI-DLC terms, mapped to the platform](../getting-started/methodology-map.md)). Pick the smallest scope that honestly covers the work.

The default `aidlc-v2` workflow, seeded from AI-DLC at the platform's pinned version, has 32 stages across five phases and offers these scopes:

| Scope            | Purpose                                        | Stages |
| ---------------- | ---------------------------------------------- | ------ |
| `bugfix`         | Fix a specific bug                             | 7      |
| `poc`            | Prove feasibility fast                         | 8      |
| `refactor`       | Clean up existing code                         | 8      |
| `security-patch` | CVE response                                   | 10     |
| `infra`          | Infrastructure changes                         | 13     |
| `mvp`            | Skip operations, ship the core                 | 22     |
| `workshop`       | Facilitated group session with mandatory gates | 25     |
| `feature`        | Default for new features, practical depth      | 32     |
| `enterprise`     | Regulated enterprise feature, full audit trail | 32     |

`mvp` leaves out market research, team formation, the approval handoff, and every Operation stage; `workshop` leaves out Ideation. A forked workflow or another AI-DLC version can offer different scopes (newer AI-DLC releases, for example, add `classic` and `express`), so treat the Compose page as the source of truth.

There is no greenfield or brownfield scope: the **workspace detection** stage classifies the repository, and stages such as reverse engineering run only for existing code.

### Stages

The stage grid shows the stages of the selected scope. Deselect stages you don't need; a summary line shows how many stages will run and how many fan out per unit of work. **reset to scope** returns a customized selection to its original scope.

### Output language

The space's [output language](projects.md#agent) is snapshotted onto the draft and can be overridden here: pick a language from the list, choose **Other** to enter any other BCP 47 tag, or pick **Default (not set)** for the default behaviour. The choice is collaborative like the scope, applies to agent prose only (artifacts, questions, summaries, review findings — code and commit messages stay in English), and locks when the intent starts. Changing the space setting later does not affect this intent.

## Step 3: Git (optional)

Keep the defaults or choose base branches and checkout directories for the captured repositories.
Each repository shows its selected branch and directories in a compact summary. Choose **Change**
to edit them side by side, then **Save** to persist the choices to the shared draft and collapse
the editor. Save any repository edits before choosing **Start Intent**.

### Base branch

Optional — defaulting to each repository's own default branch. Pick a different base branch **per repository**: the platform fetches the live branch list from the code host (GitHub and GitLab) and marks each repository's actual default. The intent branch is created off the chosen base, and the pull request opens back onto it.

Only repositories where you explicitly picked a branch are overridden; all others use their default.

### Repository directories

Optional — leave blank for a full checkout. For a large repository, enter one repository-relative directory per line
for each repository, for example `services/api` and `packages/shared`. Include
shared code and tooling needed to build and test the selected component.

The saved selection is reused by retries,
parallel unit workspaces, and restoration after session storage expires. You can
return between wizard steps before starting. Once started, create a new intent
to change the selection. Existing API clients can still supply the same option
on intent creation:

```json
{
  "title": "Update the API",
  "prompt": "Add request validation",
  "sparseCheckout": {
    "owner/monorepo": ["services/api", "packages/shared"]
  }
}
```

Omitted repositories and empty lists retain full checkout. Use repository-relative
directory paths such as `services/api` (a trailing `/` is accepted), not glob
patterns, absolute paths, or `./` prefixes. Git cone mode also includes root-level
files and files directly inside the selected directories' ancestors. Files outside
the selection remain in Git history; their absence is not committed as a deletion.
Agents can read them, and can add new files anywhere, but cannot change existing
files outside the selection.

Each stage prompt lists the selected directories. Agents read files outside the
selection with `git show HEAD:<path>` and must not modify, delete, or recreate
them, because an agent never saw their content. If a stage or conflict resolution
changes such a file anyway, the engine refuses to commit it: nothing reaches the
intent branch for that repository, the stage (or conflict resolution) fails, and
the activity feed names the files. A refused stage leaves its changes in the
workspace, as long as session storage survives. So that the work is not lost
with the workspace, the engine also pushes the refused state, including the
changes inside the selection, as one commit to
`refs/aidlc/refused/<executionId>/<stage>/attempt-<n>/<commit>` in that
repository (`<stage>--<unit>` for a unit lane; `<n>` is the stage's attempt
counter, which starts at 0 and increases with every retry or rewind). The
activity feed names the ref, or says that it could not be pushed. Every refusal
gets its own ref, so a later refusal never replaces an earlier one, including
when the retry started from a fresh clone. List an intent's saved refusals with
`git ls-remote origin 'refs/aidlc/refused/<executionId>/*'`. The refs are not
branches and are not restored automatically: fetch one with
`git fetch origin <ref>` to recover its work, and delete the refs when they are
no longer needed. When the failed stage is retried in a workspace that still
holds the refused changes, the new attempt's prompt lists the refused files and
asks the agent to restore them first; after the workspace is lost, the retry
starts from a fresh checkout and the refused work exists only in the saved
refs. A stage resumed after answering a question gets only your answer, so it
fails again until it is retried. A refused conflict resolution
is aborted, as other failed resolutions are, and the agent's resolution is
discarded. If changing those files is part of the work, create a new intent whose
selection includes their directories. In a multi-repository intent, other
repositories that passed the check are still committed and pushed.

The checkout configures the selection **before** materializing the working tree.
Git history is still downloaded in full: selected files, `.git`, and agent state
must fit together within the managed session storage limit (1 GiB), with room for
new work. Large history, large root files, or merge conflicts that materialize
additional files can still exceed it. This option mitigates oversized working
trees; it does not provide general support for repositories over the limit.

### Start the intent

From **AI-DLC configuration**, choose **Start Intent** to start with the current Git settings,
or **Next** to review them in **Git (optional)**. Previously saved Git choices are kept; any
unsaved repository edits must be saved before starting from either step.

**Start Intent** is enabled once the draft has a title, a description, a configured AI-DLC version, a scope, and an agent CLI, and its pending edits and uploads are saved. Starting the intent:

1. Uses the workflow, runtime settings, and exact managed-environment revision
   snapshotted when the draft was configured.
2. Compiles the execution plan for the chosen scope and stage selection.
3. Checks the repositories out, creates the intent branch, and begins the first stage.

## Intent lifecycle

| State       | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| `DRAFT`     | Created, not yet started — finish and start it on the Compose page   |
| `RUNNING`   | A stage is executing                                                 |
| `WAITING`   | Parked on a human gate — answer it to resume; no compute is consumed |
| `SUCCEEDED` | All in-scope stages passed; a pull/merge request has been opened     |
| `FAILED`    | A stage failed terminally — retry the stage or rewind with guidance  |
| `CANCELLED` | Stopped by a user; pushed work is preserved on the intent branch     |

Terminal states are not dead ends: any executed stage can be [rewound](intent-observability.md#steering-and-rewind) to iterate.

## Continue in a local agent harness

After an intent starts, you can download a point-in-time native AI-DLC workspace for Claude, Codex, Kiro CLI, Kiro IDE, or OpenCode. On **Workspace** or **Execution**, open the **Intent actions** menu (⋯) and choose **Download workspace**. Select the agent tool in the confirmation dialog, then confirm the download.

Running intents export their latest completed workflow checkpoint, so work from the active stage is not included. The handoff is one-way: local decisions, artifacts, and code changes do not synchronize back to the intent. See [Exporting a workspace](exporting-workspaces.md) for the archive contents and setup steps.

## The space intent list

The space page lists all intents in one list ordered by what needs doing, with live status (Running, Waiting for input, Completed, Failed), created/updated timestamps, and filters. **My work** lists the intents that need you across spaces; the **Spaces** dashboard shows each space's work status and active intents.

Space Owners can delete non-running intents from the list; deletion removes the intent's artifacts, process history, and discussions.
