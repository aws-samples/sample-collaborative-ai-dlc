import { randomUUID } from 'node:crypto';
import {
  prReviewIdentity,
  prReviewScope,
  PR_REVIEW_TIMEOUT_MS,
  prReviewResultSchema,
} from '../shared/pr-review.js';
import { resolveRuntimeTarget } from '../shared/runtime-target.js';
import { prReviewSessionIdFor } from '../shared/runtime-session-ids.js';
import { credentialProviderForCli } from '../shared/agent-credentials.js';
import { GATEWAY_GRANT_RETIREMENT_RETRY } from './grant-retirement.js';

const decode = (raw) => {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
};
const sessionStopped = (outcome) => outcome?.stopped || outcome?.notFound || outcome?.skipped;

// An independent durable invocation. No operation in this flow changes the
// intent's META, stages, gates, timeline or original durable history.
export const runPrReview = async (event, ctx, deps) => {
  const { store } = deps;
  const identity = prReviewIdentity(event);
  const initial = await ctx.step('review-load', () => store.getPrReview(identity));
  if (
    !initial ||
    initial.reviewId !== event.reviewId ||
    initial.intentId !== event.intentId ||
    initial.executionId !== event.executionId ||
    initial.revision !== event.expectedRevision ||
    initial.state !== 'REQUESTED'
  )
    return { ok: false, reason: 'review_not_requested' };
  const meta = await ctx.step('review-meta', () =>
    store.getExecution(event.executionId, { consistentRead: true }),
  );
  if (!meta || meta.projectId !== initial.projectId || meta.intentId !== initial.intentId) {
    await ctx.step('review-missing-intent', () =>
      store.updatePrReview({
        ...identity,
        fromState: 'REQUESTED',
        expectedRevision: initial.revision,
        state: 'FAILED',
        failureReason: 'review_intent_not_found',
      }),
    );
    return { ok: false, reason: 'review_intent_not_found' };
  }
  const row = await ctx.step('review-claim', async () => {
    const started = await store.updatePrReview({
      ...identity,
      fromState: 'REQUESTED',
      expectedRevision: initial.revision,
      state: 'RUNNING',
      deadlineAt: new Date(Date.now() + PR_REVIEW_TIMEOUT_MS).toISOString(),
    });
    if (started) return started;
    const current = await store.getPrReview(identity);
    return current?.state === 'RUNNING' && current.revision === initial.revision + 1
      ? current
      : null;
  });
  if (!row) return { ok: false, reason: 'review_attempt_replaced' };
  const sessionId = prReviewSessionIdFor(row.reviewId, row.attempt);
  let runtimeTarget;
  const grantId = await ctx.step('review-grant-id', async () => randomUUID());
  let failure = null;
  let result = null;
  let superseded = false;
  let runtime;
  try {
    runtimeTarget = resolveRuntimeTarget(meta, process.env.AGENTCORE_RUNTIME_ARN);
    const remaining = await ctx.step('review-budget', async () =>
      Math.max(1, Math.ceil((Date.parse(row.deadlineAt) - Date.now()) / 1000)),
    );
    const [done, callbackId] = await ctx.createCallback('review-result', {
      timeout: { seconds: remaining },
      heartbeatTimeout: { minutes: 5 },
    });
    const dispatched = await ctx.step('review-dispatch', async () => {
      const payload = {
        command: 'pr-review-start',
        projectId: row.projectId,
        intentId: row.intentId,
        executionId: row.executionId,
        ...prReviewScope(row),
        callbackId,
      };
      if (deps.issueGatewayGrant)
        payload.gatewayGrant = await deps.issueGatewayGrant(
          {
            mode: 'pr-review',
            projectId: row.projectId,
            intentId: row.intentId,
            executionId: row.executionId,
            ...prReviewScope(row),
          },
          {
            randomId: () => grantId,
            ttlSeconds: Math.min(remaining, PR_REVIEW_TIMEOUT_MS / 1000),
          },
        );
      const provider = credentialProviderForCli(meta.agentCli);
      const binding =
        meta.credentialBinding ?? (provider ? { provider, source: 'platform' } : null);
      if (binding && deps.issueAgentCredentialGrant)
        payload.agentCredentialGrant = await deps.issueAgentCredentialGrant({
          purpose: 'execution',
          projectId: row.projectId,
          executionId: row.executionId,
          bindings: [binding],
        });
      return deps.invokeRuntime(payload, sessionId, runtimeTarget);
    });
    if (!dispatched?.ok || !dispatched.accepted)
      failure = dispatched?.reason ?? 'review_runtime_refused';
    else {
      const outcome = decode(await done);
      runtime = outcome?.runtime;
      if (!outcome?.ok) failure = outcome?.reason ?? 'review_runtime_failed';
    }
  } catch (error) {
    failure =
      error?.name === 'CallbackTimeoutError'
        ? 'review_timed_out'
        : error?.name === 'RuntimeClientError'
          ? 'review_runtime_command_unavailable'
          : 'review_dispatch_or_callback_failed';
  }
  // Stop before exposing a terminal result, including an uncertain dispatch:
  // a timed-out Invoke may have started a job even though it returned no accept.
  try {
    await ctx.step(
      'review-stop',
      async () => {
        if (runtimeTarget && !sessionStopped(await deps.stopSession(sessionId, runtimeTarget)))
          throw new Error('Review session stop was not confirmed');
        return true;
      },
      { retryStrategy: GATEWAY_GRANT_RETIREMENT_RETRY },
    );
  } catch {
    failure = 'review_session_stop_failed';
  }
  // A submission is committed atomically before the deadline. A later CLI
  // crash or callback timeout cannot invalidate it. Stop first so this read
  // includes every accepted write from this attempt.
  if (failure !== 'review_session_stop_failed') {
    try {
      const completed = await ctx.step('review-read-result', () => store.getPrReview(identity));
      const parsed = prReviewResultSchema.safeParse(completed?.submission);
      if (
        completed?.revision !== row.revision ||
        completed?.state !== 'RUNNING' ||
        completed?.reviewId !== row.reviewId
      )
        failure = 'review_attempt_replaced';
      else if (parsed.success && completed.mergeBaseSha) {
        result = parsed.data;
        const current = await ctx.step('review-head', () =>
          deps.sourceControlOperation({
            projectId: row.projectId,
            provider: row.pullRequest.provider,
            repo: row.pullRequest.repository,
            operation: 'pr-status',
            args: { number: row.number, fullCommitHashes: true },
          }),
        );
        failure = current?.headSha ? null : 'review_head_could_not_be_verified';
        superseded = current?.headSha !== row.headSha;
      } else failure ??= 'review_result_missing_or_invalid';
    } catch {
      failure = 'review_result_could_not_be_verified';
    }
  }
  if (deps.issueGatewayGrant && deps.retireGatewayGrant) {
    try {
      await ctx.step(
        'review-retire-grant',
        () =>
          deps.retireGatewayGrant({
            grantId,
            executionId: row.executionId,
            outcome: failure ? 'failed' : 'returned',
          }),
        { retryStrategy: GATEWAY_GRANT_RETIREMENT_RETRY },
      );
    } catch {
      failure = 'review_grant_retirement_failed';
    }
  }
  const final = await ctx.step('review-finish', async () => {
    const updated = await store.updatePrReview({
      ...identity,
      fromState: 'RUNNING',
      expectedRevision: row.revision,
      state: failure ? 'FAILED' : superseded ? 'SUPERSEDED' : 'COMPLETED',
      ...(failure ? { failureReason: failure } : { result, ...(runtime ? { runtime } : {}) }),
    });
    return updated ?? store.getPrReview(identity);
  });
  return { ok: !failure, reviewId: row.reviewId, state: final?.state };
};
