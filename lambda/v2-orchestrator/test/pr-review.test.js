import { describe, expect, it, vi } from 'vitest';
import { runPrReview } from '../pr-review.js';
import { buildPrReviewRow } from '../../shared/v2-process-keys.js';

const headSha = 'a'.repeat(40);
const result = {
  summary: 'Solves the problem',
  verdict: 'satisfied',
  findings: [],
  checks: [],
};
const setup = ({
  state = 'SUCCEEDED',
  moved = false,
  outcome = { ok: true },
  dispatchError = false,
  callbackError = false,
  missingResult = false,
} = {}) => {
  let row = buildPrReviewRow({
    projectId: 'p',
    executionId: 'i',
    intentId: 'i',
    repository: 'github:owner/repo',
    number: '1',
    headSha,
    reviewId: 'r',
    prompt: 'Review the pull request.',
    trigger: 'on-request',
    now: new Date().toISOString(),
    pullRequest: { provider: 'github', repository: 'owner/repo' },
  });
  const meta = {
    projectId: 'p',
    intentId: 'i',
    executionId: 'i',
    status: state,
    agentCli: 'opencode',
    cliModels: { opencode: 'amazon-bedrock/pinned' },
    environment: { runtimeArn: 'arn:pinned', runtimeEndpoint: 'revision' },
  };
  let finish;
  let reject;
  const ctx = {
    step: vi.fn(async (_name, fn) => fn()),
    createCallback: vi.fn(async () => {
      const done = new Promise((res, rej) => {
        finish = res;
        reject = rej;
      });
      done.catch(() => {});
      return [done, 'cb'];
    }),
  };
  const store = {
    getPrReview: vi.fn(async () => ({ ...row })),
    getExecution: vi.fn(async () => meta),
    updatePrReview: vi.fn(async (input) => {
      if (row.state !== input.fromState || row.revision !== input.expectedRevision) return null;
      row = { ...row, ...input, revision: row.revision + 1 };
      return { ...row };
    }),
    updateExecution: vi.fn(),
    appendEvent: vi.fn(),
    putStage: vi.fn(),
  };
  const deps = {
    store,
    issueGatewayGrant: vi.fn(async () => 'grant'),
    issueAgentCredentialGrant: vi.fn(async () => 'credentials'),
    retireGatewayGrant: vi.fn(async () => ({})),
    stopSession: vi.fn(async () => ({ stopped: true })),
    sourceControlOperation: vi.fn(async () => ({
      headSha: moved ? 'c'.repeat(40) : headSha,
    })),
    invokeRuntime: vi.fn(async () => {
      if (dispatchError) throw new Error('Transport lost');
      if (!missingResult) row = { ...row, submission: result, mergeBaseSha: 'b'.repeat(40) };
      if (callbackError)
        reject(
          Object.assign(new Error('Deadline exceeded'), {
            name: 'CallbackTimeoutError',
          }),
        );
      else finish(JSON.stringify(outcome));
      return { ok: true, accepted: true };
    }),
  };
  return {
    ctx,
    deps,
    row: () => row,
    event: { ...row, expectedRevision: row.revision },
  };
};

describe('independent PR review execution', () => {
  it('records a failure if the original intent disappeared before dispatch', async () => {
    const { ctx, deps, event, row } = setup();
    deps.store.getExecution.mockResolvedValue(null);
    expect(await runPrReview(event, ctx, deps)).toMatchObject({
      ok: false,
      reason: 'review_intent_not_found',
    });
    expect(row()).toMatchObject({
      state: 'FAILED',
      failureReason: 'review_intent_not_found',
    });
    expect(deps.invokeRuntime).not.toHaveBeenCalled();
  });

  it.each(['SUCCEEDED', 'WAITING'])(
    'reviews without changing a %s intent or its durable stages',
    async (state) => {
      const { ctx, deps, event, row } = setup({ state });
      expect(await runPrReview(event, ctx, deps)).toMatchObject({
        ok: true,
        state: 'COMPLETED',
      });
      expect(row().result).toEqual(result);
      expect(deps.invokeRuntime.mock.calls[0][1]).toContain('pr-review-r-1');
      expect(deps.invokeRuntime.mock.calls[0][2]).toMatchObject({
        agentRuntimeArn: 'arn:pinned',
        qualifier: 'revision',
      });
      expect(ctx.createCallback.mock.calls[0][1].timeout.seconds).toBeLessThanOrEqual(1800);
      for (const name of ['updateExecution', 'appendEvent', 'putStage'])
        expect(deps.store[name]).not.toHaveBeenCalled();
      expect(deps.stopSession).toHaveBeenCalledTimes(1);
      expect(deps.retireGatewayGrant).toHaveBeenCalledTimes(1);
    },
  );
  it('retains a completed result for the old head as superseded', async () => {
    const { ctx, deps, event, row } = setup({ moved: true });
    await runPrReview(event, ctx, deps);
    expect(row()).toMatchObject({ state: 'SUPERSEDED', headSha, result });
  });
  it.each([
    { callbackError: true },
    { outcome: { ok: false, reason: 'review_timed_out' } },
    { callbackError: true, moved: true },
  ])('keeps a valid submission when the CLI or callback later fails: %j', async (options) => {
    const { ctx, deps, event, row } = setup(options);
    await runPrReview(event, ctx, deps);
    expect(row()).toMatchObject({
      state: options.moved ? 'SUPERSEDED' : 'COMPLETED',
      result,
    });
    expect(deps.stopSession.mock.invocationCallOrder[0]).toBeLessThan(
      deps.sourceControlOperation.mock.invocationCallOrder[0],
    );
  });
  it('does not expose a result if the separate session could not be stopped', async () => {
    const { ctx, deps, event, row } = setup();
    deps.stopSession.mockResolvedValue({ stopped: false });
    await runPrReview(event, ctx, deps);
    expect(row()).toMatchObject({
      state: 'FAILED',
      failureReason: 'review_session_stop_failed',
    });
  });
  it.each([
    { dispatchError: true },
    { callbackError: true, missingResult: true },
    { missingResult: true },
    { outcome: { ok: false, reason: 'review_timed_out' }, missingResult: true },
  ])('fails and stops the dedicated session: %j', async (options) => {
    const { ctx, deps, event, row } = setup(options);
    expect((await runPrReview(event, ctx, deps)).ok).toBe(false);
    expect(row().state).toBe('FAILED');
    expect(row().failureReason).toBeTruthy();
    if (options.callbackError) expect(row().failureReason).toBe('review_timed_out');
    expect(deps.stopSession).toHaveBeenCalledTimes(1);
  });
});
