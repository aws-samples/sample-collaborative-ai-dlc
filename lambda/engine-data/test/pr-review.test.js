import { describe, expect, it, vi } from 'vitest';
import { createStoreGateway } from '../store-gateway.js';
import { prReviewIdentity, prReviewScope } from '../../shared/pr-review.js';

const review = {
  executionId: 'e',
  intentId: 'i',
  projectId: 'p',
  repository: 'github:owner/repo',
  number: '1',
  headSha: 'a'.repeat(40),
  reviewId: 'r',
  revision: 2,
  state: 'RUNNING',
  deadlineAt: '2099-01-01T00:00:00Z',
};
const result = { summary: 'Done', verdict: 'satisfied', findings: [], checks: [] };
const setup = (change = {}) => {
  const scope = {
    mode: 'pr-review',
    projectId: 'p',
    intentId: 'i',
    executionId: 'e',
    ...prReviewScope(review),
  };
  const store = {
    getExecution: vi.fn(async () => ({ projectId: 'p', intentId: 'i', status: 'SUCCEEDED' })),
    getPrReview: vi.fn(async () => ({ ...review, ...change })),
    preparePrReview: vi.fn(async () => review),
    submitPrReview: vi.fn(async () => review),
    updateExecution: vi.fn(),
  };
  // Signature verification has its own suite. Here the injected verifier fixes
  // the signed scope so these cases exercise the engine-data access boundary.
  const gateway = createStoreGateway({ verifyGrant: async () => scope, createStore: () => store });
  const ask = (method, args) => gateway({ op: `store.${method}`, grant: 'test', args });
  return { store, ask, scope };
};
describe('PR review engine-data access', () => {
  it('reads terminal META and writes only the active review attempt', async () => {
    const { store, ask } = setup();
    expect(await ask('getExecution', ['e'])).toMatchObject({ ok: true });
    expect(await ask('getPrReview', [prReviewIdentity(review)])).toMatchObject({ ok: true });
    expect(
      await ask('preparePrReview', [
        { ...prReviewIdentity(review), expectedRevision: 2, mergeBaseSha: 'b'.repeat(40) },
      ]),
    ).toMatchObject({ ok: true });
    expect(
      await ask('submitPrReview', [{ ...prReviewIdentity(review), expectedRevision: 2, result }]),
    ).toMatchObject({ ok: true });
    expect(store.submitPrReview).toHaveBeenCalledTimes(1);
  });
  it.each([
    { expectedRevision: 3 },
    { number: '2' },
    { headSha: 'b'.repeat(40) },
    { executionId: 'other' },
    { projectId: 'other' },
    { result: { summary: 'Missing verdict' } },
  ])('rejects an altered identity or invalid result: %j', async (change) => {
    const { store, ask } = setup();
    expect(
      await ask('submitPrReview', [
        { ...prReviewIdentity(review), expectedRevision: 2, result, ...change },
      ]),
    ).toMatchObject({ error: { name: 'EngineDataAccessDenied' } });
    expect(store.submitPrReview).not.toHaveBeenCalled();
  });
  it.each([{ state: 'FAILED' }, { revision: 4 }, { deadlineAt: '2000-01-01T00:00:00Z' }])(
    'refuses retired review access: %j',
    async (change) => {
      const { ask } = setup(change);
      expect(await ask('getExecution', ['e'])).toMatchObject({
        error: { name: 'EngineDataAccessDenied' },
      });
    },
  );
  it('cannot mutate the original intent or act with an ordinary execution grant', async () => {
    const { ask, store, scope } = setup();
    expect(await ask('updateExecution', [{ executionId: 'e', status: 'RUNNING' }])).toMatchObject({
      error: { name: 'EngineDataAccessDenied' },
    });
    expect(store.updateExecution).not.toHaveBeenCalled();
    scope.mode = 'execution';
    expect(
      await ask('submitPrReview', [{ ...prReviewIdentity(review), expectedRevision: 2, result }]),
    ).toMatchObject({ error: { name: 'EngineDataAccessDenied' } });
    expect(store.submitPrReview).not.toHaveBeenCalled();
  });
});
