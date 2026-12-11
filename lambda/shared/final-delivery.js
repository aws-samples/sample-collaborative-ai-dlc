import { createHash, randomUUID } from 'node:crypto';
import { repoProvider } from './repo-provider.js';
import {
  completionMessage,
  completionSections,
  unitPlanIdentity,
  assessExecutionCompletion,
  unverifiedCompletion,
} from './unit-completion.js';
import { openIntentPrs } from './intent-pr.js';
import { newDeliveryMarker, withDeliveryMarker } from './delivery-marker.js';
import { canonicalJson } from './workflow-checkpoint.js';

const done = (repo) => ['succeeded', 'no_change'].includes(repo.status);
const fail = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });
const safeError = (error) => {
  const code = error?.code;
  if (code === 'PR_LOOKUP_TRUNCATED')
    return 'Pull-request history exceeds the provider inspection limit. Check the branch’s pull requests in the repository.';
  return [
    'UNBOUND',
    'BINDING_INVALID',
    'BINDING_REQUIRED',
    'CAPABILITY_REQUIRED',
    'PROVIDER_UNAUTHORIZED',
    'SOURCE_CONTROL_NOT_READY',
    'REPOSITORY_NOT_ON_PROJECT',
    'MISSING_SCOPES',
  ].includes(code)
    ? 'Check access to this repository in project settings, then try again.'
    : 'Couldn’t reach the repository. Check your connection and repository access, then try again.';
};
export const deliveryStatus = (repositories) => {
  if (!repositories.length || repositories.every((r) => r.status === 'no_change'))
    return 'no_change';
  if (repositories.every(done)) return 'succeeded';
  if (repositories.some(done)) return 'partial';
  return 'failed';
};
export const deliveryView = (meta, delivery) => {
  if (!delivery)
    return {
      status: 'unknown',
      repositories: [],
      message: 'Couldn’t confirm whether a pull request was opened.',
    };
  const expired =
    delivery.status === 'in_progress' && Date.parse(delivery.leaseUntil) <= Date.now();
  return {
    status: expired ? 'unknown' : delivery.status,
    message: expired
      ? 'The last attempt stopped responding. Check for an existing pull request.'
      : null,
    leaseUntil: delivery.leaseUntil,
    repositories: (delivery.repositories ?? []).map(
      ({
        repoId,
        provider,
        branch,
        baseBranch,
        status,
        reason,
        retryable,
        pr,
        prMatch,
        prState,
        conflictingPrUrls,
      }) => ({
        repoId,
        provider,
        branch,
        baseBranch,
        status,
        reason,
        retryable,
        ...(prState ? { prState } : {}),
        ...(conflictingPrUrls ? { conflictingPrUrls } : {}),
        // Only a published or reconciled PR, or one this run's marker proves.
        // Rows from earlier heads may name an earlier run's pull request.
        pr: status === 'succeeded' || prMatch ? pr : undefined,
      }),
    ),
    updatedAt: delivery.updatedAt,
  };
};
export const currentDelivery = (records) =>
  (records.deliveries ?? []).find((d) => d.orchestratorRunId === records.meta?.orchestratorRunId) ??
  null;

// Resolve the pinned workflow before offering publication of old terminal rows.
// A missing row is unfinished, including when an entire parallel section is absent.
export const assertDeliveryComplete = async (meta, records, plan) => {
  if (meta.status !== 'SUCCEEDED' || !meta.orchestratorRunId)
    throw fail('delivery_not_complete', 'Finish or recover this run before opening pull requests.');
  if (
    (records.humanTasks ?? []).some(
      (gate) =>
        gate.status === 'pending' &&
        (!gate.orchestratorRunId || gate.orchestratorRunId === meta.orchestratorRunId),
    )
  )
    throw fail(
      'delivery_gate_pending',
      'Answer the pending question before opening a pull request.',
    );
  const sections = completionSections(plan);
  if (sections.length && !records.unitPlan?.units?.length)
    throw fail(
      'delivery_missing_plan',
      'The saved work plan is missing. Review this run before opening a pull request.',
    );
  const receipt = meta.completionValidation;
  let completion;
  if (meta.completionPolicyVersion >= 1 || receipt?.version >= 1) {
    // #534 committed this run's completion decision together with SUCCEEDED.
    // Trust it while it still describes the current run, plan and sections;
    // claim and creation fence META and the unit plan it names.
    if (
      receipt?.runId !== meta.orchestratorRunId ||
      !['complete', 'partial'].includes(receipt?.state) ||
      receipt?.unitPlanIdentity !== unitPlanIdentity(records.unitPlan) ||
      canonicalJson(receipt?.expectedSections) !== canonicalJson(sections)
    )
      throw fail(
        'delivery_completion_changed',
        'The work plan changed. Review the completed work before opening a pull request.',
      );
    completion = receipt;
  } else {
    // Older runs have no receipt: assess their recorded evidence once, before
    // the claim. `null` is a legacy serial run without unit work (no unit plan
    // or unit rows, and no parallel section in the plan, checked above); its
    // serial stage rows below decide.
    completion = (await assessExecutionCompletion({
      records: { ...records, meta },
      loadPlan: async () => ({ valid: true, plan }),
    })) ?? { ...unverifiedCompletion(null), state: 'complete' };
    if (!['complete', 'partial'].includes(completion.state))
      throw fail(
        completion.state === 'unknown' ? 'delivery_unverified' : 'delivery_incomplete',
        completionMessage(completion),
      );
  }
  for (const stage of plan.stages.filter((s) => s.parallelSection == null)) {
    const row = records.stages.find((r) => r.stageId === stage.stageId && !r.unitSlug);
    if (!row || !['SUCCEEDED', 'SKIPPED'].includes(row.state))
      throw fail(
        'delivery_stage_incomplete',
        'Some work is unfinished or could not be verified. Review this run before opening a pull request.',
      );
  }
  return completion;
};

const targets = (meta) => {
  if (!Array.isArray(meta.repos))
    throw fail(
      'delivery_repositories_unknown',
      'This run has no saved repository list. Check its settings.',
    );
  return meta.repos.map((repo) => {
    const repoId = typeof repo === 'string' ? repo : repo.url;
    return {
      repoId,
      provider: repoProvider(repoId, meta.gitProvider, meta.repoProviders),
      branch: meta.branch,
      baseBranch: meta.baseBranches?.[repoId] ?? meta.baseBranch ?? null,
      status: 'pending',
    };
  });
};
export const usesLegacyPrRecords = ({ meta, deliveries }) =>
  meta?.status === 'SUCCEEDED' &&
  !meta.deliveryPolicyVersion &&
  !meta.rewindFromStageId &&
  !deliveries?.length;

// Legacy tracker and graph records belong to the intent, which keeps its branch
// across rewinds. Only use these as a substitute on an original legacy run.
export const recordedPullRequests = (records, graphPrs = []) => {
  const { meta, trackerSync } = records;
  const current = currentDelivery(records);
  const legacy = !current && usesLegacyPrRecords(records);
  if (!current && (!legacy || !Array.isArray(meta.repos))) return null;
  const tracked = trackerSync?.pullRequests ?? [];
  const repositories = (current?.repositories ?? targets(meta)).map((repo) => {
    const matches = tracked.filter((pr) => pr.repoId === repo.repoId && pr.branch === repo.branch);
    const graph = graphPrs.filter(
      (pr) => pr.repository === repo.repoId && pr.branch === repo.branch,
    );
    const candidates = [...matches, ...graph].filter((pr) => pr.prUrl && pr.prNumber != null);
    const urls = new Set(candidates.map((p) => p.prUrl));
    if (legacy && urls.size > 1)
      return {
        ...repo,
        status: 'uncertain',
        retryable: false,
        conflictingPrUrls: [...urls].toSorted(),
        reason:
          'Several pull requests were recorded for this branch. Check the requests in the repository.',
      };
    const pr = repo.pr ?? (legacy ? candidates[0] : null);
    if (!pr) return legacy ? { ...repo, status: 'unknown' } : repo;
    const trackedPr = matches.some((p) => p.prUrl === pr.prUrl);
    const merged = trackedPr && ['PR_MERGED', 'COMPLETED'].includes(trackerSync.state);
    // A multi-PR tracker only says that *one* closed, without identifying it.
    const closed =
      trackedPr &&
      tracked.length === 1 &&
      trackerSync.lastError?.code === 'PR_CLOSED_WITHOUT_MERGE';
    return {
      ...repo,
      ...(legacy
        ? {
            status: 'succeeded',
            retryable: false,
            pr: {
              repoId: repo.repoId,
              provider: repo.provider,
              prUrl: pr.prUrl,
              prNumber: pr.prNumber,
              branch: pr.branch,
              baseBranch: pr.baseBranch ?? null,
            },
          }
        : {}),
      ...(merged || closed ? { prState: merged ? 'merged' : 'closed' } : {}),
    };
  });
  if (current) return { ...current, repositories };
  if (!repositories.some((r) => done(r) || r.conflictingPrUrls)) return null;
  return { repositories, status: deliveryStatus(repositories) };
};
const callFor = (operation, meta, repo, name, args) =>
  operation({
    projectId: meta.projectId,
    provider: repo.provider,
    repo: repo.repoId,
    operation: name,
    args,
  });

// Which pull request on the shared intent branch is this run's. Every run of an
// intent publishes from the same branch, so the provider also lists earlier
// runs' pull requests and ones opened by hand. Ownership is decided over the
// complete list, by exact identity only: the delivery marker this run wrote
// into its create request (lambda/shared/delivery-marker.js). Timestamps, list
// order and the target branch are never evidence: a reviewer can retarget this
// run's pull request and it keeps its marker. "Request recorded" means the
// repository row has createRequestedAt or a marker (both are written together):
// this run may have created a pull request whose response was lost. Rows from
// earlier heads have createRequestedAt without a marker.
//
// Candidate on the intent branch (any target   | no request recorded   | request recorded
// unless stated)                                |                       |
// ----------------------------------------------|-----------------------|----------------------
// open PR onto the captured target              | current PR (reused)   | current PR (reused)
// open PR onto another target only             | refused (no retarget) | refused (no retarget)
// one closed/merged PR with this row's marker,  | -                     | this run's: refused
//   onto the captured target                    |                       |
// one closed/merged PR with this row's marker,  | -                     | this run's, retargeted:
//   onto another target                         |                       |   refused
// two or more closed/merged with this marker   | -                     | uncertain
// closed/merged PR, another run's marker        | ignored               | ignored
// closed/merged PR without a marker             | ignored               | uncertain
// none of the above                             | publish (create)      | publish (create)
//
// The rows apply top to bottom. "Uncertain" never adopts and never creates: an
// unmarked closed PR may be this run's after its description was edited. A new
// run has no recorded request, so it is never blocked by one.
export const selectDeliveryPr = (pullRequests, { branch, baseBranch, marker, requested }) => {
  const onBranch = (pullRequests ?? []).filter((pr) => pr.sourceBranch === branch);
  const open = onBranch.filter((pr) => pr.state === 'open');
  const current = open.find((pr) => pr.targetBranch === baseBranch);
  if (current) return { kind: 'open', pr: current };
  if (open.length) return { kind: 'retargeted' };
  const terminal = onBranch.filter((pr) => pr.state !== 'open');
  const own = marker ? terminal.filter((pr) => pr.markers?.includes(marker)) : [];
  if (own.length > 1) return { kind: 'uncertain' };
  if (own.length === 1)
    return own[0].targetBranch === baseBranch
      ? { kind: 'own', pr: own[0] }
      : { kind: 'retargeted', pr: own[0] };
  if ((requested || Boolean(marker)) && terminal.some((pr) => !pr.markers?.length))
    return { kind: 'uncertain' };
  return { kind: 'none' };
};

const UNCERTAIN_REASON =
  'A closed or merged pull request was found, but its connection to this run could not be confirmed. Review the pull request in the repository. Reopen it if it contains your changes, or start a new run.';
// CodeCommit cannot reopen a closed pull request (closed is terminal there).
const UNCERTAIN_REASON_NO_REOPEN =
  "A closed or merged pull request was found, but its connection to this run could not be confirmed. CodeCommit cannot reopen a closed pull request: check the branch's pull requests at the provider, then start a new run to publish a new one.";
const uncertainReason = (provider) =>
  provider === 'codecommit' ? UNCERTAIN_REASON_NO_REOPEN : UNCERTAIN_REASON;
const BRANCH_CHANGED_REASON =
  'The branch changed after the last attempt. Review the new commits before starting a new run.';

const inspect = async (meta, repo, operation) => {
  if (done(repo)) return repo; // Publication is complete; merge lifecycle is out of scope.
  // A recorded pull request is re-derived on every inspection: rows written by
  // earlier heads may name one that was never proven to be this run's.
  const { pr: _recorded, prMatch: _match, prState: _state, ...unproven } = repo;
  try {
    if (!repo.branch)
      return {
        ...unproven,
        status: 'failed',
        retryable: false,
        reason: 'This run has no saved branch name. Check the repository for your changes.',
      };
    // Closed and merged pull requests matter only once this run recorded a
    // create request (selectDeliveryPr); without one, only open ones are read.
    const requested = Boolean(repo.createRequestedAt || repo.deliveryMarker);
    const snapshot = await callFor(operation, meta, repo, 'delivery-inspect', {
      branch: repo.branch,
      baseBranch: repo.baseBranch,
      includeTerminal: requested,
    });
    const next = {
      ...unproven,
      baseBranch: repo.baseBranch ?? snapshot.baseBranch,
      headSha: repo.headSha ?? snapshot.headSha,
    };
    const selected = selectDeliveryPr(snapshot.pullRequests, {
      branch: repo.branch,
      baseBranch: next.baseBranch,
      marker: repo.deliveryMarker ?? null,
      requested: Boolean(repo.createRequestedAt),
    });
    if (selected.kind === 'retargeted' && !selected.pr)
      return {
        ...next,
        status: 'failed',
        retryable: false,
        reason:
          'The existing pull request has a different branch or target. Review it with the repository owner; retry will not retarget it.',
      };
    if (selected.kind === 'uncertain')
      return {
        ...next,
        status: 'uncertain',
        retryable: false,
        reason: uncertainReason(repo.provider),
      };
    const { pr } = selected;
    if (pr) {
      const proven = {
        ...next,
        prMatch: selected.kind === 'open' ? 'open' : 'marker',
        prState: pr.state,
        pr: {
          repoId: repo.repoId,
          provider: repo.provider,
          prUrl: pr.url,
          prNumber: pr.number,
          branch: pr.sourceBranch,
          baseBranch: pr.targetBranch,
        },
      };
      if (selected.kind === 'own')
        return {
          ...proven,
          status: 'failed',
          retryable: false,
          reason: `This run's pull request is ${pr.state === 'merged' ? 'merged' : 'closed'}. Review it in the provider; retry will not recreate closed work.`,
        };
      if (selected.kind === 'retargeted')
        return {
          ...proven,
          status: 'failed',
          retryable: false,
          reason: `This run's pull request was retargeted to ${pr.targetBranch} and is ${pr.state === 'merged' ? 'merged' : 'closed'}. Review it in the provider; retry will not recreate or retarget it.`,
        };
      if (
        !snapshot.headSha ||
        pr.headSha !== snapshot.headSha ||
        (repo.headSha && snapshot.headSha !== repo.headSha)
      )
        return { ...proven, status: 'failed', retryable: false, reason: BRANCH_CHANGED_REASON };
      return {
        ...proven,
        status: 'succeeded',
        retryable: false,
        reason: 'Existing open pull request reconciled.',
      };
    }
    if (repo.conflictingPrUrls?.length)
      return {
        ...next,
        status: 'uncertain',
        retryable: false,
        reason:
          'Several pull requests were recorded for this branch. Check the requests in the repository.',
      };
    if (!snapshot.headSha || !snapshot.baseSha)
      return {
        ...next,
        status: 'failed',
        retryable: false,
        reason: `The ${!snapshot.headSha ? 'intent' : 'base'} branch does not exist. Restore the branch, then check again.`,
      };
    if (repo.headSha && snapshot.headSha !== repo.headSha)
      return { ...next, status: 'failed', retryable: false, reason: BRANCH_CHANGED_REASON };
    return {
      ...next,
      status: 'pending',
      retryable: true,
      reason: 'Ready to open a pull request from this branch.',
    };
  } catch (error) {
    return {
      ...unproven,
      status: 'failed',
      retryable: error?.code !== 'PR_LOOKUP_TRUNCATED',
      reason: safeError(error),
    };
  }
};

export const previewDelivery = async ({ meta, records, plan, operation, graphPrs }) => {
  await assertDeliveryComplete(meta, records, plan);
  if (meta.deliveryLeaseUntil && Date.parse(meta.deliveryLeaseUntil) > Date.now())
    throw fail(
      'delivery_in_progress',
      'Pull requests are already being opened. Refresh the page to see the result.',
    );
  const previous = currentDelivery(records);
  const repositories = [];
  for (const repo of recordedPullRequests(records, graphPrs)?.repositories ?? targets(meta))
    repositories.push(await inspect(meta, repo, operation));
  const delivery = {
    ...previous,
    repositories,
    // The claim records which unit plan this completion check covered.
    unitPlanIdentity: unitPlanIdentity(records.unitPlan),
    status: repositories.some((r) => r.status === 'pending')
      ? 'pending'
      : deliveryStatus(repositories),
  };
  const previewToken = createHash('sha256')
    .update(
      canonicalJson({
        meta,
        stages: records.stages,
        unitPlan: records.unitPlan,
        units: records.units,
        unitPrs: records.unitPrs,
        humanTasks: records.humanTasks,
        previous,
        repositories,
      }),
    )
    .digest('hex');
  return {
    delivery,
    previewToken,
    historical: !previous,
    retryable: repositories.some((r) => r.retryable),
    canRecord: !previous || canonicalJson(previous.repositories) !== canonicalJson(repositories),
  };
};

// A cancelled pre-create fence means ownership or the unit plan changed; a
// retry of this run would be refused, so the reason must not offer one.
const withheldReason = (error) =>
  ['ConditionalCheckFailedException', 'TransactionCanceledException'].includes(error?.name)
    ? 'The run or its unit plan changed before the pull request was created. Review the changes.'
    : null;

// Called by the orchestrator in one versioned durable step. Retry uses the same
// code with an already claimed attempt. No runtime/model/Git integration calls.
export const publishFinalDelivery = async ({
  store,
  meta,
  operation,
  applicationUrl,
  prTitleTrackerKey = false,
  claimed = null,
  loadPlan,
}) => {
  // One consistent read serves the completion check, the claim fence and the
  // PR body. Only captured methodology coordinates are re-resolved; this never
  // runs stages or reads a mutable graph DAG.
  const readRecords = () =>
    store.getExecutionRecords(meta.executionId, { includeOutputs: false, consistentRead: true });
  let delivery = claimed;
  let records = null;
  if (!delivery) {
    const latest = await store.getExecution(meta.executionId, { consistentRead: true });
    if (latest?.orchestratorRunId !== meta.orchestratorRunId || latest?.status !== 'SUCCEEDED')
      return [];
    const previous = await store.getDelivery(meta.executionId, meta.orchestratorRunId);
    if (previous && ['succeeded', 'no_change'].includes(previous.status))
      return resultsFor(previous);
    records = await readRecords();
    if (
      records.meta?.orchestratorRunId !== meta.orchestratorRunId ||
      records.meta?.projectId !== meta.projectId
    )
      throw fail('delivery_owner_changed', 'Execution ownership changed before delivery.');
    const resolved = await loadPlan(records.meta);
    if (!resolved?.valid || !Array.isArray(resolved.plan?.stages))
      throw fail('delivery_unverified', 'The pinned workflow cannot be verified for delivery.');
    // The only completion check of initial publication. Retry performs it in
    // its preview; the claim fences the META revision and unit plan it read.
    await assertDeliveryComplete(
      { ...records.meta, completionPolicyVersion: meta.completionPolicyVersion },
      records,
      resolved.plan,
    );
    delivery = await store.claimDelivery({
      meta: records.meta,
      delivery: {
        ...(previous ?? { repositories: targets(meta) }),
        unitPlanIdentity: unitPlanIdentity(records.unitPlan),
      },
      attemptId: randomUUID(),
      ifUnitPlan: records.unitPlan,
    });
  }
  // Safe to repeat after a interrupted step: load saved repository results. A
  // different/expired attempt loses before any provider mutation.
  const expectedAttemptId = delivery.attemptId;
  delivery = await store.getDelivery(meta.executionId, meta.orchestratorRunId);
  if (delivery?.attemptId !== expectedAttemptId) return [];
  if (delivery.status !== 'in_progress') return resultsFor(delivery);
  await store.saveDelivery({ delivery });
  const withhold = async (reason, retryable = false) => {
    delivery.repositories = delivery.repositories.map((repo) =>
      done(repo) ? repo : { ...repo, status: 'failed', retryable, reason },
    );
    delivery.status = deliveryStatus(delivery.repositories);
    await store.saveDelivery({ delivery, finished: true });
    return [{ eventType: 'v2.pr.failed', summary: `Final publication withheld: ${reason}` }];
  };
  if (!records) {
    try {
      records = await readRecords();
    } catch {
      return withhold('Couldn’t read the saved changes. Check for pull requests again.', true);
    }
    if (unitPlanIdentity(records.unitPlan) !== delivery.unitPlanIdentity)
      return withhold(
        'The work plan changed since the last check. Review the changes before trying again.',
      );
  }
  for (let i = 0; i < delivery.repositories.length; i++) {
    let repo = delivery.repositories[i];
    if (done(repo)) continue;
    repo = await inspect(meta, repo, operation);
    delivery.repositories[i] = repo;
    await store.saveDelivery({ delivery }); // pin branch and remote identity BEFORE create
    if (repo.status !== 'pending') continue;
    let withheld = null;
    try {
      const cmp = await callFor(operation, meta, repo, 'compare', {
        base: repo.baseBranch,
        head: repo.branch,
      });
      if (!['ahead', 'diverged', 'identical', 'behind'].includes(cmp?.status)) {
        repo = {
          ...repo,
          status: 'failed',
          retryable: true,
          reason:
            'The branch comparison could not be verified. Check the captured branches and retry.',
        };
      } else {
        const [result] = await openIntentPrs({
          store: {
            listEvents: async () => records.events,
            listUnits: async () => records.units,
            getUnitPlan: async () => records.unitPlan,
            listStages: async () => records.stages,
          },
          meta: {
            ...meta,
            repos: [repo.repoId],
            branch: repo.branch,
            baseBranches: { [repo.repoId]: repo.baseBranch },
          },
          executionId: meta.executionId,
          runId: meta.orchestratorRunId,
          applicationUrl,
          prTitleTrackerKey,
          comparePrBranches: async () => cmp,
          openPr: async ({ branch, baseBranch, title, body, attemptKey }) => {
            // Record the create request and its delivery marker, and fence
            // ownership and the unit plan atomically with them, immediately
            // before the provider mutation. The pull request carries the same
            // marker; a later check accepts a closed or merged PR as this run's
            // only by that marker (selectDeliveryPr). Retries in this run reuse
            // the persisted marker.
            const before = repo;
            const requested = {
              ...repo,
              createRequestedAt: repo.createRequestedAt ?? new Date().toISOString(),
              deliveryMarker: repo.deliveryMarker ?? newDeliveryMarker(),
            };
            delivery.repositories[i] = requested;
            try {
              await store.saveDelivery({ delivery, ifUnitPlan: records.unitPlan });
            } catch (error) {
              delivery.repositories[i] = before;
              withheld = withheldReason(error);
              return withheld
                ? { failed: true, reason: 'withheld', error: withheld }
                : {
                    failed: true,
                    reason: 'delivery_record_unavailable',
                    error:
                      'The pull request details could not be saved. Check for pull requests again.',
                  };
            }
            repo = requested;
            let providerResult;
            try {
              providerResult = await callFor(operation, meta, repo, 'create-pr', {
                branch,
                baseBranch,
                title,
                body: withDeliveryMarker(body, repo.deliveryMarker),
                attemptKey,
                expectedHeadSha: repo.headSha,
                allowRetarget: false,
              });
            } catch (error) {
              // Only an explicit adapter classification proves no creation.
              // Neither an arbitrary HTTP status nor error text is sufficient.
              if (error?.code !== 'PR_CREATE_REJECTED')
                return { failed: true, reason: 'provider_unavailable', error: safeError(error) };
              providerResult = { failed: true, reason: 'provider_rejected' };
            }
            if (providerResult?.prUrl && providerResult.prNumber != null) return providerResult;
            // A returned refusal (unmerged task branches, a changed or missing
            // branch, no changes, a classified rejection) proves the provider
            // created nothing, so this attempt's request is withdrawn: the row
            // returns to what it was before the attempt. Only an unknown
            // outcome (an unclassified error or timeout, above) keeps the request;
            // otherwise a later check would hold an unrelated unmarked closed
            // pull request against a request that never created anything. A
            // request recorded by an earlier attempt of this run stays.
            if (
              !providerResult?.prUrl &&
              (providerResult?.skipped || providerResult?.conflict || providerResult?.failed)
            )
              repo = before;
            if (providerResult?.skipped) return { skipped: true, reason: 'no_changes' };
            return {
              failed: true,
              reason: providerResult?.conflict
                ? 'unmerged_branches'
                : ['branch_changed', 'missing_base'].includes(providerResult?.reason)
                  ? providerResult.reason
                  : 'provider_rejected',
              error:
                'Review repository access, branch protection and unintegrated task branches, then retry.',
            };
          },
        });
        if (withheld) {
          delivery.repositories[i] = repo;
          return withhold(withheld);
        }
        repo = {
          ...repo,
          status: result.pr
            ? 'succeeded'
            : result.eventType === 'v2.pr.skipped'
              ? 'no_change'
              : 'failed',
          ...(result.pr ? { pr: result.pr } : {}),
          retryable: result.eventType === 'v2.pr.failed',
          reason: result.summary,
        };
      }
    } catch (error) {
      repo = { ...repo, status: 'failed', retryable: true, reason: safeError(error) };
    }
    delivery.repositories[i] = repo;
    await store.saveDelivery({ delivery });
  }
  delivery.status = deliveryStatus(delivery.repositories);
  await store.saveDelivery({ delivery, finished: true });
  return resultsFor(delivery);
};
const resultsFor = (delivery) =>
  delivery.repositories.length === 0
    ? [{ eventType: 'v2.pr.skipped', summary: 'No repositories on this intent — no PR to open' }]
    : delivery.repositories.map((repo) => ({
        eventType:
          repo.status === 'succeeded'
            ? 'v2.pr.opened'
            : repo.status === 'no_change'
              ? 'v2.pr.skipped'
              : 'v2.pr.failed',
        summary: `${repo.repoId}: ${repo.reason ?? repo.status}`,
        ...(repo.pr && repo.status === 'succeeded' ? { pr: repo.pr } : {}),
      }));
