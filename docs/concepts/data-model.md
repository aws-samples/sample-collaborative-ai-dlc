# Data model

The platform has three core persistence models:

- The **Neptune knowledge graph** holds durable development knowledge and
  traceability: requirements, decisions, artifacts, derived items, provenance,
  and their relationships.
- The **DynamoDB execution model** holds the operational state of an intent run:
  stages, gates, events, outputs, metrics, construction lanes, and integration
  waits.
- The **DynamoDB blocks and workflows model** holds the versioned methodology
  library and executable workflow compositions.

These models have different responsibilities. DynamoDB is the source of truth
for orchestration and scheduling; Neptune is the source of truth for the
knowledge and traceability agents consume. The methodology library supplies the
pinned workflow and blocks used to construct each execution plan.

Earlier releases used a sprint-scoped graph and separate agent execution
tables. That v1 model is read-only and is not the normative model described
here.

## Neptune knowledge graph

The graph keeps a requirement, the decision behind it, the work that implements
it, and the resulting pull request connected. The canonical artifact is its
authored Markdown document. Sections, typed items, citations, and their
traceability edges are derived projections that can be rebuilt
deterministically.

### Conceptual model

```mermaid
graph TD
  PROJECT["Project<br/>space"]
  INTENT["Intent"]
  ARTIFACT["Artifact<br/>canonical Markdown"]
  SECTION["Section<br/>derived heading"]
  ITEM["Typed item<br/>Requirement, Story, Persona,<br/>Component, Decision, Contract,<br/>StoryMapEntry"]
  UNIT["UnitOfWork"]
  QUESTION["Question"]
  STEERING["Steering"]
  DISCUSSION["Discussion"]
  MESSAGE["DiscussionMessage"]
  PR["PullRequest / UnitPullRequest"]
  KNOWLEDGE["TeamKnowledge / LearningRule"]
  CODEFILE["CodeFile<br/>changed source file revision"]

  PROJECT -->|HAS_KNOWLEDGE / HAS_LEARNING| KNOWLEDGE
  KNOWLEDGE -.->|INFORMS| INTENT

  INTENT -->|CONTAINS| ARTIFACT
  INTENT -->|CONTAINS| QUESTION
  INTENT -->|CONTAINS| STEERING
  INTENT -->|CONTAINS| UNIT
  INTENT -->|CONTAINS| CODEFILE
  INTENT -->|HAS_DISCUSSION| DISCUSSION
  INTENT -->|HAS_PR / HAS_UNIT_PR| PR

  UNIT -->|IMPLEMENTED_BY| CODEFILE
  ITEM -.->|IMPLEMENTED_BY| CODEFILE

  ARTIFACT -->|HAS_SECTION| SECTION
  ARTIFACT -->|HAS_ITEM| ITEM
  ARTIFACT -->|PRODUCES / CONSUMES /<br/>DERIVED_FROM / RELATES_TO /<br/>DEPENDS_ON / CITES| ARTIFACT

  ITEM -->|COVERS / FOR_PERSONA /<br/>IMPLEMENTS / DEPENDS_ON| ITEM
  ITEM -->|IMPLEMENTS| UNIT
  SECTION -->|DERIVED_FROM| ARTIFACT
  ITEM -->|DERIVED_FROM| ARTIFACT
  UNIT -->|DERIVED_FROM| ARTIFACT
  UNIT -->|DEPENDS_ON| UNIT
  UNIT -->|EXPOSES / CONSUMES_CONTRACT| ITEM

  QUESTION -.->|INFLUENCES| ARTIFACT
  STEERING -.->|REVISES| QUESTION
  STEERING -.->|INFLUENCES| ARTIFACT
  DISCUSSION -.->|DISCUSSES| ARTIFACT
  DISCUSSION -.->|DISCUSSES| QUESTION
  DISCUSSION -->|HAS_MESSAGE| MESSAGE
```

The diagram is intentionally conceptual. Some relationships can target more
than one entity type, and the Graph page omits section vertices to keep the
visual topology readable.

### Graph layers

#### Artifact layer

The artifact layer contains the intent, its canonical documents, human input,
provenance, discussions, knowledge, and delivery records. It is the compact
default shown on the Graph page.

Agents may create relationships between artifacts only from the explicit
business-edge allowlist. They cannot invent arbitrary edge labels.

#### Derived item layer

After an artifact is written, deterministic parsers inspect its Markdown:

1. Markdown H2–H6 headings become `Section` vertices; H1 is excluded.
2. Registered fenced-YAML blocks become typed item vertices.
3. `[[artifact-type]]` references create `CITES` edges to matching artifacts.
4. Relationship fields such as `covers`, `persona`, and `depends_on` become
   typed edges.
5. The execution unit plan is mirrored as `UnitOfWork` vertices and edges.

Agents write documents and structured blocks, not graph topology. The derived
layer is an index over those documents and can be regenerated.

#### Implementation layer

Construction stages also change source files. At stage exit each changed file
becomes a `CodeFile` vertex carrying trusted provenance (intent, unit, stage
instance, repository, commit), linked `Intent --CONTAINS--> CodeFile` and
`UnitOfWork --IMPLEMENTED_BY--> CodeFile`. This projection comes from Git, so it
works for legacy workflows that produce no traceability manifest.

When a stage produces a valid `traceability.json`, its coverage entries add
precise `IMPLEMENTED_BY` edges from derived items (`Requirement`, `Story`, …) to
the exact file revision they implement. A missing, malformed, or oversized
manifest is an expected degraded mode: the Git topology is still ingested and
the stage never fails.

`CodeFile` identity is `hash(intent_id, repository, commit_ref, file_path)`, so
re-ingesting the same stage and commit is idempotent. A re-run or rewind
supersedes prior revisions of the same file from the same unit — history stays
queryable in Neptune, but the graph renders one current node per unit and file.
When multiple units change the same path, each unit keeps its own current
revision.

### Vertex types

#### Scope and authored knowledge

| Vertex              | Scope         | Purpose                                                                                                                       |
| ------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Project`           | Platform      | A space: lifecycle and the shared knowledge boundary. The vertex label and the `projectId` key keep the space's earlier name. |
| `Intent`            | Project       | Anchor for one unit of requested agent work.                                                                                  |
| `Artifact`          | Intent        | Canonical Markdown output produced by a stage.                                                                                |
| `ArtifactVersion`   | Artifact      | Immutable history for a logical artifact head.                                                                                |
| `Question`          | Intent        | Agent or checkpoint question (summary confirmation, plan approval), structured answer, and answering provenance.              |
| `Steering`          | Intent        | Human course correction, revision, or redirect.                                                                               |
| `Discussion`        | Intent/entity | Thread attached to an entity in the intent graph.                                                                             |
| `DiscussionMessage` | Discussion    | Durable message in a discussion thread.                                                                                       |
| `PullRequest`       | Intent        | Final intent-level pull request.                                                                                              |
| `UnitPullRequest`   | Intent/unit   | Pull request produced by an individual construction lane.                                                                     |
| `TeamKnowledge`     | Project       | Reusable knowledge injected into relevant agent runs.                                                                         |
| `LearningRule`      | Project       | Reusable team or space learning guardrail.                                                                                    |

A checkpoint gate (summary confirmation, plan approval) is a `Question` too:
the gate is mirrored when it is raised, and Discuss rebuilds a missing vertex
from the gate row, so a graph write that never landed does not hide a decision.

For a question discussion, `Discussion --DISCUSSES--> Question` identifies the
gate and `Discussion.question_index` selects the zero-based entry in its original
`questions` array. This is the same order used for submitting answers. The
discussion API accepts the gate ID as `entityId` and the position as `questionIndex`.
It derives `entityTitle` from the stored question text. On a single-question
gate without an indexed thread, the API exposes the oldest unindexed discussion
as `questionIndex: 0`. Other unindexed discussions refer to the whole set.
Existing thread IDs and read cursors stay valid without a data migration.
When deploying the API and frontend separately, deploy the discussions API
first. Older clients can reopen a set discussion. Starting an individual
discussion requires the updated frontend.

#### Derived structure

| Vertex          | Derived from         | Important fields                                                                             |
| --------------- | -------------------- | -------------------------------------------------------------------------------------------- |
| `Section`       | Markdown heading     | `slug`, heading level, order, line range, content hash                                       |
| `Requirement`   | `requirements` block | category, priority, description, acceptance criteria                                         |
| `Story`         | `stories` block      | persona, priority, covered requirements, dependencies, acceptance criteria                   |
| `Persona`       | `personas` block     | role, goals, pain points                                                                     |
| `Component`     | `components` block   | description, responsibilities, dependencies                                                  |
| `Decision`      | `decisions` block    | status, context, decision, consequences                                                      |
| `StoryMapEntry` | `mappings` block     | unit and delivered stories                                                                   |
| `Contract`      | `contracts` block    | provider, consumers, kind, description                                                       |
| `UnitOfWork`    | Compiled unit plan   | stable unit slug and execution provenance                                                    |
| `CodeFile`      | Changed source file  | `file_path`, `repository`, `commit_ref`, `file_kind`, `traceability_source`, `superseded_at` |

The typed-item list and field definitions come from the extraction registry in
`lambda/shared/artifact-extractors.js`. That registry is the implementation
source of truth: adding a registered type automatically extends extraction,
validation, agent authoring instructions, and graph reads.

### Edge types

#### Scope and ownership

| Edge             | Meaning                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `CONTAINS`       | A scope owns an entity, most commonly an intent owning artifacts, questions, steering, and units. |
| `HAS_SECTION`    | An artifact contains a derived Markdown section.                                                  |
| `HAS_ITEM`       | An artifact contains a derived typed item.                                                        |
| `HAS_DISCUSSION` | An intent or entity has an attached discussion.                                                   |
| `HAS_MESSAGE`    | A discussion contains a durable message.                                                          |
| `HAS_PR`         | An intent produced a final pull request.                                                          |
| `HAS_UNIT_PR`    | An intent produced a unit-level pull request.                                                     |
| `HAS_KNOWLEDGE`  | A space owns reusable team knowledge.                                                             |
| `HAS_LEARNING`   | A space owns a reusable learning rule.                                                            |
| `HAS_VERSION`    | A logical artifact head retains an immutable historical version.                                  |

#### Artifact relationships

| Edge           | Meaning                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PRODUCES`     | One artifact or stage output produces another.                                                                   |
| `CONSUMES`     | An artifact consumes another artifact as input.                                                                  |
| `DERIVED_FROM` | An artifact was derived from another artifact, or a section, item, or unit was derived from its source artifact. |
| `RELATES_TO`   | A durable semantic association that is more specific than shared scope but has no stronger edge type.            |
| `DEPENDS_ON`   | The source cannot be understood or delivered independently of the target.                                        |
| `CITES`        | An artifact explicitly references another artifact by its artifact type.                                         |

#### Traceability and provenance

| Source                                | Edge                | Target                                |
| ------------------------------------- | ------------------- | ------------------------------------- |
| `Story`                               | `COVERS`            | `Requirement`                         |
| `Story`                               | `FOR_PERSONA`       | `Persona`                             |
| `StoryMapEntry`                       | `IMPLEMENTS`        | `Story` or `UnitOfWork`               |
| `Story`, `Component`, or `UnitOfWork` | `DEPENDS_ON`        | Another entity of the same type       |
| `UnitOfWork`                          | `EXPOSES`           | `Contract`                            |
| `UnitOfWork`                          | `CONSUMES_CONTRACT` | `Contract`                            |
| `UnitOfWork`                          | `IMPLEMENTED_BY`    | `CodeFile`                            |
| `Requirement`, `Story`, …             | `IMPLEMENTED_BY`    | `CodeFile` (from `traceability.json`) |
| Answered `Question` or `Steering`     | `INFLUENCES`        | Resulting `Artifact`                  |
| `Steering`                            | `REVISES`           | Revised `Question`                    |
| `Discussion`                          | `DISCUSSES`         | Attached entity                       |
| `TeamKnowledge` or `LearningRule`     | `INFORMS`           | `Intent`                              |

`INFORMS` is synthesized in the graph API projection to show prompt injection;
Neptune persists the knowledge vertices under `Project` through `HAS_KNOWLEDGE`
and `HAS_LEARNING`.

### Identity, provenance, and lifecycle

Every intent-scoped write carries trusted provenance rather than relying on
agent-supplied metadata. Common fields include:

- `project_id` and `intent_id`
- `created_by_execution_id` and `created_by_stage_instance_id`
- `updated_by_stage_instance_id` on an artifact whose content a later stage
  changed; that stage re-derives the artifact's sections and items
- `section_index` and `unit_slug` for parallel construction lanes
- `stage_attempt`
- `created_at`

Artifact IDs are chosen by agents and can repeat across stage or unit outputs,
even within one intent. The artifact DTO's `contentKey` is the stable logical
address for a head: it identifies its intent, section, unit, producing stage,
type, and any persona or sibling-document slot. The UI uses it for previews,
history and edits. Artifact routes accept this key
in the `artifactId` path parameter (URL-encoded), and the edit-state query
accepts it as `editState`. An authored ID or alias remains accepted when it
names exactly one logical output; ambiguous requests return HTTP 409 with
`code: ambiguous_artifact`.

Edits, verification, and downstream drift marking resolve that address to a
single intent-owned head. Edit and impact responses, downstream closures, stale
marker results, Quorum sessions and new plans, and edit steering messages always
use logical addresses, even when the request used an unambiguous authored ID.
Existing Quorum sessions and approved plans can still use unambiguous IDs.
This keeps later work bound to the same logical outputs. Existing duplicate
IDs and historical heads need no data migration. Deploy the backend and agent
runtime before the frontend that sends logical addresses; older tabs can still
use unambiguous IDs, but must reload to select duplicate-ID outputs.

Collaboration rooms use the DTO's `collaborationKey`: the authored ID when it is
unambiguous, otherwise the logical address. This keeps old and refreshed tabs
in the same room for unique IDs. Historical IDs and aliases also count when
checking ambiguity. The server authorizes only that room key with the current
epoch; API requests still use `contentKey`. Room names arrive percent-encoded
from the WebSocket path and are decoded once for authorization. Alternate or
malformed encodings are rejected so they cannot create another writable room
for the same output. Epoch and revision checks still protect autosaves.

Artifact and section lookups are always scoped by `intent_id`.
Derived item IDs include their intent and type, while questions, steering, and
other operational vertices use globally unique or deterministic IDs.

A logical artifact keeps a stable current head. Rewinds and edits preserve
history:

- `ArtifactVersion` records immutable prior content.
- `superseded_at` and `superseded_by` mark lineage without deleting history.
- Normal graph, context, and search reads expose only current logical heads.
- Re-running a stage can rehabilitate a superseded logical artifact while
  retaining its lineage.

### What the Graph page shows

The Graph page is a projection of the stored model, not a raw database browser.
It:

- defaults to artifacts and provenance;
- optionally adds typed items and units, and — when the intent has code
  traceability — `CodeFile` nodes and their implementation edges;
- excludes `Section` nodes to avoid overwhelming the canvas;
- renders only the current revision for each unit and file, hiding superseded
  `CodeFile` rows from that unit's re-run or rewind;
- excludes superseded or stale derived rows from normal views;
- drops edges whose endpoints are outside the rendered intent subgraph.

For the runtime behavior that creates and consumes this graph, see the
[execution model](execution.md#the-artifact-graph). For the UI, see
[The graph page](../using-the-platform/intent-observability.md#the-graph-page).

## DynamoDB execution model

The v2 executions table is the durable process model for intent execution. It
answers operational questions that do not belong in the knowledge graph:

- What state is the execution or a stage in?
- Which human gate is waiting for an answer?
- Which construction lanes are ready, running, blocked, or complete?
- What output, metrics, sensor results, and graph reads did a stage produce?
- Which pull-request or tracker operation must be checked again?

The table uses a composite-key single-table design. Every record for one run is
grouped in the same partition:

```text
pk = EXEC#<executionId>
```

The sort key identifies the record type and, where ordering matters, includes a
timestamp or sequence:

```mermaid
graph LR
  PARTITION["EXEC#&lt;executionId&gt;"]
  META["META<br/>execution header"]
  STAGE["STAGE#&lt;stageInstanceId&gt;"]
  HUMAN["HUMAN#&lt;humanTaskId&gt;"]
  EVENT["EVENT#&lt;timestamp&gt;#&lt;eventId&gt;"]
  OUTPUT["OUTPUT#&lt;sequence&gt;"]
  OBS["METRIC#… / SENSOR#… / READ#…"]
  UNITPLAN["UNITPLAN"]
  UNIT["UNIT#&lt;laneId&gt;"]
  DELIVERY["UNITPR#… / FEEDBACK#…"]
  ACTIONS["STEER#… / QEDIT#… / COMPOSE#…"]
  SYNC["TRACKERSYNC"]

  PARTITION --> META
  PARTITION --> STAGE
  PARTITION --> HUMAN
  PARTITION --> EVENT
  PARTITION --> OUTPUT
  PARTITION --> OBS
  PARTITION --> UNITPLAN
  PARTITION --> UNIT
  PARTITION --> DELIVERY
  PARTITION --> ACTIONS
  PARTITION --> SYNC
```

### Pull request review policy and records

The review API starts an independent reviewer and stores its result alongside
the pinned policy. Provider publication, automatic triggers and UI controls
are separate steps of [RFC #1316](https://github.com/aws-samples/sample-collaborative-ai-dlc/issues/1316).

A v2 space stores `prReview` as JSON in its `pr_review` Neptune property:

```json
{
  "mode": "off",
  "publish": "hold",
  "prompt": null
}
```

`mode` accepts `off`, `on-request`, or `automatic`; `publish` accepts `hold` or
`auto`. Missing policies read as `off` and `hold`. Only a space owner may change
these settings through the existing project settings API. A supplied `prReview`
object replaces the policy; omitted fields take their defaults. Null resets the
whole policy to off. An omitted
`prReview` leaves the stored policy unchanged. Unknown fields or values are
rejected before the space is changed.

A null, missing, or blank space prompt inherits the platform prompt. A platform
administrator reads or writes `prReviewPrompt` through `/agents/settings`; the
value lives in the SSM String parameter `<agent-settings-prefix>/pr-review-prompt`.
Its built-in default is `Review the pull request.`. Saving null or blank text
removes the SSM override and restores that default, including later updates to
the built-in prompt. Both prompts are limited to 4,096 UTF-8 bytes. The agents
Lambda may read and write this parameter; the intents Lambda may read it.
Deploy these Lambda updates together with the Terraform parameter permissions.
No data migration is needed: missing policies keep review off.

Both native and platform intents capture the resolved policy, including the full
prompt text, in `META.prReview`. A business draft that contains only the brief
captures it when its engine is first configured. Editing the space, the platform
prompt, or the configured intent's methodology version does not change that
captured policy. Old intents without it read as `off`; they never inherit a new
space setting. A missing SSM parameter uses the built-in prompt. Other SSM read
failures prevent configuration when review is enabled, so a chosen prompt is not
silently replaced; with review off they do not prevent configuration.

Each review has its own partition in the existing process table, separate from
`EXEC#…`. It does not participate in the intent's execution status or maintenance
indexes:

```text
pk = PRREVIEW#<encoded projectId>#<encoded repository>#<encoded PR number>
sk = HEAD#<encoded headSha>
```

The repository identity must include its provider and host or instance, so the
same path on two code hosts names different repositories. Keys encode every part
to keep delimiters unambiguous. A number and its string form identify the same PR.
`createPrReview` creates one record for that head; a concurrent or repeated create
returns the first record with a consistent read, including its original prompt
and links. `getPrReview` reads that identity and `listPrReviews` lists a PR's heads.

A `PullRequestReview` record contains:

- Identity: `reviewId`, `projectId`, `repository`, `number`, and `headSha`.
- Optional links: `intentId`, `executionId`, `unitSlug`, and `sectionIndex`.
- Input: `trigger` (`on-request` or `automatic`), `requestedBy`, `prompt`,
  `baseSha`, `mergeBaseSha`, and `pullRequest` (the saved provider metadata and comments).
- Progress: `state`, `revision`, `attempt`, `createdAt`, `updatedAt`, `startedAt`,
  `completedAt`, `supersededAt`, and `deadlineAt`.
- Outcome: `result` (initially null), `failureReason`, and an append-only
  `failures` list of `{ attempt, reason, failedAt }` entries.
- Publication: `publicationReceipts`, initially an empty map, reserved for
  receipts keyed by summary/finding identity with provider comment IDs, URLs,
  status and error details. Publishing will own receipt writes in #1320.

The review runtime validates `result`: a summary, a verdict (`satisfied`,
`not-satisfied`, or `inconclusive`), findings with severity (`P0`–`P3`), file,
`startLine`, `endLine`, problem, `suggestedFix` and evidence, and `checks` with
command, outcome (`passed`, `failed`, or `not-run`) and evidence. Empty findings
and checks are valid. Results and provider input are each limited to 128 KiB.
`runtime` records the actual CLI, model and reported usage separately from the
original intent's stage metrics.

During an active attempt, `preparePrReview` records the merge base and
`submitPrReview` validates and saves a temporary `submission`. Both writes check
the running state, revision and deadline atomically. They leave the revision
unchanged so only that attempt can submit. An identical repeated submission is
accepted; a different one is refused. Completion moves the validated submission
to `result` and removes the temporary field. A failed attempt's retry clears its
submission and receives a new revision and deadline. The store defines no checks
and invokes no model.

`updatePrReview` requires the expected prior state and revision in the same
conditional write as the update. Revisions only increase. Allowed transitions:

| From         | To                                  |
| ------------ | ----------------------------------- |
| `REQUESTED`  | `RUNNING`, `FAILED`, `SUPERSEDED`   |
| `RUNNING`    | `COMPLETED`, `FAILED`, `SUPERSEDED` |
| `FAILED`     | `REQUESTED`, `SUPERSEDED`           |
| `COMPLETED`  | `SUPERSEDED`                        |
| `SUPERSEDED` | None                                |

Retrying a failed review increments its attempt and retains its failure history.
A late result from an earlier attempt cannot complete the retry. Completion
requires a result; failure requires a reason. Completed results cannot be
replaced. Superseding a completed review preserves its result; a running review
may also finish with a result directly in `SUPERSEDED` when its head has moved.
No state update can change the review's identity, prompt, or links. A moved head
gets a new record.

### Record types

Files uploaded while answering a gate use the existing attachment collection:
`META.pendingAttachmentUploads` reserves uploads, `META.pendingGateAttachments`
holds committed files awaiting submission, and accepted files are recorded in
both `META.answerAttachments` and the `HUMAN#<humanTaskId>` answer's `attachments`.
Each gate file carries `humanTaskId` and an optional `questionIndex`, the zero-based
position in that gate's fixed `questions` array. A missing or null index means
reference material for the whole batch, including files accepted before
per-question attachments were introduced. The API validates the position when
reserving the upload and preserves it with the immutable object version through
submission, history, and the runtime's reference manifest. Attachment limits
are shared across the intent's original inputs and current gate answers.
Each newly accepted stage file records the stage's `attempt` as `stageAttempt`.
A reset increments it, excluding earlier files from agent inputs and these limits.
Recovering a lost conversation keeps the same attempt and files. Older files without an
attempt use the gate date and stage start date. Historical files remain downloadable;
upload and answer writes remove them from `META.answerAttachments`.
Section-wide answers and the latest loop-back instruction keep their files for
the current run. A new run excludes them; a later loop-back replaces the earlier
instruction's files, including when the later answer has no files.

| Sort-key pattern                              | Record             | Purpose                                                                                          |
| --------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `META`                                        | Execution          | Captured intent and workflow configuration, overall status, timestamps, and repository context.  |
| `STAGE#<stageInstanceId>`                     | Stage              | State and attempts for one concrete stage invocation, including a unit-specific stage.           |
| `EVENT#<timestamp>#<eventId>`                 | Event              | Ordered execution timeline and audit event.                                                      |
| `HUMAN#<humanTaskId>`                         | Human task         | A suspended human gate, its callback, unsubmitted draft answer, answer, and resolution state.    |
| `OUTPUT#<sequence>`                           | Output             | Ordered agent-output chunk; the zero-padded sequence preserves emission order.                   |
| `METRIC#<timestamp>#<metricId>`               | Metric             | Token, cost, duration, or other collected execution metric; `measured` and `incomplete` say how. |
| `SENSOR#<timestamp>#<sensorRunId>`            | Sensor run         | Deterministic post-stage validation result.                                                      |
| `READ#<timestamp>#<readId>`                   | Graph read         | Audit record of context read from the knowledge graph.                                           |
| `STEER#<timestamp>#<steerId>`                 | Steering           | Pending or consumed human course correction, ordered by creation time.                           |
| `UNITPLAN`                                    | Unit plan          | Current scheduling snapshot for the construction unit DAG.                                       |
| `UNIT#<laneId>`                               | Unit               | Scheduling state for one construction lane, including dependencies, branch, and session.         |
| `UNITPR#<laneId>#<repository>`                | Unit pull request  | Pull-request lifecycle for one unit and repository.                                              |
| `FEEDBACK#<laneId>#<batchId>`                 | Feedback batch     | A queued or completed batch of review feedback for a unit.                                       |
| `FEEDBACKCOMMENT#<laneId>#<comment>`          | Feedback comment   | Stable per-comment state within unit feedback processing.                                        |
| `QEDIT#<editId>`                              | Quorum edit        | Post-hoc artifact edit plan, approval callback, and apply outcome.                               |
| `COMPOSE#<composeId>`                         | Compose request    | Adaptive-workflow proposal and its validation result.                                            |
| `DELIVERY#<runId>`                            | Final delivery     | Per-repository publication results, captured branch identity, and fenced retry attempt metadata. |
| `TRACKERSYNC`                                 | Tracker sync       | Current external-tracker synchronization state and next check.                                   |
| `DISCUSSION_ATTACHMENTS#<discussionId>`       | Discussion files   | Sent files, legacy upload reservations, quota usage and reference counts for a thread.           |
| `DISCUSSION_DRAFT#<discussionId>#<draftId>`   | Discussion draft   | One draft's upload reservations and committed object versions, limited to 20 files / 10 MiB.     |
| `DISCUSSION_FILES#<discussionId>#<messageId>` | Message file claim | Atomic file-reference ownership and recovery of an interrupted message append.                   |

Discussion attachment writes share this table so reserving or claiming a file
can check the intent in the same transaction. IAM cannot restrict writes by
sort-key prefix, so the discussions Lambda has table-wide `PutItem` permission.
The attachment store selects only `DISCUSSION_ATTACHMENTS#`, `DISCUSSION_DRAFT#` and `DISCUSSION_FILES#`
keys and checks the intent's space and deletion state before changing files.
This is an application check, not an IAM boundary against a compromised Lambda.
Its cleanup query is restricted to the `DISCUSSION_ATTACHMENTS` partition of GSI3.

Discussion file records are independent of `META.attachments`, which holds the
intent's execution inputs. A file claim and its reference-count changes are
written together, conditional on the intent still accepting discussion uploads.
Message text and immutable attachment references persist in Neptune.
The file's `published` marker distinguishes a successful append from an
interrupted claim. New attachment IDs use `<draft UUID>.<file UUID>` so upload
retries and removals can find the draft without a list endpoint. Each draft belongs
to one uploader and has its own limit, independent of the person's other tabs and
the discussion's sent files. Sending moves files from draft records to the
discussion record and checks the shared limit in the same transaction, so
simultaneous sends cannot exceed it. Plain UUIDs from older clients still use the
existing discussion record. Deploy the discussions Lambda before the updated
frontend: older Lambda versions reject the new two-part file IDs.

Unsent drafts stay in their browser tab. Refreshing starts a fresh draft;
abandoned uploads do not consume its allowance and are cleaned up after 24 hours.
Only empty draft records receive a DynamoDB TTL, using the table's existing
`agentAuthTtl` field; nonempty ones keep their cleanup schedule until their S3
objects have been removed.
Redaction first queues a `redacting` claim, then purges the message in Neptune,
and finally releases its file references. The cleanup sweep reconciles interrupted
redactions against Neptune and checks the claim revision before changing it.
Messages exceeding the 32-KiB WebSocket frame limit emit a refresh event with
their message identity. The client fetches that exact message through the
authorized discussion API, independently of its pagination cursor.

A Claude stage's `STAGE#` row also keeps its session's usage totals so far
(`cliUsageTotals`), written in the same transaction as the stage's usage
samples, so a resumed session records only its own spend.

`UNITPLAN` and `UNIT#…` rows are the scheduling source of truth. Their
`UnitOfWork` representation in Neptune is a traceability and UI projection; the
orchestrator never schedules work from the graph.

### Indexes and access patterns

The table has three global secondary indexes:

| Index  | Key pattern                                                                      | Access pattern                                                                                      |
| ------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GSI1` | `PROJECT#<projectId>` / `STATUS#<status>#STARTED#<timestamp>#EXEC#<executionId>` | List a space's executions by status and start time.                                                 |
| `GSI2` | `EXEC#<executionId>` / `TYPE#<type>#STATE#<state>#<id>`                          | Find records of one type and state within an execution, such as pending human gates or ready units. |
| `GSI3` | Sparse operational keys                                                          | Find cross-execution maintenance work without scanning the table.                                   |

Sparse `GSI3` partitions cover the following maintenance work.

| Partition value          | Purpose                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `ACTIVE_EXECUTIONS`      | Executions that may require recovery or continuation.                                    |
| `PR_WAITS`               | Unit pull requests parked while waiting for an external condition.                       |
| `TRACKER_SYNCS`          | Tracker synchronizations ordered by their next scheduled check.                          |
| `DISCUSSION_ATTACHMENTS` | Abandoned uploads, interrupted message claims and object purges ordered by cleanup time. |

The scheduled sweeps over `ACTIVE_EXECUTIONS` and `PR_WAITS` keep their position in one unindexed item each (`MAINTENANCE#<sweep>` / `CURSOR`); see [Scheduled maintenance sweeps](../development/recovery-ownership.md#scheduled-maintenance-sweeps).

### Relationship to the graph

The execution and graph models are joined by stable application identifiers,
not by database-level foreign keys:

| Identifier                    | DynamoDB role                                                  | Neptune role                                                      |
| ----------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `projectId`                   | Space membership, execution index, and captured configuration. | Space scope, knowledge, and learnings.                            |
| `intentId`                    | Associates the execution header with the user's intent.        | Anchors the intent knowledge subgraph.                            |
| `executionId`                 | Owns the execution-table partition.                            | Provenance field on artifacts created by that run.                |
| `stageInstanceId`             | Identifies a stage row and its callbacks, output, and metrics. | Provenance field on artifacts produced by the stage.              |
| `sectionIndex` and `unitSlug` | Identify parallel construction lanes.                          | Identify the corresponding derived units and artifact provenance. |

An intent can have a DynamoDB `META` row while it is still a draft and before
its Neptune `Intent` vertex exists. Opening a discussion on the draft creates
that graph anchor from the execution header; Start also ensures it exists.
Subsequent stages update process state in DynamoDB and write knowledge artifacts
to Neptune.

The wizard creates a business draft with `draftOnly: true`. Its execution header
contains the title, prompt, identity, timestamps, optional tracker source, and
`configurationPending: true`; attachments use the existing attachment records.
Optional `draftSetup` metadata preserves requested release-test navigation
choices (`requestedReleaseId`, `testReleaseMode`, and `fromIntentId`) when
reopening the draft. These are requests only, not a workflow, runtime,
environment, or Git snapshot. The AI-DLC step submits those choices for normal
release and authorization checks through `PATCH` with
`configuration.kind: "aidlc"`, `configuration.initial: true`, and
`ifDraftRevision`, capturing settings without replacing business data or
attachments. An initial selection is rejected if another editor has already
configured the draft. While still in `DRAFT`, the same operation without the
initial marker can change the AI-DLC
release after validating the existing scope and stage selection against it.
Only methodology fields change; the runtime snapshot and business data remain.
Changing release or release-test mode requires a fresh owner's decision to keep
autonomous construction; other members can change versions with gated
construction. The previous grant can be retained for an unchanged release.
Git overrides use `configuration.kind: "git"` while still in
`DRAFT`. Both writes require the current revision. Start and Compose reject a
draft whose initial configuration is pending. Start also checks the revision
it prepared so a concurrent draft edit cannot launch an outdated configuration.
Existing API creation requests
without `draftOnly` keep their configured-draft behavior; no data migration is
required. Deploy this backend support before the wizard frontend. Once business
drafts exist, a backend rollback must retain the `configurationPending` guard on
Start and Compose until those drafts are configured or deleted. Rolling back the
frontend does not remove these records; an older backend without that guard must
not start them.

### Lifecycle characteristics

Different records have different update behavior:

- Execution, stage, human-task, unit, pull-request, and synchronization rows are
  updated as their state machines advance.
- Events, outputs, metrics, sensor results, and graph-read records form ordered
  execution history.
- Rewinds reset the affected executable state while preserving audit context
  through events, steering, attempts, and graph lineage.
- Durable callbacks are stored with waiting work so an execution can suspend
  without consuming compute and resume from the same point.

The key builders and record constructors in
`lambda/shared/v2-process-keys.js` are the implementation source of truth. The
read/write behavior is centralized in `lambda/shared/v2-process-store.js`.

## DynamoDB blocks and workflows model

Building blocks and workflows share one composite-key DynamoDB table. Blocks
occupy one partition per reusable definition; workflows occupy one partition
per composition.

### Building blocks

```text
pk = BLOCK#<tenant>#<TYPE>#<id>
sk = V#latest | V#<version>
```

`V#latest` is the mutable current record. Each numbered `V#<version>` record is
an immutable snapshot. The catalog index lists the current blocks of one type:

```text
GSI1PK = TENANT#<tenant>#<TYPE>
GSI1SK = <name>
```

Large Markdown bodies and sensor scripts are stored content-addressed in S3.
The DynamoDB record carries `bodyRef` and `scriptRef` pointers containing the S3
key, SHA-256 hash, and byte count.

### Workflows

```text
pk = WF#<tenant>#<workflowId>
```

One partition contains the complete live composition:

| Sort-key pattern         | Record                                  |
| ------------------------ | --------------------------------------- |
| `META`                   | Workflow header and current version.    |
| `PHASE#<path>#<phaseId>` | Ordered, nestable inline phase.         |
| `PLACEMENT#<stageId>`    | Stage placement and scope membership.   |
| `SCOPEREF#<scopeId>`     | Scope available to the workflow.        |
| `RULEREF#<layer>#<id>`   | Rule attached at a workflow rule layer. |

Every workflow mutation creates an immutable snapshot by copying the live rows
under `V#<version>#<live-sort-key>`. A single partition query therefore loads
either the current composition or an exact historical version. The `META` row
uses the catalog index key `TENANT#<tenant>#WORKFLOW`.

### Ownership and execution

The table has two ownership namespaces:

- `SYSTEM` contains the read-only imported baseline.
- `default` contains user-created and forked definitions.

A `default` definition shadows the `SYSTEM` definition with the same identifier.
When an intent is configured, its execution metadata pins a numbered workflow version,
so later workflow edits cannot change the running plan.

The key schemes in `lambda/shared/blocks.js` and
`lambda/shared/workflows.js` are the implementation sources of truth.

For the surrounding AWS components and other storage services, see
[Architecture](architecture.md).

## DynamoDB space access and audit

The access table stores one membership per space and stable user ID:
`pk = SPACE#<spaceId>`, `sk = MEMBER#<userId>`. It carries `userId`,
`membershipRole` (`owner`, `member`, or `viewer`), creation/update timestamps, and a revision.
Its `by-user` GSI uses `userId` / `pk`, projecting all attributes. Space member
queries and access checks use consistent base-table reads; the user-space list
index is eventually consistent and cannot authorize protected content.

Membership items also hold locally assigned business roles (`localRoles`) and
excluded SSO roles (`excludedRoles`). Inherited roles are calculated at read time.
SSO mapping additions live at `PLATFORM` / `SSO#<providerId>` in the access table;
they combine with the Terraform baseline without storing the merged result.

Each federated sign-in records the user's provider, the configured source
attribute and the raw claim values at `pk = USER#<sub>`, `sk = SSO` (never
calculated roles). Inherited roles are calculated from that copy with the current
mappings and access gate, without reading Cognito, and only while its source
attribute matches the provider's current one. The item has no `userId`, so the `by-user` GSI skips it; the
sign-in trigger may only write `USER#` items.

A pending request to join a discoverable space is stored in the same partition:
`pk = SPACE#<spaceId>`, `sk = REQUEST#<userId>`, with `requesterId`, the
requester's email, an optional message and `createdAt`. It has no `userId`
attribute, so it never appears in the `by-user` index or counts as membership.
Approving one adds the membership and removes the request in one transaction;
declining one removes it. Both decisions are written to the audit table
(`access-request-approved`, `access-request-declined`). Requests are removed
when the requester is added directly, when the space stops being discoverable,
when it is deleted, and when the requester's account is deleted or cleaned up.
Creating a request is fenced on the `USER#<sub>` / `DELETION` marker, so
deletion's scan, which starts after the marker is written, sees every request
it must remove.

No count of pending requests is stored. The space list (`GET /projects`)
counts the `REQUEST#` items of a space on each read and reports the number as
`pendingAccessRequests`, only to an Owner and only for a discoverable space.

A separate audit table stores append-only permission changes under the same space
partition, keyed by `AUDIT#<ISO-time>#<changeId>`. It records actor, action,
target user, before/after membership, timestamp, and change ID. Membership and
history writes commit together in a DynamoDB transaction. Both tables have PITR,
the installation's encryption/deletion protection, and no TTL. Space deletion
removes access records while retaining audit history.
Business-role and SSO-mapping changes also use revision-checked transactions with
audit entries; platform changes use the `PLATFORM` partition.

`USER#<sub>` / `DELETION` blocks membership, access-request and SSO-claim writes during account
deletion. Its `checking` state can be cancelled before removal; `removing` persists
across retries and after deletion to prevent old requests from restoring access.
Deletion uses a consistent base-table scan and removes access before Cognito,
retaining audit history. Admin removal of an Owner transactionally requires
another Owner who is not being deleted.

`USER#<sub>` / `CLEANUP_CHECK` tracks absence from Cognito across scheduled hourly
checks. Cleanup requires two consecutive confirmations; returning users, failed
reads, or missed checks reset the sequence. Retrying the same scheduled slot
does not count twice. Neither this row nor the deletion marker enters the
membership index.

Terraform updates membership and SSO writers before enabling deletion. Deploy
the matching Admin UI afterward; no membership backfill is needed.

See [Space membership migration](../development/membership-migration.md) for
installation ordering, legacy Admin conversion, pagination, and recovery.

## DynamoDB notification store

The notification store keeps one durable notification per source event and
recipient on its own table, `<project>-notification-store-<environment>`. It is
a library in `lambda/shared/`. A producer does not write to it: it publishes a
notification request to the event bus of the platform, and one writer takes the
requests from there and writes the records (see
[Notification ingestion](#notification-ingestion)). The first producer is the
discussions service, with the mentions and replies of intent discussions (see
[Discussion notification records](#discussion-notification-records)). Its
reader is the notification service of the signed-in person, which the bell, the
panel and the Notifications page of the application use (see
[Notification service](#notification-service)). A new record is delivered on the
channels of its recipient by a function that reads the stream of the table (see
[Notification delivery](#notification-delivery)). What a record is about and where
it leads comes from the registry of notification types (see
[Notification types and channels](#notification-types-and-channels)); what the
platform and each person chose is on a table of its own (see
[Notification settings](#notification-settings)). The older `notifications`
table (`userId`, `timestamp`) is left as it is; the store does not use it.

| Module                         | Responsibility                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `notification-store-record.js` | Record model: validation, recipient key, notification ID, expiry, and the key and index names of the table. No storage access. |
| `notification-store-inputs.js` | Input checks of the listing and of the updates (page size, cursor, channel, delivery outcome). No storage access.              |
| `notification-store.js`        | The nine operations below.                                                                                                     |

The store is separate from the outbound event feed of `notification-events.js`:
neither side imports the other. The store writes no log line; a caller that logs
must not log display content.

### Table and access patterns

One notification is one item.

```text
recipientKey    partition key   the recipient, see "Recipient keys"
notificationId  sort key        derived from the recipient key and the source event ID
```

Two local secondary indexes serve the reads that are not by key. They share the
partition key of the table, can be read strongly consistently, and can only be
created together with the table. With them, the records of one recipient and
their index entries can take at most 10 GB together, which retention keeps far
out of reach.

| Index                  | Sort key          | Projection           | Holds                                         |
| ---------------------- | ----------------- | -------------------- | --------------------------------------------- |
| `by-created-at`        | `createdAt`       | all attributes       | every record of a recipient, by creation time |
| `unread-by-created-at` | `unreadCreatedAt` | keys and `expiresAt` | the unread records of a recipient only        |

Each operation is built for one caller of the notification architecture: the
writer of the notification requests creates, the notification service lists,
counts and marks read, the delivery of notifications to channels reads the
record it is about to send and records its outcomes, and the removal of a
member from a space deletes the records that member has of the space.

| Operation                                                                                            | Requests                                                                                     | For        |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------- |
| `createNotification(request, { occurredAt })`                                                        | one conditional write; a replay adds one read                                                | writer     |
| `putLatestNotification(request)`                                                                     | one conditional write; a refused one adds one read                                           | writer     |
| `replaceNotificationDisplay(replacement)`                                                            | one conditional write                                                                        | writer     |
| `getNotification({ recipientKey, notificationId })`                                                  | one read                                                                                     | all        |
| `listNotifications({ recipientKey, pageSize, cursor })`                                              | one query on `by-created-at`                                                                 | service    |
| `countUnreadNotifications({ recipientKey })`                                                         | one query on `unread-by-created-at`                                                          | service    |
| `markNotificationRead({ recipientKey, notificationId, occurrenceId })`                               | one conditional write; a refused one adds one read                                           | service    |
| `markAllNotificationsRead({ recipientKey })`                                                         | one query on `unread-by-created-at` per page, one conditional write per unread one           | service    |
| `claimNotificationDelivery({ recipientKey, notificationId, channel, expectedOccurrence })`           | one conditional write                                                                        | delivery   |
| `recordNotificationDelivery({ recipientKey, notificationId, channel, outcome, expectedOccurrence })` | one conditional write                                                                        | delivery   |
| `deleteProjectNotifications({ recipientKey, projectId })`                                            | one query per 100 records of the recipient; one conditional delete per record of the project | membership |

Nothing scans, and only `deleteProjectNotifications` deletes. Every read is
strongly consistent, so a listing or a count that follows a write shows it.

The table has a stream that carries the new content of every changed item
(`NEW_IMAGE`). Its one consumer is the delivery function (see
[Notification delivery](#notification-delivery)). A notification that is
created arrives as `INSERT`. A read update and a delivery update arrive as
`MODIFY`, and a deletion, by time to live or by `deleteProjectNotifications`,
as `REMOVE`. A record that `putLatestNotification` replaces also arrives as
`MODIFY`: its new image has another `occurrenceId` than the old one, no
`readAt` and an empty `delivery`. A display replacement arrives as `MODIFY`
too and is no new occurrence: its new image has `displayReplacedAt`, which a
record that a newer occurrence replaced never has.

| Attribute                        | Meaning                                                                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recipientKey`, `notificationId` | The key.                                                                                                                                              |
| `recordVersion`                  | `1`.                                                                                                                                                  |
| `sourceEventId`, `eventType`     | The event that caused the notification and its type.                                                                                                  |
| `projectId`, `intentId`          | Optional. Where the event happened, for authorization checks and navigation.                                                                          |
| `target`                         | Optional. The IDs a client needs to open what the notification is about: a flat map of text, at most 1,024 bytes in UTF-8.                            |
| `display`                        | Optional. Display content: a flat map of text, at most 4,096 bytes in UTF-8.                                                                          |
| `createdAt`, `expiresAt`         | Epoch milliseconds.                                                                                                                                   |
| `ttl`                            | `expiresAt` in epoch seconds, rounded up.                                                                                                             |
| `delivery`                       | Delivery state per channel. Empty when the record is created.                                                                                         |
| `readAt`                         | Epoch milliseconds of the read update. Absent means unread.                                                                                           |
| `unreadCreatedAt`                | The creation time, present only while the record is unread. It places the record in the unread index and is not part of the record a caller receives. |
| `occurrenceId`                   | Only on a record written by `putLatestNotification`: the ID of the occurrence the record shows.                                                       |
| `displayReplacedAt`              | Only on a record whose display content was replaced: the time of the first replacement. A newer occurrence removes it with the rest of the record.    |

A mention, for example, is created with `projectId`, `intentId` and
`target = { discussionId, messageId }`.

`createNotification` takes the time of the event as an option, `occurredAt` in
epoch milliseconds: the record takes it as its `createdAt` and starts its
retention period there. Without it, the record takes the time of the call. An
event whose retention period is already over is not written, and the call
resolves to `{ created: false, expired: true, notification }` with the stored
record, or `null` when there is none.

### Latest occurrence of a source event

`createNotification` stores an event once and never changes it. Some events
repeat for the same recipient and only the latest one matters: the replies in
one discussion thread. `putLatestNotification(request)` keeps one record for
such a source event and lets a newer occurrence replace it.

The request holds the fields of a create request and two more, both required:

- `occurredAt`: the time of the occurrence in epoch milliseconds.
- `occurrenceId`: the ID of the occurrence (for a reply, the message ID), text
  of at most 256 bytes.

The notification ID is derived as for a create, so the record keeps its ID
through every replacement. A newer occurrence replaces the whole record: it
holds the new content, is **unread again**, has no delivery outcome, takes
`occurredAt` as its `createdAt` and starts its retention period there. This is
the only way a read notification becomes unread; no operation changes the read
state of a record on its own.

The write is one conditional `PutItem`. It is refused, and changes nothing,
when the stored record shows the same occurrence (a replay, whatever its
`occurredAt`) or a newer one. Occurrences are ordered by `occurredAt` and, at the same time, by
`occurrenceId`, so the stored record does not depend on the order in which the
writes arrive. An expired record that time to live has not deleted yet is
replaced; an occurrence whose own retention period is already over is not
written, and the call resolves with `expired: true` as well.

The call resolves to `{ stored: true, notification }` when the record was
written and to `{ stored: false, notification }` when it was not, where
`notification` is the stored record or `null` when there is none. A source
event is written by one of the two operations only: a record made by
`createNotification` has no `occurrenceId` and is not meant to be replaced.

### Display replacement

A record holds a copy of text that lives elsewhere, for a discussion message an
excerpt of it. When that text is purged at its source, the producer asks for it
to be taken out of the records as well (see
[Notification ingestion](#notification-ingestion)), and the writer calls
`replaceNotificationDisplay({ recipientKey, sourceEventId, display, occurrenceId })`.
The recipient key and the source event ID name the record, as in a create
request. `display` is the content the record gets; without one, the record has
no display content afterwards.

The write is one conditional `UpdateItem` of `display`. Nothing else of the
record changes: it keeps its ID, its times, its read state and its delivery
outcomes. The time of the first replacement is stored as `displayReplacedAt`; a
repeated call changes nothing. A record that is expired and not deleted yet is
changed as well,
since it still holds the text. With an `occurrenceId`, the record is changed
only while it shows that occurrence, so a record of `putLatestNotification` that
a newer occurrence has replaced keeps its content. The call resolves to `true`
when a record was changed and to `false` when there was none; it never creates
a record and is safe to repeat.

The stream of the table keeps the earlier content for 24 hours, and
point-in-time recovery for its recovery period.

### Notification ID and source event ID

The notification ID is the SHA-256 digest of the recipient key and the source
event ID, each prefixed with its byte length, in base64url. The same pair always
gives the same ID, so a second create of the same event for the same recipient
meets the stored item and is answered with it. A replay changes nothing: the
record keeps its content, its read state and its delivery state. The ID carries
no time and does not reveal its inputs.

The source event ID names one occurrence, not the object the occurrence is
about. The event type is not part of the notification ID, so two notifications
of one recipient about the same object need two source event IDs. A producer
puts the kind of occurrence in front of the ID of the object:

```text
gate.pending#<humanTaskId>     a gate waits for this person
gate.answered#<humanTaskId>    somebody else answered it
```

With the bare `<humanTaskId>` in both, the second create would be taken for a
replay of the first: it would return the first notification and store nothing.

### Listing and unread count

`listNotifications({ recipientKey, pageSize, cursor })` returns
`{ notifications, cursor }`: the records of one recipient, newest first, in the
form get returns them.

- `pageSize` is required: a whole number from 1 to 100. There is no default.
- The returned `cursor` is present only when a further record exists. Passing it
  back gives the page that follows. A page can therefore hold fewer records than
  `pageSize` only when it is the last one.
- A cursor is the place of the last record of the page:
  `<createdAt>.<notificationId>`. A caller passes it back as it is. A text of
  another form is refused with a validation error (`cursor`, `invalid`). A
  cursor names no recipient and does not expire: the listing reads the records
  of the recipient key of the call only, below that place, as they are stored
  at the time of the call.
- Records of one creation time keep one order between calls. Each page starts
  strictly below its cursor, so no record is returned twice. A record that
  exists and stays unexpired for the whole walk is returned exactly once; a
  record created during the walk may be absent from it.
- Expired records are never returned and never count towards a page. Time to
  live deletes them some time after they expire, and until then the listing
  passes over them: it sends one query, and one more for every `pageSize + 1`
  expired records in its way. They are the oldest records of a recipient, so
  it is the last page that meets them.

`countUnreadNotifications({ recipientKey })` returns the number of records the
listing would return that have no `readAt`. It reads the unread index only, so
its cost follows the number of unread records, not the number of records.

A recipient key that cannot name a recipient gives an empty page and a count of
0 without a storage request. A failed listing or count throws and returns no
part of a result.

### Read update and delivery update

Both updates take `recipientKey` and `notificationId` and resolve to the record
after the update, or to `null` when get would return none (never issued, of
another recipient, expired). Each is one conditional write of one part of the
record. The condition is false for a key that holds no item, so no update
creates an item, and a read update and a delivery update made at the same time
are both kept. No update changes an ID, `createdAt`, `expiresAt`, `ttl`,
`target` or `display`.

`markNotificationRead({ recipientKey, notificationId, occurrenceId })` stores
the time of the call as `readAt`, once, and removes `unreadCreatedAt`, which
takes the record out of the unread index. A notification that is already read
is returned as it is, with its first `readAt`; this also holds when several
calls arrive at the same time. No update makes a notification unread; a record
of `putLatestNotification` is unread again only when a newer occurrence replaces
it.

`occurrenceId` is optional: the occurrence the caller saw of a record of
`putLatestNotification`. With it, the write also requires that the record still
shows that occurrence. A record that a newer occurrence replaced in between is
another notification: it stays unread and is returned as it is, without
`readAt`. Without `occurrenceId` the record is marked whatever it shows.

`markAllNotificationsRead({ recipientKey })` marks every record of the recipient
that is unread at the time of the call, whatever their number, and resolves to
the number of records it marked. It takes no page size and returns no cursor.

- It reads the unread index only, up to the time of the call, and follows the
  pages of that query to the end. A notification that is created after the call
  started stays unread.
- Each record is marked with its own conditional write, at most 25 at a time.
  The write names the unread time the query saw. A record that a newer
  occurrence replaced in between is another notification and stays unread; a
  record that was marked read in between keeps its first `readAt`. Neither
  counts towards the result.
- Only the read state is written: `readAt` is set and `unreadCreatedAt` is
  removed, as for a single read update. No record is created or deleted.
- The call is safe to repeat: a second call marks what is still unread and
  resolves to that number, 0 when there is none. A recipient key that cannot
  name a recipient marks nothing, without a storage request.
- The writes are not one transaction. A call that fails throws, and some
  records may already be marked; repeating the call marks the rest.

`recordNotificationDelivery({ recipientKey, notificationId, channel, outcome })`
stores the outcome of one delivery attempt in `delivery.<channel>`:

```text
delivery = {
  <channel>: { status: 'sent' | 'failed', updatedAt: <time of the call in ms> }
}
```

- `channel` is 1 to 64 characters, a lower-case letter followed by lower-case
  letters, digits, `_` or `-`. The store keeps no list of channels.
- `outcome` is `{ status }` and nothing else, and `status` is `sent` or `failed`.
  No error text or other detail of an attempt is stored. A channel or an outcome
  that is not allowed is refused with a validation error before any storage
  request.
- A repeated delivery update of one channel keeps the last outcome only; the
  entries of other channels and `readAt` are kept. A failed attempt leaves the
  notification stored, retrievable, listed and unread.
- Optional `expectedOccurrence` holds the `createdAt` and `occurrenceId` the
  sender read. The write returns `null` if that occurrence has been replaced,
  deleted or expired.

`claimNotificationDelivery({ recipientKey, notificationId, channel, expectedOccurrence })`
requires that occurrence and reserves its first attempt on the channel by
writing `failed`. It returns the current record, or `null` if already attempted
or no longer current. A confirmed send uses `recordNotificationDelivery` with
the same occurrence and `sent`; an uncertain send stays failed to prevent a
duplicate post.

### Recipient keys

A recipient key is opaque text of at most 512 bytes. The store never interprets
it. By convention the text before the first `#` is the kind of recipient:

- `user#<userId>` is the personal key of a user, built by
  `personalRecipientKey(userId)`.
- Any other kind (for example a shared audience) uses its own prefix.

A notification for several people is one create per recipient key.

### Retention and expiry

The store keeps no retention setting. Its caller passes `retentionDays` when it
builds the store: a whole number of days from 7 to 90 (30 when it is left out),
or a function that returns one, so that a platform setting can supply the
period. The store asks for the period once per create and at no other time. A
period that cannot be read or is out of range fails the create; nothing is
stored with an assumed period. The writer of the notification requests passes
the retention period of the [notification settings](#notification-settings).

A record stores `expiresAt = createdAt + retention period` when it is created,
and that value alone decides when it is expired. A day is 86,400,000
milliseconds. A change of the period applies to the records created after it
and rewrites no record. An expired record is not returned, listed, counted or
updated, also while the item is still stored.

The store writes `ttl`, and time to live is enabled on the table for the
attribute `ttl`. DynamoDB deletes an item some time after its `ttl` has passed,
not at that instant; until then reads hide the expired record. The store itself
deletes a record in one case only: see
[Records of a removed member](#records-of-a-removed-member).

### Records of a deleted user

Notification records of a deleted user are not deleted with the account: they
are left to expire. Neither the deletion of a user nor the cleanup of the access
of a user that is gone from the directory reads or writes the notification
store table. Such records can hold names and excerpts in their display content.
They stay under the personal recipient key of that user and remain stored at
most 90 days after their creation plus the delay of time-to-live deletion. The
notification settings of the person and their devices of browser push are
deleted with the account (see [Notification settings](#notification-settings)).

### Notification types and channels

`lambda/shared/notification-registry.js` is the registry of notifications. It is
code, not data: it reads no table, no clock and no environment variable, and a
new type or channel is deployed with the platform.

**Types.** A producer registers every type it publishes and takes the
`eventType` of its requests from the registry. A type has:

| Field             | Meaning                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`              | The `eventType` of its records: lower-case words joined by dots, the source first (`discussion.mention`).                                                                                                                |
| `label`           | Its name in the settings of a person.                                                                                                                                                                                    |
| `description`     | One sentence on what it notifies about.                                                                                                                                                                                  |
| `defaultEnabled`  | What is in force for a person who has not chosen; `true` when it is left out.                                                                                                                                            |
| `storage`         | How its records are stored: `once` per source event, or `latest`, the latest occurrence of a source event (see [Latest occurrence of a source event](#latest-occurrence-of-a-source-event)); `once` when it is left out. |
| `text(record)`    | The line an entry of the inbox shows.                                                                                                                                                                                    |
| `excerpt(record)` | Optional. A second line.                                                                                                                                                                                                 |
| `link(record)`    | The path in the application the entry opens, or nothing when the record lacks an ID the path needs.                                                                                                                      |

`notificationTypes.describe(record)` gives what the inbox shows for a stored
record: `{ text, excerpt?, link? }`. A record of a type that is not registered,
for example one a newer version wrote, reads "You have a notification", shows
the excerpt its record holds and has no link. The registered types are:

| Type                 | Label     | Stored   | Text                                  | Link                                                             |
| -------------------- | --------- | -------- | ------------------------------------- | ---------------------------------------------------------------- |
| `discussion.mention` | Mentions  | `once`   | `<author> mentioned you`              | `/space/<projectId>/intent/<intentId>?discussion=<discussionId>` |
| `discussion.reply`   | Replies   | `latest` | `<author> replied`                    | `/space/<projectId>/intent/<intentId>?discussion=<discussionId>` |
| `gate.question`      | Questions | `once`   | `Question in “<intent title>”`        | `/space/<projectId>/intent/<intentId>?gate=<humanTaskId>`        |
| `gate.approval`      | Gates     | `once`   | `Decision needed in “<intent title>”` | `/space/<projectId>/intent/<intentId>/review/<humanTaskId>`      |

All four are enabled by default and show the excerpt their record holds: of the
message for the discussion types, of the question or the prompt of the gate for
the gate types. A gate record without a title of the intent reads `Question`
or `Decision needed`. A question record whose `display.questionCount` is a
whole number above one reads `<count> questions in “<intent title>”`: its
excerpt is the first of them. The intent page opens the thread named by
`discussion` once per navigation and leaves the parameter in the address, as it
does for `gate`, which selects the pending gate with that ID. A decision leads
to the page of the gate instead (`review/<humanTaskId>`): the review of a
stage, or the gate with its choices. For a gate that is no longer pending, that
page says so and names who answered it.

**Channels.** A channel is a way to reach a person besides the inbox: a message
in the open application, browser push, Slack or Teams, for example. The inbox is
not a channel: every record that is written is in it. A channel has:

| Field              | Meaning                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `id`               | Lower-case letters, digits, `_` or `-`: the name a delivery outcome of the channel is stored under.       |
| `label`            | Its name in the settings.                                                                                 |
| `description`      | One sentence on how it reaches a person.                                                                  |
| `defaultSelected`  | Whether a person who has not chosen is reached on it while it is configured; `false` when it is left out. |
| `defaultState`     | The state of the channel while the platform has stored none; `not_configured` when it is left out.        |
| `personalDelivery` | Whether it appears in personal settings; `true` when it is left out.                                      |

`spaceDestination` supplies the label, help text and validation rule for a
space's destination and makes the channel available to space settings.
Admin, personal and space settings use this one registry and one platform state.
Slack supports platform setup, personal account linking and space destinations.
Personal choices require a verified account for the connected app and workspace.
The delivery function uses these settings for personal and shared Slack messages.
Microsoft Teams supports platform setup, personal account linking and space
destinations. Personal choices require a Microsoft account linked through the
app of the connected bot, in its tenant (`linkedTeamsAccount`), and Teams is
not selected by default. The delivery function sends personal and shared
Teams messages through the Bot Framework Connector.

A channel has one of three states: `not_configured`, `configured` or `error`.
The state is a platform setting, not part of the registry. A channel that needs
no set-up says `configured` as its `defaultState`. The registered channels are:

| Channel    | Label        | State without a stored one | Selected by default | Reaches                                                                                    |
| ---------- | ------------ | -------------------------- | ------------------- | ------------------------------------------------------------------------------------------ |
| `in-app`   | In-app       | `configured`               | yes                 | The open applications of the person (see [Notification delivery](#notification-delivery)). |
| `web-push` | Browser push | `not_configured`           | yes                 | The devices the person registered (see [Browser push](#browser-push)).                     |

So every registered type reaches a person in the application until that person
takes the type off the channel, and on their devices once the platform has a
key pair and the person registered a device.

### Notification settings

The notification settings are on their own table,
`<project>-notification-settings-<environment>`, with the partition key `pk` and
the sort key `sk`. It has no index or stream. TTL on `expiresAt` removes short-lived
Slack OAuth attempts; permanent settings never carry that attribute.
`lambda/shared/notification-settings.js` owns user and space preferences and retention;
the Slack connection store in `lambda/notification-settings` owns its provider
configuration and OAuth attempts, and the Teams store there owns the bot set-up.
Space deletion includes its settings deletion in the final membership transaction.

| `pk`                       | `sk`                | Holds                                                                                                                                                                                                                                                                                 |
| -------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform`                 | `settings`          | `retentionDays`; `channels`, a map from a channel ID to `{ state }` and what the channel stores besides; `updatedAt`, `updatedBy`.                                                                                                                                                    |
| `user#<userId>`            | `settings`          | `types`, a map from a type ID to `{ enabled, channels? }`, where `channels` is a map from a channel ID to `true` or `false`; `updatedAt`; optional `slackAccount`, `slackLinkVersion` and `slackAuthorization`; optional `teamsAccount`, `teamsLinkVersion` and `teamsAuthorization`. |
| `user#<userId>`            | `device#<deviceId>` | A device of the person for browser push (see [Browser push](#browser-push)), written by `lambda/shared/notification-push-devices.js`.                                                                                                                                                 |
| `slack-oauth#<state hash>` | `attempt`           | Initiating administrator, expected Slack revision, canonical callback, expiry and single-use claim.                                                                                                                                                                                   |
| `space#<spaceId>`          | `settings`          | `types`, a map from a shared type ID to `{ enabled, channels? }`; one `channel#<provider>` attribute per saved destination; `updatedAt`, `updatedBy`.                                                                                                                                 |

The permanent settings items carry `recordVersion` (`1`). An item of a version the code does not
know is never overwritten: a write to it fails with a version conflict.
Personal and space settings and retention reads use defaults for unknown versions; Slack
admin and account-link reads and Teams admin and account-link reads report a conflict so the
connection cannot be changed using incomplete information.

**What settings decide.** Settings decide whether a person gets a type of
notification at all, and the channels it is delivered on besides the inbox. A
type a person switched off gives that person no record: it is neither in the
inbox nor on a channel. Settings never add a recipient: who is notified about
an event is the decision of its producer. The writer of the notification
requests applies the settings, the same way for every producer; a producer
reads none (see [Notification ingestion](#notification-ingestion)).

A change applies to the notifications that are written after it. Switching a
type off removes no record that exists, and switching it on again brings back
none that was left out.

**What is in force where nothing is stored.**

| Setting                  | In force                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------ |
| Retention period         | 30 days.                                                                             |
| State of a channel       | What the channel says (`defaultState`); so is a stored state the code does not know. |
| A type of a person       | Enabled as the type says (`defaultEnabled`).                                         |
| A channel of a type      | Selected as the channel says (`defaultSelected`).                                    |
| A shared type in a space | Disabled.                                                                            |
| Channel of a space       | Empty, for each provider.                                                            |

A stored choice for a type or a channel that is no longer registered is ignored.
A channel a person chose is in force only while it is configured.

The channels of a type are stored as a choice about each channel that was
configured when the person saved: `true` for a channel they selected, `false`
for one they took off. A channel that was not configured then is not in the
map, because the person was not asked about it. When it is configured later,
its `defaultSelected` decides until the person saves again. So browser push
reaches a person who saved their settings before the platform had a key pair.

An item that was written before this map holds a list of the selected channels
instead. Such a list does not say which channels were configured when it was
saved. A channel it names is selected. A channel it leaves out counts as taken
off only when it needs no set-up (`in-app`), because that channel was there to
choose; for another one (`web-push`) `defaultSelected` decides. The next save
of the person replaces the list with the map.

**Operations.**

| Operation                                                       | Requests                                                                                | Used by                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------- |
| `getPlatformSettings()`                                         | one read                                                                                | settings service                    |
| `putPlatformSettings({ retentionDays })`                        | one conditional write                                                                   | settings service                    |
| `retentionDays()`                                               | none, or one read every five minutes                                                    | writer                              |
| `enabledRecipients({ userIds, eventType })`                     | one batch read per 100 people                                                           | writer                              |
| `getUserSettings(userId)`                                       | two reads at the same time                                                              | settings service                    |
| `putUserSettings(userId, { types })`                            | two reads at the same time, one conditional update                                      | settings service                    |
| `getDeliveryChannels({ userId, eventType })`                    | two reads at the same time                                                              | delivery function                   |
| `getChannelSettings(channelId, { fresh })`                      | one read, or the platform read `retentionDays()` shares                                 | settings service, delivery function |
| `putChannelSettings(channelId, value)`                          | one or two conditional writes                                                           | settings service                    |
| `updateChannelSettings(channelId, fields)`                      | one conditional write                                                                   | settings service                    |
| `deleteUserSettings(userId)`                                    | one query per page, one delete per item                                                 | deletion of a user                  |
| `getSpaceSettings(spaceId)`                                     | two reads at the same time                                                              | settings service                    |
| `putSpaceSettings(spaceId, { types?, channels? }, { actorId })` | one platform read, one transaction checking Owner access and updating supplied sections | settings service                    |
| `getSpaceDeliveryDestinations({ spaceId, eventType })`          | two reads at the same time                                                              | future shared-channel delivery      |
| `spaceNotificationSettingsDelete(spaceId)`                      | builds a delete for the final membership transaction                                    | deletion of a space                 |

- `putPlatformSettings` changes the retention period and nothing else; the
  channels stay as they are.
- `getChannelSettings` gives what the platform stored for one channel: its
  `state` and its other fields, or the default state alone. `putChannelSettings`
  replaces that record and leaves the retention period and the other channels
  as they are; `updateChannelSettings` changes fields of a record that exists
  and resolves to nothing when there is none. Browser push stores its record
  this way; the in-app channel needs no set-up, and Slack's admin API changes
  only `channels.slack`, guarded by its revision. The settings an
  administrator reads show the record of browser push, without its state, as
  `settings`; the settings of a person never do.
- `putUserSettings` updates the person's `types` without replacing their Slack
  account or pending authorization. A type or a channel
  that is not registered, and a channel that is not configured, is refused. A
  type that names no `channels` gets the default channels. The `channels` of a
  request list the channels the person selected among the configured ones; the
  item stores them as a choice about each configured channel.
  A saved Slack choice is preserved while Slack is unavailable, including when
  the person saves other choices. Delivery checks the current account link and
  platform connection again.
- `retentionDays()` is what the writer passes to the notification store. A
  library instance works with the platform item it read last for five minutes,
  so a new period reaches the records written after that time, and the records
  of one message share one read at most. A failed read is not kept: the create
  fails, and the next one reads again.
- `enabledRecipients` gives, of the given people, the ones who get a
  notification of one type: those for whom the type is enabled, by their own
  choice or, without one, by `defaultEnabled`. The read is strongly consistent
  and never kept, so a saved choice applies to the next message. A type that is
  not registered gives nobody. A read that fails, or keys the table leaves
  unanswered five times, fail the call: nobody is notified on an assumption.
- `getDeliveryChannels` gives the channels a notification of one type goes to
  for one person: none for a type that is not registered or that the person
  switched off, otherwise the configured channels the person chose. It reads
  the platform item for every decision and does not use the one kept for the
  retention period, so a channel that is no longer configured gets no further
  notification, as the settings of a person already show.
- The deletion of a user and the cleanup of the access of a user that is gone
  from the directory delete every item of that person, the settings and the
  devices, before they record the deletion.
- Space settings are separate from personal preferences and assigned business
  roles. The shared kinds are `gate.pending`, `question.pending` and
  `space.member.added`. The settings describe shared posts; they do not register
  new personal inbox types or produce notifications.
- `putSpaceSettings` replaces the supplied `types` section and updates only the
  named provider destinations in `channels`. Saving one card cannot overwrite
  another card, including changes made by another Owner. Each destination is a
  separate item attribute so its first save and later updates are atomic.
  Within a supplied `types` section, omitted types are off. A type without
  `channels` uses the registered defaults; an empty array selects no channels.
  A destination's provider must be configured on the platform before it can be
  saved. Saving notification choices requires at least one configured provider.
  Provider state is checked before the write. Owner access is checked in the
  write transaction. A provider disconnecting during a save keeps the saved
  choices; the current provider state is checked again before delivery.
  A nonempty Slack destination must be a shared channel ID (beginning with `C`
  or `G`). A nonempty Microsoft Teams destination must be a channel ID,
  `19:` followed by up to 128 letters, digits, `-` or `_` and
  `@thread.tacv2` or `@thread.skype`. Clearing it stops delivery while
  retaining notification choices.
  Names, URLs, direct-message IDs and provider credentials are not accepted.
- The space API returns only configured providers. Each provider's registration
  supplies its destination label, help text, placeholder and validation pattern
  (`spaceDestination`), used by both the API and the generic space form.
  Registering another provider does not require a new space UI component.
  Saved channel choices and destinations remain stored while a provider is
  unconfigured or in error, but that provider is hidden and cannot deliver.
- `getSpaceDeliveryDestinations` returns no destination for an unknown or
  disabled type, an unselected delivery channel, a missing channel ID, or a provider that is not configured.
  It reads the current platform state each time. A disconnected provider keeps
  the saved choices but prevents delivery.
- Space deletion removes its settings, including unknown record versions,
  atomically with the final Owner's membership. A failed transaction keeps that
  Owner's access for retry; a late save cannot recreate the settings.

**Notification settings service.** `lambda/notification-settings`, a function of
its own, serves the settings to the application.

| Route                                                  | Caller                                 | Answer                                                                                                     |
| ------------------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /users/me/notification-settings`                  | signed-in user                         | `{ types, channels }`: every registered type with what is in force, every registered channel               |
| `PUT /users/me/notification-settings`                  | signed-in user                         | the same, after `{ types: { <typeId>: { enabled, channels? } } }` was stored                               |
| `GET /users/me/notification-devices`                   | signed-in user                         | `{ publicKey?, devices }`: the public key of the platform and the devices of the caller                    |
| `POST /users/me/notification-devices`                  | signed-in user                         | the device, after the push subscription of a browser was registered                                        |
| `DELETE /users/me/notification-devices/{deviceId}`     | signed-in user                         | `{ removed: true }`                                                                                        |
| `GET /admin/notification-settings`                     | Platform Admin                         | `{ retentionDays, retentionLimits, channels }`                                                             |
| `PUT /admin/notification-settings`                     | Platform Admin                         | the same, after `{ retentionDays }` was stored                                                             |
| `POST /admin/notification-settings/web-push/keys`      | Platform Admin                         | the same, after a key pair was generated for `{ contact }`                                                 |
| `PUT /admin/notification-settings/web-push`            | Platform Admin                         | the same, after `{ contact }` was stored                                                                   |
| `GET /admin/notification-settings/slack`               | Platform Admin                         | Safe app and workspace status, revision and callback URL                                                   |
| `PUT /admin/notification-settings/slack/app`           | Platform Admin                         | Save app credentials using the expected revision                                                           |
| `POST /admin/notification-settings/slack/authorize`    | Platform Admin                         | Slack authorization URL with a ten-minute, single-use state                                                |
| `POST /admin/notification-settings/slack/callback`     | Same Platform Admin                    | Exchange the code and publish the workspace connection                                                     |
| `POST /admin/notification-settings/slack/check`        | Platform Admin                         | Check the connection, refreshing expiring tokens when needed                                               |
| `DELETE /admin/notification-settings/slack`            | Platform Admin                         | Disconnect; retain app credentials and user choices                                                        |
| `GET /admin/notification-settings/teams`               | Platform Admin                         | Bot state, tenant and app IDs, revision, last check and issue; no secret                                   |
| `PUT /admin/notification-settings/teams/app`           | Platform Admin                         | Store bot credentials using the expected revision, once Entra ID issued a token for them                   |
| `POST /admin/notification-settings/teams/check`        | Platform Admin                         | Ask Entra ID for a token again and record the result; the revision stays                                   |
| `DELETE /admin/notification-settings/teams`            | Platform Admin                         | Disconnect; retain the bot credentials                                                                     |
| `GET /projects/{projectId}/notification-settings`      | Space member (Owner, Member or Viewer) | `{ types, channels }`: every shared kind, and configured providers with destination metadata and saved IDs |
| `PUT /projects/{projectId}/notification-settings`      | Space Owner                            | `{ saved: true }`, after the supplied `types` and/or `channels` sections were stored; refresh with GET     |
| `GET /users/me/notification-settings/slack`            | signed-in user                         | Workspace availability and the caller's linked account; no credentials                                     |
| `POST /users/me/notification-settings/slack/authorize` | signed-in user                         | Sign in with Slack URL for a ten-minute, single-use attempt                                                |
| `POST /users/me/notification-settings/slack/callback`  | same signed-in user                    | Verify the signed identity and link that account                                                           |
| `DELETE /users/me/notification-settings/slack`         | signed-in user                         | Unlink the account and cancel pending authorization; retain notification choices                           |
| `GET /users/me/notification-settings/teams`            | signed-in user                         | Whether the bot is connected, whether the caller's account counts, and its display name                    |
| `POST /users/me/notification-settings/teams/authorize` | signed-in user                         | Microsoft sign-in URL for a ten-minute, single-use attempt                                                 |
| `POST /users/me/notification-settings/teams/callback`  | same signed-in user                    | Redeem the code, verify the signed identity and link that account                                          |
| `DELETE /users/me/notification-settings/teams`         | signed-in user                         | Unlink the account and cancel a pending sign-in; retain notification choices                               |

The device routes and the two `web-push` routes are described under
[Browser push](#browser-push).

**Slack connection.** `channels.slack` holds its state, admin revision, app
Client ID, workspace and bot identity, last check and audit fields. App secrets
and installation tokens live in two dedicated Secrets Manager secrets. DynamoDB
stores exact version references; readers never implicitly select `AWSCURRENT`.
The admin response excludes credentials and internal references, and
`GET /admin/notification-settings` shows the state of Slack without its record:
a channel shows what it stores only when its definition says so
(`showsSettings`), which browser push does.

App changes, installation and disconnect advance the admin revision. Check and
refresh preserve it. All writes guard the revision and, when present, the
current installation token version. A refresh claims ownership for sixty seconds,
longer than the Lambda's twenty-five-second runtime, and records the intended
replacement secret version before calling Slack. After a crash, an expired
claim can publish that already-written version without consuming the refresh
token again. If no replacement was durably stored, reconnect is required.
Disconnect prevents an old worker from publishing or restoring a connection.

**Teams connection.** `channels.teams` holds its state, admin revision, tenant
ID, app (client) ID, the version of the client secret in its Secrets Manager
secret, the last check, the issue it found and audit fields. A save asks
Microsoft Entra ID for a Bot Framework token (client credentials, scope
`https://api.botframework.com/.default`) first and stores nothing when Entra ID
refuses it. Save and disconnect advance the admin revision; a check preserves
it. A refused check marks the channel `error`; a check that cannot reach Entra
ID keeps the state and records the issue. Delivery keeps the Bot Framework
token in memory for the tenant, app ID and secret version it was issued for,
until five minutes before it expires; sends that need a new token at the same
time share one request. It marks the channel `error`, without advancing the
revision, when Entra ID refuses the credentials (an `AADSTS` code the
platform names, or `invalid_client` or `unauthorized_client`), the stored
secret version is gone or unreadable, or the Bot Connector refuses the bot
(401); any other refusal of Entra ID counts as Entra ID being unavailable,
and a refusal for one channel or one person (403, 404) is only logged. Like Slack, the state of Teams shows in
`GET /admin/notification-settings` without its record.

OAuth state binds the administrator, expected revision and server-owned callback.
The callback rechecks current platform-admin authorization and claims the attempt
before exchange. Code enforces expiry independently of eventual TTL deletion.
The provider registry exposes Slack to platform setup and personal choices with
`personalDelivery: true`. A personal Slack channel is configured only when the
platform is configured and the caller has a matching verified account.

**Personal Slack accounts.** Sign in with Slack uses the platform's app
credentials, the separate `/slack/account/callback` URL and `openid profile`
scopes. The server verifies the ID token's RS256 signature against Slack's
fixed signing-key endpoint, issuer, audience, expiry, nonce, workspace and
user ID. It never accepts a Slack user ID from the browser.

The person's settings item holds `slackAccount` with the Slack user ID, display
name, workspace ID, app ID and link time. No user access token or ID token is
stored. `slackAuthorization` holds at most one pending attempt, with a hashed
state, nonce, PKCE verifier, expected app/workspace/client IDs, callback URL,
expiry and version. The callback atomically claims it before exchanging the
code. The ten-minute expiry is enforced in code; this nested map has no table
TTL and is removed on claim, unlink or user deletion, or replaced by the next
attempt. Permanent user settings must not expire with an authorization.

Every new attempt or unlink changes `slackLinkVersion`. A callback can write
the link only if that version still matches and the user item still exists.
Unlinking, starting another attempt or deleting the user therefore prevents a
late callback from restoring the old link. Account links and notification
choices survive a platform disconnect; delivery selection requires the same
app and workspace to be connected again.

**Personal Microsoft accounts.** A person connects their Microsoft account
through the app registration of the bot, in its tenant: the authorization code
flow at `https://login.microsoftonline.com/<tenant ID>/oauth2/v2.0/authorize`
with `openid profile`, PKCE (S256), a nonce and the separate
`/teams/account/callback` URL. The callback redeems the code at the token
endpoint of the tenant with the client secret of the bot, then verifies the ID
token's RS256 signature against the signing keys of the tenant
(`/discovery/v2.0/keys`), the issuer `https://login.microsoftonline.com/<tenant ID>/v2.0`,
the audience (the app ID), expiry, age, nonce, the tenant (`tid`) and a GUID
object ID (`oid`). It never accepts an identity from the browser, and Microsoft
error text reaches neither the answer nor the log.

The person's settings item holds `teamsAccount` with the object ID, tenant ID,
app (client) ID, a display name of up to 200 characters (the `name` claim) and
the link time. No email, user principal name, code, access token or ID token
is stored. `teamsAuthorization` holds at most one pending attempt, with a
hashed state, nonce, PKCE verifier, the tenant ID, app ID and secret version
it was started with, callback URL, expiry and version; `teamsLinkVersion`
works like `slackLinkVersion`. A callback is refused when the administrator
replaced the tenant, the app or the client secret after the sign-in started,
or changed or disconnected the bot while Microsoft answered. A link counts only
while the bot is configured with the same tenant and app; a new client secret
for the same app keeps it.

- **Person.** The personal routes act on the authenticated identity of the
  request and nothing else; no part of a request names a person.
- **Platform Admin.** The `admin` routes answer `403` to anybody who is not a
  Platform Admin, before any table request.
- **Space.** Membership is read consistently from the access table. Being a
  Platform Admin grants no access to space settings. Saves also check Owner
  membership in the write transaction, so a concurrent removal or demotion
  cannot leave an unauthorized change. The platform item is read before the
  save and is not part of the transaction.
- **Errors.** A value that is not allowed gives `400` with
  `{ error, field, reason }`; an item of an unknown record version gives `409`;
  a device or a contact while the platform has no key pair gives `409` with the
  code `NOTIFICATION_PUSH_NOT_CONFIGURED`; another method gives `405`; a failed
  storage request gives `500`. A transaction conflict gives `409` with a prompt
  to try again.
- **Logs.** A change of the platform settings logs
  `NotificationPlatformSettingsChanged` with the administrator and the new
  period; a new key pair logs `NotificationPushKeysGenerated` and a new contact
  `NotificationPushContactChanged`, each with the administrator. A failure is
  logged with the operation, the error code and the name of its cause. No log
  line holds a key or an endpoint: the body of a device registration is kept
  out of the event log. Transaction conflicts do not produce an error log.

The function has a role of its own with `dynamodb:GetItem`, `dynamodb:PutItem`
and `dynamodb:UpdateItem` on the settings table, `dynamodb:GetItem` and
`dynamodb:ConditionCheckItem` on the access table, `dynamodb:Query` and
`dynamodb:DeleteItem` on the items of people in it (partition keys that start
with `user#`), and `ssm:PutParameter` on the parameter of the private key of
browser push, which it cannot read. The writer of the notification requests may
`dynamodb:GetItem` and `dynamodb:BatchGetItem` on the table, for the retention
period and the types people switched off. The delivery function may
`dynamodb:GetItem` on it, for the channels of a recipient, and
`dynamodb:Query` and `dynamodb:DeleteItem` on the items of people, for their
devices. The user administration function and the access cleanup function may
`dynamodb:Query` and `dynamodb:DeleteItem` on the items of people. The projects function may delete only `space#*` settings items. Each
receives the table name in `NOTIFICATION_SETTINGS_TABLE`.
The settings function also has `secretsmanager:GetSecretValue` and
`secretsmanager:PutSecretValue` on its two Slack secrets, supplied through
`SLACK_APP_SECRET_ARN` and `SLACK_TOKEN_SECRET_ARN`.
`SLACK_ACCOUNT_REDIRECT_URI` is the canonical HTTPS account callback URL.
It has the same two actions on the Teams secret, supplied through
`TEAMS_APP_SECRET_ARN`. `TEAMS_ACCOUNT_REDIRECT_URI` is the canonical HTTPS
callback URL of a Microsoft account sign-in. The delivery function has only
`secretsmanager:GetSecretValue` on that secret, under the same variable.

No data migration is needed. Existing retention and user preferences remain
unchanged; spaces without a settings item start with every shared kind off.
Deploy the secrets, API routes, Lambda permissions and environment variables
with the code. Until an administrator connects Slack, the space UI is visible
but disabled. Delivery uses existing account links and space choices.

### Records of a removed member

A member who is removed from a space keeps no notification record of that
space, and so no excerpt of its messages. The members route
(`DELETE /projects/{projectId}/members/{userId}`, `lambda/users`) calls
`deleteProjectNotifications({ recipientKey, projectId })` for the personal
recipient key of the member: it reads the records of that recipient, 100 per
query, and deletes those whose `projectId` is the space, read or not, expired
or not. The records the person has of other spaces, and records without a
project, stay.

`removeSpaceMember` (`lambda/shared/remove-space-member.js`) deletes the records
twice:

- before the membership is removed. A failed deletion fails the request and
  leaves the member in the space, so the removal can be repeated. When the
  removal of the membership itself is then refused, the member stays and has
  lost these records.
- once more after the membership is removed, which takes the records that were
  written for the member in between. A failure here fails the request with the
  member already removed; what is left is at most what was written in between.

A notification request that is on its way at that moment gives the person no
record: the discussions service named the members before the removal, and the
writer of the store reads the membership of every recipient again when it
handles the request (see [Notification ingestion](#notification-ingestion)).
That holds for a request that is tried again while the writer fails, and for
one that is handled from the dead-letter queue days later. What is left is a
request whose membership read comes before the removal and whose write comes
after the second deletion, within one invocation of the writer. Such a record
is about a message that was posted while the person was a member, and stays
until it expires.

Nothing else deletes records. The deletion of a space leaves the records of
its members to expire, as the deletion of a user does. Without
`NOTIFICATION_STORE_TABLE` the route deletes nothing.

### Browser push

Browser push sends a notification as a Web Push message to the browsers and
devices a person registered, also while the application is closed. It is the
channel `web-push`. Three things belong to it: the key pair of the platform, the
devices of each person, and the service worker of the application. How a message
is sent is described under [Notification delivery](#notification-delivery).

**Key pair.** A push service accepts a message for a browser only when it is
signed with the private key that belongs to the public key the browser
subscribed with (VAPID, RFC 8292). The platform generates the pair itself
(`lambda/shared/notification-vapid.js`): a key pair on the curve P-256, made
with the cryptography of the runtime.

| Half        | Stored                                                                                                                                                                      | Read by                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Public key  | On the platform item, in the record of the channel: `{ state, publicKey, contact, generatedAt, generatedBy }`.                                                              | Every signed-in person, to subscribe; the delivery.       |
| Private key | The `SecureString` parameter `/<project>/<environment>/notifications/web-push/vapid-private-key` of Systems Manager, encrypted with the AWS managed key of Parameter Store. | The delivery function only. It is in no table and no log. |

- `POST /admin/notification-settings/web-push/keys` with `{ contact }` generates
  a pair in place of the one before it. The private key is stored first and the
  public key second, so a browser is never given a public key whose private key
  was not kept. The settings function can write the parameter and cannot read
  it. Terraform creates the parameter with a placeholder and ignores its value
  from then on; the placeholder counts as no key.
- `contact` is the address the push services are given with every message: a
  `mailto:` address or an `https:` address, 320 characters at most.
  `PUT /admin/notification-settings/web-push` changes it and keeps the pair.
- The state of the channel is `configured` from the first pair on. Without a
  pair the channel is `not_configured`: nobody can select it, no device can be
  registered and nothing is sent.

**Devices.** A device is the push subscription of one browser, or of the
application on the Home Screen of a phone: the endpoint its push service gave it
and the two keys a message to it is encrypted with (RFC 8291). One item per
device is in the partition of the person, `sk` `device#<deviceId>`, with
`endpoint`, `p256dh`, `auth`, `publicKey`, `label`, `createdAt` and `updatedAt`.
The device ID is derived from the endpoint, so a subscription that is registered
again replaces its item and keeps its date. A person has ten devices at most.

- `POST /users/me/notification-devices` takes
  `{ endpoint, keys: { p256dh, auth }, publicKey, label? }`, where `publicKey`
  is the key the browser subscribed with. A request is refused with `400` when
  the endpoint is not an HTTPS address of a push service (`endpoint`,
  `not_allowed`), when the keys do not have the form of a subscription, when
  `publicKey` is not the public key in force (`publicKey`, `outdated`), or when
  the person has ten devices (`devices`, `too_many`).
- A person sees `{ deviceId, label, createdAt }` of a device. The endpoint and
  the keys never leave the store.
- **Push services.** An endpoint comes from a browser, and the delivery sends a
  request to it. Only these hosts are accepted, with `https`, the standard port
  and no credentials, so that a forged endpoint cannot make the platform call
  another host: `fcm.googleapis.com`, `updates.push.services.mozilla.com`, and
  the hosts below `push.apple.com` and `notify.windows.com`. The check runs when
  a device is registered and again before each request.

**A new key pair.** A subscription works with the key pair it was made with.
Every device item holds the public key it subscribed with, so after a new pair
was generated the devices of the pair before it are told apart without a pass
over the table: such a device is not listed, is not sent to, and is removed
when its person registers a device or is sent a notification. The browser
subscribes again by itself the next time the person opens the application.

**In the application.** `frontend/public/sw.js` is the service worker. It
handles push and nothing else: it serves no request and keeps no cache, so it
changes nothing about how the application loads. The application registers it
when a person turns push on.

- **Account settings → Browser push** turns push on and off for the browser in
  use and lists the devices of the person. Turning it on asks the browser for
  permission, subscribes with the public key and registers the subscription.
- A push subscription belongs to the browser, not to an account. The browser
  remembers which person turned push on (`aidlc-push-device` in its local
  storage). Signing out unsubscribes the browser and removes the device; a
  subscription that another person of the browser made is ended when the
  application starts. A session that ran out leaves push on.
- When the application starts with a person signed in, `PushNotifications`,
  mounted next to the routes on every page, subscribes again a browser whose
  subscription is gone or was made with an earlier key, and unsubscribes one
  whose device the person removed elsewhere.
- The service worker shows a message as a notification of the browser. Selecting
  it opens the link of the notification in the application and marks it read:
  an open application is told to go there, and a window that had to be opened
  carries the notification in its address (`?notification=<ID>`). Only a path of
  the application is opened, whatever a message says.
- An open application nobody is signed in to, the sign-in page after the
  session ran out, is told as well. It cannot open or mark anything yet, so it
  goes to the link with the notification in its address. The route guard sends
  that address to the sign-in page, which returns to it after sign-in, local or
  enterprise: the person arrives at the link, and the notification is marked
  read then.
- On an iPhone or iPad, push exists only for the application on the Home
  Screen, which needs the web application manifest.

### Notification service

The notification service (`lambda/notifications`, a function of its own) gives
a signed-in person their own notifications. The bell, the panel and the
Notifications page of the application are its only clients (see
[Notifications](../using-the-platform/notifications.md)).

| Route                                                | Store operation            | Answer                                                                     |
| ---------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------- |
| `GET /users/me/notifications?pageSize=&cursor=`      | `listNotifications`        | `{ notifications, cursor }`; `cursor` only when more exist                 |
| `GET /users/me/notifications/unread-count`           | `countUnreadNotifications` | `{ unreadCount }`                                                          |
| `POST /users/me/notifications/{notificationId}/read` | `markNotificationRead`     | the notification as it is stored; `404` when the person has no such record |
| `POST /users/me/notifications/read-all`              | `markAllNotificationsRead` | `{ marked }`: the number of notifications the call marked read             |

- **Person.** The recipient is the personal recipient key of the authenticated
  identity of the request and nothing else. No path part, query parameter or
  body field names a person; the only body field that is read is `occurrenceId`
  of a mark-read request. A notification of another person is answered like one
  that does not exist. Every route requires the Cognito authorizer of the API.
- **Listing.** `pageSize` is a whole number from 1 to 100, and 20 when it is
  left out. `cursor` is the cursor of the page before, passed back as it is.
- **Entry.** A client receives `notificationId`, `eventType`, `projectId`,
  `occurrenceId`, `createdAt` and `readAt`, and what the type of the record
  says about it: `text`, and `excerpt` and `link` when there are any (see
  [Notification types and channels](#notification-types-and-channels)). The
  recipient key, `intentId`, `target`, `display`, the delivery outcomes, the
  record version and the expiry stay in the store.
- **Marking one read.** The body `{ occurrenceId }` names the occurrence the
  person saw of an entry that has one: the latest reply of a thread. The
  notification is then marked only while it still shows that occurrence. When a
  newer reply replaced it in between, the answer is `200` with the notification
  as it is, unread, so a reply the person has not seen is not marked with the
  one they saw. A request without `occurrenceId` marks whatever the notification
  shows; opening an entry sends such a request, since it shows the thread.
- **Errors.** A value that is not allowed gives `400` with
  `{ error, field, reason }`; another method on a route gives `405`; a failed
  storage request gives `500` and no part of a result.
- **Logs.** A failure is logged with the operation, the error code and the name
  of its cause. No log line holds the text of a notification, an excerpt or a
  name.

The function has a role of its own, and that role holds these permissions only:
`dynamodb:Query` on the indexes `by-created-at` and `unread-by-created-at` of
the notification store table, and `dynamodb:UpdateItem` and `dynamodb:GetItem`
on the table. `GetItem` is needed because a refused read update reads the stored
record. The function cannot create, delete or scan notifications, and it reaches
no other table, the graph or the user pool. It receives the table name in
`NOTIFICATION_STORE_TABLE`; without it every route answers `500`.

The service adds no table, index or attribute, so a deployment needs no data
migration. Records that were stored before it was deployed are listed like any
other.

### Notification ingestion

Every notification reaches the store the same way. A producer publishes a
notification request to the event bus of the platform and does nothing else: it
does not write to the store and reads no notification setting. A rule of the
bus hands each request to one writer, which writes the records.

```text
producer ── publish ──▶ event bus ── rule ──▶ writer ──▶ notification store
                              │ not handed over, or given up by the writer
                              ▼
                        dead-letter queue ──▶ alarm
```

The bus is the EventBridge bus `<project>-<environment>-events`, which every
deployment has. It is also where the platform publishes the optional
[notification events](../using-the-platform/notification-events.md) for
integrations. A request is an event with the source
`collaborative-ai-dlc.internal` and the detail type `notification.requested`;
the outbound events have another source, so a rule of an integration on that
source gets no request. The bus carries one more event of the platform for
itself, the gate notice, with the same source and the detail type
`notification.gate-pending` (see
[Gate notification records](#gate-notification-records)); the rule of the
writer does not match it.

| Module                       | Responsibility                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `notification-message.js`    | The request of a producer and the message that carries it on the bus: validation and the split into messages. No bus or storage access. |
| `notification-publisher.js`  | `createNotificationPublisher({ eventBridge })`: sends the requests of a producer to the bus.                                            |
| `notification-ingest.js`     | `createNotificationIngest({ ddb })`: the writer. Writes the records of one message.                                                     |
| `lambda/notification-ingest` | The function the rule of the bus invokes with each message. It has no route.                                                            |

**Request.** A producer says what happened and who is to be notified:

| Field                           | Meaning                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `eventType`                     | A registered type (see [Notification types and channels](#notification-types-and-channels)).                 |
| `sourceEventId`                 | The event the notification is about.                                                                         |
| `recipients`                    | The user IDs of the people to notify. Who that is, is the decision of the producer.                          |
| `projectId`                     | The space of the notification. Required, except in a display replacement.                                    |
| `intentId`, `target`, `display` | Optional, as the store defines them.                                                                         |
| `occurredAt`, `occurrenceId`    | For a type that is stored as `latest`, and only for it: the time and the ID of this occurrence of the event. |
| `action`                        | Optional. `replace-display` asks for a [display replacement](#display-replacement) and for no record.        |

A display replacement holds `eventType`, `sourceEventId`, `recipients` and the
new `display`. For a type that is stored as `latest` it holds `occurrenceId` as
well, and only a record that still shows that occurrence is changed.

`publish(requests)` checks every request before anything is sent, with the
checks of the store, so a request the writer would reject fails at its
producer. It then sends the requests as messages, each the detail of one event:
a message holds the content of a request, the version of the contract (`1`)
and at most 100 recipients; a request for more people is several messages. A
personal request without recipients is no message. A shared request instead has
`audience: "space"`, a required `projectId`, a registered space event type, and no
`recipients`. It produces one message. When the bus does not take a
message, the call fails with a `NotificationPublishError` that holds the number
of messages that were not taken. Publishing the same requests again is safe.

A publish has a deadline of 3 seconds (`NOTIFICATION_PUBLISH_TIMEOUT_MS`) for
all of its sends and every attempt of the client. A producer publishes within
a request of its own, and a bus that takes a request and does not answer must
not hold it. At the deadline the publisher aborts the send that is running,
starts no other, and fails with a `NotificationPublishError` whose cause is a
`TimeoutError`. The request timeout of the EventBridge client is no such
limit: it logs a warning and leaves the request open.

**Writer.** For each message, the writer:

1. checks the version of the message, that the type is registered and that
   the message names its space;
2. leaves out the recipients who are no longer members of the space of the
   message (`membersAmong` of the membership store, one batch read per 100
   people): a request names the members at the time it was published, and it
   can be handled much later;
3. leaves out the recipients who switched the type off (`enabledRecipients` of
   the [notification settings](#notification-settings));
4. writes one record for each remaining recipient, with `createNotification`
   or, for a type that is stored as `latest`, with `putLatestNotification`. The
   record is dated by its event, but never after the write: so a message that
   is handled late from the dead-letter queue does not show as new, and "Mark
   all as read", which reads the unread records up to the time of the click,
   reaches every record. A record that is stored once, and a shared record,
   takes the time the bus took the message. The bus gives that time to the
   second, which is enough for an event that is written once. A record of a
   type stored as `latest` takes the time of the occurrence, in milliseconds:
   two replies of the same second would tie on the time of the bus. The
   record is kept for the retention period of the platform from that date; a
   record whose period is already over is not written.

Shared requests create one record under `space#<projectId>` only when a space
destination is enabled. They use the space type registry and never enter personal
inboxes. Gates publish personal and shared requests independently.
`space.member.added` uses the committed membership revision as its event identity
for direct additions and approved access requests; role changes and migration
do not publish it.

For a display replacement, the writer calls `replaceNotificationDisplay` for
each recipient instead. It reads no setting and creates no record: a record
that was written while its type was switched on is changed whatever the
recipient chose since.

Delivery is at least once: a message can arrive twice, and a message that
failed half-way is handled again as a whole. Both are safe, because a record
that is stored once is created once, a record of the latest occurrence is
replaced by a newer occurrence only, and a display replacement gives the same
content again. The order of the messages does not matter either, with one
exception: a display replacement changes the records that are stored when it is
handled. A request for a record that was published before it and is written
after it stores its own content, so a producer publishes a display replacement
again after the time such a request can take (see
[Discussion notification records](#discussion-notification-records)).

A message that is handled late is written without its excerpt. The function
hands the writer the time of the event (`time`: when the bus took the message
from its producer), and a message that is older than 16 minutes
(`NOTIFICATION_MESSAGE_FRESH_SECONDS`), or whose event names no time, gets a
record with everything but `display.excerpt`. The excerpt quotes the source of
the notification, and a producer can only correct a record that is stored when
its display replacement is handled. The bus and the function try a message for
less than 16 minutes, so only a message that was given up and is handled again
by hand is that old. A display replacement is handled the same at any age.

A person who switches a type off stops getting records with the next message
the writer handles. A message that was published before and is still on its way
follows the setting at the time it is handled.

**Delivery and retries.** The rule `<project>-notification-ingest-<environment>`
invokes the function asynchronously, once for each message. A message is tried
in two steps:

| Step                                            | Tried for                                            | Then                           |
| ----------------------------------------------- | ---------------------------------------------------- | ------------------------------ |
| The bus cannot hand the message to the function | 5 minutes                                            | moved to the dead-letter queue |
| The function fails, or is throttled             | two more runs after a failure, 10 minutes altogether | moved to the dead-letter queue |

A message is therefore written or given up within 16 minutes, the 30-second
timeout of the function included. The dead-letter queue
`<project>-notification-ingest-dlq-<environment>` is encrypted at rest and
keeps a message for 14 days. Nothing limits how many messages are handled at
one time besides the concurrency of the account.

**Operations.** A message that was not handled logs `NotificationIngestFailed`
with the ID of the event, an error code, and the operation and the count of the
records that failed. A message that is handled after the retention period of
its records, from the dead-letter queue for example, writes none of them and
logs `NotificationRecordsExpired` with the ID of the event and their count. No
log line holds the text of a notification, an excerpt or a name. The alarm
`<project>-notification-ingest-dead-letters-<environment>` reports a message in
the dead-letter queue: its recipients have no notification. A message of that
queue holds the event of the request: as its body when the bus could not hand
it over, and as `requestPayload` of its body when the function gave it up.
After the cause is removed, invoking the function with that event, unchanged,
writes the records; nothing does so by itself. A recipient who was removed from
the space in the meantime gets none. A request that is older than 16
minutes by then is written without its excerpt (see the writer above): the
recipients get the notification, and a discussion message that was redacted in
the meantime does not get its text back. This holds for every such request,
also where nothing was redacted.

A message of a type or of a version the writer does not know fails and ends in
the dead-letter queue. A new type is therefore deployed to the writer together
with its producer, as both are part of one deployment of the platform.

### Notification delivery

A notification that is written is delivered on the channels of its recipient.
`lambda/notification-delivery` does this for every producer. It has no route:
it runs on the stream of the notification store.

```text
notification store ── stream ──▶ delivery function ──▶ channels of the recipient
                                    │         │         (notification settings)
                             in-app │         │ web-push
                                    ▼         ▼
       personal channel of the recipient     push services of the browser vendors
                    │                                      │
                    ▼                                      ▼
            open applications                   devices of the recipient
```

**What is delivered.** A record of the stream is a new notification when it is
an `INSERT`, or a `MODIFY` whose new image is unread and has no delivery
outcome: a record that a newer occurrence replaced. A read update, a delivery
update and a `REMOVE` are not, and neither is a display replacement, whose new
image has `displayReplacedAt`: taking the text of a redacted message out of a
notification does not deliver it again. A notification that has expired is left out, and
so is one whose recipient is neither a person nor its named space. For each new notification the
function asks the notification settings for the channels of the recipient
(`getDeliveryChannels` for a person, `getSpaceDeliveryDestinations` for a space)
and delivers on each of them. A type the person
switched off has no record, so nothing reaches the function for it. A channel
the settings name and the function does not deliver is left out. Every channel
gets its turn: one that fails does not keep the notification from another.

**What is sent.** A record of the stream shows a notification as it was
written, and the function can handle it later: after a failure the stream
hands the record over again, for up to 5 minutes. So the function does not
send the image of the stream. Once it knows the channels, it reads the record
as the store holds it at that time (`getNotification`, one strongly consistent
read per notification that has a channel) and sends that:

- A record that is gone or expired is not sent: the notifications of a member
  who was removed from the space are deleted.
- A record that shows another occurrence (another `createdAt` or
  `occurrenceId`) is not sent: a newer reply replaced it, and that reply has
  a record of the stream of its own.
- A record whose display content was replaced is sent as it is stored, without
  the text of the redacted message.
- A record that has a read time is not sent: the person opened the
  notification meanwhile.
- A channel that the record shows as `sent` is left out: the notification
  reached it before (see Failures).

A change that is made after that read does not reach a notification that is
already sent: a toast that is on the screen when its message is redacted stays
until it passes.

**Slack channel.** Delivery uses the installed bot token and rechecks the current
settings and destination. Personal messages require space membership and a
verified Slack account linked to the installed app and workspace. Shared
messages use the space's saved channel ID, independently of personal choices.

A conditional write sets `delivery.slack` to `failed` before sending; Slack's
confirmation changes it to `sent`. Both writes check the record's version,
expiry and occurrence. This prevents duplicate posts on replay or concurrent
delivery, but an interrupted attempt or uncertain response can lose a message.
Only explicit rate-limit refusals receive a bounded retry; Slack failures do
not replay delivery on other channels.

Admin checks and delivery share token refresh through
`lambda/shared/slack/connection.js`, using the existing revision and secret-version
guards. Permanent token failures mark the platform connection as needing attention.

**Teams channel.** Delivery uses a Bot Framework token of the connected bot and
rereads the connection right before it sends. A personal message requires space
membership, Teams among the person's channels for the type and a linked account
that matches the connected bot (`linkedTeamsAccount`); the settings item is read
with a consistent read. It opens the person's one-on-one chat with the bot
(`POST /v3/conversations` with the object ID as the member and the tenant in
`channelData`, before every message; the ID is not stored) and posts the
message to it (`POST /v3/conversations/<id>/activities`). A shared message starts a new
conversation in the space's channel. A personal record never goes to the
space's channel, and a space record never to a person.

Right before the claim, after rereading the connection, delivery computes
the destination again and stops when it changed: another channel or none for
the space, or a person who left the space, unlinked or no longer chose Teams.
As for Slack, sends to the same channel or person from one function instance
go one at a time, in order, with `TEAMS_SEND_SPACING_MS` (550 ms) after each
attempt, and each request waits at most `TEAMS_REQUEST_TIMEOUT_MS` (5 s)
([rate limits](https://learn.microsoft.com/microsoftteams/platform/bots/how-to/rate-limit)).

`delivery.teams` is claimed and recorded like `delivery.slack`. Only an
explicit rate limit (412 or 429) within two seconds is retried, once; a rate
limit comes before anything is posted, also when it answers the request that
opens the chat. A 403 to a person (`TEAMS_APP_NOT_INSTALLED_FOR_PERSON`) or
for a channel is logged and leaves the connection as it is. It usually means
that the Teams app of the bot is missing, but an administrator or the person
may also have blocked the bot: the log line names Microsoft's code
(`providerCode`) when it is one of the codes Microsoft documents for these
refusals. `InvalidBotApiHost`, a tenant in a government cloud, marks the
channel `error` (`TEAMS_CLOUD_NOT_SUPPORTED`). Failure log lines say whether
the destination was a `space` or a `person`, never which one.

**In-app channel.** The notification is sent to the personal channel of the
recipient on the application WebSocket. The message holds the entry the inbox
returns for the same record (`lambda/shared/notification-entry.js`, which the
notification service uses as well):

```json
{
  "action": "notification",
  "notification": {
    "notificationId": "…",
    "eventType": "discussion.mention",
    "projectId": "…",
    "createdAt": 1800000000000,
    "text": "Ada Lovelace mentioned you",
    "excerpt": "…",
    "link": "/space/<projectId>/intent/<intentId>?discussion=<discussionId>"
  }
}
```

Delivery in the application is best effort. A person who has no application
open gets nothing on this channel: the notification is in the inbox. The
function records that it was sent (see Failures), also when the person had no
application open, and never changes the read state.

**Browser push channel.** The notification is sent as one Web Push message to
each device of the recipient (`lambda/notification-delivery/web-push.js`; see
[Browser push](#browser-push) for the devices and the key pair). A person
without a device costs one query and nothing else. The message holds what the
service worker shows:

```json
{
  "notificationId": "…",
  "eventType": "discussion.mention",
  "createdAt": 1800000000000,
  "title": "Ada Lovelace mentioned you",
  "body": "…",
  "link": "/space/<projectId>/intent/<intentId>?discussion=<discussionId>"
}
```

`title` is the line the inbox shows, 120 characters at most, and `body` the
excerpt, 240 at most. The message is encrypted for the browser of the device
(`aes128gcm`) and signed with the key pair of the platform; the maintained
`web-push` library builds the request, and the function sends it. A push
service passes the message on and cannot read it. It keeps a message for a
device that is offline for a day at most, and one message per notification: a
newer occurrence replaces the one before it. A message that was sent is not
taken back: when the discussion message is redacted afterwards, the text leaves
the record and the inbox, and a device shows it until the notification is
dismissed there.

What a push service answers decides what happens to a device:

| Answer                              | Outcome                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| `2xx`                               | Accepted: the message is on its way.                                                    |
| `404`, `410`                        | The browser dropped the subscription: the device is removed, and only it.               |
| `429`, `5xx`, a request that failed | The device is tried once more after 2 seconds, in the same invocation. That try stands. |
| no answer in 5 s                    | Left: waiting a second time would hold back the notifications after this one.           |
| anything else                       | Refused: left, as trying again would not help.                                          |

A push service also answers `410` for the first seconds of a new subscription
(seen with Chrome: `410` right after the browser subscribed, accepted five
seconds later). So a device that was registered within the last minute is not
removed on such an answer: it is kept and tried once more, like a device that
asked to be tried later.

A device that was not reached is logged and left: the notification is in the
inbox. What a push service says never hands the notification back to the
stream. The stream would deliver it again to the devices that have the
message, and a browser shows a notification again that the person
dismissed or opened: it replaces a notification of the same ID and time only
while that one is on the screen. For the same reason nothing fails once a
message was sent: a device that could not be removed stays and is removed with
a later notification. With both tries a notification takes 12 seconds at most.
As for the in-app channel, the function records that it was sent.

The function works with the key pair it read last for five minutes. When the
halves do not belong together or a device holds another public key, a pair was
generated meanwhile and both halves are read again. A message is never signed
with a private key that does not belong to the public key in force: without a
pair nothing is sent, and with halves that still do not fit nothing is sent
either. Each notification then logs `NotificationPushKeyMismatch` until a
Platform Admin generates a new pair; trying the notification again would not
bring the key. A request follows no redirect. When a device was not accepted,
one line `NotificationPushOutcome` holds the number of devices per outcome, the
number of devices that could not be removed and, for each device that was not
accepted, the host of the push service and its status or the name of the error.

**Personal channel.** `user:<userId>` is a channel of the application WebSocket
next to `intent:<intentId>`. It carries what is meant for one person, on
whatever page that person is.

- `POST /users/me/realtime-token` issues the scope token of the channel of the
  caller: `{ token, exp, scopes: ["user:<userId>"] }`. The discussions function
  serves it, as it serves the other realtime tokens. The request names no
  person, and the token needs no membership: its scope is the identity of the
  caller.
- The connection function admits a connection to `user:<userId>` only with a
  token that holds this scope and was issued to the authenticated caller.
  Nobody joins the channel of another person.
- `sendToPersonalChannel(userId, payload)` in `lambda/shared/ws-fanout.js`
  sends to the live connections of the channel and resolves to their number. It
  rejects when the connections cannot be read. A connection that is gone, or
  whose scope token has expired, is left out.

**In the application.** While a person is signed in, the application holds the
connection of the personal channel on a socket of its own; the socket of the
intent page follows that page. `NotificationToasts`, mounted in the shell, shows
each delivered entry as a toast for 8 seconds, three at most, and reloads the
count and the list of the bell at once. **Open** leads to the link of the entry
and marks the notification read, as opening it in the list does. Dismissing a
toast, or letting it pass, leaves the notification unread. An occurrence
(notification ID, `createdAt` and `occurrenceId`) is shown once; a newer reply
takes the place of the toast of the earlier one. The application keeps the
last occurrence it received of a notification and leaves out an earlier one
that arrives after it, in the order of the store: by `createdAt` and, at the
same time, by `occurrenceId`.

**Failures.** The function answers a batch of the stream with the records that
failed. A record fails when the settings, the notification, the connections,
the devices or the key pair cannot be read. A connection that does not take
the message fails nothing, and neither does what a push service answers. The
stream is read again from the first record that failed: that record, and every
record after it in the batch, which the function may have delivered already. A
function error (a timeout) splits the batch in two and hands each half over
again. So once the
notification was sent in the application or as browser push, the function
records it on the notification (`recordNotificationDelivery` with the status
`sent` and the occurrence it sent), and a record that comes back is sent only
on the channels without that entry; Slack claims its channel before it posts
(see Slack channel). Each entry is one write, and the store has one more
`MODIFY` on its stream. The event source mapping has a filter that drops it,
and a read or a replaced display, before it reaches the function
(`terraform/modules/api/lambda/notification-delivery-stream-filters.json`):
only a created record and a newer occurrence invoke the function. A write
the store refuses because the record changed (a newer occurrence replaced it, or it
expired) is left alone. When the write fails, the notification still counts as
delivered and
`NotificationDeliveryNotRecorded` is logged with the channel: failing the record
would send it again on every channel. A channel can still get a notification
twice when its entry is missing and the record comes back: the entry could not
be written, or the function stopped (a timeout) between the send and the write.
The application shows a notification once, however often it arrives.
A record that keeps failing would hold back every record after it, and a toast
or a push notification is of use for a short time only: a record is tried
again 3 times at most, for 5 minutes at most, and is then left out. Each
failure logs
`NotificationDeliveryFailed` with the sequence number of the record and the name
and code of the error. No log line holds the text of a notification, an excerpt,
a name, an endpoint or a key.

**Operations.** A batch of records that is left out is described in the
dead-letter queue `<project>-notification-delivery-dlq-<environment>`: the
shard and the range of sequence numbers, not the records. The stream keeps
the records for 24 hours, so a message cannot be replayed later. The queue
keeps a message for 4 days and is encrypted with the key of SQS. Its alarm
counts the messages sent to the queue: each batch that is left out raises it
again, and it clears by itself. Alarms, which notify `alarm_actions` like
every alarm of the platform:

| Alarm (`<project>-notification-…-<environment>`) | Raised when                                                                                                                                   |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivery-dead-letters`                          | A message is sent to the dead-letter queue: its recipients got no toast and no push notification.                                             |
| `delivery-failed`                                | `NotificationDeliveryFailed` is logged in 2 of 3 periods of 5 minutes: failures go on.                                                        |
| `delivery-not-recorded`                          | `NotificationDeliveryNotRecorded` is logged: that channel may get the notification twice.                                                     |
| `slack-failed`                                   | `NotificationSlackFailed` is logged: that Slack message is lost, and is not tried again.                                                      |
| `slack-connection-failed`                        | `NotificationSlackConnectionFailed` is logged: the Slack connection could not be used, so that Slack message is lost, and is not tried again. |
| `delivery-errors`                                | A whole batch failed (an error or a timeout of the function).                                                                                 |
| `delivery-iterator-age`                          | The function is behind the stream by more than half of the age at which a record is left out (300 seconds), that is 150 seconds.              |

A single `NotificationDeliveryFailed` is passing: the record is tried again
and is often delivered then. A notification that is actually left out raises
`delivery-dead-letters`, and a batch that fails as a whole raises
`delivery-errors`. The log lines are counted in the namespace
`<project>/Notifications/<environment>`.

Four of the log lines with an alarm are warnings:
`NotificationDeliveryNotRecorded`, `NotificationSlackFailed`,
`NotificationSlackConnectionFailed` and `GatePendingNoticeNotPublished`.
Their alarms need `powertools_log_level` at `WARN` or below: with `ERROR` or
`CRITICAL` these lines are not written and their alarms stay quiet. `SILENT`
quiets every alarm of a log line, the errors included. The alarms of the
queue, the failed batches and the iterator age do not depend on the level.

The function starts at the end of the stream (`LATEST`): a notification that
was written before the function was deployed is in the inbox and is not
delivered.

### Discussion notification records

The discussions service (`lambda/discussions/notifications.js`) publishes the
notification requests of each saved message of an intent discussion.
Sprint-scoped (v1) threads are read-only and give none. The notifications do
not depend on who is connected.

| Request | Type                 | Source event ID                                 | Recipients                                                                           |
| ------- | -------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| mention | `discussion.mention` | `discussion.mention:<discussionId>:<messageId>` | Every member of the space the message mentions, except its author.                   |
| reply   | `discussion.reply`   | `discussion.reply:<discussionId>`               | Every member of the space who is not the author and is not mentioned in the message. |

- Both types are taken from the registry of notification types. A mention is
  stored once per message; a reply is stored as the latest occurrence, one
  record per member and thread, with the message ID as `occurrenceId`. Message
  IDs are unique within a discussion only, so both source event IDs name the
  discussion.
- The service decides the recipients and nothing else. Whether a recipient gets
  the record is decided by the writer, from the notification settings of that
  person: a member who switched mentions off gets no record for a message that
  mentions them, also not a reply record.
- A mention record belongs to one message and is never changed by a later
  message. The reply record of a member always shows the latest reply of the
  thread that did not mention that member; a newer reply makes it unread again.
- A completed Quorum answer is a reply for every member of the space, the
  member who asked included. Its time is the time the answer was completed,
  which the agent runtime stores with the answer (`assist_completed_at` on the
  message) apart from its last update. A redaction changes the last update, not
  that time, so a redacted answer whose requests are published later does not
  replace a newer reply and is not unread again. An answer of a runtime from
  before the time was stored counts from its last update, and from the time it
  was asked for once it is redacted. A failed answer gives no request.
- Members are the members of the space when the requests are published. A
  mention of the author, of somebody who is not a member, or a repeated mention
  adds nothing.
- Each request has `projectId`, `intentId`,
  `target = { discussionId, messageId, entityType, entityId }` and
  `display = { authorName, excerpt }`. The excerpt is the text up to 140
  characters, then `…`; the file names when the message has no text. A redacted
  message gives a request without an excerpt.

**Redaction.** Redacting a message also takes its text out of the records. The
service publishes two display replacements (see
[Notification ingestion](#notification-ingestion)) with
`display = { authorName }`: one for the mention record of everybody the message
mentions, and one for the reply record of every member of the space, with the
message ID as `occurrenceId`, so a reply record that shows a later reply is not
touched. A redaction has a marker of its own
(`lockId = notify-redaction:<discussionId>:<messageId>`), put before the message
is redacted; when it cannot be written, the redaction fails and nothing is
purged. The redact request publishes the replacements right after the message
is redacted, and answers as before whatever happens to them.

The bus does not keep the order of its events, and a request that was
published before the redaction, with the text, can still be on its way to the
writer. The marker therefore stays until the replacements were published once
more, at least 20 minutes after the redaction: a request is written or given up
within 16 minutes (see [Notification ingestion](#notification-ingestion)). The
replacements are not given up: when the bus did not take them, the marker stays
and the recovery pass publishes them, again while the bus fails, and once more
after the 20 minutes. A request from before the redaction that was given up and is
handled after the last replacement, as an event of the dead-letter queue that
the function is invoked with, is older than 16 minutes by then: the writer
stores it without the excerpt.

A member who was removed from the space has no record of it any more (see
[Records of a removed member](#records-of-a-removed-member)).

One case is not covered and keeps the excerpt until the record expires: the
reply record of a person who was not mentioned and is no longer a member of the
space without having been removed from it, a deleted user for example, is not
reached.

**Durability.** Before a message is written, the service puts a marker in the
discussion locks table (`lockId = notify:<discussionId>:<messageId>`, no
expiry). When the marker cannot be written, the post fails and no message is
saved. After the message is saved and broadcast, the same request publishes the
notification requests and deletes the marker. The post answers as before
whatever happens to the requests.

Publishing the requests of a message is best effort and is tried once. A bus
that does not answer holds the post for the deadline of the publish (see
[Notification ingestion](#notification-ingestion)) and no longer. Requests the
bus did not take, or did not answer for by the deadline, are given up: the
failure is logged, the marker is deleted all the same, and the recipients get
no notification for that message. What the bus took is tried by the bus and
the function from there on, and the dead-letter queue holds what they give up.

A marker that is still there is settled by the recovery pass: the request
ended before it published (a crash, the timeout of the function), or it could
not read the message or the members. EventBridge invokes the discussions
function every minute with `{ "source": "discussion-notification-recovery" }`.
The pass queries the index `pending-notifications` of the locks table
(`pendingNotification`, `dueAt`) for the markers that are due, reads each
message and the members again, publishes the requests and deletes the marker.
It publishes once as well: requests the bus does not take are given up, and
the marker is deleted. A marker is due 120 seconds after it was put. After a
pass that could not read the message, it is due again after 30 seconds,
doubling up to 15 minutes. Publishing the requests again is safe.

A Quorum answer is completed outside the discussions service, so its requests
are always published by the recovery pass: at the first pass after the answer
is complete and its marker is due. The marker of an answer that is still
running an hour after it was put is deleted with the warning
`DiscussionNotificationAnswerAbandoned`.

A message that is gone when the requests are published gives none, and its
marker is deleted. Messages saved before the feature was deployed have no
marker and get no notification.

**Operations.** Each completed pass logs `DiscussionNotificationRecoveryCompleted`
with the counts `due`, `cleared` and `rearmed`. An alarm reports 15 minutes
without a completed pass. A publish that failed logs
`DiscussionNotificationPublishFailed` and a failed pass
`DiscussionNotificationRecoveryFailed`. The entry of a failed publish names the
message and says with `dropped` what follows: `true` when the requests are
given up, as those of a message are, and `false` when a later pass publishes
them again, as it does for a redaction. A request the checks reject is logged
the same way with `rejected: true`, and its marker is deleted: publishing it
again would fail again. No log line of the service holds message text, an
excerpt or a name. Without `NOTIFICATION_REQUEST_BUS` the service puts no
marker and publishes nothing. A `DiscussionNotificationPublishFailed` with
`dropped: true` raises the alarm
`<project>-notification-discussion-publish-failed-<environment>`. One with
`dropped: false`, the requests of a redaction that a later pass publishes
again, raises `<project>-notification-discussion-redaction-publish-failed-<environment>`
when it is logged in 2 of 9 periods of 5 minutes: until those requests are
published, the notification records still hold an excerpt of the redacted
text. The pass tries them again with no limit, about 16 minutes apart (more
while many markers are due), so the alarm stays raised while the failures go
on and clears about 30 minutes after the last one; check the event bus of the
platform and the logs of the discussions function. An entry of a failed step
of the pass (`operation` `read`, `rearmMarker` or `clearMarker`) has no
`dropped` and raises neither alarm.

### Gate notification records

The intents service (`lambda/intents/gate-notifications.js`) publishes the
notification request of a gate of an intent that waits for a person: one
request per gate, for the people who may act on it.

```text
orchestrator ── gate notice ──▶ event bus ── rule ──▶ intents function ── notification request ──▶ event bus ──▶ writer
```

**Gate notice.** The orchestrator does not decide who is notified. When a run
parks on a gate, it publishes a gate notice to the event bus of the platform
(`lambda/shared/gate-pending-notice.js`): an event with the source
`collaborative-ai-dlc.internal`, the detail type `notification.gate-pending`
and the detail `{ version: 1, projectId, intentId, executionId, humanTaskId }`.
A notice names the gate and holds nothing of it. It is not the outbound
[`gate.pending` event](../using-the-platform/notification-events.md), which has
the source of the deployment and is published only where that feed is enabled.

The notice is published inside the durable step that already tells the outside
that the gate waits, so it adds no operation to a run and is not published
again at replay:

| Gate                                                                                 | Step                                | Published                                                                                                          |
| ------------------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| A question or a checkpoint of an agent                                               | `gate-answered-early-<humanTaskId>` | When the stage has parked and the gate is still unanswered: after the park grace of the runtime, about 12 seconds. |
| A gate the engine raises (stage review, section gates, the gates of a native intent) | `gate-open-<name>`                  | When the gate opens.                                                                                               |

Publishing takes 2 seconds at most and never fails the step: a gate opens
whether or not somebody is told. A notice the bus did not take is logged
(`GatePendingNoticeNotPublished`, with the IDs of the gate) and is not
published later.

**Request.** A rule of the bus (`<project>-gate-notifications-<environment>`)
hands each notice to the intents function, which reads the gate and the intent
again and publishes the request:

| Gate needs                                             | Type            | Source event ID                    | Recipients                              |
| ------------------------------------------------------ | --------------- | ---------------------------------- | --------------------------------------- |
| an answer to a question of an agent                    | `gate.question` | `gate:<executionId>:<humanTaskId>` | The members who may decide on the gate. |
| a review, an approval or another decision (`approval`) | `gate.approval` | `gate:<executionId>:<humanTaskId>` | The members who may decide on the gate. |

- The split is the `need` of the outbound `gate.pending` event (`gateNeed`): a
  `question` gate that is not a checkpoint needs an answer, every other gate a
  decision.
- The recipients are the members for whom the answer route would accept a
  decision at that moment. One module holds both questions,
  `lambda/intents/gate-access.js`: `mayActOnGate` for one member (the answer
  and edit routes) and `whoMayActOnGate` for the members of the space (the
  notification). While business roles are not enforced in the space, they are
  every Owner and Member. While they are, the stage of the gate names them:
  its Decision Makers; its Contributors when no member is one; the Owners when
  no member is either. For a stage without a role mapping, a workflow version
  from before stage permissions and a native intent they are every Owner and
  Member. For a gate of a section they are the Owners and the Members who may
  decide for every stage the gate affects. A Viewer is never one of them.
- The person who started the intent is a recipient only as one of those
  members. Nobody is left out as the author: a gate has none.
- Each request has `projectId`, `intentId`, `target = { humanTaskId }` and
  `display = { intentTitle, excerpt, questionCount }`: the title of the intent
  up to 80 characters and the prompt of the gate up to 140, on one line, then
  `…`. For a question of an agent that text is its first question. Either is
  left out when it is empty. `questionCount` is the number of questions as
  text, and only a `gate.question` request whose gate asks more than one has
  it: one gate gives one record, however many questions it asks.
- Whether a recipient gets the record is decided by the writer, from the
  notification settings of that person and their membership.
- A gate that is not `pending` when the notice is handled gives no request,
  and neither does a notice whose intent is gone or belongs to another space.

**What a record does not follow.** A record is stored once per gate and member
and is not changed afterwards:

- It stays, unread, when somebody else answers the gate and when a rewind or a
  cancellation supersedes it. Taking it back needs an action the writer does
  not have yet.
- The recipients are the people who may decide when the notice is handled. A
  member who gets the role, or joins the space, afterwards is not notified
  about a gate that already waits.
- There is no reminder for a gate that stays open.

**Durability.** The notice is best effort on the side of the orchestrator and
tried again from the bus on: the bus tries for an hour to hand a notice to the
function; an invocation that fails (a read, the bus) ends with an error, and
Lambda invokes the function twice more. A notice that is given up is in the
dead-letter queue of the intents function
(`<project>-intents-attachment-events-dlq-<environment>`), which the function
shares with its attachment events and its scheduled runs; the alarm
`<project>-intents-dead-letters-<environment>` turns on while it holds a
message. Handling a notice
twice is safe: the request names the same source event, and the writer creates
each record once.

**Operations.** A handled notice logs `GateNotificationsRequested` with the IDs
of the gate and the number of recipients, and a failed one
`GateNotificationsFailed` with the name and code of the error. A request the
checks reject is logged the same way with `rejected: true` and is not tried
again, and a notice of a version the function does not read logs
`GateNotificationNoticeRejected`. No log line holds a question, a prompt or a
title. Without `NOTIFICATION_REQUEST_BUS` the orchestrator publishes no notice.
Each of `GatePendingNoticeNotPublished`, `GateNotificationsFailed` with
`rejected: true` and `GateNotificationNoticeRejected` raises an alarm
(`<project>-notification-gate-notice-not-published-<environment>`,
`-gate-notifications-failed-` and `-gate-notice-rejected-`), counted in the
namespace `<project>/Notifications/<environment>`. A `GateNotificationsFailed`
without `rejected: true` is tried again and does not raise it.

### Permissions

Two Lambdas have the table name (`NOTIFICATION_STORE_TABLE`) and a permission
on the table:

- The writer of the notification requests (`lambda/notification-ingest`)
  writes: `dynamodb:PutItem` and `dynamodb:GetItem`, for create and put latest,
  and `dynamodb:UpdateItem`, for a display replacement. It cannot delete, query
  or scan the store. It may `dynamodb:GetItem` and `dynamodb:BatchGetItem` on
  the notification settings table, `dynamodb:BatchGetItem` on the access
  table (`ACCESS_TABLE`), for the membership of the recipients, and send a
  message it gave up to the dead-letter queue (`sqs:SendMessage`). It holds no other permission, and none
  on the bus: only the rule of the bus may invoke it.
- The notification function reads and records the read state: `dynamodb:Query`
  on the two indexes, and `dynamodb:UpdateItem` and `dynamodb:GetItem` on the
  table (see [Notification service](#notification-service)). It cannot create,
  delete or scan.
- The users function has `dynamodb:Query` and `dynamodb:DeleteItem`, for the
  records of a removed member. It cannot write a record, and reaches neither
  the indexes nor the stream.

The delivery function (`lambda/notification-delivery`) reads the stream of the
table (`dynamodb:DescribeStream`, `dynamodb:GetRecords`,
`dynamodb:GetShardIterator` and `dynamodb:ListStreams` on the streams of the
table) and the record of a notification it is about to send (`dynamodb:GetItem`
on the table). It also has `dynamodb:UpdateItem` to reserve and finish Slack
attempts and to record the in-app and browser push channels a notification was
sent on. It cannot delete records or reach the indexes. It may `dynamodb:GetItem` on the notification settings table,
`dynamodb:Query` and `dynamodb:DeleteItem` on the items of people in that
table (for the devices of browser push), `ssm:GetParameter` on the parameter of
the private key of browser push, `dynamodb:Query` on the index `DocumentIdIndex`
of the connections table, and `execute-api:ManageConnections` on the application
WebSocket API. Slack adds `dynamodb:GetItem` on space memberships, conditional
`dynamodb:UpdateItem` on the platform settings partition, read access to both
Slack secrets and write access only to the token secret. `PLATFORM_URL` supplies
the trusted message-link origin. Browser push and Slack need public HTTPS egress;
in the `public-egress` and `all` VPC profiles the private subnets must provide it.

A producer needs `events:PutEvents` on the bus and the name of the bus in
`NOTIFICATION_REQUEST_BUS`, and no permission on the store or on the
notification settings. The discussions, intents and users functions are
the producers today. The orchestrator has `events:PutEvents` on the bus as
well, for the gate notice, and holds no permission on memberships, business
roles or sign-in claims: the intents function works out who may act on a gate.

A further caller needs:

| Operation          | Actions                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------- |
| create, put latest | `dynamodb:PutItem`, `dynamodb:GetItem` on the table                                      |
| replace display    | `dynamodb:UpdateItem` on the table                                                       |
| get                | `dynamodb:GetItem` on the table                                                          |
| list, count unread | `dynamodb:Query` on the indexes of the table (`<table>/index/*`)                         |
| mark read          | `dynamodb:UpdateItem`, `dynamodb:GetItem` on the table                                   |
| mark all read      | `dynamodb:Query` on the index `unread-by-created-at`, `dynamodb:UpdateItem` on the table |
| record delivery    | `dynamodb:UpdateItem` on the table                                                       |
| delete project     | `dynamodb:Query`, `dynamodb:DeleteItem` on the table                                     |
