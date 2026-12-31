import { describe, expect, it } from 'vitest';
import { activePrReview, prReviewResultSchema, prReviewScope } from '../pr-review.js';
import { toolsForRole, buildToolHandlers } from '../mcp/server.js';
import { createPrReviewBridge } from '../mcp/pr-review-bridge.js';
import { validateStartupContext } from '../mcp/startup-context.js';
import { normalizeGatewayScope } from '../gateway-grant.js';
import { scopeFromGrantAndSession } from '../mcp/gateway-session.js';
import { encodeGatewayContext, decodeGatewayContext } from '../mcp/gateway-context.js';

const result = {
  summary: 'Adds the requested API.',
  verdict: 'satisfied',
  findings: [],
  checks: [],
};
const row = {
  projectId: 'p',
  intentId: 'i',
  executionId: 'e',
  repository: 'github:github.com/a/b',
  number: '1',
  headSha: 'a'.repeat(40),
  reviewId: 'r',
  revision: 2,
  state: 'RUNNING',
  deadlineAt: '2099-01-01T00:00:00.000Z',
};
const grant = normalizeGatewayScope({ mode: 'pr-review', ...row, ...prReviewScope(row) });
const session = { role: 'pr-reviewer', checkpointOwner: false, canAsk: false };

describe('PR review result contract', () => {
  it('accepts a review with no findings or checks, without inventing platform checks', () => {
    expect(prReviewResultSchema.parse(result)).toEqual(result);
  });
  it('requires an explanation, known verdict and evidence for every finding and check', () => {
    for (const invalid of [
      { ...result, summary: '' },
      { ...result, verdict: 'approved' },
      { ...result, findings: [{ severity: 'P1' }] },
      { ...result, checks: [{ command: 'npm test', outcome: 'passed' }] },
    ])
      expect(prReviewResultSchema.safeParse(invalid).success).toBe(false);
    const finding = {
      severity: 'P2',
      file: 'src/api.js',
      startLine: 2,
      endLine: 3,
      problem: 'The request loses its body.',
      suggestedFix: 'Forward the parsed body.',
      evidence: 'The handler passes an empty object.',
    };
    expect(prReviewResultSchema.safeParse({ ...result, findings: [finding] }).success).toBe(true);
    for (const change of [{ file: '../outside' }, { file: '/outside' }, { endLine: 1 }])
      expect(
        prReviewResultSchema.safeParse({ ...result, findings: [{ ...finding, ...change }] })
          .success,
      ).toBe(false);
  });
});

describe('PR reviewer authorization', () => {
  it.each([false, true])(
    'opens a terminal intent only with an active review (Gateway checks: %s)',
    async (requireActive) => {
      const context = scopeFromGrantAndSession(grant, session, { processTable: 't' });
      let current = row;
      const graph = { V: () => graph, has: () => graph, hasNext: async () => true };
      const deps = {
        ...context,
        requireActive,
        store: {
          getExecution: async () => ({
            projectId: 'p',
            intentId: 'i',
            executionId: 'e',
            status: 'SUCCEEDED',
          }),
          getPrReview: async () => current,
        },
        openGraph: async () => graph,
        closeGraphSource: async () => {},
      };
      await expect(validateStartupContext(deps)).resolves.toBeUndefined();
      current = { ...row, revision: 3 };
      await expect(validateStartupContext(deps)).rejects.toThrow('no longer active');
      current = { ...row, state: 'COMPLETED' };
      await expect(validateStartupContext(deps)).rejects.toThrow('no longer active');
    },
  );

  it('exposes read tools and only its own submission tool', () => {
    const names = toolsForRole('pr-reviewer');
    expect(names).toContain('submit_pr_review');
    expect(names).toContain('get_intent_graph');
    for (const name of ['submit_review', 'create_artifact', 'ask_question', 'describe_changes'])
      expect(names).not.toContain(name);
    for (const role of ['reader', 'reviewer', 'author'])
      expect(toolsForRole(role)).not.toContain('submit_pr_review');
  });
  it('preserves signed review identity through gateway headers and refuses an author role', () => {
    const context = scopeFromGrantAndSession(grant, session, { processTable: 't' });
    expect(context.scope).toMatchObject(prReviewScope(row));
    const headers = encodeGatewayContext({
      grant: { ...grant, grantId: 'g', expiresAt: 4102444800 },
      ...context,
    });
    expect(decodeGatewayContext(headers, { processTable: 't' }).scope).toMatchObject(
      prReviewScope(row),
    );
    expect(() =>
      scopeFromGrantAndSession(grant, { role: 'author' }, { processTable: 't' }),
    ).toThrow();
    expect(() => normalizeGatewayScope({ ...grant, mode: 'execution' })).toThrow();
  });
  it('checks live attempt ownership and binds submission to that review', async () => {
    let saved;
    const store = {
      getPrReview: async () => row,
      submitPrReview: async (input) => {
        saved = input;
        return { accepted: true };
      },
    };
    const scope = { ...grant };
    const bridge = createPrReviewBridge({ store, scope });
    const output = await buildToolHandlers({ bridge }).submit_pr_review(result);
    expect(output.isError).toBeUndefined();
    expect(saved).toMatchObject({
      repository: row.repository,
      headSha: row.headSha,
      expectedRevision: 2,
      result,
    });
    for (const change of [{ reviewRevision: 1 }, { reviewId: 'other' }, { intentId: 'other' }])
      await expect(activePrReview(store, { ...scope, ...change })).rejects.toThrow(
        'no longer active',
      );
    await expect(activePrReview(store, scope, Date.parse(row.deadlineAt))).rejects.toThrow(
      'no longer active',
    );
  });
});
