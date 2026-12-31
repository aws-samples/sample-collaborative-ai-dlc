import { z } from 'zod';
import { canonicalRepo } from '../shared/source-control-bindings.js';
import {
  deliveryView,
  recordedPullRequests,
  usesLegacyPrRecords,
} from '../shared/final-delivery.js';
import { effectivePrReview } from '../shared/pr-review-policy.js';
import {
  PR_REVIEW_INPUT_MAX_BYTES,
  PR_REVIEW_TIMEOUT_MS,
  prReviewIdentity,
} from '../shared/pr-review.js';

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('final'), repository: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('unit'),
      repository: z.string().min(1),
      sectionIndex: z.number().int().nonnegative(),
      unitSlug: z.string().min(1),
    })
    .strict(),
]);
// The CLI still stops at 30 minutes. A live durable worker needs time after
// that deadline for both cleanup steps: each has up to eight retries with
// delays capped at 60 seconds. Allow those retries and scheduling overhead
// before treating an otherwise RUNNING durable invocation as lost.
const REVIEW_FINISH_GRACE_MS = 15 * 60 * 1000;

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const repositoryIdentity = (provider, repository) =>
  `${provider}:${canonicalRepo(provider, repository)}`;

// Call only after the common intent-route membership/viewer guard. A caller
// selects a saved delivery target; provider, PR number and head are server-owned.
export const resolveReviewTarget = async ({ store, meta, target, graphPrs }) => {
  if (target.kind === 'unit') {
    const rows = await store.listUnitPrs(meta.executionId, {
      sectionIndex: target.sectionIndex,
      slug: target.unitSlug,
    });
    const row = rows.find(
      (pr) => pr.repository === target.repository && pr.number != null && pr.state !== 'UNCHANGED',
    );
    if (!row) throw fail(404, 'This intent has no pull request for that unit and repository');
    return {
      provider: row.provider,
      repository: row.repository,
      number: row.number,
      sourceBranch: row.sourceBranch,
      unitSlug: target.unitSlug,
      sectionIndex: target.sectionIndex,
    };
  }
  const records = await store.getExecutionRecords(meta.executionId);
  records.meta = meta;
  const delivery = recordedPullRequests(
    records,
    usesLegacyPrRecords(records) ? await graphPrs() : [],
  );
  const row = deliveryView(meta, delivery).repositories.find(
    (entry) => entry.repoId === target.repository && entry.pr?.prNumber != null,
  );
  if (!row) throw fail(404, 'This intent has no final pull request for that repository');
  return {
    provider: row.provider,
    repository: row.repoId,
    number: row.pr.prNumber,
    sourceBranch: row.branch,
    unitSlug: null,
    sectionIndex: null,
  };
};

export const reviewView = (row) =>
  row &&
  Object.fromEntries(
    [
      'reviewId',
      'projectId',
      'intentId',
      'repository',
      'number',
      'headSha',
      'baseSha',
      'mergeBaseSha',
      'unitSlug',
      'sectionIndex',
      'prompt',
      'state',
      'attempt',
      'result',
      'failureReason',
      'failures',
      'createdAt',
      'startedAt',
      'completedAt',
      'supersededAt',
      'deadlineAt',
      'runtime',
    ].map((field) => [field, row[field] ?? null]),
  );

export const handlePrReviews = async ({
  method,
  projectId,
  intentId,
  input,
  requestedBy,
  store,
  operation,
  launch,
  lookupReviewStatus = async () => null,
  stopReview,
  now = Date.now,
  graphPrs,
  response,
}) => {
  try {
    const parsed = targetSchema.safeParse(input?.target);
    if (!parsed.success)
      return response(400, {
        error: 'Choose a final PR repository, or a unit PR repository, sectionIndex and unitSlug',
      });
    const meta = await store.getExecution(intentId, { consistentRead: true });
    if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
    const policy = effectivePrReview(meta.prReview);
    if (method === 'POST' && policy.mode === 'off')
      return response(409, {
        error: 'Pull request review is off for this intent',
      });
    const target = await resolveReviewTarget({
      store,
      meta,
      target: parsed.data,
      graphPrs,
    });
    const identity = {
      executionId: meta.executionId,
      projectId,
      repository: repositoryIdentity(target.provider, target.repository),
      number: String(target.number),
    };
    if (method === 'GET') {
      const rows = await store.listPrReviews(identity);
      return response(200, {
        reviews: rows.filter((row) => row.intentId === intentId).map(reviewView),
      });
    }
    const live = await operation({
      projectId,
      provider: target.provider,
      repo: target.repository,
      operation: 'pr-review-input',
      args: { number: target.number },
    });
    if (!live) throw fail(404, 'The pull request could not be read');
    if (
      live.sameRepository !== true ||
      live.sourceBranch !== target.sourceBranch ||
      String(live.number) !== String(target.number)
    )
      throw fail(409, 'The pull request no longer matches the intent delivery');
    if (
      ![live.headSha, live.targetSha].every((sha) =>
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha ?? ''),
      )
    )
      throw fail(409, 'The pull request head or base revision could not be read');
    const pullRequest = {
      ...target,
      title: live.title,
      body: live.body,
      comments: live.comments,
      sourceBranch: live.sourceBranch,
      targetBranch: live.targetBranch,
      url: live.url,
    };
    if (Buffer.byteLength(JSON.stringify(pullRequest)) > PR_REVIEW_INPUT_MAX_BYTES)
      throw fail(
        413,
        'The pull request description and comments exceed the review input limit (128 KiB)',
      );
    let row = await store.createPrReview({
      ...identity,
      headSha: live.headSha,
      baseSha: live.targetSha,
      intentId,
      prompt: policy.prompt,
      trigger: 'on-request',
      requestedBy,
      pullRequest,
      unitSlug: target.unitSlug,
      sectionIndex: target.sectionIndex,
    });
    if (row.intentId !== intentId)
      throw fail(409, 'This pull request is already linked to a different intent');
    if (['REQUESTED', 'RUNNING'].includes(row.state)) {
      const status = await lookupReviewStatus(row);
      const expired =
        row.state === 'RUNNING'
          ? now() > Date.parse(row.deadlineAt) + (status ? REVIEW_FINISH_GRACE_MS : 60_000)
          : !status &&
            now() > Date.parse(row.updatedAt ?? row.createdAt) + PR_REVIEW_TIMEOUT_MS + 60_000;
      if (expired || ['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'STOPPED'].includes(status)) {
        // Stop only this review's session. A stale durable worker cannot take
        // ownership of the next attempt: every write checks the old revision.
        if (row.state === 'RUNNING') {
          const stopped = await stopReview(row, meta);
          if (!stopped?.stopped && !stopped?.notFound && !stopped?.skipped)
            throw fail(503, 'The old review session could not be stopped. Retry the request.');
        }
        row =
          (await store.updatePrReview({
            ...prReviewIdentity(row),
            fromState: row.state,
            expectedRevision: row.revision,
            state: 'FAILED',
            failureReason: 'review_worker_lost',
          })) ?? (await store.getPrReview(row));
      }
    }
    if (row.state === 'FAILED') {
      row =
        (await store.updatePrReview({
          ...prReviewIdentity(row),
          fromState: 'FAILED',
          expectedRevision: row.revision,
          state: 'REQUESTED',
        })) ?? (await store.getPrReview(row));
    }
    if (row.state === 'REQUESTED') {
      // A repeated request also repairs a request whose API process died before
      // dispatch. The durable name and worker claim are identical for that attempt.
      try {
        await launch({
          ...prReviewIdentity(row),
          intentId,
          reviewId: row.reviewId,
          expectedRevision: row.revision,
          attempt: row.attempt,
        });
      } catch (error) {
        if (error.name !== 'DurableExecutionAlreadyStartedException') {
          const failed = await store.updatePrReview({
            ...prReviewIdentity(row),
            fromState: 'REQUESTED',
            expectedRevision: row.revision,
            state: 'FAILED',
            failureReason: 'review_dispatch_failed',
          });
          // A worker that already claimed this request owns its outcome. An
          // uncertain API response must not fail that running attempt.
          if (failed)
            return response(503, {
              error: 'The review could not be started. Retry the request.',
              review: reviewView(failed),
            });
          row = await store.getPrReview(row);
        }
      }
    }
    return response(['REQUESTED', 'RUNNING'].includes(row.state) ? 202 : 200, {
      review: reviewView(row),
    });
  } catch (error) {
    if (error.statusCode) return response(error.statusCode, { error: error.message });
    throw error;
  }
};
