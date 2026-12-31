import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createProcessStore } from '../v2-process-store.js';
import { cleanup, createAuthTable, ddb, requireDynamoDbLocal } from './helpers/auth-table.js';

const identity = {
  projectId: 'space-1',
  repository: 'https://github.com/owner/repo',
  number: 42,
  headSha: 'head-a',
};
const input = {
  ...identity,
  intentId: 'intent-1',
  executionId: 'execution-1',
  unitSlug: 'checkout',
  sectionIndex: 1,
  trigger: 'on-request',
  requestedBy: 'member-1',
  prompt: 'Review the pull request.',
};
const result = {
  summary: 'The change solves the problem.',
  verdict: 'satisfied',
  findings: [],
  checks: [{ command: 'npm test', outcome: 'passed', evidence: '12 tests passed' }],
};
let store;
beforeAll(requireDynamoDbLocal);
afterAll(cleanup);
beforeEach(async () => {
  store = createProcessStore({
    ddb,
    tableName: await createAuthTable('pr-reviews'),
    clock: () => '2026-12-30T12:00:00.000Z',
  });
});
const transition = (row, state, extra = {}) =>
  store.updatePrReview({
    ...identity,
    fromState: row.state,
    expectedRevision: row.revision,
    state,
    ...extra,
  });

describe('PR review records', () => {
  it('accepts one validated submission from the active attempt and fences preparation and late submissions', async () => {
    const running = await transition(await store.createPrReview(input), 'RUNNING');
    const args = { ...identity, expectedRevision: running.revision };
    expect(await store.preparePrReview({ ...args, mergeBaseSha: 'a'.repeat(40) })).toMatchObject({
      mergeBaseSha: 'a'.repeat(40),
    });
    await expect(
      store.submitPrReview({ ...args, result: { ...result, verdict: 'approve' } }),
    ).rejects.toThrow();
    await expect(store.submitPrReview({ ...args, result })).resolves.toEqual({ accepted: true });
    await expect(store.submitPrReview({ ...args, result })).resolves.toEqual({ accepted: true });
    await expect(
      store.submitPrReview({ ...args, result: { ...result, summary: 'Another result' } }),
    ).rejects.toThrow();
    const failed = await transition(running, 'FAILED', { failureReason: 'Stopped' });
    const retry = await transition(failed, 'REQUESTED');
    const next = await transition(retry, 'RUNNING');
    await expect(store.submitPrReview({ ...args, result })).rejects.toThrow();
    expect(await store.preparePrReview({ ...args, mergeBaseSha: 'b'.repeat(40) })).toBeNull();
    expect(next.submission).toBeNull();
    await expect(
      store.submitPrReview({ ...identity, expectedRevision: next.revision, result }),
    ).resolves.toEqual({ accepted: true });
  });
  it('creates one record per space, repository, PR and head even with concurrent requests', async () => {
    const [first, second] = await Promise.all([
      store.createPrReview(input),
      store.createPrReview(input),
    ]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      ...input,
      number: '42',
      type: 'PullRequestReview',
      state: 'REQUESTED',
      attempt: 1,
      revision: 1,
      result: null,
      publicationReceipts: {},
    });
    expect(
      await store.createPrReview({
        ...input,
        prompt: 'Changed prompt',
        trigger: 'automatic',
        number: '42',
      }),
    ).toEqual(first);
    const next = await store.createPrReview({ ...input, headSha: 'head-b' });
    expect(next.pk).toBe(first.pk);
    expect(next.sk).not.toBe(first.sk);
    expect(await store.listPrReviews(identity)).toHaveLength(2);
    for (const different of [
      { projectId: 'space-2' },
      { repository: 'https://gitlab.com/owner/repo' },
      { number: 43 },
    ]) {
      expect((await store.createPrReview({ ...input, ...different })).pk).not.toBe(first.pk);
    }
  });

  it('rejects stale and out-of-order writers and keeps completed results when superseded', async () => {
    const requested = await store.createPrReview(input);
    await expect(transition(requested, 'COMPLETED', { result })).rejects.toThrow('transition');
    const running = await transition(requested, 'RUNNING');
    expect(
      await transition(requested, 'FAILED', { failureReason: 'Late dispatch failure' }),
    ).toBeNull();
    const completed = await transition(running, 'COMPLETED', { result });
    expect(await transition(running, 'FAILED', { failureReason: 'Late failure' })).toBeNull();
    await expect(transition(completed, 'REQUESTED')).rejects.toThrow('transition');
    const superseded = await transition(completed, 'SUPERSEDED');
    expect(superseded.result).toEqual(result);
    expect(superseded.completedAt).toBe(completed.completedAt);
    expect(await store.getPrReview(identity)).toEqual(superseded);
  });

  it('retries a failed attempt without accepting its late result or losing the failure history', async () => {
    const requested = await store.createPrReview(input);
    const running = await transition(requested, 'RUNNING');
    const failed = await transition(running, 'FAILED', { failureReason: 'Runtime stopped' });
    const retry = await transition(failed, 'REQUESTED');
    expect(retry).toMatchObject({
      attempt: 2,
      failureReason: null,
      failures: [{ attempt: 1, reason: 'Runtime stopped', failedAt: '2026-12-30T12:00:00.000Z' }],
    });
    const secondRunning = await transition(retry, 'RUNNING');
    expect(await transition(running, 'COMPLETED', { result })).toBeNull();
    const completed = await transition(secondRunning, 'COMPLETED', { result });
    expect(completed.attempt).toBe(2);
    expect(await store.createPrReview(input)).toEqual(completed);
  });

  it('never creates a record through an update and requires explicit ownership', async () => {
    expect(
      await store.updatePrReview({
        ...identity,
        fromState: 'REQUESTED',
        expectedRevision: 1,
        state: 'RUNNING',
      }),
    ).toBeNull();
    await expect(
      store.updatePrReview({ ...identity, fromState: 'REQUESTED', state: 'RUNNING' }),
    ).rejects.toThrow('revision');
    const requested = await store.createPrReview(input);
    const running = await transition(requested, 'RUNNING');
    await expect(transition(running, 'COMPLETED')).rejects.toThrow('result');
    await expect(transition(running, 'FAILED')).rejects.toThrow('failureReason');
  });
});
