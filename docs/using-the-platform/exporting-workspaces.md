# Exporting a Workspace

You can export an intent as a [native AI-DLC](https://github.com/awslabs/aidlc-workflows/tree/v2) workspace and continue the workflow in a local agent harness. The export preserves the intent's methodology state and work products in a portable ZIP.

Use this when you want to inspect or continue the work outside Collaborative AIDLC. It is a point-in-time handoff, not a synchronized local copy of the intent.

## Export an intent

On either **Workspace** or **Execution**, open the **Intent actions** menu (⋯) in the intent header. **Download workspace** is available after the workflow has started.

1. Choose **Download workspace** from the menu.
2. In the confirmation dialog, choose an **Agent tool for the workspace**:
   - Claude
   - Codex
   - Kiro CLI
   - Kiro IDE
   - OpenCode
3. Review the handoff warning, then choose **Download workspace**.

Choosing an agent tool only changes the export format. The ZIP is not prepared or downloaded until you confirm.

The selected harness determines the configuration files, launch command, and AI-DLC continuation command included in the setup instructions. If you do not select another harness, the export uses the CLI configured for the intent.

## Which state is exported

The exported state depends on what the intent is doing:

- **Running:** the export uses the latest completed workflow checkpoint. Work from the stage currently in progress is not included.
- **Waiting:** the export uses the current parked state, including completed stages, answers, and available artifacts.
- **Succeeded, failed, or cancelled:** the export uses the current terminal state.

A running intent cannot be exported until it has completed at least one checkpoint. Retry after the current stage reaches a workflow boundary if the UI reports that no completed checkpoint is available.

## What the ZIP contains

The archive contains the selected native AI-DLC distribution and a projection of the intent, including:

- Harness-specific configuration and AI-DLC tools (.kiro, .claude, etc...)
- Workflow state and the continuation point
- The intent's pinned workflow projection, including custom scopes such as `feature-custom` and their stage execute/skip selection
- Completed methodology artifacts
- Recorded human questions and answers
- The workflow audit trail and runtime graph
- The approved unit-of-work dependency graph, when available
- Repository URLs, intent branches, and workspace layout metadata
- `export-manifest.json`, with the exported files, sizes, and SHA-256 hashes

The export keeps the AI-DLC methodology revision pinned by the intent so the local workspace uses the same methodology definition as the collaborative run. It registers the intent's selected projection as a native AI-DLC scope, preserving a customized workflow instead of reverting to a standard feature scope.

### Where the native distribution comes from

The harness files come from the official AI-DLC repository at the pinned commit:

- **Releases up to 2.7** commit them at `dist/<harness>/`, and the export reads them from there.
- **Releases from 2.8.2** ship them only in the release's `aidlc-runtime-<version>.tar.gz` asset, under `runtime/<harness>/`. The export downloads the asset from the release its [compatibility profile](../concepts/aidlc-release-compatibility.md#profile-identity-and-trust) names. It uses the asset only when the release's `version.json` says it was built from the pinned commit and the asset matches its entry in the release's `checksums.txt`.

Either way, the first export of a commit and harness stores the distribution in the deployment's artifacts bucket, and later exports reuse it. A temporary GitHub failure can be retried; a commit with no distribution, or a release that fails these checks, cannot be exported.

## What the ZIP does not contain

Source repositories and source-control credentials are not bundled in the archive. The setup dialog provides commands to clone or update each repository on its declared intent branch using your own Git credentials.

Active-stage work that has not reached a completed checkpoint is also excluded from a running-intent export.

!!! warning "Local work is not synchronized back"

    Decisions, approvals, artifacts, and code changes made in the exported workspace are not synchronized back to the original intent or added to its traceability history. Treat the export as a one-way handoff. Push local code through your normal source-control process if you want to preserve it.

## Set up the downloaded workspace

After the download starts, the setup dialog shows commands tailored to the archive's workspace layout and repositories. Follow them in order:

1. Create a local directory and extract the ZIP.
2. Clone or update the repositories on the branches listed by the export.
3. Start the selected harness, or open the directory in Kiro IDE.
4. Run the displayed AI-DLC continuation command inside the agent session.

For multi-repository spaces, keep the cloned repositories as immediate children of the exported workspace. When offered, the workspace-sync command reads `repos.json` and creates this layout automatically.

The download URL is short-lived and expires after 15 minutes. Create another export if the download no longer starts.

## Warnings and compatibility

Read any warnings shown after the download. They can identify a legacy intent that did not pin its methodology revision or an older AI-DLC runtime that needs an explicit construction-unit continuation instruction.

### Intents on a custom fork release

An intent pinned to a [custom fork release](../concepts/aidlc-release-compatibility.md) runs the fork's methodology. The official AI-DLC repository has no native distribution at the fork's commit, so the export uses the fork's own:

- **The fork ships the harness.** If the fork carries a native distribution for the selected harness at `dist/<harness>/` (for example `dist/kiro-ide/`), the export uses it. The import stores it beside the release, so the export needs no access to the fork's repository. The workspace then matches the intent as configured: the fork's stages, agents, knowledge, rules and sensors.
- **The fork doesn't ship it.** The export uses the official distribution of the release the fork is based on, the base profile it was registered with, and the download says so in a warning. Anything the fork adds or changes is not in the workspace. A stage only the fork defines is left out and named in a warning. If that stage already has recorded work, the export is refused, because the official distribution cannot resume it.

A release imported before distributions were captured, or whose distribution for the harness was too large to store, behaves as if the fork shipped none. Importing the same commit again stores its distributions without changing the release.

An export may be unavailable when:

- The intent is still a draft or has not started.
- A running intent has no completed checkpoint yet.
- The workflow used edited methodology blocks: library stages, agents, sensors, rules or knowledge. A library block that keeps the content of the block it replaces in the intent's pinned AI-DLC release (same type and id, and only its name or display name changed) is not edited: the export uses the release's block and a warning lists the release names it kept. On an intent not pinned to a release, every library block of those types counts as edited.
- The execution contains stages from different AI-DLC methodology revisions.
- The pinned AI-DLC commit has no native distribution for the selected harness, or its release runtime fails the checks in [Where the native distribution comes from](#where-the-native-distribution-comes-from).
- The intent runs a custom fork release that ships no distribution for the selected harness, and its base AI-DLC release cannot be determined or a stage only the fork defines already has recorded work.
- The intent changed while a parked-state export was being prepared. Retry to export a consistent snapshot.

When an export is refused, the intent page shows the reason. For edited methodology blocks it names them. To get a downloadable workspace, start a new intent on a workflow without edited blocks, or ship the changes as a [custom fork release](../concepts/aidlc-release-compatibility.md) of the AI-DLC repository. Refusals also carry a stable `code` in the API response, for example `export_edited_blocks` (with `incompatibleBlocks`), `export_checkpoint_unavailable`, `export_mixed_aidlc_refs`, `export_custom_release_base_unknown` or `export_snapshot_incompatible` (with `detail`).

Exporting does not stop, cancel, or otherwise modify the collaborative intent.
