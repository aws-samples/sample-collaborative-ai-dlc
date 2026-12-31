import { describe, expect, it, vi } from 'vitest';
import { handlePrReviews } from '../pr-reviews.js';
import { buildPrReviewRow } from '../../shared/v2-process-keys.js';

const headSha = 'a'.repeat(40);
const meta = {
  executionId: 'i',
  intentId: 'i',
  projectId: 'p',
  status: 'SUCCEEDED',
  orchestratorRunId: 'run',
  deliveryPolicyVersion: 1,
  prReview: { mode: 'on-request', prompt: 'Pinned prompt' },
};
const target = { kind: 'final', repository: 'owner/repo' };
const live = {
  number: 1,
  headSha,
  targetSha: 'b'.repeat(40),
  sourceBranch: 'intent/i',
  targetBranch: 'main',
  sameRepository: true,
  title: 'A change',
  body: 'Description',
  comments: [],
};
const harness = (overrides = {}) => {
  let review;
  const deps = {
    method: 'POST',
    projectId: 'p',
    intentId: 'i',
    input: { target },
    requestedBy: 'member',
    operation: vi.fn(async () => live),
    launch: vi.fn(),
    lookupReviewStatus: vi.fn(async () => null),
    stopReview: vi.fn(async () => ({ stopped: true })),
    graphPrs: vi.fn(async () => []),
    response: (status, body) => ({ status, body }),
    store: {
      getExecution: vi.fn(async () => ({ ...meta, ...overrides })),
      getExecutionRecords: vi.fn(async () => ({
        deliveries: [
          {
            orchestratorRunId: 'run',
            repositories: [
              {
                repoId: 'owner/repo',
                provider: 'github',
                branch: 'intent/i',
                status: 'succeeded',
                pr: { prNumber: 1 },
              },
            ],
          },
        ],
      })),
      listUnitPrs: vi.fn(async () => [
        {
          repository: 'owner/repo',
          provider: 'github',
          number: 1,
          sourceBranch: 'intent/i',
        },
      ]),
      createPrReview: vi.fn(
        async (input) =>
          (review ??= buildPrReviewRow({
            ...input,
            reviewId: 'r',
            now: new Date().toISOString(),
          })),
      ),
      listPrReviews: vi.fn(async () => (review ? [review] : [])),
      getPrReview: vi.fn(async () => review),
      updatePrReview: vi.fn(async (input) => {
        if (review.state !== input.fromState || review.revision !== input.expectedRevision)
          return null;
        review = {
          ...review,
          ...input,
          state: input.state,
          revision: review.revision + 1,
          attempt: review.attempt + (input.state === 'REQUESTED' ? 1 : 0),
        };
        return review;
      }),
    },
  };
  return {
    deps,
    row: () => review,
    set: (change) => {
      review = { ...review, ...change };
    },
  };
};

describe('requesting a PR review', () => {
  it('treats an already-started durable attempt as the same request', async () => {
    const { deps } = harness();
    deps.launch.mockRejectedValue(
      Object.assign(new Error('Already started'), {
        name: 'DurableExecutionAlreadyStartedException',
      }),
    );
    expect((await handlePrReviews(deps)).status).toBe(202);
    expect(deps.store.updatePrReview).not.toHaveBeenCalled();
  });
  it.each(['REQUESTED', 'RUNNING'])(
    'retries a %s review after its durable worker ended',
    async (state) => {
      const { deps, set, row } = harness();
      await handlePrReviews(deps);
      set({ state, deadlineAt: new Date(Date.now() + 100000).toISOString() });
      deps.lookupReviewStatus.mockResolvedValue('FAILED');
      const response = await handlePrReviews(deps);
      expect(response.status).toBe(202);
      expect(row()).toMatchObject({ state: 'REQUESTED', attempt: 2 });
      expect(deps.stopReview).toHaveBeenCalledTimes(state === 'RUNNING' ? 1 : 0);
      expect(deps.launch.mock.calls.at(-1)[0]).toMatchObject({ attempt: 2 });
    },
  );
  it('recovers an expired running attempt but leaves an active attempt alone', async () => {
    const { deps, set, row } = harness();
    await handlePrReviews(deps);
    deps.lookupReviewStatus.mockResolvedValue('RUNNING');
    set({
      state: 'RUNNING',
      deadlineAt: new Date(Date.now() + 100000).toISOString(),
    });
    await handlePrReviews(deps);
    expect(deps.stopReview).not.toHaveBeenCalled();
    set({ deadlineAt: new Date(Date.now() - 15 * 60_000 - 1).toISOString() });
    await handlePrReviews(deps);
    expect(row()).toMatchObject({ state: 'REQUESTED', attempt: 2 });
    expect(deps.stopReview).toHaveBeenCalledTimes(1);
  });
  it.each([2, 14])(
    'keeps a live worker finishing its valid result %i minutes after the CLI deadline',
    async (minutes) => {
      const { deps, set, row } = harness();
      await handlePrReviews(deps);
      const submission = { summary: 'Done', verdict: 'satisfied', findings: [], checks: [] };
      set({
        state: 'RUNNING',
        deadlineAt: new Date(Date.now() - minutes * 60_000).toISOString(),
        submission,
        mergeBaseSha: 'b'.repeat(40),
      });
      deps.lookupReviewStatus.mockResolvedValue('RUNNING');
      const before = { ...row() };
      expect((await handlePrReviews(deps)).status).toBe(202);
      expect(row()).toEqual(before);
      expect(deps.store.updatePrReview).not.toHaveBeenCalled();
      expect(deps.stopReview).not.toHaveBeenCalled();
      expect(deps.launch).toHaveBeenCalledTimes(1);
    },
  );
  it('does not retry if stopping the expired session failed', async () => {
    const { deps, set, row } = harness();
    await handlePrReviews(deps);
    set({
      state: 'RUNNING',
      deadlineAt: new Date(Date.now() - 61000).toISOString(),
    });
    deps.stopReview.mockResolvedValue({ stopped: false });
    expect((await handlePrReviews(deps)).status).toBe(503);
    expect(row().attempt).toBe(1);
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });
  it('records an unclaimed dispatch failure so the member can retry', async () => {
    const { deps } = harness();
    deps.launch.mockRejectedValue(new Error('Transport failed'));
    const response = await handlePrReviews(deps);
    expect(response.status).toBe(503);
    expect(response.body.review.state).toBe('FAILED');
    expect(deps.store.updatePrReview).toHaveBeenCalledWith(
      expect.objectContaining({
        fromState: 'REQUESTED',
        state: 'FAILED',
        failureReason: 'review_dispatch_failed',
      }),
    );
  });

  it('reviews the saved final PR of a succeeded intent and returns the same head on duplicate requests', async () => {
    const { deps, row, set } = harness();
    const first = await handlePrReviews(deps);
    expect(first.status).toBe(202);
    expect(row()).toMatchObject({
      prompt: 'Pinned prompt',
      headSha,
      baseSha: live.targetSha,
      number: '1',
      intentId: 'i',
    });
    expect(deps.launch).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: 'r', expectedRevision: 1 }),
    );
    set({ state: 'COMPLETED', result: { summary: 'Done' } });
    const again = await handlePrReviews(deps);
    expect(again.status).toBe(200);
    expect(again.body.review.reviewId).toBe(first.body.review.reviewId);
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(again.body.review).not.toHaveProperty('pk');
  });
  it('reviews a unit PR while its intent waits and retries a failure', async () => {
    const { deps, set } = harness({ status: 'WAITING' });
    deps.input = {
      target: { ...target, kind: 'unit', sectionIndex: 1, unitSlug: 'api' },
    };
    expect((await handlePrReviews(deps)).body.review).toMatchObject({
      unitSlug: 'api',
      sectionIndex: 1,
    });
    set({ state: 'FAILED' });
    expect((await handlePrReviews(deps)).body.review.attempt).toBe(2);
    expect(deps.store.getExecutionRecords).not.toHaveBeenCalled();
  });
  it.each([{ prReview: undefined }, { prReview: { mode: 'off' } }, { projectId: 'another-space' }])(
    'refuses off policies and another project: %j',
    async (change) => {
      const { deps } = harness(change);
      expect((await handlePrReviews(deps)).status).toBe(change.projectId ? 404 : 409);
      expect(deps.operation).not.toHaveBeenCalled();
      expect(deps.launch).not.toHaveBeenCalled();
    },
  );
  it('refuses an arbitrary PR selector, a missing delivery and a fork substituted at the provider', async () => {
    const { deps } = harness();
    deps.input.target = { ...target, number: 99 };
    expect((await handlePrReviews(deps)).status).toBe(400);
    deps.input.target = { ...target, repository: 'other/repo' };
    expect((await handlePrReviews(deps)).status).toBe(404);
    deps.input.target = target;
    deps.operation.mockResolvedValue({ ...live, sameRepository: false });
    expect((await handlePrReviews(deps)).status).toBe(409);
    expect(deps.launch).not.toHaveBeenCalled();
  });
  it('reads persisted results without starting another session or contacting the provider', async () => {
    const { deps } = harness();
    await handlePrReviews(deps);
    deps.method = 'GET';
    deps.launch.mockClear();
    deps.operation.mockClear();
    expect((await handlePrReviews(deps)).body.reviews).toHaveLength(1);
    expect(deps.launch).not.toHaveBeenCalled();
    expect(deps.operation).not.toHaveBeenCalled();
  });
});
