# Execution Model

This page explains what happens when an intent runs: the orchestration, the agent runtime, git handling, human interaction, and the artifact graph. For the component-level system view see [Architecture](architecture.md); for the day-to-day UI see [Observing intents](../using-the-platform/intent-observability.md).

## The intent lifecycle

```
DRAFT → CREATED → RUNNING ↔ WAITING
                    └→ SUCCEEDED | FAILED | CANCELLED
```

An intent is created as a draft, reviewed, and started. On start, the platform compiles the space's pinned workflow into an execution plan for the intent's scope, snapshots the space's runtime settings (CLI, models, park release, parallelism, PR strategy), and hands off to a **durable orchestrator** — a Lambda-based durable execution that drives the intent end to end.

`WAITING` means the run is parked on a human gate; answering resumes it exactly where it stopped. Terminal states can be rewound (see [Steering and rewind](#steering-and-rewind)).

## Durable execution state

The orchestrator's application state is persisted in the **v2 executions
DynamoDB table**. Each run has one `EXEC#<executionId>` partition containing:

- a `META` record for the intent configuration and overall execution state;
- `STAGE#…` and `HUMAN#…` records for stage state and suspended gates;
- ordered events, agent outputs, metrics, sensor verdicts, and graph-read audit
  records;
- the `UNITPLAN` and `UNIT#…` scheduling state for parallel construction;
- unit pull-request, feedback, steering, edit, and tracker-sync state.

This table is the source of truth for orchestration, recovery, and scheduling.
It lets the UI restore a run after reload, lets the durable orchestrator suspend
without holding compute, and lets maintenance find active executions or parked
external work without scanning every run. In particular, construction lanes are
scheduled from DynamoDB; their `UnitOfWork` vertices in Neptune are a
traceability projection.

The execution table does not store the development knowledge agents produce.
Artifacts and their relationships go to Neptune, linked back to the process
state through identifiers such as `intentId`, `executionId`,
`stageInstanceId`, and `unitSlug`. See the
[DynamoDB execution model](data-model.md#dynamodb-execution-model) for the
record keys and indexes.

## The agent runtime: Bedrock AgentCore

Agents run on **Amazon Bedrock AgentCore** — a serverless runtime that gives each session a dedicated microVM and filesystem. There is no agent server fleet to operate: sessions are created on demand, park at zero compute while waiting for humans, and expire when idle.

- Each intent gets one runtime session; parallel construction lanes get their own sessions.
- Each stage spawns a **headless agent CLI** (Kiro, Claude Code, OpenCode, or Codex — selected for each intent) inside the session.
- The CLI's only interface to the platform is a stdio **MCP server**. Business reads and writes go to the graph as typed, provenance-stamped artifacts; questions, outputs, and metrics go to the process store and stream live to the browser.
- Stages run as background jobs with durable callbacks, so a stage can run for hours while the orchestrator is suspended at zero compute.
- Workspace initialization (clone, intent-branch publish, graph anchor) runs the same way: the orchestrator dispatches `init-ws-start` and waits on a durable callback, so a large clone is not bounded by the orchestrator Lambda's 900-second timeout. The job heartbeats while it runs. The run fails with `init_ws_failed` when the job reports a failure, stops heartbeating for 15 minutes, or has not finished within 2 hours; in the last two cases the orchestrator stops the intent's AgentCore session first, so a clone still running cannot hold the workspace when the intent is started again. The intent stays `CREATED` while it runs. Environment revisions built before `init-ws-start` existed, and runs already in flight at deployment, keep the synchronous `init-ws` call.
- Session storage persists across park/resume, so a stage that asked a question continues its conversation with full context when you answer — even days later.

The CLI authenticates to its model with a bearer token (Bedrock API key) or a Kiro API key configured in [Platform Admin → Agents](../using-the-platform/platform-settings.md#agents). The runtime's IAM role deliberately has no model-invocation permissions — token auth is the only path.

!!! note "No ECS agent fleet"

    Earlier releases ran agents on an ECS Fargate worker pool with a DynamoDB mailbox and EventBridge fan-out. That runtime has been fully retired. The only remaining ECS service is the Yjs real-time collaboration server; everything agent-related is AgentCore plus Lambda.

## Engine-owned git

Git is deterministic and owned by the engine — **the agent never runs git and never holds credentials**:

- On start, the engine clones the space's repositories, creates the intent branch `aidlc/<title-slug>` (a readable slug derived from the intent title) off each repository's base branch, and mounts the checkout as the agent's working directory.
- The engine commits and pushes after **every** stage exit — success, park, or failure — so no work is ever lost to a session expiry.
- Engine commits are [Conventional Commits](https://www.conventionalcommits.org/), so repositories that lint commit messages accept them and release tooling can version and changelog from them. The stage's agent gets a `describe_changes` tool and is asked to declare the type, an optional scope, a one-line imperative summary and any breaking change of what it changed, because only it can judge whether the work is a feature, a fix or documentation. The first commit holding that work uses the description (`fix(billing): round totals [ABC-12]`, with `!` and a `BREAKING CHANGE:` footer for a breaking change, wrapped to 100 columns with URLs kept whole): the stage commit, or the lead draft of an ensemble stage. Each repository takes it once: a repository whose tree was clean or whose commit failed gets it on the stage's next commit, while one that already committed it gets a checkpoint. Every other engine commit is a checkpoint that release tooling ignores by default: `docs(aidlc): checkpoint <stage> stage` before construction, where stages only write AI-DLC artifacts, and `chore(aidlc): checkpoint <stage> stage` (or `… lead draft`, `… repair`) otherwise, plus `chore(aidlc): merge <unit> lane` and the other lane commits. When the intent was started from a Jira Cloud issue, its key is appended to the header (`[ABC-12]`); otherwise the header has no key. Issue keys the agent writes in its summary are removed, so the key appears once. The intent title goes in the body, and the stage, unit and execution in `AIDLC-Stage`, `AIDLC-Unit` and `AIDLC-Execution` trailers.
- The intent pull/merge request title is a Conventional Commits header too, so a repository that squash-merges, where the title becomes the commit release tooling reads, keeps the type and any breaking change. Each repository's title comes from the descriptions its own intent branch commits used: the most significant type among them (`feat`, then `fix`, `perf`, `refactor`, `revert`, `docs`, `test`, `build`, `ci`, `style`, `chore`), `!` when any of them is breaking, the scope when every description of that type shares one, and that type's summary when there is only one, otherwise the intent title (`feat(billing)!: add invoice export`). A repository whose commits used no description (only checkpoints) keeps the intent title.
- Set `pr_title_tracker_key = true` to add the same Jira key to the intent pull/merge request title, for teams whose merge request checks or Jira integration expect it: at the end of a Conventional Commits title, as in commit headers (`fix(billing): round invoice totals [ABC-12]`), and at the start of an intent title (`[ABC-12] Fix invoice rounding`). Unit draft pull requests and intents without a Jira issue keep their titles.
- Credentials are injected only inside the engine's push/fetch windows and scrubbed from the checkout otherwise. In GitHub App mode, pushes use installation tokens instead of user tokens.
- The engine does not trust Git configuration that a process of the intent can write. A push, a fetch or a query of the remote in a checkout does not run in the checkout's own Git directory. The engine makes a Git directory for that command, with a configuration it wrote and `origin` set to the repository's URL, and points it at the checkout's objects and refs. What the checkout's `.git/config`, a file it includes or the user-level configuration (`~/.gitconfig`) says therefore does not apply while a credential is in use: no other URL for `origin`, no proxy or certificate setting, no extra header and no program to start. The one value the engine takes from the checkout is the format of its object names. The credential is also released only to the host of the repository's URL. The first clone has no checkout yet; it runs with the same credential rule and without the user-level configuration. A runtime image that needs a proxy or a certificate bundle for Git sets it through environment variables or the system configuration (`/etc/gitconfig`). The engine keeps the files of such a command in a directory of its own, which [agent sandboxing](../using-the-platform/agent-sandboxing.md) hides from agent commands. Keeping a running agent command away from the engine process itself is what sandboxing is for, and it is off by default.
- The credential broker serves created or running executions. A parked stage exit is the one exception: a question or checkpoint on a non-lane stage flips the run to `WAITING` before the CLI exits, so for the park-exit committer lookup and push the broker serves identity and write access to the attempt that owns the very gate the run is parked on, while that gate is pending or already answered (an answer can land after the park polling grace but before the CLI exits, while the run is still `WAITING` on it). With `enable_engine_data` the attempt is named by its verified, unretired stage grant. Without it, the runtime declares its stage attempt; that runtime role already reads and writes execution state directly, so the declaration is not a proof of identity, but it keeps a rewound or superseded attempt from pushing into the parked run. Nothing else is served while the run is not running: no other attempt, no execution-wide grant, no read, and no gate that is superseded or raised by the engine.
- Parallel lanes work on section-specific per-unit branches (`aidlc/<intent-slug>--s<k>-unit-<slug>`).
- By default a lane keeps the intent head it was cut from until merge-back or reconciliation. Set the lane sync policy to **Before each stage** (Admin → Source Control for the platform default, or per space in Space Settings → General) so a lane sees work that reached the intent branch after it started: units merged since, or a change merged into the intent branch directly. Before each fresh stage of a lane (not a resumed conversation), the engine merges the intent branch into the unit branch with `--no-ff` and pushes it, the same merge reconciliation uses. The timeline records `v2.lane.synced`. A conflict is aborted and recorded as `v2.lane.sync_conflict`; the stage runs on the lane's current branch and the conflict is resolved at merge-back as before. A checkout with uncommitted or unpushed work isn't synced (`v2.lane.sync_failed`). The effective policy is snapshotted when the intent is created.
- With **Intent PR**, the engine merges completed lanes into the intent branch with serialized `--no-ff` merges in dependency-safe order.
- With **PR per unit**, every changed repository gets a draft pull/merge request from the unit branch to the intent branch. Reviews can proceed in parallel, but only the next dependency-ready unit becomes mergeable. Before readiness, the engine reconciles it with the latest intent head. Unchanged repositories are neutral.
- After all units integrate and shared stages pass, both strategies open the final intent-to-base pull/merge request.

For PR-per-unit delivery, DynamoDB is scheduling truth. A unit is complete only after every changed repository confirms the exact ready head is on the intent branch. For a squash merge, or a GitHub rebase merge, which never puts the ready head itself there, the provider's merge result commit must be on the intent branch instead, and the merged PR must still point at the ready head. A revision of an integrated unit restarts its unit branch from the intent branch when the intent branch doesn't contain it, so the revision's PR carries only the revision. A partial multi-repository merge preserves merged work, blocks dependents, and enters halt-and-ask.

The lane board calls this outcome **Integrated**. Its stored identifier remains
`MERGED`; it does not mean that the final intent-to-base PR has merged. Counts
use the active unit plan; retained rows from earlier plans remain history.

A walking skeleton must be a dependency-free unit in the current DAG. A missing
choice receives a dependency-free default before approval. Re-promotion retains
valid captured choices. If the regenerated DAG renames that unit or gives it
dependencies, promotion records the change and offers a new dependency-free
default at the normal fan-out approval. Original answers remain in history.
Execution still rejects invalid choices in an already approved plan. A workflow with `skeleton: off`
still runs all units, without the solo-first ceremony.

Shared stages and successful completion require every active-plan lane to be
integrated or explicitly omitted by a recorded human skip. Blocked-only work
still enters halt-and-ask. Retry preserves integration; skip also omits the
unintegrated dependent closure; abort fails the run. Partial delivery is presented
separately from complete delivery.

When a stage fails in a lane, the lane asks straight away, on a gate for that
unit, whether to retry the failed stage, rather than waiting for every other
lane to finish before the section's halt-and-ask gate. A retry runs
the stage again on the same unit branch, keeping the stages already completed;
units that depend on it wait rather than being blocked. While the gate is open
the lane gives up its concurrency slot and its runtime session, and the gate
parks only that unit: the intent stays running, so the other lanes carry on. `retry`
runs the stage again, telling the agent why the last attempt failed (with git's
output when a push was rejected) so it can fix the cause; `request-changes` does
the same and passes on the human's feedback as guidance. When the failure was a
rejected push, both first undo the unit branch's unpushed commits with
`git reset --mixed` onto the remote branch: their changes stay in the working
tree, the agent removes what the remote rejected (for example a secret flagged by
push protection), and the stage's commit replaces them, so the rejected content
never reaches the branch's history. Answering
`leave-failed` ends the lane as before, so halt-and-ask still offers retry, skip
and abort. A run started before this gate existed keeps ending the lane at the
first failure; a repair starts a new run, which asks.

Provider comments never launch agents by themselves. A space member selects comments in the intent's review drawer; the API refetches those comments with fresh credentials, rejects bot/system comments, and queues a bounded, audited feedback batch. The lane revisits its last successful stage, runs its normal sensors, commits and pushes the revision, and posts a summary without resolving provider threads.

## Pull request review on request

A space member with write access can request a review of a final or unit pull
request recorded by an intent. The intent's captured `prReview.mode` must be
`on-request` or `automatic`. Viewers cannot start reviews. Review works while a
unit waits for its pull request and after the intent succeeds.

The API is `POST /projects/{projectId}/intents/{intentId}/reviews`. Select a saved
delivery target, not an arbitrary provider or PR number:

```json
{ "target": { "kind": "final", "repository": "owner/repo" } }
```

For a unit, use `kind: "unit"` and also supply `sectionIndex` and `unitSlug`.
`GET` on the same route accepts these target fields as query parameters and
returns the saved reviews. A new or running review returns HTTP 202; an existing
completed review returns HTTP 200. A failed review can be requested again.
Repeated requests for the same PR head share one record and one attempt. A new
request also recovers a stopped durable worker: it stops that review session,
records the failure, and starts a new attempt. A durable worker that still
reports `RUNNING` has up to 15 minutes after the review deadline to finish its
cleanup retries and save the result before recovery can replace it. A missing
worker has a one-minute grace period. This does not extend the CLI deadline.

Review runs in a separate durable invocation and AgentCore session. It does not
resume or change the original intent, stages, gates or delivery. The worker
fetches the exact PR head and captured target revision into a fresh detached
checkout and computes their merge base. It uses the intent's captured CLI,
default model, runtime target, credentials, sandbox settings and review prompt.
Repository guidance and the intent's Custom Agent Rules remain available. As
with stages, individual missing or unsafe rule files are skipped; their names
are recorded in the review's `runtime.skippedCustomRules`. Engine-data access
errors still fail the review.
Requirements and units are available through the existing read tools. PR title,
description and comments are supplied as untrusted data. The prompt and project
guidance choose which checks to run; the platform adds no required checks.

Checkout and review share a fixed **30-minute deadline**. The worker submits a
structured result through `submit_pr_review`, available through local MCP and
the built-in Gateway. A valid submission accepted before the deadline is kept
even if the CLI later fails or times out. Without a valid submission, runtime
failures and timeouts produce a failed review with a reason. The engine never commits or pushes this
checkout, and removes it after the session. Git credentials permit only reads of
the review's repository. Completion stops the separate session and retires its
grant. If the PR head moved during review, the old-head result is retained as
`SUPERSEDED`.

Deploy the API, orchestrator, credential broker, engine-data, MCP interceptor,
MCP tools, Gateway target schema and AgentCore image together with the new API
routes. Existing intent runtime pins are preserved: a pinned runtime without
`pr-review-start` fails the review rather than switching the intent to another
runtime. No stored-data migration is required. Review controls, automatic
triggers and provider comment publication belong to the following PR review
issues (#1319–#1321); this API does not publish comments.

## Human gates, park and resume

When an agent needs a decision, it calls the `ask_question` MCP tool; when the engine needs one (walking-skeleton review, batch review, halt-and-ask on a failed lane), it opens an engine gate. Fan-out is approved on the unit-plan stage's own validation gate — one gate covers the artifact and the fan-out decisions. Either way:

1. The stage parks, the run flips to `WAITING`, and after a configurable grace period (`parkReleaseSeconds`, default 300s) the session is stopped — zero compute while waiting.
2. The question renders in the UI in real time, with structured options where applicable.
3. Your answer completes a durable callback; the orchestrator resumes the same session and the agent continues its conversation where it left off.

Multiple questions per stage are supported, and a recovered session that lost its conversation (for example after a redeploy) is re-run fresh with the already-answered Q&A injected — you are never asked twice.

## Steering and rewind

You are never locked out of a running intent:

- **Answer + course-correct** — attach steering guidance to any gate answer.
- **Revise a past answer** — correct an earlier decision; the revision is delivered at the next safe injection point.
- **Rewind** — restart from any executed stage, optionally with guidance ("restart functional design, but use DynamoDB instead"). Downstream stages are reset, their artifacts are superseded (kept for lineage, dimmed in the UI), and the run relaunches from the target stage.
- **Retry** — a rewind without guidance; one click on a failed stage.
- **Cancel** — stop a waiting run; pushed work is preserved on the intent branch.

Steering is immutable and fully audited: corrections are appended, never edited, and every one appears in the timeline and the graph.

## The artifact graph

Methodology documents (requirements, stories, designs, decisions) are written to the graph as **artifacts** — canonical markdown documents. On top of them the platform derives a **granular graph**:

- Headings become sections; structured blocks become **typed items** — stories, personas, requirements, components, decisions, contracts, units of work.
- Deterministic parsers derive **traceability edges**: which story covers which requirement, which unit implements which story, what depends on what, what cites what. Agents never author graph topology by hand.
- Agents read the graph through a compact-first ladder (graph overview → table of contents → individual sections/items) instead of re-reading whole documents, keeping context bounded.
- An optional **graph enrichment** mode (a platform admin setting) adds LLM-generated summaries to derived artifacts.

The graph is a re-derivable index — documents stay the source of truth. See the
[Neptune knowledge-graph model](data-model.md#neptune-knowledge-graph) for the
vertex and edge catalogue. You explore the graph on the intent's
[Graph page](../using-the-platform/intent-observability.md#the-graph-page), and
audit how agents used it on the Audit page.

## Observability

Every process write is persisted to DynamoDB (the source of truth) and broadcast live over WebSocket to the intent's channel. The UI shows:

- A live stage pipeline grouped by phase, with per-stage status, durations (active vs. waiting), attempts, and sensor verdicts.
- Streaming agent output per stage, a timeline of events, and artifact discussions.
- Token usage, context-window pressure, and estimated cost per stage, per intent, and per space — with model attribution stamped server-side.

See [Observing intents](../using-the-platform/intent-observability.md) for the full tour.
