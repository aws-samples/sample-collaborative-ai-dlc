import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from '@aws/durable-execution-sdk-js-testing';
import { __durableHandler } from './fixtures/completion-handler.js';

// The package registries an execution captured ride every stage dispatch as
// references, on the REAL durable runner. The orchestrator reads no definition,
// and the operation names a run records are unchanged (replay compatibility
// for in-flight executions).

beforeAll(async () => {
  await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
});
afterAll(async () => {
  await LocalDurableTestRunner.teardownTestEnvironment();
});

const META = {
  executionId: 'i1',
  intentId: 'i1',
  projectId: 'p1',
  status: 'CREATED',
  workflowId: 'aidlc-v2',
  workflowVersion: 1,
  scope: 'feature',
  startedAt: 'T',
  startedBy: 'u1',
  repos: ['owner/repo'],
  branch: 'aidlc/i1',
  baseBranch: 'main',
  gitProvider: 'github',
  agentCli: 'kiro',
  parkReleaseSeconds: null,
};
const CAPTURED = [
  { registryId: 'reg-2', name: 'Corp maven', family: 'maven' },
  { registryId: 'reg-1', name: 'Corp npm', family: 'npm' },
];

const makeWorld = (meta) => {
  const world = { invokes: [] };
  world.deps = {
    store: {
      getExecution: async () => ({ ...META, ...meta }),
      updateExecution: async (input) => ({ orchestratorRunId: input.orchestratorRunId ?? null }),
      addPendingGrantRetirements: async ({ grantIds }) => grantIds,
      clearPendingGrantRetirements: async ({ grantIds }) => grantIds,
      failStageAttemptForGrantRetirement: async () => ({ state: 'FAILED' }),
      listUnits: async () => [],
      setGateCallbackId: async () => ({}),
      getHumanTask: async () => ({ status: 'answered' }),
      appendEvent: async () => ({}),
      failRunningStageAttempt: async () => null,
    },
    loadPlan: async () => ({
      valid: true,
      plan: { stages: [{ stageId: 'a' }, { stageId: 'b' }] },
    }),
    invokeRuntime: async (payload) => {
      // A current container refuses the side-effect-free probe.
      if (payload.command === 'init-ws-start' && !payload.callbackId) {
        return { ok: false, reason: 'missing_callback_id' };
      }
      world.invokes.push(payload);
      if (payload.command === 'run-stage-start' || payload.command === 'init-ws-start') {
        return { ok: true, accepted: true };
      }
      return { ok: true };
    },
    issueGatewayGrant: async (scope, options) => `gw:${scope.mode}:${options?.randomId?.() ?? 'x'}`,
    retireGatewayGrant: async () => ({ retired: true, alreadyRetired: false }),
    retireGatewayExecution: async () => ({ retired: true, alreadyRetired: false }),
    awaitGrantIssuance: async () => ({ retiredAt: null, waitedMs: 0, bounded: false }),
    stopSession: async () => ({ stopped: true }),
    broadcast: async () => {},
    applicationUrl: 'https://aidlc.example.test/',
  };
  return world;
};

const run = async (world) => {
  const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  const completion = runner.run({
    payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
  });
  const init = await runner.getOperation('init-ws-cb').waitForData(WaitingOperationStatus.STARTED);
  await init.sendCallbackSuccess(JSON.stringify({ ok: true }));
  for (const stageId of ['a', 'b']) {
    const op = await runner
      .getOperation(`stage-cb-${stageId}`)
      .waitForData(WaitingOperationStatus.STARTED);
    await op.sendCallbackSuccess(JSON.stringify({ ok: true, state: 'SUCCEEDED' }));
  }
  const execution = await completion;
  return {
    result: execution.getResult(),
    names: execution.getOperations().map((op) => op.getOperationData()?.Name),
    dispatches: world.invokes.filter((payload) => payload.command === 'run-stage-start'),
  };
};

describe('package registries — orchestrator dispatch', () => {
  it('sends the captured references with every stage of the execution', async () => {
    const { result, dispatches } = await run(makeWorld({ packageRegistries: CAPTURED }));

    expect(result).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    expect(dispatches.map((payload) => payload.stageId)).toEqual(['a', 'b']);
    for (const payload of dispatches) expect(payload.packageRegistries).toEqual(CAPTURED);
  });

  it.each([
    ['an execution from before the feature', {}],
    ['an execution whose environment selects none', { packageRegistries: null }],
    ['an empty list', { packageRegistries: [] }],
  ])('leaves the dispatch of %s without the field', async (_label, meta) => {
    const { result, dispatches } = await run(makeWorld(meta));

    expect(result).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    expect(dispatches).toHaveLength(2);
    for (const payload of dispatches) expect(payload).not.toHaveProperty('packageRegistries');
  });

  it('records the same operation names with and without registries', async () => {
    const without = await run(makeWorld({}));
    const withRegistries = await run(makeWorld({ packageRegistries: CAPTURED }));

    expect(withRegistries.names).toEqual(without.names);
  });
});
