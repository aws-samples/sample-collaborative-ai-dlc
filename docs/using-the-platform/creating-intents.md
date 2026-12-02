# Creating Intents

An **intent** is the unit of agent work: a title and a prompt, scoped to a space, executed by the space's workflow. This page covers creating, starting, and managing intents. For what happens after you start one, see [Observing intents](intent-observability.md).

Creating an intent takes two steps. **New Intent** captures the title and prompt and creates a draft. On the **Compose** page, which teammates can edit with you live, you then pick the agent CLI, scope, and stages, and start the intent.

## Step 1: New Intent

Inside a space, choose **New Intent**. This page has these fields:

### Title

A short human name, for example "Add user authentication". The title also names the intent's git branch: the platform derives a readable slug, so this intent works on `aidlc/add-user-authentication` (name collisions get a short suffix).

### Prompt

What you want built, in free-form text. This is the brief every stage receives, so make it count:

- **What** the feature or system does
- **Who** it is for (users, roles)
- **Constraints** or technical decisions
- **Scope** — what is in and what is out

You can keep refining the prompt with your teammates on the Compose page.

### Import from tracker

If the space has one or more trackers bound (GitHub Issues, GitLab Issues, Jira Cloud, Azure Boards), a tracker panel appears next to the form. Browse open issues and pick one to seed the intent:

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

#### Finding a Jira issue

For a Jira Cloud binding the panel follows the bound project's own issue types and hierarchy:

- **Search** matches whole words in any text field, the start of a word in the summary (`auth` finds "authentication"), and an issue key such as `PROJ-7`, which is listed first. Results are newest-updated first.
- **Issue type** lists the project's types grouped by level: **Parent level** (for example Initiative and Epic), **Standard** (Story, Task, Bug) and **Sub-task level**. **All types** lists every issue, as before.
- **State** offers **All** next to **Open** and **Closed**.
- Each issue shows its parent, for example `Epic PROJ-5 Login` under a story.
- **Children** on an issue above the sub-task level lists the issues whose parent it is, with a breadcrumb back up. Opening it clears the type filter and search, which found the parent and would otherwise hide its children. In a Jira Product Discovery project, which joins items by issue links rather than the parent field, the button is **Linked items** and lists the linked issues, including delivery work in other projects you can see. There is no type filter there, as linked items have their own projects' types.

GitHub and GitLab bindings are unchanged.

### AI-DLC version

Shown when the platform offers selectable AI-DLC releases. Pick a release, or keep the default. The intent stays on the chosen version and is never migrated automatically. When the chosen release supports it, an **Autonomous construction** checkbox lets the remaining construction stages run without stopping for approval; the first construction stage, plan approvals, and failures still stop and ask.

### Base branch

Optional — collapsed by default, and defaulting to each repository's own default branch. Expand the section to pick a different base branch **per repository**: the platform fetches the live branch list from the code host (GitHub and GitLab) and marks each repository's actual default. The intent branch is created off the chosen base, and the pull request opens back onto it.

Only repositories where you explicitly picked a branch are overridden; all others use their default.

### Repository directories

Optional — leave blank for a full checkout. For a large repository, expand
**Repository directories** and enter one repository-relative directory per line
for each repository, for example `services/api` and `packages/shared`. Include
shared code and tooling needed to build and test the selected component.

The selection is fixed when you create the intent and reused by retries, parallel
unit workspaces, and restoration after session storage expires. Create a new
intent to change it. API clients can supply the same option on intent creation:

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

Choose **Continue to Compose**. The platform creates the intent in **DRAFT** state and opens its Compose page.

Select the desired published environment in **Space Settings -> Environment**
before creating the intent. Reassigning the space or publishing a newer
revision afterward does not change an existing intent's image, runtime, or
endpoint. See [Managed tools and environments](managed-environments.md#select-an-environment-for-a-space).

## Step 2: Compose

The Compose page is where a draft is finished and started. It is **collaborative**: anyone who opens the same draft edits it with you live, and the header shows how many others are editing. Opening a draft intent from the space page always brings you here.

The title and prompt from step 1 stay editable. The page also has:

### Attachments

Choose **Attach files** to provide reference material
for the agents. Supported formats are PDF, DOCX, XLSX, TXT, Markdown, CSV,
HTML, PNG, JPEG, WebP, and SVG. You can attach up to **50 files**, each at most
**5 MB**, with **25 MB** combined (limits use 1 MB = 1,048,576 bytes).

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
base and publish the new revision before you create the intent. Existing
intents keep their pinned environment.

#### Attach files while answering a question or reviewing a gate

Use the paperclip at the top-right of a question's answer text field to attach
**Documents** or **Images** to that question. Attached files appear beneath the
question and remain associated with it if you change your selected option.
A file can also serve as the answer to that question without additional text.

Use **Attach files** in the batch's **Attachments (optional)** section for documents
that inform the whole batch. Shared files do not replace individual answers in a multi-question batch.
The review panel's **Decision** section also accepts files with your decision.
The same formats, **5 MB per file**, **50 files**, and **25 MB combined**
limits apply across the intent's original inputs and later answers.

The attachment picker appears only when the current execution has confirmed
support for gate files. Executions started with older orchestrator or runtime
versions may need to be restarted on the current version first. Text answers
and downloads of previously accepted files remain available.

Wait for processing to finish before submitting. Everyone who can view the gate
sees its files and who uploaded them. Anyone allowed to decide on the gate can
remove an unsent file, including another person's upload. Submitting sends all
files currently listed with the answer. A co-editor's upload that is still
processing when you submit is dropped because the gate has closed; wait for it
to appear in the list if it should accompany the answer. Unsubmitted files
expire after 24 hours; cleanup runs when attachments are next accessed. Uploading
alone does not give a file to the agent. The accepted answer adds the selected
immutable file versions to the intent's inputs, together with its history entry.
The resumed stage and subsequent stage invocations can read them, including
collaborators and reviewers working on those stages. A stage already running in
another parallel lane receives them on its next start or resume.

Original creation inputs remain pinned. Files supplied in accepted answers remain
available after a rewind. Question history and completed review panels offer
downloads; access requires current space membership and download links expire
after five minutes. SVG previews display the image without running embedded scripts;
opening the file URL directly downloads it. HTML files download directly.

For stage reviews, feedback accompanies **Approve**, **Override and approve**,
and **Grant autonomy**, as well as **Request changes**. Approval feedback guides
later stages, including every unit lane for an approval outside a lane; feedback
from a lane applies to that lane. A stage already running receives it on its next
start. Rewinding past the reviewed stage removes that guidance until a new
approval is recorded; a newer review replaces the earlier feedback, even when
left blank. Very long guidance is truncated with a notice.
Construction engine gates continue to accept feedback only with request changes.

### Agent CLI

Explicitly choose one of the CLIs available to you through your effective personal, space, or platform credentials. The space recommendation is labeled **recommended** but is not selected for you. Unavailable CLIs show why: disabled by an admin, not installed, no credential, or not supported by the [Bedrock gateway](bedrock-gateway.md).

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

### Start the intent

**Start Intent** is enabled once the draft has a prompt, a scope, and an agent CLI. Starting the intent:

1. Uses the workflow, runtime settings, and exact managed-environment revision
   snapshotted when the intent was created.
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
