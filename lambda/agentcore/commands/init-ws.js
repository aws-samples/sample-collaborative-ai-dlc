// init-ws — the workspace-setup bootstrap, run once per intent when the intent is
// created (the v2 "initialization" phase done under the hood). It:
//   1. checks out the intent's git repos into the session-persistent filesystem,
//   2. creates the Intent anchor vertex in Neptune (artifacts hang off it),
//   3. seeds the v2 execution state (CREATED) so later run-stage calls advance it.
//
// It does NOT run an agent — it is deterministic setup. Subsequent run-stage
// invocations reuse the SAME AgentCore session, so the checkout persists. Every
// effect is injected for testing.

import { Logger } from '@aws-lambda-powertools/logger';
import { closeEngineGraph, engineGraphOpener } from '../engine-graph.js';
import {
  pushBranch as defaultPushBranch,
  remoteBranchExists as defaultRemoteBranchExists,
  remoteHasBranches as defaultRemoteHasBranches,
  seedInitialCommit as defaultSeedInitialCommit,
} from '../git-engine.js';
import { resolveGitCommitter as defaultResolveGitCommitter } from '../git-auth.js';
import { invokeSourceControlOperation } from '../clients.js';
import { materializeAttachments } from '../attachments.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'init-ws' } });

// The repo's provider default branch (populated even for an empty repo). Used
// to root an empty repo on the right base. null on any provider error.
const providerDefaultBranch = async ({ projectId, executionId, repo, gitProvider }) => {
  try {
    return (
      (await invokeSourceControlOperation({
        projectId,
        executionId,
        provider: gitProvider,
        repo,
        operation: 'default-branch',
      })) ?? null
    );
  } catch {
    return null;
  }
};

// The Intent anchor helper lives with the engine's other graph operations;
// re-exported for the local harnesses that seed an intent directly.
export { ensureIntentVertex } from '../../shared/engine-graph-ops.js';

export const initWs = async (
  {
    projectId,
    intentId,
    executionId,
    repos = [],
    branch,
    baseBranch,
    baseBranches,
    gitProvider,
    repoProviders = null,
    sparseCheckout = null,
    gitAuthor = null,
    title,
    workflowId,
    workflowVersion,
    scope,
    startedBy,
    attachments = [],
  },
  deps,
) => {
  const {
    store,
    checkoutRepos,
    workspaceDir,
    broadcast = async () => {},
    clock = () => new Date().toISOString(),
    pushBranch = defaultPushBranch,
    remoteBranchExists = defaultRemoteBranchExists,
    remoteHasBranches = defaultRemoteHasBranches,
    seedInitialCommit = defaultSeedInitialCommit,
    resolveDefaultBranch = providerDefaultBranch,
    resolveGitCommitter = defaultResolveGitCommitter,
  } = deps;
  const now = clock();

  // 1. Checkout repos into the session workspace.
  let checkedOut = [];
  try {
    checkedOut = await checkoutRepos({
      repos,
      branch,
      baseBranch,
      baseBranches,
      gitProvider,
      repoProviders,
      sparseCheckout,
      projectId,
      executionId,
      workspaceDir,
    });
  } catch (e) {
    logger.error('checkout_failed', e);
    return { ok: false, reason: 'checkout_failed', detail: e.message };
  }
  // An empty remote clones successfully. Any `cloned:false` row is a real
  // authentication, authorization, or repository error.
  const notCloned = checkedOut.filter((r) => r.cloned === false).map((r) => r.repo);
  if (notCloned.length > 0) {
    return {
      ok: false,
      reason: 'checkout_failed',
      detail: `clone failed for ${notCloned.join(', ')} — repository unreachable or the project binding is unavailable`,
    };
  }
  // The clone came down but the intent branch could not be set up (all three
  // rungs failed: checkout / -b off base / --orphan). Proceeding would let
  // every stage commit to whatever branch HEAD happens to be on — fail loudly
  // instead so the operator sees WHICH repo, not a downstream push surprise.
  const badBranch = checkedOut.filter((r) => r.branchOk === false).map((r) => r.repo);
  if (badBranch.length > 0) {
    return {
      ok: false,
      reason: 'branch_setup_failed',
      detail: `could not create/checkout the intent branch${branch ? ` '${branch}'` : ''} in ${badBranch.join(', ')} — the base branch may not exist and orphan creation failed`,
    };
  }

  // 1b. Publish the intent branch to the remote NOW. init-ws creates it locally
  // (off the base HEAD, no commits yet), but parallel construction lanes fork
  // their unit branch from origin/<intentBranch> and merge back into it — both
  // require the branch to exist remotely. Nothing else pushes it before then
  // (pre-construction stages are artifact-only: clean tree, no commit, no push),
  // so without this a lane merge fails with `intent_branch_missing`. Fatal on
  // failure: a missing remote branch strands the whole construction phase.
  //
  // A genuinely EMPTY repo (freshly created, cloned with zero commits) has an
  // unborn HEAD and no branches at all. It needs a proper shape before the
  // intent branch can be published: seedInitialCommit roots an --allow-empty
  // commit on the BASE branch (resolved: selected base → provider default →
  // 'main') and forks the intent branch off it. We then push the BASE branch
  // FIRST — the first branch pushed to an empty remote becomes its default, so
  // this makes BASE (not the intent branch) the default, mirroring a normal
  // repo. Field incident (jeromevdl/chess-analyzer): seeding on the intent
  // branch made IT the default branch. No-op for a repo that already has history.
  // An unborn HEAD alone is not proof of an empty remote — a clone killed
  // during its fetch leaves one too — so seeding is gated on `ls-remote
  // --heads` reporting no branch at all.
  //
  // Skip when the branch ALREADY exists remotely: a rewind/retry re-init may run
  // after lanes advanced the branch, and re-pushing the base-HEAD local ref over
  // it would be a non-fast-forward failure. "Establish if missing", never force.
  if (branch && checkedOut.length > 0) {
    const pushFailures = [];
    for (const r of checkedOut) {
      const provider = repoProviders?.[r.repo] || gitProvider || 'github';
      const existing = await remoteBranchExists({
        dir: r.targetDir,
        repo: r.repo,
        branch,
        gitProvider: provider,
        projectId,
        executionId,
      }).catch(() => ({ exists: null }));
      // Already on the remote → nothing to establish.
      if (existing.exists === true) continue;

      // Empty repo → root history on the base branch and fork the intent branch
      // off it. Resolve the base name from the provider so the seeded default
      // matches what the repo was created with (e.g. main vs master).
      const base =
        baseBranches?.[r.repo] ??
        baseBranch ??
        (await resolveDefaultBranch({
          projectId,
          executionId,
          repo: r.repo,
          gitProvider: provider,
        })) ??
        'main';
      const committer = await resolveGitCommitter({
        executionId,
        projectId,
        provider,
        repository: r.repo,
      }).catch(() => null);
      const seed = await seedInitialCommit({
        dir: r.targetDir,
        branch,
        baseBranch: base,
        author: gitAuthor,
        committer,
        // Consulted only when the checkout has no commit. An unborn HEAD is a
        // genuinely empty repository only when the remote has no branch: a
        // clone interrupted during its fetch also leaves one, and seeding
        // there would push a history unrelated to the repository.
        remoteIsEmpty: async () => {
          const remote = await remoteHasBranches({
            dir: r.targetDir,
            repo: r.repo,
            gitProvider: provider,
            projectId,
            executionId,
          }).catch((e) => ({ exists: null, detail: e?.message }));
          return {
            empty: remote.exists === null ? null : !remote.exists,
            ...(remote.detail ? { detail: remote.detail } : {}),
          };
        },
      }).catch((e) => ({ seeded: false, reason: 'seed_crashed', detail: e?.message }));
      if (seed.seeded === false && seed.reason !== 'not_empty') {
        pushFailures.push(
          `${r.repo} (seed ${seed.reason}${seed.detail ? `: ${seed.detail}` : ''})`,
        );
        continue;
      }

      // Freshly-seeded empty repo: push the BASE branch first so it becomes the
      // remote default, THEN the intent branch (forked off it). A repo with
      // history (`not_empty`) skips straight to the intent-branch push.
      if (seed.seeded === true) {
        const basePush = await pushBranch({
          dir: r.targetDir,
          repo: r.repo,
          branch: seed.baseBranch,
          gitProvider: provider,
          projectId,
          executionId,
        }).catch((e) => ({ pushed: false, reason: 'push_crashed', detail: e?.message }));
        if (basePush.pushed !== true) {
          pushFailures.push(
            `${r.repo} (base ${seed.baseBranch}: ${basePush.reason ?? 'unknown'}${basePush.detail ? `: ${basePush.detail}` : ''})`,
          );
          continue;
        }
      }

      const res = await pushBranch({
        dir: r.targetDir,
        repo: r.repo,
        branch,
        gitProvider: provider,
        projectId,
        executionId,
      }).catch((e) => ({ pushed: false, reason: 'push_crashed', detail: e?.message }));
      // After seeding, `empty` can only mean the repo STILL has no HEAD — the
      // branch cannot be published, so it is a failure, not an accepted no-op.
      if (res.pushed !== true) {
        pushFailures.push(
          `${r.repo} (${res.reason ?? (res.pushed === 'empty' ? 'no_commit_to_push' : 'unknown')}${res.detail ? `: ${res.detail}` : ''})`,
        );
      }
    }
    if (pushFailures.length > 0) {
      return {
        ok: false,
        reason: 'intent_branch_push_failed',
        detail: `could not publish the intent branch '${branch}' to the remote for ${pushFailures.join(', ')} — construction lanes cannot fork/merge without it`,
      };
    }
  }

  // Materialize only after root-level checkout/branch setup. A single-repo
  // checkout occupies workspaceDir itself, so creating .aidlc before git clone
  // would make that target non-empty and cause git to reject the clone.
  try {
    await materializeAttachments({ workspaceDir, attachments });
  } catch (error) {
    return { ok: false, reason: 'attachment_materialization_failed', detail: error.message };
  }

  // 2. Create the Intent anchor in Neptune. Close the connection once done —
  // the graph is only needed here, and the long-lived session process would
  // otherwise leak this fd (see closeGraphSource / the EMFILE fix).
  const graph = await engineGraphOpener({ ...deps, clock })({ projectId, intentId, executionId });
  try {
    await graph.ensureIntent({ title: title ?? '' });
  } catch (e) {
    return { ok: false, reason: 'intent_vertex_failed', detail: e.message };
  } finally {
    await closeEngineGraph(graph);
  }

  // 3. Seed the execution state (idempotent — a re-init keeps the existing row).
  try {
    await store.createExecution({
      executionId,
      projectId,
      intentId,
      status: 'CREATED',
      workflowId,
      workflowVersion,
      scope,
      startedBy,
      startedAt: now,
    });
  } catch (e) {
    // A conditional-check failure means the execution already exists — fine for a
    // re-init within the same session. Anything else is a real error.
    if (e?.name !== 'ConditionalCheckFailedException') {
      return { ok: false, reason: 'state_seed_failed', detail: e.message };
    }
  }

  await store
    .appendEvent({
      executionId,
      type: 'v2.workspace.initialized',
      actor: 'agentcore',
      summary: `Workspace initialized (${checkedOut.length} repo(s))`,
    })
    .catch(() => {});

  // Broadcast the workspace init so the UI can show the intent has booted.
  // Best-effort: the DynamoDB event is the source of truth.
  await broadcast({
    action: 'agent.workspace',
    executionId,
    intentId,
    projectId,
    state: 'INITIALIZED',
    repos: checkedOut.map((r) => r.repo),
  }).catch(() => {});

  return {
    ok: true,
    intentId,
    executionId,
    repos: checkedOut.map((r) => r.repo),
    gateAttachments: true,
  };
};
