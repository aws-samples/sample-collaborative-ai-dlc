# Your first intent

This guide walks you through creating a space and running your first intent end to end — from a one-line prompt to a pull request.

Before starting, make sure you have completed the [Setup](setup.md) steps, have an effective personal, space, or platform agent credential, and can access your deployed application.

## Sign in

Open your deployed application URL (the CloudFront domain from your deployment). Sign in with your Cognito credentials.

## Create a space

From the dashboard, choose **New Space**:

1. Enter a name.
2. Choose the code host — **GitHub**, **GitLab**, **Bitbucket**, or **AWS CodeCommit** — and connect it if prompted (in GitHub App mode there is nothing to connect).
3. Pick the repository that should back the space.
4. Optionally check **Enable GitHub/GitLab issue integration** to bind the repository's issue tracker in the same step.

Spaces group related intents together. Each space has its own repositories, members, tracker bindings, and runtime settings — see [Spaces and settings](../using-the-platform/projects.md).

## Create an intent

Creating an intent takes two steps.

Inside your space, choose **New Intent** and fill in:

- **Title** — for example, "Add user authentication". This also names the git branch (for example `feat/aidlc-add-user-authentication`; the platform chooses the `feat`, `fix`, `chore` or `hotfix` prefix when the intent starts).
- **Prompt** — what you want built, in free-form text. If the space has a tracker bound, you can instead pick an issue from the **Import from tracker** panel; its title, body, and comments are imported for you.
- **AI-DLC version** (shown when the platform offers selectable releases) — keep the default unless you need a specific release.
- **Base branch** (optional) — defaults to each repository's default branch; expand the section to pick a different base per repository.

Choose **Continue to Compose**. This creates the intent as a **draft** and opens the **Compose** page, where teammates can join and edit the draft with you live. There:

- **Agent CLI** — explicitly choose one of the installed CLIs supported by your effective personal, space, or platform credentials. The space recommendation is labeled but is not selected for you.
- **Scope** — decides which workflow stages execute. Pick `feature` for a typical change, `bugfix` for a small fix, or `mvp` for a new application without the operations stages. See [Creating intents](../using-the-platform/creating-intents.md#scope) for every scope.
- **Stages** — optionally deselect stages of the chosen scope.

A good prompt typically includes:

- **What** the feature or system does
- **Who** it is for (users, roles)
- **Constraints** or technical decisions
- **Scope** — what is in and what is out

For example:

> Build a user authentication system with email/password login and OAuth with Google. Users should be able to reset their password via email. The system should use JWT tokens and support role-based access control with admin and member roles.

## Start the intent

When the prompt, CLI, and scope look right, choose **Start Intent** on the Compose page. The selected CLI and opaque credential binding are pinned for the run; later collaborators do not change its credential source.

The orchestrator compiles the workflow, checks out your repository, creates the intent branch, and begins walking the stages. The pipeline bar at the top shows the phases; the activity panel on the right streams the agent's output live.

## Answer questions and gates

Agents ask clarifying questions when things are ambiguous, and most stages end with a human validation gate. While the run waits, it consumes no compute — take your time.

- Answer questions directly on the workbench; structured options render as buttons.
- Add an optional **course correction** to any answer if you want to redirect the agent.
- An answer you have started, and its course correction, is saved as you type. Leave and come back later, and it is still there for you and anyone answering with you.
- Stage reviews show the LLM reviewer's findings; approve or request changes.

## Watch the work

- The **workbench** shows work products as they are produced — requirements, stories, designs, decisions — with per-artifact discussion threads.
- **Observability** (button in the pipeline bar) shows the execution as a diagram, graph, or list, with per-stage durations, sensor verdicts, token usage, and cost.
- **Graph** shows the traceability graph — from requirements down to units of work.

During construction, independent units of work run in parallel lanes. The fan-out is approved right on the unit-plan stage's review gate; the first lane (the walking skeleton) then pauses for your approval, and after that you choose whether the rest runs autonomously or gated per batch. At any of these gates you can request changes with feedback instead of approving — the engine revises the work and asks again.

## Review the result

When the execution succeeds, the platform opens a **pull request** (GitHub) or **merge request** (GitLab) from the intent branch onto the base branch. Review the code alongside the intent's artifacts and metrics.

Not happy with a stage's output? Open its detail view and **restart from this stage** with guidance — downstream work is redone, history is preserved.

## What's next

- [Creating intents](../using-the-platform/creating-intents.md) — the full reference for intent creation
- [Exporting a workspace](../using-the-platform/exporting-workspaces.md) — continue an intent in a local agent harness
- [Observing intents](../using-the-platform/intent-observability.md) — everything on the workbench, observability, graph, and audit pages
- [Git and tracker integration](../using-the-platform/git-integration.md) — connect trackers and understand branch/PR behavior
- [Managing workflows](../using-the-platform/workflows.md) — tailor the methodology (platform administrators)
