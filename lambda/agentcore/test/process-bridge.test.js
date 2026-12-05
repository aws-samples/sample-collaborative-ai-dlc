import { describe, it, expect } from 'vitest';
import { createProcessBridge } from '../mcp/process-bridge.js';

// In-memory fake of the process store — only the methods the bridge calls.
const fakeStore = () => {
  const humanTasks = new Map();
  const events = [];
  const outputs = [];
  const execPatches = [];
  let seq = 0;
  return {
    humanTasks,
    events,
    outputs,
    execPatches,
    async createHumanTask(args) {
      humanTasks.set(args.humanTaskId, {
        ...args,
        status: 'pending',
        answer: null,
      });
      return humanTasks.get(args.humanTaskId);
    },
    async getHumanTask(_executionId, humanTaskId) {
      return humanTasks.get(humanTaskId) ?? null;
    },
    stagePatches: [],
    async updateExecution(patch) {
      execPatches.push(patch);
    },
    async updateStageState(patch) {
      this.stagePatches.push(patch);
    },
    async resumeStageRow(patch) {
      this.stagePatches.push({ ...patch, state: 'RUNNING', resumed: true });
    },
    async appendEvent(e) {
      const row = { ...e, eventId: `e${events.length + 1}` };
      events.push(row);
      return row;
    },
    async appendOutput({ kind, content }) {
      seq += 1;
      const row = { seq, kind, content, timestamp: '2026-07-16T12:34:56.000Z' };
      outputs.push(row);
      return row;
    },
    descriptions: [],
    async setCommitDescription(args) {
      this.descriptions.push(args);
    },
  };
};

const SCOPE = { executionId: 'exec-1', intentId: 'intent-1', stageInstanceId: 'si-1' };

describe('createProcessBridge — guards', () => {
  it('requires a store and an executionId scope', () => {
    expect(() => createProcessBridge({ scope: SCOPE })).toThrow(/process store/);
    expect(() => createProcessBridge({ store: fakeStore(), scope: {} })).toThrow(/executionId/);
  });
});

describe('sendOutput', () => {
  it('persists a chunk and broadcasts it live', async () => {
    const store = fakeStore();
    const sent = [];
    const bridge = createProcessBridge({ store, scope: SCOPE, broadcast: (p) => sent.push(p) });
    const res = await bridge.sendOutput({ content: 'hello' });
    expect(res).toEqual({ seq: 1, kind: 'text' });
    expect(store.outputs).toEqual([
      {
        seq: 1,
        kind: 'text',
        content: 'hello',
        timestamp: '2026-07-16T12:34:56.000Z',
      },
    ]);
    expect(sent[0]).toMatchObject({
      action: 'agent.output',
      executionId: 'exec-1',
      seq: 1,
      content: 'hello',
      timestamp: '2026-07-16T12:34:56.000Z',
    });
  });
});

describe('recordProjectType', () => {
  it('persists and audits the workspace classification', async () => {
    const store = fakeStore();
    const sent = [];
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, stageId: 'workspace-detection' },
      broadcast: (payload) => sent.push(payload),
    });

    await expect(bridge.recordProjectType({ projectType: 'greenfield' })).resolves.toEqual({
      projectType: 'greenfield',
    });
    expect(store.execPatches).toContainEqual({
      executionId: 'exec-1',
      projectType: 'greenfield',
    });
    expect(store.events.at(-1)).toMatchObject({
      type: 'v2.workspace.classified',
      summary: 'Workspace classified as greenfield',
    });
    expect(sent.at(-1)).toMatchObject({
      action: 'agent.note',
      noteType: 'v2.workspace.classified',
    });
  });

  it('restricts classification recording to workspace detection', async () => {
    const bridge = createProcessBridge({
      store: fakeStore(),
      scope: { ...SCOPE, stageId: 'requirements-analysis' },
    });
    await expect(bridge.recordProjectType({ projectType: 'greenfield' })).rejects.toThrow(
      /workspace-detection/,
    );
  });
});

describe('describeChanges', () => {
  it('stores the normalised description on the stage row and audits it', async () => {
    const store = fakeStore();
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, unitSlug: 'billing' },
      ids: () => 'd1',
    });
    await expect(
      bridge.describeChanges({
        type: 'feat',
        scope: 'API',
        summary: 'Add retry to the payment client.',
        breaking: true,
        breakingChange: 'retries are on by default; set retries to 0 to opt out',
      }),
    ).resolves.toEqual({
      type: 'feat',
      scope: 'api',
      summary: 'add retry to the payment client',
      breaking: true,
      breakingChange: 'retries are on by default; set retries to 0 to opt out',
      unitSlug: 'billing',
    });
    expect(store.descriptions).toEqual([
      {
        executionId: 'exec-1',
        stageInstanceId: 'si-1',
        description: expect.objectContaining({ type: 'feat', descriptionId: 'd1' }),
      },
    ]);
    expect(store.events.at(-1)).toMatchObject({
      type: 'v2.commit.described',
      stageInstanceId: 'si-1',
      summary: 'Changes described as feat(api)!: add retry to the payment client',
    });
  });

  it('writes the description under the attempt ownership, so a retired callback cannot overwrite it', async () => {
    const store = fakeStore();
    const ownership = { orchestratorRunId: 'run-1', stageCallbackId: 'cb-old' };
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, ...ownership },
      ids: () => 'd1',
    });
    await bridge.describeChanges({ type: 'fix', summary: 'round totals' });
    expect(store.descriptions).toEqual([
      expect.objectContaining({
        stageInstanceId: 'si-1',
        ownership: expect.objectContaining({ ...ownership, stageInstanceId: 'si-1' }),
      }),
    ]);
  });

  it.each([
    [{ type: 'feature', summary: 'x' }, /type must be one of/],
    [{ type: 'fix', summary: '  ' }, /summary must/],
    [{ type: 'fix', summary: 'x', breaking: true }, /breakingChange/],
    [{ type: 'fix', scope: 'two words', summary: 'x' }, /scope/],
  ])('rejects %j without storing it', async (args, error) => {
    const store = fakeStore();
    const bridge = createProcessBridge({ store, scope: SCOPE });
    await expect(bridge.describeChanges(args)).rejects.toThrow(error);
    expect(store.descriptions).toEqual([]);
  });
});

describe('emitStageNote', () => {
  it('appends an audit note event and broadcasts it live', async () => {
    const store = fakeStore();
    const sent = [];
    const bridge = createProcessBridge({ store, scope: SCOPE, broadcast: (p) => sent.push(p) });
    await bridge.emitStageNote({ summary: 'started' });
    expect(store.events[0]).toMatchObject({
      type: 'v2.stage.note',
      summary: 'started',
      actor: 'si-1',
    });
    expect(sent[0]).toMatchObject({
      action: 'agent.note',
      executionId: 'exec-1',
      intentId: 'intent-1',
      noteType: 'v2.stage.note',
      summary: 'started',
    });
  });
});

describe('askQuestion — answered within the grace window (inline fast path)', () => {
  it('parks an answer with files so the resume materializes them before continuing', async () => {
    const store = fakeStore();
    const bridge = createProcessBridge({
      store,
      scope: SCOPE,
      ids: () => 'h-files',
      sleep: async () => {
        Object.assign(store.humanTasks.get('q-h-files'), {
          status: 'answered',
          answer: 'Use the attached design',
          attachments: [{ attachmentId: 'a1', s3VersionId: 'v1' }],
        });
      },
    });
    const result = await bridge.askQuestion({
      questions: [{ text: 'Which design?', type: 'single', options: [{ label: 'Existing' }] }],
    });
    expect(result).toMatchObject({ parked: true, humanTaskId: 'q-h-files' });
    expect(store.stagePatches.some((patch) => patch.resumed)).toBe(false);
    expect(store.execPatches.some((patch) => patch.status === 'RUNNING')).toBe(false);
  });
  it('opens a gate, mirrors a Question vertex, broadcasts, parks/clears, returns the answer', async () => {
    const store = fakeStore();
    const recorded = [];
    const sent = [];
    const graphWriter = { recordQuestion: (q) => recorded.push(q) };

    // sleep that, on its first tick, flips the gate to answered (simulates the
    // resume lambda answering between polls) — no real timers.
    let tick = 0;
    const sleep = async () => {
      tick += 1;
      if (tick === 2) {
        const t = [...store.humanTasks.values()][0];
        t.status = 'answered';
        t.answer = { answers: [{ freeText: 'yes' }] };
      }
    };

    const bridge = createProcessBridge({
      store,
      graphWriter,
      scope: SCOPE,
      broadcast: (p) => sent.push(p),
      sleep,
    });

    const res = await bridge.askQuestion({
      questions: [{ text: 'Proceed?', type: 'single', options: [] }],
    });

    expect(res.status).toBe('answered');
    expect(res.answer).toEqual({ answers: [{ freeText: 'yes' }] });
    // Question mirrored to the graph.
    expect(recorded).toHaveLength(1);
    // Broadcast carried the questions.
    expect(sent[0]).toMatchObject({ action: 'agent.question', executionId: 'exec-1' });
    // Execution was parked (pending set) then cleared (pending null).
    expect(store.execPatches[0]).toMatchObject({
      pendingHumanTaskId: expect.stringMatching(/^q-/),
    });
    expect(store.execPatches.at(-1)).toMatchObject({ pendingHumanTaskId: null });
    // An audit event was written.
    expect(store.events.some((e) => e.type === 'v2.question.asked')).toBe(true);
  });
});

describe('askQuestion — parks when unanswered within the grace window', () => {
  it('returns a parked sentinel, sets WAITING_FOR_HUMAN, leaves the gate pending', async () => {
    const store = fakeStore();
    const sent = [];
    let polls = 0;
    // Never answers; just counts the bounded polls so we can assert they stop.
    const sleep = async () => {
      polls += 1;
    };
    const bridge = createProcessBridge({
      store,
      scope: SCOPE,
      broadcast: (p) => sent.push(p),
      sleep,
      pollIntervalMs: 1000,
      parkGraceMs: 3000, // → 3 bounded polls, then park
    });

    const res = await bridge.askQuestion({
      questions: [{ text: 'Proceed?', type: 'single', options: [] }],
    });

    expect(res).toMatchObject({ parked: true, humanTaskId: expect.stringMatching(/^q-/) });
    expect(res.message).toMatch(/STOP NOW/);
    // Bounded — did not loop forever.
    expect(polls).toBe(3);
    // Execution parked WAITING with the pending gate still set (never cleared).
    expect(store.execPatches[0]).toMatchObject({
      status: 'WAITING',
      pendingHumanTaskId: expect.stringMatching(/^q-/),
    });
    expect(store.execPatches.every((p) => p.pendingHumanTaskId !== null)).toBe(true);
    // Stage parked WAITING_FOR_HUMAN; never flipped back to RUNNING.
    expect(store.stagePatches.at(-1)).toMatchObject({ state: 'WAITING_FOR_HUMAN' });
    // The gate is still pending (resume answers it later).
    expect([...store.humanTasks.values()][0].status).toBe('pending');
  });
});

// ── WP4: unit-lane attribution (docs/v2-parallel.md) ─────────────────────────
// With N parallel lanes parked on gates at once, every gate/output/metric/event
// the bridge writes must name its lane — otherwise answers are unattributable.

describe('unit-lane scope (V2_UNIT_SLUG)', () => {
  const LANE_SCOPE = { ...SCOPE, unitSlug: 'billing' };

  it('askQuestion stamps unitSlug on the gate row, the event, and the broadcast', async () => {
    const store = fakeStore();
    const sent = [];
    const bridge = createProcessBridge({
      store,
      scope: LANE_SCOPE,
      broadcast: (p) => sent.push(p),
      sleep: async () => {},
      pollIntervalMs: 1000,
      parkGraceMs: 0, // park immediately — the attribution is what's under test
    });
    const res = await bridge.askQuestion({ questions: [{ text: '?', type: 'text' }] });
    expect(res.parked).toBe(true);
    expect([...store.humanTasks.values()][0]).toMatchObject({
      unitSlug: 'billing',
      stageInstanceId: 'si-1',
    });
    expect(store.events.find((e) => e.type === 'v2.question.asked')).toMatchObject({
      unitSlug: 'billing',
    });
    expect(sent.find((p) => p.action === 'agent.question')).toMatchObject({
      unitSlug: 'billing',
      stageInstanceId: 'si-1',
    });
    expect(store.execPatches).toHaveLength(0);
    expect(store.stagePatches.at(-1)).toMatchObject({
      state: 'WAITING_FOR_HUMAN',
      pendingHumanTaskId: res.humanTaskId,
    });
  });

  it('sendOutput / emitStageNote broadcasts carry the lane', async () => {
    const store = fakeStore();
    const sent = [];
    const bridge = createProcessBridge({
      store,
      scope: LANE_SCOPE,
      broadcast: (p) => sent.push(p),
    });
    await bridge.sendOutput({ content: 'hi' });
    await bridge.emitStageNote({ summary: 'note' });
    for (const action of ['agent.output', 'agent.note']) {
      expect(sent.find((p) => p.action === action)).toMatchObject({ unitSlug: 'billing' });
    }
    expect(store.events.find((e) => e.type === 'v2.stage.note')).toMatchObject({
      unitSlug: 'billing',
    });
  });

  it('outside a lane the attribution stays null (existing behavior untouched)', async () => {
    const store = fakeStore();
    const sent = [];
    const bridge = createProcessBridge({ store, scope: SCOPE, broadcast: (p) => sent.push(p) });
    await bridge.sendOutput({ content: 'hi' });
    expect(sent[0].unitSlug).toBeNull();
  });
});

// The reviewer identity marker (upstream stage-protocol §12a, enforced
// server-side): the TRUSTED scope identity stamps the verdict row, never the
// agent's self-report — latestReviewerVerdict matches on sensorId
// `reviewer:<agent>`, so a hallucinated name must not detach the verdict.
describe('submitReview', () => {
  const storeWithSensorRuns = () => {
    const store = fakeStore();
    store.sensorRuns = [];
    store.recordSensorRun = async (row) => {
      const withId = { ...row, sensorRunId: `sr${store.sensorRuns.length + 1}` };
      store.sensorRuns.push(withId);
      return withId;
    };
    return store;
  };

  it('stamps the trusted scope identity over the agent self-report and flags the mismatch', async () => {
    const store = storeWithSensorRuns();
    const sent = [];
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, role: 'reviewer', reviewerAgent: 'aidlc-architecture-reviewer-agent' },
      broadcast: (p) => sent.push(p),
    });
    const res = await bridge.submitReview({
      reviewer: 'some-hallucinated-agent',
      verdict: 'READY',
      findings: '**Reviewer:** some-hallucinated-agent\nAll good.',
      round: 1,
    });
    expect(res).toEqual({ sensorRunId: 'sr1', verdict: 'READY' });
    expect(store.sensorRuns[0]).toMatchObject({
      sensorId: 'reviewer:aidlc-architecture-reviewer-agent',
      kind: 'reviewer',
      result: 'PASS',
      detail: {
        verdict: 'READY',
        reviewer: 'aidlc-architecture-reviewer-agent',
        reportedReviewer: 'some-hallucinated-agent',
        identityMismatch: true,
      },
    });
    expect(store.events.find((e) => e.type === 'v2.review.ready')).toMatchObject({
      actor: 'aidlc-architecture-reviewer-agent',
    });
    expect(sent[0]).toMatchObject({ noteType: 'v2.review.ready' });
  });

  it('keeps the trusted identity when the agent omits its name entirely', async () => {
    const store = storeWithSensorRuns();
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, role: 'reviewer', reviewerAgent: 'aidlc-product-lead-agent' },
    });
    await bridge.submitReview({ verdict: 'NOT-READY', findings: 'missing sections' });
    expect(store.sensorRuns[0]).toMatchObject({
      sensorId: 'reviewer:aidlc-product-lead-agent',
      result: 'FAIL',
      detail: { verdict: 'NOT-READY', reviewer: 'aidlc-product-lead-agent' },
    });
    // No mismatch recorded when there is nothing to mismatch against.
    expect(store.sensorRuns[0].detail.identityMismatch).toBeUndefined();
  });

  it('falls back to the self-report on a legacy scope with no trusted identity', async () => {
    const store = storeWithSensorRuns();
    const bridge = createProcessBridge({ store, scope: SCOPE });
    await bridge.submitReview({ reviewer: 'aidlc-reviewer-agent', verdict: 'READY' });
    expect(store.sensorRuns[0]).toMatchObject({
      sensorId: 'reviewer:aidlc-reviewer-agent',
      detail: { reviewer: 'aidlc-reviewer-agent' },
    });
  });

  it('rejects a verdict outside READY/NOT-READY', async () => {
    const store = storeWithSensorRuns();
    const bridge = createProcessBridge({ store, scope: SCOPE });
    await expect(bridge.submitReview({ verdict: 'MAYBE' })).rejects.toThrow(/READY or NOT-READY/);
    expect(store.sensorRuns).toEqual([]);
  });
});

// `summaryConfirmation: if-present` is keyed off "did THIS
// attempt ask a question", and the evaluator's attempt filter had nothing to read —
// the emitter recorded no attempt at all, so a question from a rewound attempt
// still obliged the new one.
describe('ask_question — attempt provenance', () => {
  it('stamps the trusted stage attempt on the v2.question.asked event', async () => {
    const store = fakeStore();
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, stageAttempt: 2, policy: { summaryConfirmation: 'if-present' } },
      parkGraceMs: 0,
    });
    await bridge.askQuestion({ questions: [{ text: 'which one?', type: 'single', options: [] }] });
    const asked = store.events.find((row) => row.type === 'v2.question.asked');
    expect(asked.detail).toEqual({ attempt: 2 });
  });

  it('stamps attempt 0 when the container passed none', async () => {
    const store = fakeStore();
    const bridge = createProcessBridge({
      store,
      scope: { ...SCOPE, policy: { summaryConfirmation: 'if-present' } },
      parkGraceMs: 0,
    });
    await bridge.askQuestion({ questions: [{ text: 'q', type: 'single', options: [] }] });
    expect(store.events.find((row) => row.type === 'v2.question.asked').detail).toEqual({
      attempt: 0,
    });
  });

  // No persona session is given ask_question, so a question event carries the
  // same shape whoever raised it.
  it('records the same question detail for a non-owner session', async () => {
    const store = fakeStore();
    const bridge = createProcessBridge({
      store,
      scope: {
        ...SCOPE,
        stageAttempt: 1,
        checkpointOwner: false,
        policy: { summaryConfirmation: 'if-present' },
      },
      parkGraceMs: 0,
    });
    await bridge.askQuestion({ questions: [{ text: 'q', type: 'single', options: [] }] });
    expect(store.events.find((row) => row.type === 'v2.question.asked').detail).toEqual({
      attempt: 1,
    });
  });

  it('records no attempt on an unpinned run, where nothing reads it', async () => {
    const store = fakeStore();
    const bridge = createProcessBridge({ store, scope: SCOPE, parkGraceMs: 0 });
    await bridge.askQuestion({ questions: [{ text: 'q', type: 'single', options: [] }] });
    expect(store.events.find((row) => row.type === 'v2.question.asked')).not.toHaveProperty(
      'detail',
    );
  });
});
