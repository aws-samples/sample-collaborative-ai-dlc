# Workflows and Building Blocks

The AI-DLC methodology is not hard-coded into the platform. It is imported as data — a library of **building blocks** — and composed into executable **workflows**. This page explains the model; for the hands-on authoring guide see [Managing workflows](../using-the-platform/workflows.md).

## Building blocks

A **block** is the atomic, editable unit of the methodology. There are nine block types, mirroring the upstream [AI-DLC source](https://github.com/awslabs/aidlc-workflows):

| Type          | What it is                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stage**     | The atomic unit of work. Declares its phase, execution mode, lead/support agents, the artifacts it produces/consumes/requires, its sensors, reviewer, and human-validation gate |
| **Agent**     | A domain-expert persona (lead, support, or reviewer) with optional model override and examples                                                                                  |
| **Scope**     | A run profile — e.g. feature, bugfix, greenfield. Decides which stages execute for a given intent                                                                               |
| **Rule**      | A layered guardrail on the chain `org → team → team-learnings → project → project-learnings → phase → stage` (the `project` layers apply to the space)                          |
| **Sensor**    | A deterministic post-stage check: a command plus file-glob matches, backed by an executable script                                                                              |
| **Artifact**  | A named output that wires stages together (produces → consumes); derived from the stage graph so it can't drift                                                                 |
| **Knowledge** | A methodology corpus attached to an agent (or shared); team-tier knowledge is accrued at runtime                                                                                |
| **Skill**     | A user-invocable runner pack                                                                                                                                                    |
| **Template**  | An authored scaffold                                                                                                                                                            |

Phases are not a block type — they are defined inline on each workflow's phase tree.

### The SYSTEM baseline and your library

Blocks live in two ownership namespaces:

- **SYSTEM** — the vendor baseline imported from the upstream AI-DLC repository at a **pinned commit** (`aidlc_repo_ref` in the Terraform variables). Read-only in the API and UI (shown with a lock badge); replaced wholesale when an operator re-seeds against a new upstream ref.
- **Default (user library)** — everything created or forked in the app. A user copy of a block **shadows** the SYSTEM block with the same id, so you can tailor a stage prompt or an agent persona without forking the whole methodology.

Because the baseline is commit-pinned, the platform inherits upstream methodology improvements by re-pinning the ref and re-seeding — your forks are never touched.

## Workflows

A **workflow** composes blocks into an executable plan. It consists of:

- An inline **phase tree** — nestable, ordered phases that group stages for humans (progress bars, diagrams).
- One **placement** per stage — its home phase, Decision Maker/Contributor roles, and a **scope membership** map: for each scope, `EXECUTE` or `SKIP`.
- **Rule references** per layer of the rule chain.

Every mutation writes an immutable version snapshot. When an intent starts, it **pins the exact workflow version**, so a running intent is never affected by later edits. Stage responsibility defaults are copied into new placements; later block edits leave existing assignments unchanged. Each version stores its responsibilities as a role-based policy: who may edit or decide depends on a member's space role and business roles, never on the individual member.

See the [blocks and workflows data model](data-model.md#dynamodb-blocks-and-workflows-model)
for the DynamoDB partition, versioning, and S3-reference structure.

### Scopes gate execution

Scope membership is the single execution gate: when an intent starts with scope `bugfix`, the run projects the workflow onto that scope and executes only the placements marked `EXECUTE` for it. This is what lets one workflow serve a two-stage bugfix and a thirty-stage greenfield build.

The platform protects authors from dead configurations:

- A new placement defaults its scope membership from the SYSTEM baseline's placement for the same stage.
- A placement with no `EXECUTE` in any scope can never run — the composer badges it ("No scope — never runs") and the plan builder emits a warning.

### Compiled views

The API serves compiled projections of a workflow that both the composer and the intent UI consume:

- The **scope grid** — which stages execute in which scope.
- The **stage graph** — produces/consumes and requires edges, with cycle and orphan detection.
- The **autonomy profile** — per-stage human-gating roll-up.
- The **rule stack** — the layered rules applicable per stage.

## Verification: three orthogonal axes

Every stage carries three independent safety nets:

1. **Sensors** — deterministic checks (advisory or blocking) run by the engine after the stage exits. A blocking sensor failure fails the stage.
2. **Reviewer** — an LLM-judged reviewer agent that renders a READY / NOT-READY verdict in a clean-room pass, with a bounded iteration count.
   In a unit lane the reviewer judges the lane only on what its author may change. A finding whose required action is a change to another unit or a shared contract goes in a separate `crossUnitFindings` field of `submit_review`, naming the owner of each. These are recorded on the review and on the timeline (`v2.review.cross_unit`) for the human, and are not counted towards the verdict or sent to the author in a repair round. They are shown in full, newest first, in an advisory "Findings for other units" section of the stage details, which is where a lane without a validation gate is read, and of the stage review when the stage has a gate (open by default, even when the verdict is READY). The timeline entry is an attention item carrying a bounded excerpt that expands to the complete report. Reviews outside a lane have no such field.
3. **Human validation** — an approval gate, required by default on every non-init stage. The run parks at zero compute until a human answers.

Reviewer criteria follow the intent's resolved scope, including custom grids and recorded stage skips. Inputs whose producers are skipped are listed separately as not produced in this scope. Their absence may be recorded as an informational finding, but does not count toward READY / NOT-READY or require a repair round. Missing inputs from producers that execute and defects in required stage outputs still count toward the verdict.

When user-story or unit planning is skipped, the corresponding requirement-to-story or story-to-unit coverage checks are not applicable. A stage running without units because unit planning was skipped does not require unit-scoped `traceability.json` evidence edges. The reviewer checks the in-scope requirement IDs cited in the plan and summary against the produced artifacts, code, and tests; missing or incorrect implementation remains a defect.

Sensors receive explicit changed-file provenance. Known changes are normalized to
workspace-relative paths once at the Git boundary, including both endpoints of a
rename. Git paths are repository-relative even when they start with the checkout
directory's name. Project-scoped checks inspect every matching file in affected
projects. Failed committed-file enumeration is unknown; a pre-commit directory
listing cannot establish the exact changed files. Unknown provenance retains its
reason and widens inspection rather than becoming an empty change list. Harness
failures and invalid successful JSON output are inconclusive and hold an applicable
blocking sensor. Diagnostics are bounded and redacted before they are recorded.

Release-pinned write sensors inspect the stage attempt's changes, including ensemble
lead drafts, parked legs and checkpoint repairs. A clean final commit result does
not discard earlier changes or unknown provenance. Gate sensors run after reviewer
repairs and inspect all existing matching deliverables, even when the attempt's
change list is empty.
An incomplete workspace scan cannot prove that a blocking sensor is inapplicable.

For a code-generation stage with configured repositories, a known empty change
list raises `code_generation_no_changes`, even if the CLI exits successfully and
the reviewer returns READY. A release-pinned stage with its own human validation
gate presents a blocking finding: the human can request changes or choose
**override-and-approve** with a recorded reason. Plain approval and automatic
approval are withheld. This allows an intentional no-op after a loop-back or
guided rewind, where earlier implementation remains on the branch but the reset
cleared its commit references. Accepting the finding lets build-and-test run again.
Validation revisions from **request-changes** belong to the same attempt: changes
from an earlier round count, so a later round that only clarifies an artifact or
answers a question can still offer plain approval. If every round is known empty,
the finding remains; requesting changes alone does not waive it. Other findings
and checkpoint requirements are still evaluated for the current round.
Unit lanes initially fail this check and open their unit retry gate. An owner can
choose **override-and-approve**, with a required reason explaining why the existing
implementation is sufficient (for example, after a rewind or when a dependency
already delivered the work). The gate records the decision and reruns the stage
allowing no new changes; its reviewer, sensors, and delivery checks still apply.
The override applies to that whole retry attempt, including pauses for questions
or plan approval and their resumes. The agent receives the recorded reason and
continues verification without being asked to create an unnecessary edit. The
retry event records the approver identity, reason and gate ID; accepting the empty
result also logs the approver identity and gate ID. Plain retry and request-changes
do not waive the check, and a subsequent failure requires a new decision.

Review-feedback batches on an existing pull request may complete without new
changes, such as when answering a question or an already-addressed comment.
Unpinned or ungated stages outside unit lanes still fail; retrying or rewinding
them without new repository changes will fail again.

The runtime delegates a no-change result to a validation gate only when the
invoking orchestrator explicitly advertises support. During a mixed-version
deployment, an older dispatch to the new runtime fails closed with guidance to
update the orchestrator and rewind the stage for a new dispatch. No deployment
order assumption is needed, and previously checkpointed dispatches retain their
original payload.

The engine identifies code generation
from the stage's declared `code-generation-plan` output, as it does for construction
loop-back targets. It checks after reviewer repairs and includes commits retained
from parked legs and ensemble drafts. Changes in one repository are sufficient;
every repository need not change. Graph artifacts, metrics and approval alone are
not repository changes. Pending questions still park normally. Unknown Git
provenance retains the sensor handling described above and is not classified as
zero changes.

## Parallel construction

Construction stages that are marked to run **per unit of work** form a parallel section. At the fan-out point, the methodology's own unit-of-work dependency DAG — produced by an inception stage whose review gate doubles as the fan-out approval (the approve answer may re-pick the walking skeleton or adjust the per-unit skip matrix) — becomes the schedule:

- Each unit runs as a **lane**: its own agent session, its own workspace, its own git branch.
- A lane starts only when the lanes it depends on have merged.
- The first lane is the **walking skeleton**: it runs solo, with a mandatory approval gate, before the rest fan out. Requesting changes at that gate re-runs the skeleton lane with your feedback and asks again — it never kills the run.
- After the skeleton, you choose the autonomy level once: continue fully autonomously, or gate every batch. Batch gates work the same way: approve, or request changes to revise the batch (after three revision cycles an accept-as-is option appears, mirroring the upstream methodology's escape hatch).
- Completed lanes are merged back into the intent branch by the engine — serialized, deterministic, in dependency-safe order. Merge conflicts trigger a scoped conflict-resolution stage; a failed lane stage first asks whether to retry it, and a lane left failed blocks only its dependents and surfaces a retry / skip / abort gate.

The scheduling is entirely deterministic — no LLM decides what runs when. Concurrency is capped by the space's `maxParallelUnits` setting.

## Where this lives in the product

- **[Managing workflows](../using-the-platform/workflows.md)** — the block library and the visual workflow composer (platform administrators).
- **[Creating intents](../using-the-platform/creating-intents.md)** — where scope selection meets the workflow.
- **[Execution model](execution.md)** — how the compiled plan actually runs.
