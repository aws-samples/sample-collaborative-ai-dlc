import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from '@aws/durable-execution-sdk-js-testing';
import { runPrReview } from '../pr-review.js';
import { buildPrReviewRow } from '../../shared/v2-process-keys.js';

beforeAll(() => LocalDurableTestRunner.setupTestEnvironment());
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

it.each([true, false])(
  'completes the independent durable invocation with runtime acceptance %s',
  async (accepted) => {
    let row = buildPrReviewRow({
      projectId: 'p',
      intentId: 'i',
      executionId: 'i',
      repository: 'github:owner/repo',
      number: '1',
      headSha: 'a'.repeat(40),
      reviewId: 'review',
      prompt: 'Review the pull request.',
      now: new Date().toISOString(),
      trigger: 'on-request',
      pullRequest: { provider: 'github', repository: 'owner/repo' },
    });
    const event = { ...row, expectedRevision: row.revision };
    const meta = {
      projectId: 'p',
      intentId: 'i',
      executionId: 'i',
      status: 'SUCCEEDED',
      agentCli: 'opencode',
      environment: { runtimeArn: 'arn:pinned', runtimeEndpoint: 'revision' },
    };
    const store = {
      getExecution: vi.fn(async () => meta),
      getPrReview: vi.fn(async () => ({ ...row })),
      updatePrReview: vi.fn(async (input) => {
        if (row.state !== input.fromState || row.revision !== input.expectedRevision) return null;
        row = { ...row, ...input, revision: row.revision + 1 };
        return { ...row };
      }),
    };
    const deps = {
      store,
      invokeRuntime: vi.fn(async () => ({
        ok: accepted,
        accepted,
        reason: accepted ? undefined : 'unsupported_command',
      })),
      stopSession: vi.fn(async () => ({ stopped: true })),
      sourceControlOperation: vi.fn(async () => ({ headSha: row.headSha })),
    };
    let signalSuspension;
    const suspended = new Promise((resolve) => {
      signalSuspension = resolve;
    });
    const handler = withDurableExecution((input, ctx) => runPrReview(input, ctx, deps));
    const runner = new LocalDurableTestRunner({
      handlerFunction: async (...args) => {
        const response = await handler(...args);
        if (response.Status === 'PENDING') signalSuspension();
        return response;
      },
    });
    const completed = runner.run({ payload: event });
    if (accepted) {
      await Promise.race([
        suspended,
        completed.then(() => {
          throw new Error('Review ended before its callback');
        }),
      ]);
      const callback = await runner
        .getOperation('review-result')
        .waitForData(WaitingOperationStatus.STARTED);
      await vi.waitUntil(() => deps.invokeRuntime.mock.calls.length > 0, { timeout: 10000 });
      row = {
        ...row,
        mergeBaseSha: 'b'.repeat(40),
        submission: { summary: 'Done', verdict: 'satisfied', findings: [], checks: [] },
      };
      await callback.sendCallbackSuccess(JSON.stringify({ ok: true }));
    }
    const execution = await completed;
    expect(execution.getResult()).toMatchObject({
      ok: accepted,
      state: accepted ? 'COMPLETED' : 'FAILED',
    });
    if (accepted) expect(execution.getInvocations().length).toBeGreaterThan(1);
    expect(deps.invokeRuntime).toHaveBeenCalledTimes(1);
    expect(deps.stopSession).toHaveBeenCalledTimes(1);
    expect(store.updatePrReview).toHaveBeenCalledTimes(2);
    expect(meta.status).toBe('SUCCEEDED');
    expect(
      execution.getOperations().map((operation) => operation.getOperationData()?.Name),
    ).toContain('review-finish');
  },
);
