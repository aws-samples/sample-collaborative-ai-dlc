import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { createStoreGateway } from '../../engine-data/store-gateway.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../gateway-grant.js';
import { stageInstanceId } from '../../v2-execution-plan.js';
import { createDatabase } from '../postgres/database.js';
import { createPlatform } from '../index.js';

let pool, platform;
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyId = 'local-conformance-key';
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
});
afterAll(async () => {
  await pool?.end();
});
const fixture = async () => {
  const executionId = randomUUID();
  const instanceId = stageInstanceId('workflow@1', 'stage');
  const scope = {
    mode: 'stage',
    executionId,
    projectId: 'scope-project',
    intentId: executionId,
    stageId: 'stage',
    orchestratorRunId: 'run-1',
    stageCallbackId: 'callback-1',
  };
  const ownership = {
    orchestratorRunId: 'run-1',
    stageCallbackId: 'callback-1',
    stageInstanceId: instanceId,
  };
  await platform.execution.createExecution({
    executionId,
    projectId: scope.projectId,
    intentId: scope.intentId,
    workflowId: 'workflow',
    workflowVersion: 1,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
    customMcpServers: { private: { env: { TOKEN: 'test-only-secret' } } },
  });
  await platform.execution.claimStageAttempt({ executionId, ownership, stageId: 'stage' });
  await platform.execution.putStage({
    executionId,
    ownership,
    stageInstanceId: instanceId,
    stageId: 'stage',
    stageCallbackId: 'callback-1',
    state: 'RUNNING',
  });
  const grant = await issueGatewayGrant(scope, {
    keyId,
    sign: async (bytes) => sign('sha256', bytes, keys.privateKey),
    ttlSeconds: 60,
  });
  const gateway = (store = platform.execution) =>
    createStoreGateway({
      verifyGrant: (token) =>
        verifyGatewayGrant(token, {
          publicKeyFor: async (id) => (id === keyId ? keys.publicKey : null),
          isRetired: async () => false,
        }),
      createStore: () => store,
      atomicStageWrites: true,
      env: { RUNTIME_MCP_CREDENTIALS: 'gateway_only' },
    });
  return { executionId, instanceId, scope, ownership, grant, gateway };
};

it('uses the existing signed engine-data operation contracts over PostgreSQL with scope denial and secret projection', async () => {
  const f = await fixture();
  const gateway = f.gateway();
  expect(
    await gateway({ op: 'store.getExecution', args: [f.executionId], grant: f.grant }),
  ).toMatchObject({ ok: true });
  const metadata = await gateway({
    op: 'store.getExecution',
    args: [f.executionId],
    grant: f.grant,
  });
  expect(JSON.stringify(metadata)).not.toContain('test-only-secret');
  expect(
    await gateway({ op: 'store.getExecution', args: ['another-execution'], grant: f.grant }),
  ).toMatchObject({ error: { code: 'scope_mismatch' } });
  expect(
    await gateway({ op: 'store.getExecution', args: [f.executionId], grant: 'forged' }),
  ).toMatchObject({ error: { code: 'grant_invalid' } });
  expect(
    await gateway({
      op: 'store.getQuorumEdit',
      args: [f.executionId, 'missing-edit'],
      grant: f.grant,
    }),
  ).toMatchObject({ error: { code: 'op_unavailable' } });
  expect(
    await gateway({
      op: 'store.appendOutput',
      args: [
        { executionId: f.executionId, stageInstanceId: f.instanceId, content: 'observed output' },
      ],
      grant: f.grant,
    }),
  ).toMatchObject({ ok: true, result: { content: 'observed output' } });
});

it('fences a late output atomically when cancellation lands after gateway authorization', async () => {
  const f = await fixture();
  const gateway = f.gateway({
    ...platform.execution,
    appendOutput: async (input) => {
      await platform.execution.updateExecution({
        executionId: f.executionId,
        status: 'CANCELLED',
        ifOrchestratorRunId: 'run-1',
      });
      return platform.execution.appendOutput(input);
    },
  });
  expect(
    await gateway({
      op: 'store.appendOutput',
      args: [
        { executionId: f.executionId, stageInstanceId: f.instanceId, content: 'must not persist' },
      ],
      grant: f.grant,
    }),
  ).toMatchObject({ error: { name: 'ConditionalCheckFailedException' } });
  expect(await platform.execution.getOutputs(f.executionId)).toEqual([]);
});
