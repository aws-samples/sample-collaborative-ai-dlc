# Managing Workflows

Platform administrators can tailor the methodology: fork building blocks, edit stage prompts, and compose custom workflows in a visual composer. This page is the hands-on guide; for the underlying model see [Workflows and building blocks](../concepts/workflows-and-blocks.md).

!!! note "Requires the platform-admin role"

    The **Workflows** entry in the sidebar, the block library, and all workflow/block mutations require platform-administrator access. AWS uses the Cognito `platform-admin` group — see [Setup](../getting-started/setup.md#bootstrap-the-first-platform-administrator). The code-only Azure profile uses its configured Entra application role; see [Azure platform adapters](../development/azure-platform.md). A space Owner is not automatically a platform administrator. Reading workflows and blocks is open to authenticated users.

## The block library

**Workflows → Blocks** opens the library, tabbed by block type: stages, agents, scopes, rules, sensors, artifacts, knowledge, skills, and templates.

- **SYSTEM blocks** (the imported AI-DLC baseline) are read-only and marked with a lock badge. They are pinned to an upstream commit and replaced only when an operator re-seeds.
- **Forking** a SYSTEM block creates an editable copy in the shared user library. The copy **shadows** the SYSTEM block of the same id — every workflow that references the id picks up your version.
- **Creating** a block from scratch works the same way; the stage editor covers the prompt body, phase, execution mode, lead/support agents, artifacts, sensors, reviewer, human-validation flag, and Decision Maker/Contributor roles in the **Responsibilities** tab.

Editing a block affects future intents only — running intents pinned an earlier workflow version.

### Release blocks

With AI-DLC release pinning on, new intents run the stable release's blocks in place of the SYSTEM baseline. The library shows that release's blocks of the current type below your own, read-only and labelled with the release id; open one to read it. A library block with the same id replaces the release's in pinned intents, and is flagged. The stage editor's pickers include the release's agents, artifacts, sensors and stages, labelled by source, so a custom stage can name a release agent. See [release contents](../concepts/aidlc-release-compatibility.md#release-contents-in-the-authoring-ui).

## The workflow list

**Workflows** lists all workflows. The SYSTEM default (`aidlc-v2`) is read-only; creating your own offers two paths:

- **Start blank** — an empty phase tree to build up.
- **Fork an existing workflow** — reuse its phase tree and placements as a starting point (forked workflows show their origin).

Workflow ids are kebab-case. Deleting a workflow never touches library blocks.

## The composer

Opening a workflow launches the **composer**:

### Phase lanes

The workflow renders as horizontal **phase lanes**, one per phase in the tree. You can:

- Add, rename, reorder, and remove phases (or apply the default phase skeleton).
- Drag stages between lanes and reorder them within a lane.
- Add stages from the **block palette** — a searchable popover over the stage library, with shortcuts to create a new stage or open the library.
- Click a stage chip to edit its placement or the stage block itself.

### Scope wiring

Each placement carries a **scope membership** map: for every scope, whether the stage **executes** or is **skipped**. This is what makes one workflow serve bugfixes and greenfield builds alike.

- New placements default their membership from the SYSTEM baseline for the same stage.
- A placement with no `EXECUTE` in any scope can never run — the composer marks the chip with a warning badge ("No scope — never runs") so dead configuration is caught while authoring, not in a run.

### Rule stack

The **Rules** tab lists the rules attached to the workflow, grouped by layer in the resolution chain (org → team → team-learnings → project → project-learnings → phase).

- At stage start, the bodies of the attached rules are concatenated in that order, by rule id within a layer, into the stage's steering doc. Phase rules reach only the stages of their phase. Learned rules recorded by the learning loop are added after the authored rules of their tier at run time; the tab does not list them.
- Runs find a rule by its id: a rule in the user library takes precedence over the SYSTEM rule (or the rule of the AI-DLC release in force) with the same id, and a rule applies at its block's own layer.
- The picker attaches a rule from the user library, the SYSTEM baseline, or the release the composer checks against. The API rejects a rule that none of those holds, a rule without a layer, a layer that differs from the rule block's layer, a phase rule whose block sets no phase, a rule that is already attached, and the stage layer, which runs do not apply yet. A ref that still resolves but that runs skip — one stored before these checks, or whose rule block later moved to the stage layer or lost its layer or phase — is flagged in the rule stack and in the insights panel.

### Scope graph and insights

The composer includes the **workflow scope graph** — the compiled stage DAG (produces → consumes and requires edges) filtered per scope — plus an insights panel surfacing compiled warnings: cycles, orphaned artifacts, zero-scope placements, unresolved rule references, rule references that runs skip, and the per-stage autonomy profile.

## Versioning and pinning

Every save writes an immutable workflow version. Intents pin the exact version at creation, so edits never disturb runs in flight; the next intent picks up the latest version.

## Re-seeding the baseline

The SYSTEM baseline is imported from [`awslabs/aidlc-workflows`](https://github.com/awslabs/aidlc-workflows) at the commit pinned by the `aidlc_repo_ref` Terraform variable. Operators inherit upstream methodology updates by re-pinning the ref and re-running the seed job — SYSTEM blocks are replaced, user-library forks are never touched.
