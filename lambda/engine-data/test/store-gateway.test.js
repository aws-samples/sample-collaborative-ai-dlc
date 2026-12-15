import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  BatchWriteCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';
import { issueGatewayGrant, verifyGatewayGrant } from '../../shared/gateway-grant.js';
import { createProcessStore, isTransactionConflict } from '../../shared/v2-process-store.js';
import { ENGINE_DATA_STORE_METHODS } from '../../shared/engine-data-ops.js';
import { NATIVE_ENGINE } from '../../shared/native-execution.js';
import { createRemoteProcessStore } from '../../agentcore/engine-data-client.js';
import { scopeStageAttempt } from '../../shared/stage-attempt.js';
import { stageInstanceId as planStageInstanceId } from '../../shared/v2-execution-plan.js';
import { createStoreGateway } from '../store-gateway.js';
import { STORE_OPS } from '../store-schemas.js';

const NOW = Date.parse('2026-10-18T12:00:00.000Z');
const KID = 'kid-1';
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const grantFor = (scope) =>
  issueGatewayGrant(scope, {
    keyId: KID,
    sign: async (m) => cryptoSign('sha256', m, privateKey),
    now: () => NOW,
    randomId: () => 'grant-1',
  });
const verifyGrant = (token) =>
  verifyGatewayGrant(token, {
    publicKeyFor: async (kid) => (kid === KID ? publicKey : null),
    now: () => NOW + 1000,
  });

const EXECUTION = { mode: 'execution', projectId: 'p-1', intentId: 'i-1', executionId: 'e-1' };
const META = {
  pk: 'EXEC#e-1',
  sk: 'META',
  executionId: 'e-1',
  projectId: 'p-1',
  intentId: 'i-1',
  status: 'RUNNING',
  orchestratorRunId: 'run-1',
};
const STAGE = {
  pk: 'EXEC#e-1',
  sk: 'STAGE#si-1',
  executionId: 'e-1',
  stageInstanceId: 'si-1',
  stageId: 'requirements-analysis',
  state: 'RUNNING',
  stageCallbackId: 'cb-1',
  orchestratorRunId: 'run-1',
};
const OWNERSHIP = { orchestratorRunId: 'run-1', stageCallbackId: 'cb-1', stageInstanceId: 'si-1' };
// recordNativeWorkspace is refused on a platform execution, so its calls run
// on a native one.
const NATIVE_META = { ...META, engine: NATIVE_ENGINE, repos: ['acme/api', 'acme/web'] };
const NATIVE_REPOS = [
  { repo: 'acme/api', startCommit: 'a'.repeat(40) },
  { repo: 'acme/web', startCommit: null },
];
// recordNativeInstall is refused until the workspace is recorded, and names
// the methodology the row was started with.
const PREPARED_META = {
  ...NATIVE_META,
  nativeWorkspace: { repos: NATIVE_REPOS, preparedAt: '2026-10-18T11:00:00.000Z' },
  nativeMethodology: { id: 'aidlc', settings: null },
};
const NATIVE_INSTALL = {
  id: 'aidlc',
  version: '2.11.5',
  sources: [
    {
      repository: 'https://github.com/awslabs/aidlc-workflows',
      ref: 'v2.11.5',
      commit: 'b'.repeat(40),
    },
    { provider: 'github', repository: 'acme/aidlc-plugin', ref: null, commit: 'c'.repeat(64) },
  ],
};
// recordNativeConversation is refused until the methodology is installed, and
// names the CLI the row pinned.
const INSTALLED_META = {
  ...PREPARED_META,
  agentCli: 'claude',
  nativeInstall: { ...NATIVE_INSTALL, installedAt: '2026-10-18T11:30:00.000Z' },
};
const NATIVE_CONVERSATION = {
  cli: 'claude',
  sessionId: '3f6c1a52-9d1e-4b7a-8c55-0e2f4a6b7c8d',
  usageTotals: { 'claude-opus-4-5': { tokensInput: 30, tokensCacheRead: 10 } },
};
const NATIVE_TURN = {
  executionId: 'e-1',
  conversation: NATIVE_CONVERSATION,
  samples: [{ metrics: { tokensCacheRead: 10 }, resolvedModel: 'claude-opus-4-5', measured: true }],
  requestId: '7b0a3f0e-4f5c-4c49-9b8a-0d6f2c1e9a10',
  recordedAt: '2026-11-23T12:00:00.000Z',
};
const metaFor = (method) => {
  if (method === 'recordNativeWorkspace') return NATIVE_META;
  if (method === 'recordNativeInstall') return PREPARED_META;
  if (method === 'recordNativeConversation') return INSTALLED_META;
  return META;
};

const ddb = mockClient(DynamoDBDocumentClient);
const items = (overrides = {}) => ({ META, 'STAGE#si-1': STAGE, ...overrides });

const seed = (rows = items()) => {
  ddb.reset();
  ddb.on(GetCommand).callsFake(({ Key }) => ({
    Item: Key.pk === 'EXEC#e-1' ? (rows[Key.sk] ?? undefined) : undefined,
  }));
  ddb.on(QueryCommand).resolves({ Items: [] });
  ddb.on(PutCommand).resolves({});
  ddb.on(UpdateCommand).resolves({ Attributes: { ...META, pk: 'EXEC#e-1' } });
  ddb.on(TransactWriteCommand).resolves({});
  ddb.on(BatchWriteCommand).resolves({});
  ddb.on(DeleteCommand).resolves({});
};

const newStore = () => {
  let n = 0;
  return createProcessStore({
    ddb,
    tableName: 'v2-proc',
    clock: () => '2026-10-18T12:00:00.000Z',
    ids: () => `id-${++n}`,
  });
};

const gatewayWith = (audit = [], env = {}) =>
  createStoreGateway({ verifyGrant, createStore: newStore, audit: (r) => audit.push(r), env });

// The JSON round trip the Lambda transport applies to events and responses.
const wire = (handler) => async (event) =>
  JSON.parse(JSON.stringify(await handler(JSON.parse(JSON.stringify(event)))));

const remoteStore = async ({ scope = EXECUTION, audit } = {}) => {
  const token = await grantFor(scope);
  return createRemoteProcessStore({ invoke: wire(gatewayWith(audit)), grant: () => token });
};

const commandInputs = () =>
  ddb.calls().map((call) => ({ name: call.args[0].constructor.name, input: call.args[0].input }));

// One representative call per allowlisted method, shaped like the runtime's.
const CALLS = {
  appendEvent: [{ executionId: 'e-1', type: 'v2.stage.running', stageInstanceId: 'si-1' }],
  getStage: ['e-1', 'si-1', { consistentRead: true }],
  getExecution: ['e-1', { consistentRead: true }],
  updateStageState: [
    { executionId: 'e-1', stageInstanceId: 'si-1', state: 'SUCCEEDED', completedAt: true },
  ],
  getHumanTask: ['e-1', 'h-1', { consistentRead: true }],
  updateExecution: [
    { executionId: 'e-1', status: 'RUNNING', currentPhase: 'inception', currentStage: 's' },
  ],
  recordMetric: [{ executionId: 'e-1', stageInstanceId: 'si-1', metrics: { tokensIn: 3 } }],
  recordSensorRun: [
    {
      executionId: 'e-1',
      stageInstanceId: 'si-1',
      sensorId: 'required-sections',
      kind: 'deterministic',
      result: 'PASS',
    },
  ],
  putStage: [
    {
      executionId: 'e-1',
      stageInstanceId: 'si-2',
      stageId: 'feasibility',
      phase: 'inception',
      state: 'RUNNING',
    },
  ],
  putReceipt: [
    {
      executionId: 'e-1',
      kind: 'summary-confirmation',
      stageInstanceId: 'si-1',
      attempt: 0,
      decidedBy: 'agent',
    },
  ],
  listReceipts: ['e-1', { stageInstanceId: 'si-1', consistentRead: true }],
  getUnitPlan: ['e-1', { consistentRead: true }],
  updateCompose: [{ executionId: 'e-1', composeId: 'c-1', state: 'READY', fields: { note: 'x' } }],
  syncUnitRows: [
    { executionId: 'e-1', units: [{ slug: 'api', dependsOn: [] }], batches: [['api']] },
  ],
  supersedeHumanTask: [{ executionId: 'e-1', humanTaskId: 'h-1', supersededBy: 'h-2' }],
  resumeStageRow: [{ executionId: 'e-1', stageInstanceId: 'si-1', cli: 'claude' }],
  putWorkflowCheckpoint: [
    {
      type: 'WorkflowCheckpoint',
      executionId: 'e-1',
      checkpointId: 'cp-1',
      orchestratorRunId: 'run-1',
      process: { stages: [] },
      artifactRefs: [],
      customRuleRefs: [],
    },
  ],
  putUnitPlan: [{ executionId: 'e-1', units: [{ slug: 'api' }], batches: [['api']] }],
  markSteeringConsumed: [
    { executionId: 'e-1', steerId: 'st-1', createdAt: '2026-10-18T11:00:00.000Z' },
  ],
  markLoopBackArchived: [{ executionId: 'e-1', stageInstanceId: 'si-1', loopBackId: 'lb-1' }],
  listSensorRuns: ['e-1', { stageInstanceId: 'si-1' }],
  listPendingSteering: ['e-1'],
  listEvents: ['e-1', { consistentRead: true }],
  getExecutionRecords: ['e-1', { includeOutputs: false }],
  createHumanTask: [
    { executionId: 'e-1', stageInstanceId: 'si-1', kind: 'question', questions: [{ text: 'q' }] },
  ],
  createExecution: [
    { executionId: 'e-1', projectId: 'p-1', intentId: 'i-1', status: 'CREATED', scope: 'feature' },
  ],
  claimStageAttempt: [
    { executionId: 'e-1', ownership: OWNERSHIP, stageId: 'requirements-analysis', phase: 'x' },
  ],
  appendOutput: [{ executionId: 'e-1', stageInstanceId: 'si-1', kind: 'text', content: 'hi' }],
  raiseStageCounter: [{ executionId: 'e-1', stageInstanceId: 'si-1', field: 'repairTurns', to: 1 }],
  getQuorumEdit: ['e-1', 'qe-1'],
  updateQuorumEdit: [{ executionId: 'e-1', editId: 'qe-1', state: 'PLANNED' }],
  recordGraphRead: [{ executionId: 'e-1', stageInstanceId: 'si-1', tool: 'get_artifact' }],
  setLoopBackRecommendation: [{ executionId: 'e-1', stageInstanceId: 'si-1', reason: 'r' }],
  getReceipt: ['e-1', { kind: 'summary-confirmation', stageInstanceId: 'si-1', attempt: 0 }],
  recordCommitDescriptionUse: [
    { executionId: 'e-1', stageInstanceId: 'si-1', descriptionId: 'd-1', repos: ['o/r'] },
  ],
  recordStageUsage: [
    {
      executionId: 'e-1',
      stageInstanceId: 'si-1',
      samples: [{ metrics: { tokensCacheRead: 10 }, resolvedModel: 'm', measured: true }],
      cliUsageTotals: { sessionId: 'sess-1', totals: { m: { tokensCacheRead: 10 } } },
      requestId: '7b0a3f0e-4f5c-4c49-9b8a-0d6f2c1e9a10',
      recordedAt: '2026-11-23T12:00:00.000Z',
    },
  ],
  recordNativeWorkspace: [{ executionId: 'e-1', repos: NATIVE_REPOS }],
  recordNativeInstall: [{ executionId: 'e-1', install: NATIVE_INSTALL }],
  recordNativeConversation: [NATIVE_TURN],
};

// The scope reads engine-data adds before running the op: META, then each
// STAGE# row an argument names.
const scopeReads = (method) => {
  if (method === 'createExecution') return 0;
  const stageArgs = {
    updateStageState: 1,
    recordSensorRun: 1,
    putReceipt: 1,
    listReceipts: 1,
    resumeStageRow: 1,
    markLoopBackArchived: 1,
    listSensorRuns: 1,
    createHumanTask: 1,
    raiseStageCounter: 1,
    setLoopBackRecommendation: 1,
    getReceipt: 1,
    recordCommitDescriptionUse: 1,
    recordStageUsage: 1,
  };
  return 1 + (stageArgs[method] ?? 0);
};

const outcome = async (fn) => {
  try {
    return { result: JSON.parse(JSON.stringify((await fn()) ?? null)) };
  } catch (error) {
    return { error: error.name, message: error.message };
  }
};

describe('engine-data transport equivalence', () => {
  it('covers every allowlisted method', () => {
    expect(Object.keys(CALLS).toSorted()).toEqual(ENGINE_DATA_STORE_METHODS.toSorted());
  });

  it.each(ENGINE_DATA_STORE_METHODS)(
    '%s issues the same DynamoDB calls and returns the same value',
    async (method) => {
      const rows =
        method === 'createExecution'
          ? items({ META: undefined })
          : items({ META: metaFor(method) });
      seed(rows);
      const local = await outcome(() => newStore()[method](...CALLS[method]));
      const localCalls = commandInputs();

      seed(rows);
      const audit = [];
      const remote = await remoteStore({ audit });
      const viaLambda = await outcome(() => remote[method](...CALLS[method]));
      const remoteCalls = commandInputs().slice(scopeReads(method));

      expect(audit.at(-1)).toMatchObject({ decision: 'allow' });
      expect(audit.at(-1).strippedKeys).toBeUndefined();
      expect(viaLambda).toEqual(local);
      expect(remoteCalls).toEqual(localCalls);
    },
  );
});

describe('engine-data authorization', () => {
  beforeEach(() => seed());

  const denied = async (promise, code) => {
    await expect(promise).rejects.toMatchObject({ name: 'EngineDataAccessDenied', code });
  };

  it('fails closed without a grant on the caller side', async () => {
    const store = createRemoteProcessStore({ invoke: wire(gatewayWith()), grant: () => null });
    await expect(store.getExecution('e-1')).rejects.toMatchObject({
      code: 'ENGINE_DATA_GRANT_MISSING',
    });
    expect(ddb.calls()).toHaveLength(0);
  });

  it('denies a missing, invalid or expired grant', async () => {
    const handler = gatewayWith();
    expect((await handler({ op: 'store.getExecution', args: ['e-1'] })).error.code).toBe(
      'missing_grant',
    );
    expect(
      (await handler({ op: 'store.getExecution', args: ['e-1'], grant: 'x.y.z' })).error.code,
    ).toBe('grant_invalid');
    const expired = createStoreGateway({
      verifyGrant: (token) =>
        verifyGatewayGrant(token, {
          publicKeyFor: async () => publicKey,
          now: () => NOW + 9 * 3600 * 1000,
        }),
      createStore: newStore,
    });
    const token = await grantFor(EXECUTION);
    expect(
      (await expired({ op: 'store.getExecution', args: ['e-1'], grant: token })).error.code,
    ).toBe('grant_expired');
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each([
    'listActiveExecutions',
    'getMaintenanceCursor',
    'moveMaintenanceCursor',
    'listProjectExecutions',
    'deleteExecution',
    'answerHumanTask',
    'answerHumanTaskWithSteering',
    'patchExecutionConfig',
    'listUnitPrWaits',
    'claimTrackerSync',
    'toString',
    '__proto__',
  ])('never runs %s', async (method) => {
    const handler = gatewayWith();
    const result = await handler({
      op: `store.${method}`,
      args: ['e-1'],
      grant: await grantFor(EXECUTION),
    });
    expect(result.error).toMatchObject({ name: 'EngineDataAccessDenied', code: 'op_not_allowed' });
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each([
    ['another execution', ['e-2', { consistentRead: true }]],
    ['no execution', [undefined]],
  ])('denies a call naming %s', async (_label, args) => {
    const store = await remoteStore();
    await expect(store.getExecution(...args)).rejects.toMatchObject({
      name: 'EngineDataAccessDenied',
    });
  });

  it.each([
    ['another project', { ...META, projectId: 'p-2' }],
    ['another intent', { ...META, intentId: 'i-2' }],
  ])('denies an execution that belongs to %s', async (_label, meta) => {
    seed(items({ META: meta }));
    const store = await remoteStore();
    await denied(store.appendEvent({ executionId: 'e-1', type: 'x' }), 'scope_mismatch');
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('denies a stage of another execution and a missing execution', async () => {
    seed(items({ 'STAGE#si-1': { ...STAGE, executionId: 'e-9' } }));
    const store = await remoteStore();
    await denied(
      store.updateStageState({ executionId: 'e-1', stageInstanceId: 'si-1', state: 'FAILED' }),
      'scope_mismatch',
    );
    seed(items({ META: undefined }));
    await denied(store.appendEvent({ executionId: 'e-1', type: 'x' }), 'execution_not_found');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('acts on its own execution after it finished (no status gate)', async () => {
    seed(
      items({
        META: { ...META, status: 'SUCCEEDED' },
        'STAGE#si-1': { ...STAGE, state: 'SUCCEEDED' },
      }),
    );
    const store = await remoteStore();
    await store.appendEvent({
      executionId: 'e-1',
      type: 'v2.stage.succeeded',
      stageInstanceId: 'si-1',
    });
    expect(ddb.commandCalls(PutCommand)).toHaveLength(1);
  });

  it.each([
    [
      'additionalWrites',
      { additionalWrites: [{ Put: { TableName: 't', Item: { pk: 'X', sk: 'Y' } } }] },
    ],
    ['credentialBinding', { credentialBinding: { provider: 'bedrock', source: 'platform' } }],
    ['projectId', { projectId: 'p-2' }],
    ['startedAt', { startedAt: '2026-01-01T00:00:00.000Z' }],
    ['a GSI key', { GSI1PK: 'PROJECT#p-2' }],
  ])('refuses updateExecution with %s', async (_label, extra) => {
    const audit = [];
    const store = await remoteStore({ audit });
    await denied(
      store.updateExecution({ executionId: 'e-1', status: 'RUNNING', ...extra }),
      'invalid_arguments',
    );
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(JSON.stringify(audit)).not.toContain('PROJECT#p-2');
  });

  it('refuses a row key on any write and drops unknown fields with an audit trace', async () => {
    const audit = [];
    const store = await remoteStore({ audit });
    await denied(
      store.appendEvent({ executionId: 'e-1', type: 'x', pk: 'EXEC#e-2' }),
      'invalid_arguments',
    );
    await store.appendEvent({ executionId: 'e-1', type: 'x', unknownField: 'v' });
    expect(audit.at(-1)).toMatchObject({ decision: 'allow', strippedKeys: ['0.unknownField'] });
    expect(ddb.commandCalls(PutCommand)[0].args[0].input.Item).not.toHaveProperty('unknownField');
  });

  it('creates only its own execution and reports an existing one as the store does', async () => {
    seed(items({ META: undefined }));
    const store = await remoteStore();
    await denied(
      store.createExecution({ executionId: 'e-1', projectId: 'p-2', intentId: 'i-1' }),
      'scope_mismatch',
    );
    const cancelled = Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
    });
    ddb.on(TransactWriteCommand).rejects(cancelled);
    await expect(
      store.createExecution({ executionId: 'e-1', projectId: 'p-1', intentId: 'i-1' }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
  });

  it('carries transaction conflicts and META condition messages back unchanged', async () => {
    const store = await remoteStore();
    const conflict = Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'TransactionConflict' }],
    });
    ddb.on(TransactWriteCommand).rejects(conflict);
    const error = await store
      .claimStageAttempt({ executionId: 'e-1', ownership: OWNERSHIP, stageId: 's' })
      .catch((e) => e);
    expect(isTransactionConflict(error)).toBe(true);

    seed();
    const local = await newStore()
      .updateExecution({ executionId: 'e-1', status: 'RUNNING', ifOrchestratorRunId: 'run-0' })
      .catch((e) => e);
    seed();
    ddb.on(UpdateCommand).rejects(
      Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      }),
    );
    const remote = await store
      .updateExecution({ executionId: 'e-1', status: 'RUNNING', ifOrchestratorRunId: 'run-0' })
      .catch((e) => e);
    expect(remote.name).toBe('ConditionalCheckFailedException');
    expect(typeof local).toBe('object');
  });

  describe('discussion grants', () => {
    const DISCUSSION = {
      mode: 'discussion',
      projectId: 'p-1',
      intentId: 'e-1',
      executionId: 'e-1',
    };
    const discussionStore = () => remoteStore({ scope: DISCUSSION });
    beforeEach(() => seed(items({ META: { ...META, intentId: 'e-1' } })));

    it('runs the assist calls on its own intent execution', async () => {
      const store = await discussionStore();
      await expect(store.getExecution('e-1', { consistentRead: true })).resolves.toMatchObject({
        executionId: 'e-1',
      });
      await expect(
        store.getExecutionRecords('e-1', { includeOutputs: false }),
      ).resolves.toMatchObject({ events: [] });
      expect(ddb.commandCalls(QueryCommand).length).toBeGreaterThan(0);
      await store.recordMetric({
        executionId: 'e-1',
        stageInstanceId: null,
        metrics: { tokensInput: 3, discussionAssistCalls: 1 },
        resolvedModel: 'm',
      });
      await store.appendEvent({
        executionId: 'e-1',
        type: 'v2.discussion_assist.completed',
        actor: 'quorum',
        summary: 'Quorum summarize completed for discussion d-1',
      });
      expect(ddb.commandCalls(PutCommand)).toHaveLength(2);
    });

    it('keeps every other method denied', async () => {
      const store = await discussionStore();
      await denied(
        store.updateExecution({ executionId: 'e-1', status: 'RUNNING' }),
        'op_not_allowed',
      );
      await denied(
        store.appendOutput({ executionId: 'e-1', kind: 'text', content: 'x' }),
        'op_not_allowed',
      );
      await denied(store.listEvents('e-1'), 'op_not_allowed');
      expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    it('denies another execution, a stage or a lane', async () => {
      const store = await discussionStore();
      await denied(store.getExecutionRecords('e-2'), 'scope_mismatch');
      await denied(store.appendEvent({ executionId: 'e-2', type: 'x' }), 'scope_mismatch');
      await denied(
        store.appendEvent({ executionId: 'e-1', type: 'x', stageInstanceId: 'si-1' }),
        'scope_mismatch',
      );
      await denied(
        store.recordMetric({ executionId: 'e-1', unitSlug: 'api', metrics: {} }),
        'scope_mismatch',
      );
      expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
    });

    it('denies an execution of another project or intent', async () => {
      for (const meta of [
        { ...META, intentId: 'e-1', projectId: 'p-2' },
        { ...META, intentId: 'i-other' },
      ]) {
        seed(items({ META: meta }));
        const store = await discussionStore();
        await denied(store.getExecutionRecords('e-1'), 'scope_mismatch');
        await denied(store.recordMetric({ executionId: 'e-1', metrics: {} }), 'scope_mismatch');
        await denied(store.appendEvent({ executionId: 'e-1', type: 'x' }), 'scope_mismatch');
        expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
      }
    });
  });

  describe('workflow checkpoint custom rule refs', () => {
    const RULE = { filename: 'standards.md', s3Key: 'custom-rules/p-1/standards.md' };
    const checkpoint = (customRuleRefs) => ({
      ...CALLS.putWorkflowCheckpoint[0],
      customRuleRefs,
    });
    beforeEach(() => seed(items({ META: { ...META, customRules: [RULE] } })));

    it('accepts a pinned ref to a rule META lists', async () => {
      const store = await remoteStore();
      await store.putWorkflowCheckpoint(checkpoint([{ ...RULE, versionId: 'v-1' }]));
      expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(1);
    });

    it.each([
      ['another project key', { filename: 'standards.md', s3Key: 'custom-rules/p-2/standards.md' }],
      ['a rule META does not list', { filename: 'other.md', s3Key: 'custom-rules/p-1/other.md' }],
      ['a nested key', { filename: 'standards.md', s3Key: 'custom-rules/p-1/x/standards.md' }],
      ['a mismatched filename', { filename: 'other.md', s3Key: RULE.s3Key }],
    ])('denies %s', async (_label, ref) => {
      const store = await remoteStore();
      await denied(
        store.putWorkflowCheckpoint(checkpoint([{ ...ref, versionId: 'v-1' }])),
        'scope_mismatch',
      );
      expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    });

    it('denies the foreign key even when META lists it for this execution', async () => {
      const foreign = { filename: 'standards.md', s3Key: 'custom-rules/p-2/standards.md' };
      seed(items({ META: { ...META, customRules: [foreign] } }));
      const store = await remoteStore();
      await denied(
        store.putWorkflowCheckpoint(checkpoint([{ ...foreign, versionId: 'v-1' }])),
        'scope_mismatch',
      );
      expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    });

    it.each([
      ['no versionId', RULE],
      ['an empty versionId', { ...RULE, versionId: '' }],
      ['a non-string versionId', { ...RULE, versionId: 7 }],
      ['a non-object ref', 'custom-rules/p-1/standards.md'],
    ])('rejects %s', async (_label, ref) => {
      const store = await remoteStore();
      await denied(store.putWorkflowCheckpoint(checkpoint([ref])), 'invalid_arguments');
      expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    });
  });

  it('never logs arguments or the grant', async () => {
    const audit = [];
    const store = await remoteStore({ audit });
    await store.appendOutput({ executionId: 'e-1', kind: 'text', content: 'secret-body' });
    const token = await grantFor(EXECUTION);
    expect(JSON.stringify(audit)).not.toContain('secret-body');
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(audit.at(-1)).toMatchObject({
      op: 'store.appendOutput',
      decision: 'allow',
      projectId: 'p-1',
      executionId: 'e-1',
      grantId: 'grant-1',
      mode: 'execution',
    });
  });
});

describe('the native workspace record', () => {
  const record = (repos = NATIVE_REPOS) => ({ executionId: 'e-1', repos });
  const denied = async (promise, code) => {
    await expect(promise).rejects.toMatchObject({ name: 'EngineDataAccessDenied', code });
  };
  beforeEach(() => seed(items({ META: NATIVE_META })));

  it.each([
    ['ids', NATIVE_META.repos],
    ['objects with a url', [{ url: 'acme/api' }, { url: 'acme/web', provider: 'gitlab' }]],
  ])(
    'is written under an execution grant when META lists its repositories as %s',
    async (_label, repos) => {
      seed(items({ META: { ...NATIVE_META, repos } }));
      const store = await remoteStore();
      await expect(store.recordNativeWorkspace(record())).resolves.toMatchObject({
        executionId: 'e-1',
      });
      expect(ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input)).toMatchObject([
        {
          Key: { pk: 'EXEC#e-1', sk: 'META' },
          ExpressionAttributeValues: {
            ':workspace': { repos: NATIVE_REPOS, preparedAt: '2026-10-18T12:00:00.000Z' },
          },
        },
      ]);
    },
  );

  it('is denied on a platform execution', async () => {
    seed(items({ META: { ...META, repos: NATIVE_META.repos } }));
    const store = await remoteStore();
    await denied(store.recordNativeWorkspace(record()), 'scope_mismatch');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it.each([
    [
      'names a repository the execution does not have',
      [...NATIVE_REPOS, { repo: 'acme/other', startCommit: null }],
    ],
    [
      'names another repository in place of one',
      [NATIVE_REPOS[0], { repo: 'acme/other', startCommit: null }],
    ],
    ['leaves a repository out', [NATIVE_REPOS[0]]],
  ])('is denied when it %s', async (_label, repos) => {
    const store = await remoteStore();
    await denied(store.recordNativeWorkspace(record(repos)), 'scope_mismatch');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it.each([
    ['an unknown key', { ...record(), preparedAt: '2020-01-01T00:00:00.000Z' }],
    [
      'an unknown key in a repository entry',
      record([{ ...NATIVE_REPOS[0], branch: 'main' }, NATIVE_REPOS[1]]),
    ],
    [
      'an abbreviated commit id',
      record([{ repo: 'acme/api', startCommit: 'abc1234' }, NATIVE_REPOS[1]]),
    ],
    [
      'an upper-case commit id',
      record([{ repo: 'acme/api', startCommit: 'A'.repeat(40) }, NATIVE_REPOS[1]]),
    ],
    ['no commit id', record([{ repo: 'acme/api' }, NATIVE_REPOS[1]])],
    ['an empty repository id', record([{ repo: '', startCommit: null }, NATIVE_REPOS[1]])],
    ['a repository named twice', record([NATIVE_REPOS[0], NATIVE_REPOS[0]])],
    ['no repository', record([])],
  ])('refuses %s', async (_label, input) => {
    const store = await remoteStore();
    await denied(store.recordNativeWorkspace(input), 'invalid_arguments');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it.each([
    [
      'stage',
      {
        mode: 'stage',
        stageId: 'requirements-analysis',
        stageCallbackId: 'cb-1',
        orchestratorRunId: 'run-1',
      },
    ],
    ['conflict', { mode: 'conflict', unitSlug: 'api', sectionIndex: 0 }],
    ['discussion', { mode: 'discussion', intentId: 'e-1' }],
  ])('is not callable with a %s grant', async (_label, scope) => {
    const store = await remoteStore({ scope: { ...EXECUTION, ...scope } });
    await denied(store.recordNativeWorkspace(record()), 'op_not_allowed');
    expect(ddb.calls()).toHaveLength(0);
  });

  it('is denied with a grant for another execution', async () => {
    const store = await remoteStore({ scope: { ...EXECUTION, executionId: 'e-2' } });
    await denied(store.recordNativeWorkspace(record()), 'scope_mismatch');
    expect(ddb.calls()).toHaveLength(0);
  });

  it('reports a second record as the store does', async () => {
    ddb.on(UpdateCommand).rejects(
      Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      }),
    );
    const store = await remoteStore();
    await expect(store.recordNativeWorkspace(record())).rejects.toMatchObject({
      name: 'ConditionalCheckFailedException',
      message: 'The conditional request failed',
    });
  });

  // The launch in which the runtime read the row before it set the workspace
  // up: the store refuses the record once the row names another one.
  describe('with the launch it was prepared in', () => {
    const LAUNCH = 'intent-e-1-0123456789abcdef';
    const inLaunch = { ...record(), ifDurableExecutionName: LAUNCH };

    it('reaches the store with the launch, and the write is conditional on it', async () => {
      const local = newStore();
      const recordNativeWorkspace = vi.spyOn(local, 'recordNativeWorkspace');
      const token = await grantFor(EXECUTION);
      const store = createRemoteProcessStore({
        invoke: wire(createStoreGateway({ verifyGrant, createStore: () => local })),
        grant: () => token,
      });
      await store.recordNativeWorkspace(inLaunch);
      expect(recordNativeWorkspace).toHaveBeenCalledExactlyOnceWith(inLaunch);
      const [write] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
      expect(write.ConditionExpression).toContain('durableExecutionName = :launch');
      expect(write.ExpressionAttributeValues[':launch']).toBe(LAUNCH);
    });

    it('asks for no launch when the runtime names none, as a runtime from before does', async () => {
      const store = await remoteStore();
      await store.recordNativeWorkspace(record());
      const [write] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
      expect(write.ConditionExpression).not.toContain('durableExecutionName');
      expect(write.ExpressionAttributeValues).not.toHaveProperty(':launch');
    });

    it('answers the refusal of the store by its name when the row names another launch', async () => {
      ddb.on(UpdateCommand).rejects(
        Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );
      const store = await remoteStore();
      await expect(store.recordNativeWorkspace(inLaunch)).rejects.toMatchObject({
        name: 'ConditionalCheckFailedException',
        message: 'The conditional request failed',
      });
    });

    it.each([
      ['an empty launch', ''],
      ['a launch of null', null],
      ['a launch that is no string', 7],
    ])('refuses %s', async (_label, ifDurableExecutionName) => {
      const store = await remoteStore();
      await denied(
        store.recordNativeWorkspace({ ...record(), ifDurableExecutionName }),
        'invalid_arguments',
      );
      expect(ddb.calls()).toHaveLength(0);
    });
  });
});

describe('the native install record', () => {
  const record = (install = NATIVE_INSTALL) => ({ executionId: 'e-1', install });
  const withSource = (source) => ({
    ...NATIVE_INSTALL,
    sources: [{ ...NATIVE_INSTALL.sources[0], ...source }],
  });
  const denied = async (promise, code) => {
    await expect(promise).rejects.toMatchObject({ name: 'EngineDataAccessDenied', code });
  };
  beforeEach(() => seed(items({ META: PREPARED_META })));

  it('reaches the store with exactly the arguments given under an execution grant', async () => {
    const local = newStore();
    const recordNativeInstall = vi.spyOn(local, 'recordNativeInstall');
    const token = await grantFor(EXECUTION);
    const store = createRemoteProcessStore({
      invoke: wire(createStoreGateway({ verifyGrant, createStore: () => local })),
      grant: () => token,
    });
    await expect(store.recordNativeInstall(record())).resolves.toMatchObject({
      executionId: 'e-1',
    });
    expect(recordNativeInstall).toHaveBeenCalledExactlyOnceWith(record());
    const writes = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
    expect(writes).toHaveLength(1);
    expect(writes[0].Key).toEqual({ pk: 'EXEC#e-1', sk: 'META' });
    expect(writes[0].ExpressionAttributeValues[':install']).toEqual({
      ...NATIVE_INSTALL,
      installedAt: '2026-10-18T12:00:00.000Z',
    });
  });

  // The launch in which the runtime read the setting it installed: the store
  // refuses the record once the row names another one.
  describe('with the launch it was installed in', () => {
    const LAUNCH = 'intent-e-1-0123456789abcdef';
    const inLaunch = { ...record(), ifDurableExecutionName: LAUNCH };

    it('reaches the store with the launch, and the write is conditional on it', async () => {
      const local = newStore();
      const recordNativeInstall = vi.spyOn(local, 'recordNativeInstall');
      const token = await grantFor(EXECUTION);
      const store = createRemoteProcessStore({
        invoke: wire(createStoreGateway({ verifyGrant, createStore: () => local })),
        grant: () => token,
      });
      await store.recordNativeInstall(inLaunch);
      expect(recordNativeInstall).toHaveBeenCalledExactlyOnceWith(inLaunch);
      const [write] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
      expect(write.ConditionExpression).toContain('durableExecutionName = :launch');
      expect(write.ExpressionAttributeValues[':launch']).toBe(LAUNCH);
    });

    it('asks for no launch when the runtime names none, as a runtime from before does', async () => {
      const store = await remoteStore();
      await store.recordNativeInstall(record());
      const [write] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
      expect(write.ConditionExpression).not.toContain('durableExecutionName');
      expect(write.ExpressionAttributeValues).not.toHaveProperty(':launch');
    });

    it('answers the refusal of the store by its name when the row names another launch', async () => {
      ddb.on(UpdateCommand).rejects(
        Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );
      const store = await remoteStore();
      await expect(store.recordNativeInstall(inLaunch)).rejects.toMatchObject({
        name: 'ConditionalCheckFailedException',
        message: 'The conditional request failed',
      });
    });

    it.each([
      ['an empty launch', ''],
      ['a launch of null', null],
      ['a launch that is no string', 7],
    ])('refuses %s', async (_label, ifDurableExecutionName) => {
      const store = await remoteStore();
      await denied(
        store.recordNativeInstall({ ...record(), ifDurableExecutionName }),
        'invalid_arguments',
      );
      expect(ddb.calls()).toHaveLength(0);
    });
  });

  it('accepts every part at the limit the store sets', async () => {
    const install = {
      id: 'a'.repeat(64),
      version: 'v'.repeat(100),
      sources: Array.from({ length: 50 }, () => ({
        repository: 'r'.repeat(500),
        ref: 'r'.repeat(255),
        commit: 'c'.repeat(64),
      })),
    };
    seed(items({ META: { ...PREPARED_META, nativeMethodology: { id: install.id } } }));
    const store = await remoteStore();
    await store.recordNativeInstall(record(install));
    expect(
      ddb.commandCalls(UpdateCommand)[0].args[0].input.ExpressionAttributeValues[':install'],
    ).toMatchObject(install);
  });

  it.each([
    ['a platform execution', { ...PREPARED_META, engine: undefined }],
    [
      'a native execution whose workspace is not recorded',
      { ...PREPARED_META, nativeWorkspace: undefined },
    ],
    ['a row without a captured methodology', { ...PREPARED_META, nativeMethodology: undefined }],
    ['a captured methodology of null', { ...PREPARED_META, nativeMethodology: null }],
    ['a captured methodology that is a string', { ...PREPARED_META, nativeMethodology: 'aidlc' }],
    [
      'a captured methodology that is a list',
      { ...PREPARED_META, nativeMethodology: Object.assign([], { id: 'aidlc' }) },
    ],
    [
      'a captured methodology without an id',
      { ...PREPARED_META, nativeMethodology: { settings: null } },
    ],
    [
      'a captured methodology whose id is not a string',
      { ...PREPARED_META, nativeMethodology: { id: 7, settings: null } },
    ],
  ])('is denied on %s', async (_label, meta) => {
    seed(items({ META: meta }));
    const store = await remoteStore();
    await denied(store.recordNativeInstall(record()), 'scope_mismatch');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('is denied when it names another methodology than the captured one', async () => {
    const store = await remoteStore();
    await denied(
      store.recordNativeInstall(record({ ...NATIVE_INSTALL, id: 'other' })),
      'scope_mismatch',
    );
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it.each([
    ['an unknown key', { ...record(), installedAt: '2020-01-01T00:00:00.000Z' }],
    [
      'an unknown key in the install',
      record({ ...NATIVE_INSTALL, installedAt: '2020-01-01T00:00:00.000Z' }),
    ],
    ['an unknown key in a source', record(withSource({ branch: 'main' }))],
    ['no source', record({ ...NATIVE_INSTALL, sources: [] })],
    [
      '51 sources',
      record({
        ...NATIVE_INSTALL,
        sources: Array.from({ length: 51 }, () => NATIVE_INSTALL.sources[0]),
      }),
    ],
    ['an abbreviated commit id', record(withSource({ commit: 'abc1234' }))],
    ['an upper-case commit id', record(withSource({ commit: 'B'.repeat(40) }))],
    ['a ref with a space', record(withSource({ ref: 'release 1' }))],
    ['a ref with a control character', record(withSource({ ref: 'main\u0000' }))],
    ['an empty ref', record(withSource({ ref: '' }))],
    ['a 256-character ref', record(withSource({ ref: 'r'.repeat(256) }))],
    [
      'no ref',
      record({
        ...NATIVE_INSTALL,
        sources: [{ repository: 'acme/aidlc', commit: 'b'.repeat(40) }],
      }),
    ],
    ['a provider of null', record(withSource({ provider: null }))],
    ['an empty provider', record(withSource({ provider: '' }))],
    ['an empty repository', record(withSource({ repository: '' }))],
    ['a 501-character repository', record(withSource({ repository: 'r'.repeat(501) }))],
    ['an empty version', record({ ...NATIVE_INSTALL, version: '' })],
    ['a 101-character version', record({ ...NATIVE_INSTALL, version: '1'.repeat(101) })],
    ['a version with a control character', record({ ...NATIVE_INSTALL, version: '2.11.5\n' })],
    ['an id with an upper-case letter', record({ ...NATIVE_INSTALL, id: 'Aidlc' })],
    ['a 65-character id', record({ ...NATIVE_INSTALL, id: 'a'.repeat(65) })],
  ])('refuses %s', async (_label, input) => {
    const store = await remoteStore();
    await denied(store.recordNativeInstall(input), 'invalid_arguments');
    // The shape is refused before the row is read.
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each([
    [
      'stage',
      {
        mode: 'stage',
        stageId: 'requirements-analysis',
        stageCallbackId: 'cb-1',
        orchestratorRunId: 'run-1',
      },
    ],
    ['conflict', { mode: 'conflict', unitSlug: 'api', sectionIndex: 0 }],
    ['discussion', { mode: 'discussion', intentId: 'e-1' }],
  ])('is not callable with a %s grant', async (_label, scope) => {
    const store = await remoteStore({ scope: { ...EXECUTION, ...scope } });
    await denied(store.recordNativeInstall(record()), 'op_not_allowed');
    expect(ddb.calls()).toHaveLength(0);
  });

  it('is denied with a grant for another execution', async () => {
    const store = await remoteStore({ scope: { ...EXECUTION, executionId: 'e-2' } });
    await denied(store.recordNativeInstall(record()), 'scope_mismatch');
    expect(ddb.calls()).toHaveLength(0);
  });
});

describe('the native conversation record', () => {
  const record = (extra = {}) => ({
    executionId: 'e-1',
    conversation: NATIVE_CONVERSATION,
    ...extra,
  });
  const withConversation = (change) =>
    record({ conversation: { ...NATIVE_CONVERSATION, ...change } });
  const withTotals = (usageTotals) => withConversation({ usageTotals });
  const withSample = (sample) => ({ ...NATIVE_TURN, samples: [sample] });
  const entries = (length, prefix, value) =>
    Object.fromEntries(Array.from({ length }, (_unused, index) => [`${prefix}${index}`, value]));
  const transactions = () =>
    ddb.commandCalls(TransactWriteCommand).map((call) => call.args[0].input.TransactItems);
  const denied = async (promise, code) => {
    await expect(promise).rejects.toMatchObject({ name: 'EngineDataAccessDenied', code });
  };
  beforeEach(() => seed(items({ META: INSTALLED_META })));

  it('reaches the store with exactly the arguments given under an execution grant', async () => {
    const local = newStore();
    const recordNativeConversation = vi.spyOn(local, 'recordNativeConversation');
    const token = await grantFor(EXECUTION);
    const store = createRemoteProcessStore({
      invoke: wire(createStoreGateway({ verifyGrant, createStore: () => local })),
      grant: () => token,
    });
    await expect(store.recordNativeConversation(NATIVE_TURN)).resolves.toMatchObject([
      {
        executionId: 'e-1',
        stageInstanceId: null,
        metricId: `${NATIVE_TURN.requestId}-0`,
        resolvedModel: 'claude-opus-4-5',
        measured: true,
        metrics: { tokensCacheRead: 10 },
        timestamp: NATIVE_TURN.recordedAt,
      },
    ]);
    expect(recordNativeConversation).toHaveBeenCalledExactlyOnceWith(NATIVE_TURN);
    // The samples and the record are one write.
    expect(transactions()).toHaveLength(1);
    const [[sample, row]] = transactions();
    expect(sample.Put.Item.sk).toBe(`METRIC#${NATIVE_TURN.recordedAt}#${NATIVE_TURN.requestId}-0`);
    expect(row.Update.Key).toEqual({ pk: 'EXEC#e-1', sk: 'META' });
    expect(row.Update.ExpressionAttributeValues[':conversation']).toEqual({
      ...NATIVE_CONVERSATION,
      updatedAt: '2026-10-18T12:00:00.000Z',
    });
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('is written without samples, and then without a request id', async () => {
    const store = await remoteStore();
    await expect(store.recordNativeConversation(record())).resolves.toEqual([]);
    expect(transactions()).toHaveLength(1);
    expect(transactions()[0].map((item) => Object.keys(item)[0])).toEqual(['Update']);
  });

  it('accepts every part at the limit the store sets', async () => {
    const name = (prefix, index) => `${prefix.repeat(197)}${String(index).padStart(3, '0')}`;
    const conversation = {
      cli: `c${'-'.repeat(31)}`,
      sessionId: 's'.repeat(128),
      usageTotals: Object.fromEntries(
        Array.from({ length: 50 }, (_unused, model) => [
          name('m', model),
          Object.fromEntries(
            Array.from({ length: 20 }, (_unused2, metric) => [name('t', metric), metric]),
          ),
        ]),
      ),
    };
    seed(items({ META: { ...INSTALLED_META, agentCli: conversation.cli } }));
    const store = await remoteStore();
    const rows = await store.recordNativeConversation({
      ...NATIVE_TURN,
      conversation,
      samples: Array.from({ length: 20 }, () => NATIVE_TURN.samples[0]),
      requestId: 'r'.repeat(36),
    });
    expect(rows).toHaveLength(20);
    expect(
      transactions()[0].at(-1).Update.ExpressionAttributeValues[':conversation'],
    ).toMatchObject(conversation);
  });

  it.each([
    ['a platform execution', { ...INSTALLED_META, engine: undefined }],
    [
      'a native execution whose methodology is not installed',
      { ...INSTALLED_META, nativeInstall: undefined },
    ],
    ['a row that pinned no CLI', { ...INSTALLED_META, agentCli: undefined }],
    ['a row whose pinned CLI is null', { ...INSTALLED_META, agentCli: null }],
    ['a row that pinned another CLI', { ...INSTALLED_META, agentCli: 'codex' }],
  ])('is denied on %s', async (_label, meta) => {
    seed(items({ META: meta }));
    const store = await remoteStore();
    await denied(store.recordNativeConversation(NATIVE_TURN), 'scope_mismatch');
    expect(transactions()).toHaveLength(0);
  });

  it('is denied when it names another CLI than the one the execution pinned', async () => {
    const store = await remoteStore();
    await denied(
      store.recordNativeConversation(withConversation({ cli: 'codex' })),
      'scope_mismatch',
    );
    expect(transactions()).toHaveLength(0);
  });

  it.each([
    ['an unknown key', record({ updatedAt: '2020-01-01T00:00:00.000Z' })],
    ['a stage', { ...NATIVE_TURN, stageInstanceId: 'si-1' }],
    ['attempt ownership', { ...NATIVE_TURN, ownership: OWNERSHIP }],
    [
      'an unknown key in the conversation',
      withConversation({ updatedAt: '2020-01-01T00:00:00.000Z' }),
    ],
    ['no conversation', { executionId: 'e-1' }],
    ['no CLI', withConversation({ cli: undefined })],
    ['no session id', withConversation({ sessionId: undefined })],
    ['no usage totals', withTotals(undefined)],
    ['a CLI with an upper-case letter', withConversation({ cli: 'Claude' })],
    ['a CLI that starts with a digit', withConversation({ cli: '1claude' })],
    ['a 33-character CLI', withConversation({ cli: 'c'.repeat(33) })],
    ['an empty session id', withConversation({ sessionId: '' })],
    ['a session id with a path', withConversation({ sessionId: '../session' })],
    ['a session id that starts with "-"', withConversation({ sessionId: '-resume' })],
    ['a session id that ends with a line break', withConversation({ sessionId: 'session\n' })],
    ['a 129-character session id', withConversation({ sessionId: 's'.repeat(129) })],
    ['usage totals that are a list', withTotals([{ tokensInput: 1 }])],
    ['usage totals of null', withTotals(null)],
    ['51 models', withTotals(entries(51, 'm', {}))],
    ['an empty model name', withTotals({ '': { tokensInput: 1 } })],
    ['a 201-character model name', withTotals({ ['m'.repeat(201)]: { tokensInput: 1 } })],
    ['the totals of a model as a list', withTotals({ m: [1] })],
    ['the totals of a model as a number', withTotals({ m: 1 })],
    ['a negative number', withTotals({ m: { tokensInput: -1 } })],
    // JSON carries a number that is not finite as null.
    ['a number that is not finite', withTotals({ m: { tokensInput: Infinity } })],
    ['a number given as text', withTotals({ m: { tokensInput: '1' } })],
    ['21 metrics for a model', withTotals({ m: entries(21, 'metric', 1) })],
    ['an empty metric name', withTotals({ m: { '': 1 } })],
    ['a 201-character metric name', withTotals({ m: { ['t'.repeat(201)]: 1 } })],
    [
      '21 samples',
      { ...NATIVE_TURN, samples: Array.from({ length: 21 }, () => NATIVE_TURN.samples[0]) },
    ],
    ['samples that are not a list', { ...NATIVE_TURN, samples: NATIVE_TURN.samples[0] }],
    ['a sample without metrics', withSample({ resolvedModel: 'm' })],
    ['a sample with a negative metric', withSample({ metrics: { tokensInput: -1 } })],
    ['an empty request id', { ...NATIVE_TURN, requestId: '' }],
    ['a 37-character request id', { ...NATIVE_TURN, requestId: 'r'.repeat(37) }],
    ['a time that is not an ISO timestamp', { ...NATIVE_TURN, recordedAt: 'yesterday' }],
  ])('refuses %s', async (_label, input) => {
    const store = await remoteStore();
    await denied(store.recordNativeConversation(input), 'invalid_arguments');
    // The shape is refused before the row is read.
    expect(ddb.calls()).toHaveLength(0);
  });

  it('answers samples without a request id as the store does, and writes nothing', async () => {
    const store = await remoteStore();
    await expect(
      store.recordNativeConversation({ ...NATIVE_TURN, requestId: undefined }),
    ).rejects.toThrow('requestId must be a non-empty string when there are samples');
    expect(transactions()).toHaveLength(0);
  });

  it.each([
    [
      'stage',
      {
        mode: 'stage',
        stageId: 'requirements-analysis',
        stageCallbackId: 'cb-1',
        orchestratorRunId: 'run-1',
      },
    ],
    ['conflict', { mode: 'conflict', unitSlug: 'api', sectionIndex: 0 }],
    ['discussion', { mode: 'discussion', intentId: 'e-1' }],
  ])('is not callable with a %s grant', async (_label, scope) => {
    const store = await remoteStore({ scope: { ...EXECUTION, ...scope } });
    await denied(store.recordNativeConversation(NATIVE_TURN), 'op_not_allowed');
    expect(ddb.calls()).toHaveLength(0);
  });

  it('is denied with a grant for another execution', async () => {
    const store = await remoteStore({ scope: { ...EXECUTION, executionId: 'e-2' } });
    await denied(store.recordNativeConversation(NATIVE_TURN), 'scope_mismatch');
    expect(ddb.calls()).toHaveLength(0);
  });

  const cancelled = (...codes) =>
    Object.assign(new Error('Transaction cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: codes.map((Code) => ({ Code })),
    });

  it('reports a row the store refuses by the name a caller checks', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled('None', 'ConditionalCheckFailed'));
    const store = await remoteStore();
    await expect(store.recordNativeConversation(NATIVE_TURN)).rejects.toMatchObject({
      name: 'ConditionalCheckFailedException',
    });
  });

  it('returns the rows of a repeated write that already landed', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled('ConditionalCheckFailed', 'None'));
    const store = await remoteStore();
    await expect(store.recordNativeConversation(NATIVE_TURN)).resolves.toMatchObject([
      { metricId: `${NATIVE_TURN.requestId}-0` },
    ]);
  });
});

// The stage rows of a native execution are a projection of what a turn of its
// methodology reported. The loop of the intent writes them, and no runtime
// does: a native execution runs on no stage engine, so no job of it has a
// stage to put, to claim, to park or to resume.
describe('the stage rows of a native execution', () => {
  const STAGE_WRITES = ['putStage', 'updateStageState', 'resumeStageRow', 'claimStageAttempt'];
  // A row as the loop of a native intent writes it: it names no callback.
  const LOOP_ROW = 'si-0123456789abcdef';
  const rows = (META_ROW) =>
    items({
      META: META_ROW,
      [`STAGE#${LOOP_ROW}`]: {
        ...STAGE,
        sk: `STAGE#${LOOP_ROW}`,
        stageInstanceId: LOOP_ROW,
        stageCallbackId: null,
      },
    });
  const denied = async (promise, code) => {
    await expect(promise).rejects.toMatchObject({ name: 'EngineDataAccessDenied', code });
  };
  const writes = () =>
    ddb
      .calls()
      .filter((call) => !['GetCommand', 'QueryCommand'].includes(call.args[0].constructor.name));

  it.each(STAGE_WRITES)(
    '%s is denied under an execution grant, and nothing is written',
    async (method) => {
      seed(rows(NATIVE_META));
      const audit = [];
      const store = await remoteStore({ audit });
      await denied(store[method](...CALLS[method]), 'scope_mismatch');
      expect(writes()).toHaveLength(0);
      expect(audit.at(-1)).toMatchObject({
        op: `store.${method}`,
        decision: 'deny',
        reason: 'scope_mismatch',
      });
    },
  );

  // The same calls on the same rows, but for the engine of the execution.
  it.each(STAGE_WRITES)('%s is taken as before for a platform execution', async (method) => {
    seed(rows(META));
    const audit = [];
    const store = await remoteStore({ audit });
    await store[method](...CALLS[method]);
    expect(writes().length).toBeGreaterThan(0);
    expect(audit.at(-1)).toMatchObject({ op: `store.${method}`, decision: 'allow' });
  });

  it.each([
    ['a stage row put with the leg of an attempt', 'putStage', { ownership: OWNERSHIP }],
    ['a state written with the leg of an attempt', 'updateStageState', { ownership: OWNERSHIP }],
    [
      'a state written to a row that the loop wrote',
      'updateStageState',
      { stageInstanceId: LOOP_ROW, state: 'FAILED' },
    ],
    ['a row that the loop wrote resumed', 'resumeStageRow', { stageInstanceId: LOOP_ROW }],
  ])(
    'denies %s, which a platform execution is given, and writes nothing',
    async (_label, method, change) => {
      const [input] = CALLS[method];
      const store = await remoteStore();

      seed(rows(META));
      await store[method]({ ...input, ...change });
      expect(writes().length).toBeGreaterThan(0);

      seed(rows(NATIVE_META));
      await denied(store[method]({ ...input, ...change }), 'scope_mismatch');
      expect(writes()).toHaveLength(0);
    },
  );

  // A native execution runs on no stage engine, so no job of it has a stage.
  // Every call that names one is refused, whatever it would do to the row:
  // the row is there since the loop of the intent writes it.
  const NAMES_A_STAGE = Object.keys(CALLS).filter(
    (method) => STORE_OPS[method].stageIds(CALLS[method]).length > 0,
  );

  it('knows the calls that name a stage: the ones that write to its row among them', () => {
    expect(NAMES_A_STAGE).toEqual(
      expect.arrayContaining([
        'updateStageState',
        'resumeStageRow',
        'recordStageUsage',
        'raiseStageCounter',
        'markLoopBackArchived',
        'setLoopBackRecommendation',
        'recordCommitDescriptionUse',
      ]),
    );
  });

  it.each(NAMES_A_STAGE)(
    '%s, which names a stage, is denied for a native execution and reaches no row',
    async (method) => {
      // The stage that the call names is there, as the loop wrote it.
      seed(items({ META: NATIVE_META }));
      const audit = [];
      const store = await remoteStore({ audit });
      await denied(store[method](...CALLS[method]), 'scope_mismatch');
      expect(writes()).toHaveLength(0);
      expect(audit.at(-1)).toMatchObject({
        op: `store.${method}`,
        decision: 'deny',
        reason: 'scope_mismatch',
      });
    },
  );

  it.each(NAMES_A_STAGE)(
    '%s is not denied for naming a stage of a platform execution',
    async (method) => {
      seed(items({ META }));
      const audit = [];
      const store = await remoteStore({ audit });
      await store[method](...CALLS[method]).catch(() => {});
      expect(audit.at(-1)).not.toMatchObject({ reason: 'scope_mismatch' });
    },
  );

  // What a native job does call names no stage and is taken as before.
  it.each([
    'getExecution',
    'recordNativeWorkspace',
    'recordNativeInstall',
    'recordNativeConversation',
  ])('%s, which names no stage, is not refused by this rule', (method) => {
    expect(STORE_OPS[method].stageIds(CALLS[method])).toEqual([]);
  });
});

describe('remote process store shape', () => {
  it('exposes exactly the allowlisted methods as own enumerable functions', async () => {
    const store = await remoteStore();
    expect(Object.keys(store).toSorted()).toEqual(ENGINE_DATA_STORE_METHODS.toSorted());
    expect(typeof store.markLoopBackArchived).toBe('function');
    expect(store.listActiveExecutions).toBeUndefined();
    expect(store.deleteExecution?.()).toBeUndefined();
  });

  it('survives the stage-attempt scoping spread', async () => {
    seed();
    const store = await remoteStore();
    const scoped = scopeStageAttempt(store, OWNERSHIP);
    expect(typeof scoped.getStage).toBe('function');
    await expect(scoped.getStage('e-1', 'si-1')).resolves.toMatchObject({
      stageInstanceId: 'si-1',
    });
  });

  it('scopes only the attempt-owned writes a store has', () => {
    const recordStageUsage = vi.fn();
    const scoped = scopeStageAttempt({ recordStageUsage }, OWNERSHIP);
    expect(Object.keys(scoped)).toEqual(['recordStageUsage']);
    scoped.recordStageUsage({ executionId: 'e-1' });
    expect(recordStageUsage).toHaveBeenCalledWith({ executionId: 'e-1', ownership: OWNERSHIP });
  });
});

describe('a result past the Invoke response limit', () => {
  // Six 1 MiB events: a whole-partition read the 6 MB synchronous Invoke
  // response could not carry.
  const seedLargeHistory = () => {
    seed();
    const summary = 'x'.repeat(1024 * 1024);
    ddb.on(QueryCommand).resolves({
      Items: Array.from({ length: 6 }, (_, n) => ({
        pk: 'EXEC#e-1',
        sk: `EVENT#2026-10-18T12:00:0${n}.000Z#ev-${n}`,
        executionId: 'e-1',
        eventType: 'v2.stage.note',
        summary,
      })),
    });
  };

  it('is refused with a named error the runtime recognises', async () => {
    seedLargeHistory();
    const audit = [];
    const store = await remoteStore({ audit });
    await expect(store.listEvents('e-1')).rejects.toMatchObject({
      name: 'EngineStoreError',
      code: 'response_too_large',
    });
    expect(audit.at(-1)).toMatchObject({
      op: 'store.listEvents',
      decision: 'allow',
      outcome: 'response_too_large',
    });
    expect(audit.at(-1).bytes).toBeGreaterThan(5 * 1024 * 1024);
  });

  it('returns a result under the limit unchanged', async () => {
    seedLargeHistory();
    const token = await grantFor(EXECUTION);
    const handler = createStoreGateway({
      verifyGrant,
      createStore: newStore,
      maxResponseBytes: 7 * 1024 * 1024,
    });
    const response = await handler({ op: 'store.listEvents', args: ['e-1'], grant: token });
    expect(response.ok).toBe(true);
    expect(response.result).toHaveLength(6);
  });
});

describe('stage grants act only as their own stage', () => {
  // run-stage resolves instance ids in the workflow-pin namespace.
  const PINNED = { ...META, workflowId: 'aidlc-v2', workflowVersion: 3 };
  const OWN = planStageInstanceId('aidlc-v2@3', 'requirements-analysis');
  const OTHER = planStageInstanceId('aidlc-v2@3', 'application-design');
  const LANE = planStageInstanceId('aidlc-v2@3', 'code-generation', 'api', 0);
  const STAGE_GRANT = {
    mode: 'stage',
    projectId: 'p-1',
    intentId: 'i-1',
    executionId: 'e-1',
    stageId: 'requirements-analysis',
    stageCallbackId: 'cb-1',
    orchestratorRunId: 'run-1',
  };
  const LANE_GRANT = {
    ...STAGE_GRANT,
    stageId: 'code-generation',
    unitSlug: 'api',
    sectionIndex: 0,
  };
  const leg = (stageInstanceId) => ({
    orchestratorRunId: 'run-1',
    stageCallbackId: 'cb-1',
    stageInstanceId,
  });
  const stageRow = (stageInstanceId, extra = {}) => ({
    ...STAGE,
    sk: `STAGE#${stageInstanceId}`,
    stageInstanceId,
    ...extra,
  });

  beforeEach(() =>
    seed({
      META: PINNED,
      [`STAGE#${OWN}`]: stageRow(OWN),
      [`STAGE#${OTHER}`]: stageRow(OTHER, { stageId: 'application-design' }),
      [`STAGE#${LANE}`]: stageRow(LANE, { stageId: 'code-generation', unitSlug: 'api' }),
      'HUMAN#h-own': { executionId: 'e-1', humanTaskId: 'h-own', stageInstanceId: OWN },
      'HUMAN#h-other': { executionId: 'e-1', humanTaskId: 'h-other', stageInstanceId: OTHER },
    }),
  );

  const call = async (scope, method, args) => {
    const audit = [];
    const response = await gatewayWith(audit)({
      op: `store.${method}`,
      args,
      grant: await grantFor(scope),
    });
    return { response, audit };
  };
  const writes = () =>
    ddb.calls().filter((c) => !['GetCommand', 'QueryCommand'].includes(c.args[0].constructor.name));

  it('allows the writes run-stage makes for its own stage and leg', async () => {
    for (const [method, args] of [
      [
        'updateStageState',
        [{ executionId: 'e-1', stageInstanceId: OWN, state: 'SUCCEEDED', ownership: leg(OWN) }],
      ],
      ['appendEvent', [{ executionId: 'e-1', type: 'v2.stage.running', stageInstanceId: OWN }]],
      ['appendEvent', [{ executionId: 'e-1', type: 'v2.stage.failed', stageInstanceId: null }]],
      [
        'recordSensorRun',
        [{ executionId: 'e-1', stageInstanceId: OWN, sensorId: 's', result: 'PASS' }],
      ],
      [
        'putReceipt',
        [{ executionId: 'e-1', kind: 'summary-confirmation', stageInstanceId: OWN, attempt: 0 }],
      ],
      ['updateExecution', [{ executionId: 'e-1', status: 'RUNNING', ownership: leg(OWN) }]],
      [
        'supersedeHumanTask',
        [{ executionId: 'e-1', humanTaskId: 'h-own', supersededBy: 'x', ownership: leg(OWN) }],
      ],
      [
        'claimStageAttempt',
        [{ executionId: 'e-1', ownership: leg(OWN), stageId: 'requirements-analysis' }],
      ],
      [
        'markSteeringConsumed',
        [{ executionId: 'e-1', steerId: 'st', createdAt: 't', stageInstanceId: OWN }],
      ],
      [
        'recordCommitDescriptionUse',
        [{ executionId: 'e-1', stageInstanceId: OWN, descriptionId: 'd-1', repos: ['o/r'] }],
      ],
      [
        'recordStageUsage',
        [
          {
            executionId: 'e-1',
            stageInstanceId: OWN,
            samples: [{ metrics: { tokensInput: 1 }, resolvedModel: 'm', measured: true }],
            cliUsageTotals: { sessionId: 's', totals: { m: { tokensInput: 1 } } },
            requestId: '7b0a3f0e-4f5c-4c49-9b8a-0d6f2c1e9a10',
            recordedAt: '2026-11-23T12:00:00.000Z',
            ownership: leg(OWN),
          },
        ],
      ],
    ]) {
      const { response } = await call(STAGE_GRANT, method, args);
      expect(response.error?.name, method).not.toBe('EngineDataAccessDenied');
    }
  });

  it('allows execution-wide reads, including other stages', async () => {
    for (const [method, args] of [
      ['getExecution', ['e-1', { consistentRead: true }]],
      ['getStage', ['e-1', OTHER, { consistentRead: true }]],
      ['listReceipts', ['e-1', { stageInstanceId: OTHER }]],
      ['listSensorRuns', ['e-1', { stageInstanceId: OTHER }]],
      ['listEvents', ['e-1']],
      ['getHumanTask', ['e-1', 'h-other']],
      ['getUnitPlan', ['e-1']],
    ]) {
      const { response } = await call(STAGE_GRANT, method, args);
      expect(response, method).toMatchObject({ ok: true });
    }
  });

  it.each([
    [
      'updateStageState',
      { executionId: 'e-1', stageInstanceId: OTHER, state: 'FAILED', ownership: leg(OTHER) },
    ],
    [
      'putStage',
      {
        executionId: 'e-1',
        stageInstanceId: OTHER,
        stageId: 'application-design',
        ownership: leg(OTHER),
      },
    ],
    ['resumeStageRow', { executionId: 'e-1', stageInstanceId: OTHER, ownership: leg(OTHER) }],
    ['appendEvent', { executionId: 'e-1', type: 'x', stageInstanceId: OTHER }],
    ['appendOutput', { executionId: 'e-1', stageInstanceId: OTHER, content: 'x' }],
    ['recordMetric', { executionId: 'e-1', stageInstanceId: OTHER, metrics: {} }],
    [
      'recordSensorRun',
      { executionId: 'e-1', stageInstanceId: OTHER, sensorId: 's', result: 'FAIL' },
    ],
    [
      'putReceipt',
      { executionId: 'e-1', kind: 'summary-confirmation', stageInstanceId: OTHER, attempt: 0 },
    ],
    [
      'createHumanTask',
      { executionId: 'e-1', stageInstanceId: OTHER, kind: 'question', ownership: leg(OWN) },
    ],
    ['markLoopBackArchived', { executionId: 'e-1', stageInstanceId: OTHER, loopBackId: 'lb' }],
    [
      'markSteeringConsumed',
      { executionId: 'e-1', steerId: 'st', createdAt: 't', stageInstanceId: OTHER },
    ],
    [
      'recordCommitDescriptionUse',
      { executionId: 'e-1', stageInstanceId: OTHER, descriptionId: 'd-1', repos: ['o/r'] },
    ],
    [
      'recordStageUsage',
      {
        executionId: 'e-1',
        stageInstanceId: OTHER,
        samples: [],
        cliUsageTotals: { sessionId: 's', totals: { m: { tokensInput: 1 } } },
        requestId: '7b0a3f0e-4f5c-4c49-9b8a-0d6f2c1e9a10',
        recordedAt: '2026-11-23T12:00:00.000Z',
        ownership: leg(OWN),
      },
    ],

    [
      'claimStageAttempt',
      { executionId: 'e-1', ownership: leg(OWN), stageId: 'application-design' },
    ],
    [
      'updateStageState',
      { executionId: 'e-1', stageInstanceId: OWN, state: 'RUNNING', ownership: leg(OTHER) },
    ],
    [
      'supersedeHumanTask',
      { executionId: 'e-1', humanTaskId: 'h-other', supersededBy: 'x', ownership: leg(OWN) },
    ],
  ])('denies a stage-A grant %s naming stage B', async (method, input) => {
    const { response } = await call(STAGE_GRANT, method, [input]);
    expect(response.error).toMatchObject({ name: 'EngineDataAccessDenied' });
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ['without', undefined],
    ['with a replaced callback’s', 'old-callback'],
  ])('denies recording stage usage %s attempt ownership', async (_label, callback) => {
    const { response } = await call(STAGE_GRANT, 'recordStageUsage', [
      {
        executionId: 'e-1',
        stageInstanceId: OWN,
        samples: [{ metrics: { tokensInput: 1 }, resolvedModel: 'm', measured: true }],
        cliUsageTotals: { sessionId: 's', totals: { m: { tokensInput: 1 } } },
        requestId: '7b0a3f0e-4f5c-4c49-9b8a-0d6f2c1e9a10',
        recordedAt: '2026-11-23T12:00:00.000Z',
        ...(callback ? { ownership: { ...leg(OWN), stageCallbackId: callback } } : {}),
      },
    ]);
    expect(response.error).toMatchObject({ name: 'EngineDataAccessDenied' });
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ['another unit', { unitSlug: 'web' }],
    ['another section', { sectionIndex: 1 }],
    ['no lane', { unitSlug: null }],
  ])('denies a lane grant writing for %s', async (_label, lane) => {
    const { response } = await call(LANE_GRANT, 'appendEvent', [
      {
        executionId: 'e-1',
        type: 'x',
        stageInstanceId: LANE,
        unitSlug: 'api',
        sectionIndex: 0,
        ...lane,
      },
    ]);
    expect(response.error).toMatchObject({ code: 'scope_mismatch' });
    const own = await call(LANE_GRANT, 'appendEvent', [
      { executionId: 'e-1', type: 'x', stageInstanceId: LANE, unitSlug: 'api', sectionIndex: 0 },
    ]);
    expect(own.response).toMatchObject({ ok: true });
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['another run', { ...leg(OWN), orchestratorRunId: 'run-0' }],
    ['another callback', { ...leg(OWN), stageCallbackId: 'cb-0' }],
  ])('denies an attempt-fenced write whose ownership is %s', async (_label, ownership) => {
    const { response } = await call(STAGE_GRANT, 'updateStageState', [
      { executionId: 'e-1', stageInstanceId: OWN, state: 'SUCCEEDED', ownership },
    ]);
    expect(response.error).toMatchObject({ code: 'ownership_mismatch' });
    expect(writes()).toHaveLength(0);
  });

  it('denies a leg the grant did not sign and ownership a legless grant cannot prove', async () => {
    const legless = { ...STAGE_GRANT, stageCallbackId: null, orchestratorRunId: null };
    expect(
      (
        await call(legless, 'updateStageState', [
          { executionId: 'e-1', stageInstanceId: OWN, state: 'SUCCEEDED', ownership: leg(OWN) },
        ])
      ).response.error,
    ).toMatchObject({ code: 'ownership_mismatch' });
    expect(
      (
        await call(legless, 'updateStageState', [
          { executionId: 'e-1', stageInstanceId: OWN, state: 'SUCCEEDED' },
        ])
      ).response,
    ).toMatchObject({ ok: true });
    expect(
      (
        await call(STAGE_GRANT, 'putStage', [
          {
            executionId: 'e-1',
            stageInstanceId: OWN,
            stageCallbackId: 'cb-0',
            ownership: leg(OWN),
          },
        ])
      ).response.error,
    ).toMatchObject({ code: 'scope_mismatch' });
  });

  it.each([
    'putUnitPlan',
    'syncUnitRows',
    'updateCompose',
    'putWorkflowCheckpoint',
    'createExecution',
    'updateQuorumEdit',
    'setLoopBackRecommendation',
    'recordGraphRead',
  ])('leaves %s to execution grants', async (method) => {
    const { response } = await call(STAGE_GRANT, method, CALLS[method]);
    expect(response.error).toMatchObject({ name: 'EngineDataAccessDenied' });
  });

  it('raises a checkpoint repair counter on its own stage only', async () => {
    const raise = (stageInstanceId, field = 'summaryRepairAttempts') =>
      call(STAGE_GRANT, 'raiseStageCounter', [
        { executionId: 'e-1', stageInstanceId, field, to: 1 },
      ]);
    const counterWrites = () =>
      ddb
        .commandCalls(UpdateCommand)
        .filter((c) => c.args[0].input.ExpressionAttributeNames?.['#f'] !== undefined);

    expect((await raise(OWN)).response).toMatchObject({ ok: true, result: true });
    expect(counterWrites().map((c) => c.args[0].input.Key.sk)).toEqual([`STAGE#${OWN}`]);

    expect((await raise(OTHER)).response.error).toMatchObject({ code: 'scope_mismatch' });
    // The store's counter-field allowlist still applies behind the gateway.
    expect((await raise(OWN, 'attempt')).response.error).toMatchObject({
      message: expect.stringMatching(/unknown counter field/),
    });
    expect(counterWrites()).toHaveLength(1);
  });

  it('denies stage writes for an execution with no workflow pin', async () => {
    seed(items());
    const { response } = await call(STAGE_GRANT, 'appendEvent', [
      { executionId: 'e-1', type: 'x' },
    ]);
    expect(response.error).toMatchObject({ code: 'scope_mismatch' });
  });

  it('leaves execution grants unbound', async () => {
    const { response } = await call(EXECUTION, 'updateStageState', [
      { executionId: 'e-1', stageInstanceId: OTHER, state: 'FAILED' },
    ]);
    expect(response).toMatchObject({ ok: true });
  });
});

describe('runtime_mcp_credentials = gateway_only', () => {
  // An intent started under `allow` keeps inline MCP credentials in META.
  const SENTINEL = 'sentinel-inline-mcp-credential';
  const server = {
    type: 'remote',
    url: 'https://mcp.example.com',
    headers: { Authorization: `Bearer ${SENTINEL}` },
    environment: { TOKEN: SENTINEL },
  };
  const MCP_FIELDS = {
    mcpServersByTier: { global: { shared: server }, project: { team: server } },
    customMcpServers: { legacy: server },
  };
  const GATEWAY_ONLY = { RUNTIME_MCP_CREDENTIALS: 'gateway_only' };
  const PINNED = { ...META, workflowId: 'aidlc-v2', workflowVersion: 3 };
  const OWN = planStageInstanceId('aidlc-v2@3', 'requirements-analysis');
  const DISCUSSION = { mode: 'discussion', projectId: 'p-1', intentId: 'e-1', executionId: 'e-1' };
  const STAGE_GRANT = {
    mode: 'stage',
    projectId: 'p-1',
    intentId: 'i-1',
    executionId: 'e-1',
    stageId: 'requirements-analysis',
    stageCallbackId: 'cb-1',
    orchestratorRunId: 'run-1',
  };

  const seedStoredCredentials = (meta) => {
    const stored = { ...meta, ...MCP_FIELDS };
    const rows = items({ META: stored, [`STAGE#${OWN}`]: { ...STAGE, sk: `STAGE#${OWN}` } });
    seed(rows);
    // The execution-wide queries getExecutionRecords issues; prefix queries
    // (events, receipts, …) have no rows here.
    const partition = Object.values(rows);
    ddb.on(QueryCommand).callsFake(({ KeyConditionExpression, ExpressionAttributeValues }) => {
      const { ':lo': lo, ':hi': hi } = ExpressionAttributeValues;
      if (KeyConditionExpression === 'pk = :pk') return { Items: partition };
      if (lo) return { Items: partition.filter((row) => row.sk < lo) };
      if (hi) return { Items: partition.filter((row) => row.sk >= hi) };
      return { Items: [] };
    });
    ddb.on(UpdateCommand).callsFake(({ Key }) => ({ Attributes: rows[Key.sk] ?? {} }));
    return stored;
  };
  const call = async (scope, method, args, env = GATEWAY_ONLY) =>
    wire(gatewayWith([], env))({ op: `store.${method}`, args, grant: await grantFor(scope) });

  it.each(ENGINE_DATA_STORE_METHODS)(
    '%s never returns the stored credentials to an execution grant',
    async (method) => {
      if (method === 'createExecution') seed(items({ META: undefined }));
      else seedStoredCredentials(metaFor(method));
      const response = await call(EXECUTION, method, CALLS[method]);
      expect(response.error?.name, method).not.toBe('EngineDataAccessDenied');
      expect(JSON.stringify(response)).not.toContain(SENTINEL);
    },
  );

  it('projects META for the discussion assist and leaves the record intact', async () => {
    const stored = seedStoredCredentials({ ...META, intentId: 'e-1' });
    const execution = await call(DISCUSSION, 'getExecution', ['e-1', { consistentRead: true }]);
    const records = await call(DISCUSSION, 'getExecutionRecords', [
      'e-1',
      { includeOutputs: false },
    ]);
    expect(execution).toMatchObject({
      ok: true,
      result: { executionId: 'e-1', status: 'RUNNING' },
    });
    expect(records).toMatchObject({ ok: true, result: { meta: { executionId: 'e-1' } } });
    expect(records.result.stages).toHaveLength(2);
    for (const response of [execution, records]) {
      expect(JSON.stringify(response)).not.toContain(SENTINEL);
    }
    expect(execution.result).not.toHaveProperty('mcpServersByTier');
    expect(execution.result).not.toHaveProperty('customMcpServers');
    expect(stored).toMatchObject(MCP_FIELDS);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('projects META for a stage grant', async () => {
    seedStoredCredentials(PINNED);
    for (const [method, args] of [
      ['getExecution', ['e-1', { consistentRead: true }]],
      ['getExecutionRecords', ['e-1']],
      [
        'updateExecution',
        [
          {
            executionId: 'e-1',
            status: 'RUNNING',
            ownership: {
              orchestratorRunId: 'run-1',
              stageCallbackId: 'cb-1',
              stageInstanceId: OWN,
            },
          },
        ],
      ],
    ]) {
      const response = await call(STAGE_GRANT, method, args);
      expect(response, method).toMatchObject({ ok: true });
      expect(JSON.stringify(response), method).not.toContain(SENTINEL);
    }
  });

  it('returns META unchanged under allow', async () => {
    const stored = seedStoredCredentials({ ...META, intentId: 'e-1' });
    for (const env of [{}, { RUNTIME_MCP_CREDENTIALS: 'allow' }]) {
      const execution = await call(DISCUSSION, 'getExecution', ['e-1'], env);
      const records = await call(DISCUSSION, 'getExecutionRecords', ['e-1'], env);
      expect(execution.result).toEqual(stored);
      expect(records.result.meta).toEqual(stored);
    }
  });

  it('refuses to start with an unknown profile', () => {
    expect(() => gatewayWith([], { RUNTIME_MCP_CREDENTIALS: 'deny' })).toThrow(
      /RUNTIME_MCP_CREDENTIALS must be one of/,
    );
  });
});
