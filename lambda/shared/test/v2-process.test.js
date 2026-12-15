import { afterAll, beforeAll, describe, it, expect, beforeEach, vi } from 'vitest';
import { LOOP_BACK_LIMIT } from '../stage-loopback.js';
import { mockClient } from 'aws-sdk-client-mock';
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  executionMetaKey,
  workflowCheckpointKey,
  stageKey,
  humanTaskKey,
  steeringKey,
  unitPlanKey,
  unitKey,
  unitPrKey,
  feedbackBatchKey,
  quorumEditKey,
  trackerSyncKey,
  buildExecutionMeta,
  buildStageRow,
  buildEventRow,
  buildHumanTaskRow,
  buildOutputRow,
  buildMetricRow,
  buildSensorRow,
  buildSteeringRow,
  buildUnitPlanRow,
  buildUnitRow,
  buildUnitPrRow,
  buildFeedbackBatchRow,
  buildQuorumEditRow,
  buildTrackerSyncRow,
  executionTypeStateIndex,
  HUMAN_TASK_STATUSES,
  HUMAN_TASK_ANSWER_STATUSES,
  isHumanTaskAnswerStatus,
  humanTaskMatchesOwner,
  STEERING_KINDS,
  STEERING_STATUSES,
  UNIT_STATES,
  CONSTRUCTION_AUTONOMY_MODES,
  QUORUM_EDIT_STATES,
  QUORUM_EDIT_TERMINAL_STATES,
  TRACKER_SYNC_STATES,
} from '../v2-process-keys.js';
import { createProcessStore } from '../v2-process-store.js';
import { NATIVE_ENGINE } from '../native-execution.js';
import {
  NATIVE_PROGRESS_STAGES,
  nativePlanView,
  nativeStageInstanceId,
  shownNativePlace,
  shownNativeProgress,
} from '../native-progress.js';
import {
  cleanup,
  client as localDynamoDb,
  createAuthTable,
  ddb as tableClient,
  requireDynamoDbLocal,
} from './helpers/auth-table.js';

describe('stage attempt ownership transactions', () => {
  const ownership = { orchestratorRunId: 'run1', stageCallbackId: 'cb1', stageInstanceId: 's1' };
  const setup = () => {
    const ddb = {
      send: vi.fn(async (command) =>
        command instanceof GetCommand ? { Item: { projectId: 'p1', startedAt: 'T' } } : {},
      ),
    };
    return { ddb, store: createProcessStore({ ddb, tableName: 't', clock: () => 'T' }) };
  };
  it.each(['FAILED', 'SUCCEEDED', 'WAITING_FOR_HUMAN'])(
    'fences %s by run AND callback in the write',
    async (state) => {
      const { ddb, store } = setup();
      await store.updateStageState({ executionId: 'e1', stageInstanceId: 's1', state, ownership });
      const { TransactItems: items } = ddb.send.mock.calls[0][0].input;
      expect(items[0].ConditionCheck).toMatchObject({
        Key: { sk: 'META' },
        ExpressionAttributeValues: { ':ownedRun': 'run1' },
      });
      expect(items[1].Update).toMatchObject({
        Key: { sk: 'STAGE#s1' },
        ConditionExpression: 'stageCallbackId = :ownedCallback',
        ExpressionAttributeValues: { ':ownedCallback': 'cb1' },
      });
    },
  );
  const usageWrite = (extra = {}) => ({
    executionId: 'e1',
    stageInstanceId: 's1',
    samples: [
      { metrics: { tokensInput: 5 }, resolvedModel: 'opus', measured: true },
      { metrics: { tokensInput: 2 }, resolvedModel: 'haiku', measured: true, incomplete: true },
    ],
    cliUsageTotals: { sessionId: 'sess-1', totals: { opus: { tokensInput: 9 } } },
    requestId: 'req-1',
    recordedAt: '2026-11-23T12:00:00.000Z',
    ...extra,
  });
  const usageStore = (clock = '2026-11-23T12:05:00.000Z') => {
    const ddb = { send: vi.fn(async () => ({})) };
    return { ddb, store: createProcessStore({ ddb, tableName: 't', clock: () => clock }) };
  };
  it('records stage usage samples and the session totals in one fenced transaction', async () => {
    const { ddb, store } = usageStore();
    const rows = await store.recordStageUsage(usageWrite({ ownership }));
    const transactions = ddb.send.mock.calls.filter(
      ([command]) => command instanceof TransactWriteCommand,
    );
    expect(transactions).toHaveLength(1);
    const { TransactItems: items } = transactions[0][0].input;
    expect(items[0].ConditionCheck).toMatchObject({
      Key: { sk: 'META' },
      ExpressionAttributeValues: { ':ownedRun': 'run1' },
    });
    expect(items.slice(1, 3).map((item) => item.Put.Item)).toMatchObject([
      { metricId: 'req-1-0', resolvedModel: 'opus', measured: true },
      { metricId: 'req-1-1', resolvedModel: 'haiku', measured: true, incomplete: true },
    ]);
    expect(items[1].Put.Item.sk).toBe('METRIC#2026-11-23T12:00:00.000Z#req-1-0');
    expect(items[1].Put.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(items[3].Update).toMatchObject({
      Key: { pk: 'EXEC#e1', sk: 'STAGE#s1' },
      UpdateExpression: 'SET cliUsageTotals = :t',
      ConditionExpression: 'attribute_exists(pk) AND stageCallbackId = :ownedCallback',
      ExpressionAttributeValues: {
        ':t': { sessionId: 'sess-1', totals: { opus: { tokensInput: 9 } } },
        ':ownedCallback': 'cb1',
      },
    });
    expect(rows.map((row) => row.metricId)).toEqual(['req-1-0', 'req-1-1']);
  });
  it('builds the same stage usage write when it is repeated, so a repeat is refused', async () => {
    const { ddb, store } = usageStore();
    await store.recordStageUsage(usageWrite({ ownership }));
    await store.recordStageUsage(usageWrite({ ownership }));
    const [first, second] = ddb.send.mock.calls
      .filter(([command]) => command instanceof TransactWriteCommand)
      .map(([command]) => command.input);
    expect(second).toEqual(first);
  });
  it('refuses a fence for another stage than the one written', async () => {
    const { ddb, store } = usageStore();
    await expect(
      store.recordStageUsage(usageWrite({ ownership: { ...ownership, stageInstanceId: 's2' } })),
    ).rejects.toThrow('recordStageUsage ownership names another stage');
    expect(ddb.send).not.toHaveBeenCalled();
  });
  it('records stage usage without totals, or without fencing for a legacy dispatch', async () => {
    const { ddb, store } = usageStore();
    await store.recordStageUsage(usageWrite({ cliUsageTotals: null }));
    const { TransactItems: items } = ddb.send.mock.calls[0][0].input;
    expect(items.map((item) => Object.keys(item)[0])).toEqual(['Put', 'Put']);
    ddb.send.mockClear();
    expect(await store.recordStageUsage(usageWrite({ samples: [], cliUsageTotals: null }))).toEqual(
      [],
    );
    expect(ddb.send).not.toHaveBeenCalled();
  });
  const cancelled = (...codes) =>
    Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: codes.map((Code) => ({ Code })),
    });
  // Items: run check, two samples, the totals update (with the stage check).
  it.each([
    ['run_fence', ['ConditionalCheckFailed', 'None', 'None', 'None']],
    ['stage_fence', ['None', 'None', 'None', 'ConditionalCheckFailed']],
  ])('says which fence refused stage usage (%s)', async (code, reasons) => {
    const { ddb, store } = usageStore();
    ddb.send.mockRejectedValueOnce(cancelled(...reasons));
    await expect(store.recordStageUsage(usageWrite({ ownership }))).rejects.toMatchObject({
      name: 'ConditionalCheckFailedException',
      code,
    });
  });
  it('returns the rows of a repeated write that already landed', async () => {
    const { ddb, store } = usageStore();
    ddb.send.mockRejectedValueOnce(
      cancelled('None', 'ConditionalCheckFailed', 'ConditionalCheckFailed', 'None'),
    );
    const rows = await store.recordStageUsage(usageWrite({ ownership }));
    expect(rows.map((row) => row.metricId)).toEqual(['req-1-0', 'req-1-1']);
  });
  it.each([
    // Run check, stage check, two samples.
    ['with ownership and no totals', { cliUsageTotals: null, ownership }, [2, 3], 'stage_fence', 1],
    // Two samples, the totals update.
    ['without ownership', {}, [0, 1], undefined, 2],
  ])('maps refusals %s', async (_label, extra, puts, stageCode, stageIndex) => {
    const { ddb, store } = usageStore();
    const size = puts.length + 2;
    const codes = (...failedAt) =>
      Array.from({ length: size }, (_, i) =>
        failedAt.includes(i) ? 'ConditionalCheckFailed' : 'None',
      );
    ddb.send.mockRejectedValueOnce(cancelled(...codes(...puts)));
    const rows = await store.recordStageUsage(usageWrite(extra));
    expect(rows.map((row) => row.metricId)).toEqual(['req-1-0', 'req-1-1']);
    ddb.send.mockRejectedValueOnce(cancelled(...codes(stageIndex)));
    const refused = await store.recordStageUsage(usageWrite(extra)).catch((error) => error);
    expect(refused).toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(refused.code).toBe(stageCode);
  });
  it('returns the rows of a write that landed even when the fence now refuses', async () => {
    const { ddb, store } = usageStore();
    ddb.send.mockRejectedValueOnce(
      cancelled(
        'ConditionalCheckFailed',
        'ConditionalCheckFailed',
        'ConditionalCheckFailed',
        'None',
      ),
    );
    const rows = await store.recordStageUsage(usageWrite({ ownership }));
    expect(rows).toHaveLength(2);
  });
  it('rethrows a failure that is not a refused condition', async () => {
    const { ddb, store } = usageStore();
    ddb.send.mockRejectedValueOnce(
      Object.assign(new Error('slow'), { name: 'ThrottlingException' }),
    );
    await expect(store.recordStageUsage(usageWrite({ ownership }))).rejects.toMatchObject({
      name: 'ThrottlingException',
    });
  });
  it('fences gate answers with the same ownership checks as worker writes', async () => {
    const { ddb, store } = setup();
    await store.supersedeHumanTask({ executionId: 'e1', humanTaskId: 'h1', ownership });
    const worker = ddb.send.mock.calls[0][0].input.TransactItems;
    ddb.send.mockClear();
    await store.answerHumanTask({
      executionId: 'e1',
      humanTaskId: 'h1',
      status: 'answered',
      ifOrchestratorRunId: 'run1',
      ifStageCallbackId: 'cb1',
      stageInstanceId: 's1',
    });
    const answer = ddb.send.mock.calls[0][0].input.TransactItems;
    expect(answer.slice(0, 2)).toEqual(worker.slice(0, 2));
  });
  it('retires only a gate belonging to this stage callback', async () => {
    const { ddb, store } = setup();
    await store.supersedeHumanTask({ executionId: 'e1', humanTaskId: 'h1', ownership });
    const { TransactItems: items } = ddb.send.mock.calls[0][0].input;
    expect(items.map((item) => (item.ConditionCheck ?? item.Update).Key.sk)).toEqual([
      'META',
      'STAGE#s1',
      'HUMAN#h1',
    ]);
    expect(items[2].Update.ConditionExpression).toContain('stageInstanceId = :ownedStage');
    expect(items[2].Update.ConditionExpression).toContain('stageCallbackId = :ownedCallback');
  });
  it('fences the commit description by run AND callback, so a retired attempt cannot write it', async () => {
    const { ddb, store } = setup();
    const description = { type: 'fix', summary: 'x', descriptionId: 'd1' };
    await store.setCommitDescription({
      executionId: 'e1',
      stageInstanceId: 's1',
      description,
      ownership,
    });
    const { TransactItems: items } = ddb.send.mock.calls[0][0].input;
    expect(items[0].ConditionCheck).toMatchObject({
      Key: { sk: 'META' },
      ExpressionAttributeValues: { ':ownedRun': 'run1' },
    });
    expect(items[1].Update).toMatchObject({
      Key: { sk: 'STAGE#s1' },
      UpdateExpression: 'SET commitDescription = :description',
      ConditionExpression: 'attribute_exists(pk) AND stageCallbackId = :ownedCallback',
      ExpressionAttributeValues: { ':description': description, ':ownedCallback': 'cb1' },
    });
  });
  it('opens the question and parks its stage and execution atomically', async () => {
    const { ddb, store } = setup();
    await store.createHumanTask({
      executionId: 'e1',
      stageInstanceId: 's1',
      humanTaskId: 'h1',
      ownership,
    });
    const writes = ddb.send.mock.calls
      .map(([cmd]) => cmd)
      .filter((cmd) => cmd instanceof TransactWriteCommand);
    expect(writes).toHaveLength(1);
    const items = writes[0].input.TransactItems;
    expect(items).toHaveLength(3);
    expect(items[0].Put.Item).toMatchObject({ stageCallbackId: 'cb1', orchestratorRunId: 'run1' });
    expect(items[1].Update.ConditionExpression).toContain('stageCallbackId = :ownedCallback');
    expect(items[2].Update.ConditionExpression).toContain('orchestratorRunId = :ownedRun');
    expect(items[2].Update.UpdateExpression).toContain('GSI1SK');
  });
  it.each([true, false])(
    'keeps credential inventory in the same META transaction (owned: %s)',
    async (owned) => {
      const { ddb, store } = setup();
      await store.updateExecution({
        executionId: 'e1',
        projectId: 'p1',
        status: 'RUNNING',
        credentialBinding: { provider: 'bedrock', source: 'user', userId: 'u1' },
        ...(owned
          ? { ownership }
          : {
              additionalWrites: [{ Put: { TableName: 't', Item: { pk: 'EXEC#e1', sk: 'OTHER' } } }],
            }),
      });
      const transactions = ddb.send.mock.calls.filter(
        ([cmd]) => cmd instanceof TransactWriteCommand,
      );
      expect(transactions).toHaveLength(1);
      const items = transactions[0][0].input.TransactItems;
      expect(
        items
          .filter(({ Put }) => Put?.Item.type === 'AgentAuthInventoryReference')
          .map(({ Put }) => Put.Item.pk)
          .toSorted(),
      ).toEqual(['AGENTAUTH#SCOPE#space#p1', 'AGENTAUTH#SCOPE#user#u1']);
      const meta = items.find(({ Update }) => Update?.Key.pk === 'EXEC#e1');
      expect(meta.Update.ExpressionAttributeValues[':status']).toBe('RUNNING');
      for (const item of items.filter(({ Update }) => Update?.Key.pk.startsWith('AGENTAUTH#'))) {
        expect(item.Update.ConditionExpression).toBeUndefined();
      }
      if (owned) {
        expect(meta.Update.ConditionExpression).toContain('orchestratorRunId = :ownedRun');
        expect(
          items.find(({ ConditionCheck }) => ConditionCheck?.Key.sk === 'STAGE#s1').ConditionCheck
            .ExpressionAttributeValues[':ownedCallback'],
        ).toBe('cb1');
      }
    },
  );
  it.each([
    ['resumeStageRow', { stageInstanceId: 's1', cli: 'claude', cliSessionId: 'sess-2' }],
    ['updateStageState', { stageInstanceId: 's1', state: 'SUCCEEDED' }],
    ['updateExecution', { status: 'RUNNING' }],
    ['supersedeHumanTask', { humanTaskId: 'h1' }],
  ])('returns the committed row from an owned %s', async (method, input) => {
    const committed = { sk: 'committed', waitMs: 42, updatedAt: 'T' };
    const sent = [];
    const ddb = {
      send: vi.fn(async (command) => {
        sent.push(command);
        return command instanceof GetCommand ? { Item: committed } : {};
      }),
    };
    const store = createProcessStore({ ddb, tableName: 't', clock: () => 'T' });
    expect(await store[method]({ executionId: 'e1', ownership, ...input })).toBe(committed);
    const write = sent.findIndex((command) => command instanceof TransactWriteCommand);
    const read = sent.at(-1);
    expect(write).toBeGreaterThanOrEqual(0);
    expect(read).toBeInstanceOf(GetCommand);
    expect(read.input.ConsistentRead).toBe(true);
  });
  it('retries writes that collide with a concurrent lane transaction on META', async () => {
    // DynamoDB rejects (never applies) a write to an item held by an in-flight
    // transaction: TransactionConflictException for a single-item write, a
    // TransactionConflict cancellation reason for a transaction.
    const locked = new Set();
    const keysOf = (command) =>
      command instanceof TransactWriteCommand
        ? command.input.TransactItems.map((item) => {
            const op = item.ConditionCheck ?? item.Update ?? item.Put;
            return op.Key ?? op.Item;
          })
        : [command.input.Key ?? command.input.Item];
    const id = (key) => `${key.pk}|${key.sk}`;
    let outputSeq = 0;
    let rejected = 0;
    const ddb = {
      send: vi.fn(async (command) => {
        if (command instanceof GetCommand) return { Item: { projectId: 'p1', startedAt: 'T' } };
        const keys = keysOf(command).map(id);
        if (keys.some((key) => locked.has(key))) {
          rejected++;
          throw command instanceof TransactWriteCommand
            ? Object.assign(new Error('conflict'), {
                name: 'TransactionCanceledException',
                CancellationReasons: keys.map((key) => ({
                  Code: locked.has(key) ? 'TransactionConflict' : 'None',
                })),
              })
            : Object.assign(new Error('conflict'), { name: 'TransactionConflictException' });
        }
        if (!(command instanceof TransactWriteCommand)) {
          await new Promise((resolve) => setImmediate(resolve));
          return command.input.UpdateExpression === 'ADD outputSeq :one'
            ? { Attributes: { outputSeq: ++outputSeq } }
            : {};
        }
        keys.forEach((key) => locked.add(key));
        await new Promise((resolve) => setTimeout(resolve, 5));
        keys.forEach((key) => locked.delete(key));
        return {};
      }),
    };
    const store = createProcessStore({ ddb, tableName: 't', clock: () => 'T' });
    const lane = (slug) => ({
      orchestratorRunId: 'run1',
      stageCallbackId: `cb-${slug}`,
      stageInstanceId: `s-${slug}`,
    });
    const results = await Promise.all([
      store.updateStageState({
        executionId: 'e1',
        stageInstanceId: 's-auth',
        state: 'SUCCEEDED',
        ownership: lane('auth'),
      }),
      store.updateStageState({
        executionId: 'e1',
        stageInstanceId: 's-billing',
        state: 'SUCCEEDED',
        ownership: lane('billing'),
      }),
      ...['auth', 'billing', 'auth'].map((slug) =>
        store.appendOutput({ executionId: 'e1', stageInstanceId: `s-${slug}`, content: 'x' }),
      ),
    ]);
    expect(rejected).toBeGreaterThan(0);
    expect(results.slice(2).map((row) => row.seq)).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(locked.size).toBe(0);
  });
  it('stops retrying a persistent conflict and surfaces it', async () => {
    const conflict = Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'None' }],
    });
    const ddb = { send: vi.fn().mockRejectedValue(conflict) };
    const store = createProcessStore({ ddb, tableName: 't', clock: () => 'T' });
    await expect(
      store.updateStageState({
        executionId: 'e1',
        stageInstanceId: 's1',
        state: 'FAILED',
        ownership,
      }),
    ).rejects.toBe(conflict);
    expect(ddb.send).toHaveBeenCalledTimes(5);
  });
  it('distinguishes lost ownership from transaction storage failures', async () => {
    const { ddb, store } = setup();
    const write = () =>
      store.updateStageState({
        executionId: 'e1',
        stageInstanceId: 's1',
        state: 'FAILED',
        ownership,
      });
    ddb.send.mockRejectedValue(
      Object.assign(new Error('replaced'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      }),
    );
    await expect(write()).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    ddb.send.mockRejectedValue(
      Object.assign(new Error('capacity'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ProvisionedThroughputExceeded' }],
      }),
    );
    await expect(write()).rejects.toMatchObject({ name: 'TransactionCanceledException' });
  });
  it('creates an engine gate and its owned META wait in one transaction', async () => {
    const { ddb, store } = setup();
    await store.createHumanTask({
      executionId: 'e1',
      humanTaskId: 'eg-1',
      orchestratorRunId: 'run1',
    });
    const tx = ddb.send.mock.calls.find(([cmd]) => cmd instanceof TransactWriteCommand)[0].input;
    expect(tx.TransactItems).toHaveLength(2);
    expect(tx.TransactItems[0].Put.Item).toMatchObject({
      humanTaskId: 'eg-1',
      orchestratorRunId: 'run1',
    });
    expect(tx.TransactItems[1].Update).toMatchObject({
      ConditionExpression:
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow) AND (attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow) AND orchestratorRunId = :ifOrid',
      ExpressionAttributeValues: { ':ifOrid': 'run1', ':ph': 'eg-1', ':status': 'WAITING' },
    });
    expect(
      ddb.send.mock.calls.some(
        ([cmd]) => cmd instanceof PutCommand || cmd instanceof UpdateCommand,
      ),
    ).toBe(false);
  });
  it('keeps what the agent said beside the questions of a gate, and writes nothing of it for any other gate', async () => {
    const { ddb, store } = setup();
    const gateOf = (humanTaskId) =>
      ddb.send.mock.calls
        .map(([cmd]) => cmd.input?.TransactItems?.[0]?.Put?.Item)
        .find((item) => item?.humanTaskId === humanTaskId);
    const questions = JSON.stringify([{ text: 'Which plan?', type: 'single', options: [] }]);

    const created = await store.createHumanTask({
      executionId: 'e1',
      humanTaskId: 'eg-with',
      orchestratorRunId: 'run1',
      kind: 'question',
      questions,
      message: '# Requirements are captured\n\nThree points decide the design.',
    });
    expect(created.message).toBe('# Requirements are captured\n\nThree points decide the design.');
    expect(gateOf('eg-with')).toMatchObject({
      kind: 'question',
      questions,
      message: '# Requirements are captured\n\nThree points decide the design.',
    });

    await store.createHumanTask({
      executionId: 'e1',
      humanTaskId: 'eg-without',
      orchestratorRunId: 'run1',
      kind: 'question',
      questions,
    });
    expect(gateOf('eg-without')).toMatchObject({ kind: 'question', questions });
    expect(gateOf('eg-without')).not.toHaveProperty('message');
  });
  it('creates a lane gate under the run check without parking META', async () => {
    const { ddb, store } = setup();
    await store.createHumanTask({
      executionId: 'e1',
      humanTaskId: 'eg-lane-1',
      unitSlug: 'billing',
      orchestratorRunId: 'run1',
      laneGate: true,
    });
    const tx = ddb.send.mock.calls.find(([cmd]) => cmd instanceof TransactWriteCommand)[0].input;
    expect(tx.TransactItems).toHaveLength(2);
    expect(tx.TransactItems[0].Put.Item).toMatchObject({
      humanTaskId: 'eg-lane-1',
      unitSlug: 'billing',
      orchestratorRunId: 'run1',
      laneGate: true,
    });
    const meta = tx.TransactItems[1].Update;
    expect(meta.ConditionExpression).toContain('orchestratorRunId = :ifOrid');
    expect(meta.ExpressionAttributeValues).toMatchObject({ ':ifOrid': 'run1' });
    expect(meta.UpdateExpression).not.toContain('#status');
    expect(meta.UpdateExpression).not.toContain('pendingHumanTaskId');
  });
  it.each([false, true])(
    'conditions answers on the gate run and stage callback, and returns the committed row (steering: %s)',
    async (withSteering) => {
      const { ddb, store } = setup();
      const answered = { status: 'answered', callbackId: 'cb-bound-during-answer' };
      ddb.send.mockImplementation(async (cmd) =>
        cmd instanceof GetCommand ? { Item: answered } : {},
      );
      const input = {
        executionId: 'e1',
        humanTaskId: 'h1',
        status: 'answered',
        answer: 'yes',
        ifOrchestratorRunId: 'run1',
        ifStageCallbackId: 'cb1',
        stageInstanceId: 's1',
      };
      const result = withSteering
        ? await store.answerHumanTaskWithSteering({
            ...input,
            steering: { kind: 'gate-steer', message: 'Use the event bus.', targetGateId: 'h1' },
          })
        : await store.answerHumanTask(input);
      expect(withSteering ? result.answered : result).toEqual(answered);
      const tx = ddb.send.mock.calls[0][0].input.TransactItems;
      expect(tx).toHaveLength(withSteering ? 4 : 3);
      expect(tx[0].ConditionCheck.ExpressionAttributeValues[':ownedRun']).toBe('run1');
      expect(tx[1].ConditionCheck.ExpressionAttributeValues[':ownedCallback']).toBe('cb1');
      expect(tx[2].Update.ConditionExpression).toBe('#status = :pending');
      if (withSteering) expect(tx[3].Put.Item.message).toBe('Use the event bus.');
      expect(ddb.send.mock.calls[1][0].input.ConsistentRead).toBe(true);
    },
  );
});

describe('v2-process-keys', () => {
  it('namespaces every record under EXEC#<id>', () => {
    expect(executionMetaKey('e1')).toEqual({ pk: 'EXEC#e1', sk: 'META' });
    expect(workflowCheckpointKey('e1')).toEqual({ pk: 'EXEC#e1', sk: 'CHECKPOINT' });
    expect(stageKey('e1', 'si-1')).toEqual({ pk: 'EXEC#e1', sk: 'STAGE#si-1' });
    expect(humanTaskKey('e1', 'h1')).toEqual({ pk: 'EXEC#e1', sk: 'HUMAN#h1' });
    expect(trackerSyncKey('e1')).toEqual({ pk: 'EXEC#e1', sk: 'TRACKERSYNC' });
  });

  it('projects GSI1 for project-status browse and GSI2 for type/state', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      status: 'RUNNING',
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(meta.GSI1PK).toBe('PROJECT#p1');
    expect(meta.GSI1SK).toBe('STATUS#RUNNING#STARTED#2026-01-01T00:00:00.000Z#EXEC#e1');
    expect(meta.GSI2SK).toBe('TYPE#EXECUTION#STATE#RUNNING#META');
    expect(meta).toMatchObject({ GSI3PK: 'ACTIVE_EXECUTIONS', GSI3SK: 'EXEC#e1' });
  });

  it('stamps a stage row with startedAt only when RUNNING', () => {
    const running = buildStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      stageId: 'req',
      state: 'RUNNING',
      now: 'T',
    });
    expect(running.startedAt).toBe('T');
    const pending = buildStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      stageId: 'req',
      now: 'T',
    });
    expect(pending.startedAt).toBeNull();
  });

  it('carries the CLI session linkage (null by default) for park/resume', () => {
    const fresh = buildStageRow({ executionId: 'e1', stageInstanceId: 'si-1', now: 'T' });
    expect(fresh).toMatchObject({
      cli: null,
      cliSessionId: null,
      pendingCodeCommitRefs: null,
    });
    const linked = buildStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      cli: 'claude',
      cliSessionId: 'sess-7',
      pendingCodeCommitRefs: [{ repo: 'owner/repo', sha: 'a'.repeat(40) }],
      now: 'T',
    });
    expect(linked).toMatchObject({
      cli: 'claude',
      cliSessionId: 'sess-7',
      pendingCodeCommitRefs: [{ repo: 'owner/repo', sha: 'a'.repeat(40) }],
    });
  });

  it('defines one answer-status and legacy-compatible ownership contract for human gates', () => {
    expect(HUMAN_TASK_ANSWER_STATUSES).toEqual(['answered', 'approved', 'rejected']);
    expect(HUMAN_TASK_ANSWER_STATUSES.every(isHumanTaskAnswerStatus)).toBe(true);
    expect(isHumanTaskAnswerStatus('pending')).toBe(false);
    expect(isHumanTaskAnswerStatus('superseded')).toBe(false);

    const owner = {
      stageInstanceId: 'si-a',
      unitSlug: 'auth',
      sectionIndex: 2,
    };
    expect(humanTaskMatchesOwner({ task: owner, ...owner })).toBe(true);
    expect(humanTaskMatchesOwner({ task: { ...owner, sectionIndex: null }, ...owner })).toBe(true);
    expect(humanTaskMatchesOwner({ task: owner, ...owner, sectionIndex: null })).toBe(true);
    expect(
      humanTaskMatchesOwner({
        task: owner,
        ...owner,
        sectionIndex: 3,
      }),
    ).toBe(false);
    expect(
      humanTaskMatchesOwner({
        task: owner,
        ...owner,
        unitSlug: 'catalog',
      }),
    ).toBe(false);
    expect(humanTaskMatchesOwner({ task: { ...owner, unitSlug: null }, ...owner })).toBe(true);
    expect(humanTaskMatchesOwner({ task: { ...owner, sectionIndex: '2' }, ...owner })).toBe(true);
    const batchGate = { stageInstanceId: null, unitSlug: null, sectionIndex: 2 };
    expect(humanTaskMatchesOwner({ task: batchGate, ...owner })).toBe(false);
    expect(humanTaskMatchesOwner({ task: batchGate, ...owner, engineGates: true })).toBe(true);
    expect(
      humanTaskMatchesOwner({ task: batchGate, ...owner, sectionIndex: 3, engineGates: true }),
    ).toBe(false);
    expect(
      humanTaskMatchesOwner({
        task: { ...batchGate, unitSlug: 'catalog' },
        ...owner,
        engineGates: true,
      }),
    ).toBe(false);
  });

  it('builds a question human-task carrying the structured payload', () => {
    const row = buildHumanTaskRow({
      executionId: 'e1',
      humanTaskId: 'h1',
      kind: 'question',
      questions: '[{"text":"?"}]',
      now: 'T',
    });
    expect(row).toMatchObject({
      type: 'HumanTask',
      kind: 'question',
      status: 'pending',
      questions: '[{"text":"?"}]',
    });
    expect(row.GSI2SK).toBe('TYPE#HUMAN#STATE#pending#h1');
  });

  it('builds a pending tracker sync projected into maintenance', () => {
    const row = buildTrackerSyncRow({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      source: { bindingId: 'tb1', resourceId: '42' },
      pullRequests: [{ provider: 'github', repoId: 'o/r', prNumber: 7 }],
      now: 'T',
    });
    expect(row).toMatchObject({
      sk: 'TRACKERSYNC',
      state: 'PR_CREATED',
      attempts: 0,
      GSI3PK: 'TRACKER_SYNCS',
      GSI3SK: 'CHECK#T#EXEC#e1',
    });
    expect(TRACKER_SYNC_STATES).toContain('COMPLETED');
  });
});

describe('createProcessStore', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    let n = 0;
    store = createProcessStore({
      ddb,
      tableName: 'v2-proc',
      clock: () => 'T',
      ids: () => `id-${++n}`,
    });
  });

  it('strongly reads recovery state and scheduling truth', async () => {
    ddb.on(GetCommand).resolves({ Item: {} });
    await store.getStage('e1', 's1', { consistentRead: true });
    await store.getHumanTask('e1', 'h1', { consistentRead: true });
    await store.getUnitPlan('e1', { consistentRead: true });
    await store.getUnitPlan('e1');
    const inputs = ddb.commandCalls(GetCommand).map((call) => call.args[0].input);
    expect(inputs).toEqual([
      { TableName: 'v2-proc', Key: stageKey('e1', 's1'), ConsistentRead: true },
      { TableName: 'v2-proc', Key: humanTaskKey('e1', 'h1'), ConsistentRead: true },
      { TableName: 'v2-proc', Key: unitPlanKey('e1'), ConsistentRead: true },
      { TableName: 'v2-proc', Key: unitPlanKey('e1') },
    ]);
  });

  it('createExecution writes META guarded against overwrite', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await store.createExecution({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      status: 'CREATED',
      workflowId: 'w',
      workflowVersion: 1,
    });
    const call = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems[0].Put;
    expect(call.Item.sk).toBe('META');
    expect(call.ConditionExpression).toContain('attribute_not_exists(pk)');
  });

  it('createExecution reports an existing META row as ConditionalCheckFailedException', async () => {
    ddb.on(TransactWriteCommand).rejects(
      Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [
          { Code: 'ConditionalCheckFailed' },
          { Code: 'None' },
          { Code: 'None' },
        ],
      }),
    );
    const input = {
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      status: 'CREATED',
      workflowId: 'w',
      workflowVersion: 1,
    };
    await expect(store.createExecution(input)).rejects.toMatchObject({
      name: 'ConditionalCheckFailedException',
    });

    ddb.reset();
    ddb.on(TransactWriteCommand).rejects(
      Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }),
    );
    await expect(store.createExecution(input)).rejects.toMatchObject({
      name: 'TransactionCanceledException',
    });
  });

  it('opts into strongly consistent META reads only when requested', async () => {
    ddb.on(GetCommand).resolves({ Item: { executionId: 'e1' } });

    await expect(store.getExecution('e1')).resolves.toEqual({ executionId: 'e1' });
    await expect(store.getExecution('e1', { consistentRead: true })).resolves.toEqual({
      executionId: 'e1',
    });

    const [eventual, consistent] = ddb.commandCalls(GetCommand).map((call) => call.args[0].input);
    expect(eventual).not.toHaveProperty('ConsistentRead');
    expect(consistent).toMatchObject({
      Key: executionMetaKey('e1'),
      ConsistentRead: true,
    });
  });

  it('opts into strongly consistent stage and human-gate reads only when requested', async () => {
    ddb.on(GetCommand).resolves({ Item: { executionId: 'e1' } });

    await store.getStage('e1', 'si-1');
    await store.getStage('e1', 'si-1', { consistentRead: true });
    await store.getHumanTask('e1', 'h1');
    await store.getHumanTask('e1', 'h1', { consistentRead: true });

    const [eventualStage, consistentStage, eventualGate, consistentGate] = ddb
      .commandCalls(GetCommand)
      .map((call) => call.args[0].input);
    expect(eventualStage).not.toHaveProperty('ConsistentRead');
    expect(consistentStage).toMatchObject({
      Key: stageKey('e1', 'si-1'),
      ConsistentRead: true,
    });
    expect(eventualGate).not.toHaveProperty('ConsistentRead');
    expect(consistentGate).toMatchObject({
      Key: humanTaskKey('e1', 'h1'),
      ConsistentRead: true,
    });
  });

  it('stores and retrieves the latest workflow checkpoint', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(GetCommand).resolves({
      Item: { pk: 'EXEC#e1', sk: 'CHECKPOINT', executionId: 'e1', checkpointId: 'cp1' },
    });
    await store.putWorkflowCheckpoint({
      executionId: 'e1',
      checkpointId: 'cp1',
      orchestratorRunId: 'run-1',
    });
    const transaction = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems;
    expect(transaction[0].ConditionCheck).toMatchObject({
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ConditionExpression: 'orchestratorRunId = :orchestratorRunId',
      ExpressionAttributeValues: { ':orchestratorRunId': 'run-1' },
    });
    expect(transaction[1].Put.Item).toMatchObject({
      pk: 'EXEC#e1',
      sk: 'CHECKPOINT',
      checkpointId: 'cp1',
      orchestratorRunId: 'run-1',
      updatedAt: 'T',
    });
    await expect(store.getWorkflowCheckpoint('e1')).resolves.toMatchObject({
      checkpointId: 'cp1',
    });
  });

  it('deletes the latest workflow checkpoint', async () => {
    ddb.on(DeleteCommand).resolves({ Attributes: { checkpointId: 'cp1' } });
    await expect(store.deleteWorkflowCheckpoint('e1')).resolves.toEqual({ checkpointId: 'cp1' });
    expect(ddb.commandCalls(DeleteCommand)[0].args[0].input).toMatchObject({
      Key: { pk: 'EXEC#e1', sk: 'CHECKPOINT' },
      ReturnValues: 'ALL_OLD',
    });
  });

  it('updateExecution sets status + re-stamps both indexes', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'RUNNING' } });
    await store.updateExecution({
      executionId: 'e1',
      projectId: 'p1',
      status: 'RUNNING',
      startedAt: 'T',
      currentStage: 'req',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':status']).toBe('RUNNING');
    expect(input.ExpressionAttributeValues[':g1pk']).toBe('PROJECT#p1');
    expect(input.ExpressionAttributeValues[':cs']).toBe('req');
    expect(input.ExpressionAttributeValues[':g3pk']).toBe('ACTIVE_EXECUTIONS');
  });

  it('updateExecution persists a validated structured failure', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.updateExecution({
      executionId: 'e1',
      failure: {
        code: 'credential_unavailable',
        message: 'Rotate the Space credential.',
      },
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeNames['#failure']).toBe('failure');
    expect(input.ExpressionAttributeValues[':failure']).toEqual({
      code: 'credential_unavailable',
      message: 'Rotate the Space credential.',
    });

    await expect(
      store.updateExecution({
        executionId: 'e1',
        failure: { code: '', message: 'Missing code.' },
      }),
    ).rejects.toThrow('failure must be {code, message} or null');
  });

  it('replaces MCP settings with the launch CAS and removes the legacy fallback', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.updateExecution({
      executionId: 'e1',
      projectId: 'p1',
      startedAt: 'T',
      status: 'CREATED',
      fromStatus: 'FAILED',
      mcpServersByTier: { global: {}, project: {} },
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toContain('#status = :fromStatus');
    expect(input.ExpressionAttributeValues[':mcp']).toEqual({ global: {}, project: {} });
    expect(input.UpdateExpression).toContain('REMOVE customMcpServers');
  });

  it('refuses to replace MCP settings outside a conditional launch', async () => {
    await expect(
      store.updateExecution({
        executionId: 'e1',
        mcpServersByTier: { global: {}, project: {} },
      }),
    ).rejects.toThrow('MCP settings can only be replaced during a conditional launch');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('persists a validated workspace classification', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { projectType: 'greenfield' } });
    await store.updateExecution({ executionId: 'e1', projectType: 'greenfield' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':pt']).toBe('greenfield');
    expect(input.UpdateExpression).toContain('projectType = :pt');
  });

  it('persists the per-CLI models of a draft and stores an empty map as null', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.updateExecution({ executionId: 'e1', cliModels: { claude: 'model-a' } });
    await store.updateExecution({ executionId: 'e1', cliModels: {} });
    await store.updateExecution({ executionId: 'e1', cliModels: null });
    const inputs = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
    expect(inputs.map((input) => input.ExpressionAttributeValues[':clm'])).toEqual([
      { claude: 'model-a' },
      null,
      null,
    ]);
    for (const input of inputs) {
      expect(input.UpdateExpression).toContain('cliModels = :clm');
      // A change of the models is a draft edit: it moves the revision a
      // browser's save is checked against, with or without a precondition.
      expect(input.UpdateExpression).toContain(
        'draftRevision = if_not_exists(draftRevision, :draftZero) + :draftOne',
      );
    }
    await store.updateExecution({ executionId: 'e1', cliModels: null, ifDraftRevision: 4 });
    const guarded = ddb.commandCalls(UpdateCommand).at(-1).args[0].input;
    expect(guarded.UpdateExpression).toContain('draftRevision = :nextDraftRevision');
    expect(guarded.ExpressionAttributeValues[':nextDraftRevision']).toBe(5);
    await expect(
      store.updateExecution({ executionId: 'e1', cliModels: ['model-a'] }),
    ).rejects.toThrow('cliModels must be a {cli: model} object or null');
  });

  it('removes the sparse active projection on a terminal execution state', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'FAILED' } });
    await store.updateExecution({
      executionId: 'e1',
      projectId: 'p1',
      status: 'FAILED',
      startedAt: 'T',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('REMOVE GSI3PK, GSI3SK');
  });

  it('updateExecution back-fills GSI1 from META when a runtime caller omits projectId/startedAt', async () => {
    // process-bridge (park→WAITING) and run-stage only have executionId in scope.
    // The GSI1 re-stamp must still resolve projectId/startedAt (both immutable) from
    // the existing META row — otherwise the row lands at PROJECT#undefined /
    // STARTED#undefined and vanishes from listProjectExecutions.
    ddb
      .on(GetCommand)
      .resolves({ Item: { projectId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } });
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'WAITING' } });
    await store.updateExecution({ executionId: 'e1', status: 'WAITING' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':g1pk']).toBe('PROJECT#p1');
    expect(input.ExpressionAttributeValues[':g1sk']).toBe(
      'STATUS#WAITING#STARTED#2026-01-01T00:00:00.000Z#EXEC#e1',
    );
  });

  it('updateStageState patches state + GSI2 + terminal completedAt', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.updateStageState({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      state: 'SUCCEEDED',
      completedAt: true,
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':state']).toBe('SUCCEEDED');
    expect(input.ExpressionAttributeValues[':g2sk']).toBe(
      executionTypeStateIndex({ executionId: 'e1', type: 'STAGE', state: 'SUCCEEDED', id: 'si-1' })
        .GSI2SK,
    );
    expect(input.ExpressionAttributeValues[':ca']).toBe('T');
  });

  it('updateStageState stamps parkedAt on a park (human-wait accounting)', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    const pendingCodeCommitRefs = [{ repo: 'owner/repo', sha: 'a'.repeat(40) }];
    await store.updateStageState({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      state: 'WAITING_FOR_HUMAN',
      parkedAt: true,
      pendingCodeCommitRefs,
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('parkedAt = :pa');
    expect(input.ExpressionAttributeValues[':pa']).toBe('T');
    expect(input.UpdateExpression).toContain('pendingCodeCommitRefs = :pccr');
    expect(input.ExpressionAttributeValues[':pccr']).toEqual(pendingCodeCommitRefs);
  });

  it('updateStageState leaves parkedAt untouched when not supplied', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.updateStageState({ executionId: 'e1', stageInstanceId: 'si-1', state: 'RUNNING' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).not.toContain('parkedAt');
  });

  it('failRunningStageAttempt conditionally fails only its callback-owned RUNNING row', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'FAILED' } });
    const result = await store.failRunningStageAttempt({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      stageCallbackId: 'cb-1',
      runtimeError: 'stage_callback_failed',
    });
    expect(result).toEqual({ state: 'FAILED' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe(
      'attribute_exists(pk) AND #state = :running AND stageCallbackId = :callbackId',
    );
    expect(input.ExpressionAttributeValues).toMatchObject({
      ':running': 'RUNNING',
      ':failed': 'FAILED',
      ':callbackId': 'cb-1',
      ':ts': 'T',
      ':err': 'stage_callback_failed',
    });
    expect(input.ExpressionAttributeValues[':g2sk']).toBe(
      executionTypeStateIndex({ executionId: 'e1', type: 'STAGE', state: 'FAILED', id: 'si-1' })
        .GSI2SK,
    );
  });

  it('failRunningStageAttempt returns null when a retry or terminal state wins the race', async () => {
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    await expect(
      store.failRunningStageAttempt({
        executionId: 'e1',
        stageInstanceId: 'si-1',
        stageCallbackId: 'stale-callback',
      }),
    ).resolves.toBeNull();
  });

  it('failStageAttemptForGrantRetirement overrides the worker’s own verdict, fenced by attempt and run', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'FAILED' } });
    await expect(
      store.failStageAttemptForGrantRetirement({
        executionId: 'e1',
        stageInstanceId: 'si-1',
        stageCallbackId: 'cb-1',
        orchestratorRunId: 'run-1',
      }),
    ).resolves.toEqual({ state: 'FAILED' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe(
      'attribute_exists(pk) AND #state IN (:running, :succeeded, :waiting) AND ' +
        'stageCallbackId = :callbackId AND ' +
        '(attribute_not_exists(orchestratorRunId) OR orchestratorRunId = :runId)',
    );
    expect(input.ExpressionAttributeValues).toMatchObject({
      ':running': 'RUNNING',
      ':succeeded': 'SUCCEEDED',
      ':waiting': 'WAITING_FOR_HUMAN',
      ':failed': 'FAILED',
      ':callbackId': 'cb-1',
      ':runId': 'run-1',
      ':err': 'gateway_grant_retirement_failed',
    });
    expect(input.ExpressionAttributeValues[':g2sk']).toBe(
      executionTypeStateIndex({ executionId: 'e1', type: 'STAGE', state: 'FAILED', id: 'si-1' })
        .GSI2SK,
    );
  });

  it('failStageAttemptForGrantRetirement leaves another attempt’s row alone', async () => {
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    await expect(
      store.failStageAttemptForGrantRetirement({
        executionId: 'e1',
        stageInstanceId: 'si-1',
        stageCallbackId: 'stale-callback',
      }),
    ).resolves.toBeNull();
    expect(ddb.commandCalls(UpdateCommand)[0].args[0].input.ConditionExpression).not.toContain(
      ':runId',
    );
  });

  it('adds and clears unretired grant jtis on META as a string set', async () => {
    ddb.on(UpdateCommand).resolves({});
    await store.addPendingGrantRetirements({ executionId: 'e1', grantIds: ['j1', 'j1', 'j2'] });
    await store.clearPendingGrantRetirements({ executionId: 'e1', grantIds: ['j1'] });
    expect(await store.addPendingGrantRetirements({ executionId: 'e1', grantIds: [] })).toBeNull();
    const [add, clear] = ddb.commandCalls(UpdateCommand).map((c) => c.args[0].input);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(2);
    expect(add).toMatchObject({
      Key: { pk: 'EXEC#e1', sk: 'META' },
      UpdateExpression: 'ADD pendingGrantRetirements :ids SET updatedAt = :ts',
      ConditionExpression: 'attribute_exists(pk)',
    });
    expect(add.ExpressionAttributeValues[':ids']).toEqual(new Set(['j1', 'j2']));
    expect(clear.UpdateExpression).toBe('DELETE pendingGrantRetirements :ids SET updatedAt = :ts');
    expect(clear.ExpressionAttributeValues[':ids']).toEqual(new Set(['j1']));
  });

  it('resumeStageRow folds the open park window into waitMs, clears parkedAt, preserves startedAt/attempt', async () => {
    // A resume PATCHES the parked row — rebuilding it (putStage) was the
    // "stage duration resets when a question is answered" bug.
    const isoStore = createProcessStore({
      ddb,
      tableName: 'v2-proc',
      clock: () => '2026-01-01T00:10:00.000Z',
    });
    ddb.on(GetCommand).resolves({
      Item: {
        startedAt: '2026-01-01T00:00:00.000Z',
        parkedAt: '2026-01-01T00:04:00.000Z', // parked 6 min before the resume
        waitMs: 30_000, // an earlier park/resume cycle
        attempt: 2,
      },
    });
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await isoStore.resumeStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      cli: 'claude',
      cliSessionId: 'sess-1',
      stageCallbackId: 'cb-2',
      aidlcRepoRef: 'a'.repeat(40),
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':state']).toBe('RUNNING');
    // 30s prior + 6min open window = 390s.
    expect(input.ExpressionAttributeValues[':wait']).toBe(390_000);
    expect(input.UpdateExpression).toContain('parkedAt = :null');
    // The patch never touches first-start or attempt bookkeeping.
    expect(input.UpdateExpression).not.toContain('startedAt');
    expect(input.UpdateExpression).not.toContain('attempt');
    expect(input.UpdateExpression).not.toContain('pendingCodeCommitRefs');
    expect(input.ExpressionAttributeValues[':csid']).toBe('sess-1');
    expect(input.ExpressionAttributeValues[':scb']).toBe('cb-2');
    expect(input.UpdateExpression).toContain('aidlcRepoRef = :aidlcRepoRef');
    expect(input.ExpressionAttributeValues[':aidlcRepoRef']).toBe('a'.repeat(40));
    expect(ddb.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      Key: stageKey('e1', 'si-1'),
      ConsistentRead: true,
    });
  });

  it('resumeStageRow tolerates a missing/unparsable park stamp (waitMs unchanged, no NaN)', async () => {
    ddb.on(GetCommand).resolves({ Item: { waitMs: 12_000, parkedAt: null } });
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.resumeStageRow({ executionId: 'e1', stageInstanceId: 'si-1' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':wait']).toBe(12_000);
  });

  it('resetStageRow clears the wait accounting for the next attempt', async () => {
    ddb.on(GetCommand).resolves({ Item: { attempt: 0, waitMs: 9000, parkedAt: 'T' } });
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.resetStageRow({ executionId: 'e1', stageInstanceId: 'si-1' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('parkedAt = :null');
    expect(input.UpdateExpression).toContain('pendingCodeCommitRefs = :pendingCodeCommitRefs');
    expect(input.ExpressionAttributeValues[':pendingCodeCommitRefs']).toBeNull();
    expect(input.UpdateExpression).toContain('waitMs = :zero');
    expect(input.ExpressionAttributeValues[':zero']).toBe(0);
  });

  it('resetStageRow preserves pending commit refs for a plain retry', async () => {
    const pendingCodeCommitRefs = [{ repo: 'owner/repo', sha: 'a'.repeat(40) }];
    ddb.on(GetCommand).resolves({
      Item: {
        attempt: 0,
        state: 'FAILED',
        runtimeError: 'cli_nonzero_exit',
        pendingCodeCommitRefs,
      },
    });
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.resetStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      preservePendingCodeCommitRefs: true,
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':pendingCodeCommitRefs']).toEqual(
      pendingCodeCommitRefs,
    );
  });

  it('answerHumanTask is a CAS on pending and returns null on a lost race', async () => {
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    const res = await store.answerHumanTask({
      executionId: 'e1',
      humanTaskId: 'h1',
      status: 'answered',
      answer: {},
    });
    expect(res).toBeNull();
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe('#status = :pending');
  });

  it('answers with attached steering in one transaction', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(GetCommand).resolves({ Item: { humanTaskId: 'h1', status: 'answered' } });

    const result = await store.answerHumanTaskWithSteering({
      executionId: 'e1',
      humanTaskId: 'h1',
      status: 'answered',
      answer: { choice: 'A' },
      answeredBy: 'u1',
      steering: {
        kind: 'gate-steer',
        message: 'Use the event bus.',
        targetGateId: 'h1',
        createdBy: 'u1',
      },
    });

    expect(result).toMatchObject({
      answered: { humanTaskId: 'h1', status: 'answered' },
      steering: {
        steerId: 'st-id-1',
        status: 'pending',
        message: 'Use the event bus.',
        targetGateId: 'h1',
      },
    });
    const transaction = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems;
    expect(transaction).toHaveLength(2);
    expect(transaction[0].Update).toMatchObject({
      Key: humanTaskKey('e1', 'h1'),
      ConditionExpression: '#status = :pending',
    });
    expect(transaction[1].Put).toMatchObject({
      Item: expect.objectContaining({ sk: 'STEER#T#st-id-1' }),
      ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
    });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      Key: humanTaskKey('e1', 'h1'),
      ConsistentRead: true,
    });
  });

  it('listEvents queries the EVENT# prefix time-ordered and drains pagination', async () => {
    // The PR fan-in reads this to detect recorded git activity — a dropped
    // page could hide a push failure (the 2026-07 lost-work signal).
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ sk: 'EVENT#T1#a', eventType: 'v2.git.push_failed' }],
        LastEvaluatedKey: { pk: 'EXEC#e1', sk: 'EVENT#T1#a' },
      })
      .resolvesOnce({
        Items: [{ sk: 'EVENT#T2#b', eventType: 'v2.pr.skipped' }],
      });
    const events = await store.listEvents('e1');
    expect(events.map((e) => e.eventType)).toEqual(['v2.git.push_failed', 'v2.pr.skipped']);
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.KeyConditionExpression).toBe('pk = :pk AND begins_with(sk, :p)');
    expect(input.ExpressionAttributeValues[':p']).toBe('EVENT#');
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(2);
  });

  it('listEvents uses a consistent read when requested', async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.listEvents('e1', { consistentRead: true });
    expect(ddb.commandCalls(QueryCommand)[0].args[0].input.ConsistentRead).toBe(true);
  });

  it('reads only STAGE and HUMAN keys for approval guidance, without reading execution history', async () => {
    const rows = [
      { pk: 'EXEC#e1', sk: 'STAGE#s1' },
      { pk: 'EXEC#e1', sk: 'HUMAN#h1' },
      { pk: 'EXEC#e1', sk: 'EVENT#T#1' },
      { pk: 'EXEC#e1', sk: 'READ#T#1' },
      { pk: 'EXEC#e1', sk: 'METRIC#T#1' },
      { pk: 'EXEC#e1', sk: 'STEER#T#1' },
      { pk: 'EXEC#other', sk: 'STAGE#s2' },
    ];
    const readRows = [];
    ddb.on(QueryCommand).callsFake((input) => {
      const values = input.ExpressionAttributeValues;
      const selected = rows.filter(
        (row) => row.pk === values[':pk'] && row.sk.startsWith(values[':p'] ?? ''),
      );
      readRows.push(...selected);
      return { Items: selected };
    });
    expect(await store.getApprovalGuidanceRecords('e1')).toEqual({
      stages: [rows[0]],
      humanTasks: [rows[1]],
    });
    expect(readRows).toEqual(expect.arrayContaining([rows[0], rows[1]]));
    expect(readRows).toHaveLength(2);
    const queries = ddb.commandCalls(QueryCommand).map((call) => call.args[0].input);
    expect(queries).toHaveLength(2);
    expect(queries.map((input) => input.ExpressionAttributeValues[':p']).toSorted()).toEqual([
      'HUMAN#',
      'STAGE#',
    ]);
    for (const input of queries) {
      expect(input).toMatchObject({
        TableName: 'v2-proc',
        ConsistentRead: true,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
        ExpressionAttributeValues: { ':pk': 'EXEC#e1' },
      });
      expect(input.FilterExpression).toBeUndefined();
    }
  });

  it('paginates each approval-guidance prefix independently', async () => {
    const firstStage = { pk: 'EXEC#e1', sk: 'STAGE#s1' };
    const lastStage = { pk: 'EXEC#e1', sk: 'STAGE#s2' };
    const firstGate = { pk: 'EXEC#e1', sk: 'HUMAN#h1' };
    const lastGate = { pk: 'EXEC#e1', sk: 'HUMAN#h2' };
    ddb.on(QueryCommand).callsFake((input) => {
      const [first, last] =
        input.ExpressionAttributeValues[':p'] === 'STAGE#'
          ? [firstStage, lastStage]
          : [firstGate, lastGate];
      if (!input.ExclusiveStartKey) return { Items: [first], LastEvaluatedKey: first };
      expect(input.ExclusiveStartKey).toEqual(first);
      expect(input.ConsistentRead).toBe(true);
      return { Items: [last] };
    });
    expect(await store.getApprovalGuidanceRecords('e1')).toEqual({
      stages: [firstStage, lastStage],
      humanTasks: [firstGate, lastGate],
    });
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(4);
  });

  it('getExecutionRecords groups rows by SK prefix', async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { sk: 'META' },
        { sk: 'STAGE#si-1' },
        { sk: 'EVENT#T#1' },
        { sk: 'HUMAN#h1' },
        { sk: 'METRIC#T#1' },
      ],
    });
    const grouped = await store.getExecutionRecords('e1');
    expect(grouped.meta).toEqual({ sk: 'META' });
    expect(grouped.stages).toHaveLength(1);
    expect(grouped.events).toHaveLength(1);
    expect(grouped.humanTasks).toHaveLength(1);
    expect(grouped.metrics).toHaveLength(1);
  });

  it('getExecutionRecords drains every 1MB Query page (STAGE rows sort past OUTPUT)', async () => {
    // The regression: OUTPUT# chunks filled the first 1MB page, LastEvaluatedKey
    // was ignored, and every STAGE# row (sorting after OUTPUT#) vanished — the
    // UI rendered a healthy run as all-PENDING.
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ sk: 'META' }, { sk: 'OUTPUT#000000000001', seq: 1 }],
        LastEvaluatedKey: { pk: 'EXEC#e1', sk: 'OUTPUT#000000000001' },
      })
      .resolvesOnce({
        Items: [{ sk: 'OUTPUT#000000000002', seq: 2 }, { sk: 'STAGE#si-1' }],
      });
    const grouped = await store.getExecutionRecords('e1');
    expect(grouped.meta).toEqual({ sk: 'META' });
    expect(grouped.outputs).toHaveLength(2);
    expect(grouped.stages).toHaveLength(1);
    const calls = ddb.commandCalls(QueryCommand);
    expect(calls).toHaveLength(2);
    expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({
      pk: 'EXEC#e1',
      sk: 'OUTPUT#000000000001',
    });
  });

  it('getExecutionRecords includeOutputs:false skips the OUTPUT# range entirely', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ sk: 'META' }, { sk: 'HUMAN#h1' }] })
      .resolvesOnce({ Items: [{ sk: 'STAGE#si-1' }, { sk: 'UNITPLAN' }] });
    const grouped = await store.getExecutionRecords('e1', { includeOutputs: false });
    expect(grouped.meta).toEqual({ sk: 'META' });
    expect(grouped.stages).toHaveLength(1);
    expect(grouped.unitPlan).toEqual({ sk: 'UNITPLAN' });
    expect(grouped.outputs).toHaveLength(0);
    const [below, above] = ddb.commandCalls(QueryCommand).map((c) => c.args[0].input);
    expect(below.KeyConditionExpression).toBe('pk = :pk AND sk < :lo');
    expect(below.ExpressionAttributeValues[':lo']).toBe('OUTPUT#');
    expect(above.KeyConditionExpression).toBe('pk = :pk AND sk >= :hi');
    expect(above.ExpressionAttributeValues[':hi']).toBe('OUTPUT$');
  });

  it('deleteExecution drains the whole partition keys-only and BatchWrite-deletes in chunks of 25', async () => {
    // 30 rows → 2 batches (25 + 5). The Query must be keys-only (OUTPUT# rows
    // can be megabytes the delete never needs).
    const keys = Array.from({ length: 30 }, (_, i) => ({
      pk: 'EXEC#e1',
      sk: `EVENT#T#${String(i).padStart(2, '0')}`,
    }));
    ddb.on(GetCommand).resolves({});
    ddb.on(QueryCommand).resolves({ Items: keys });
    ddb.on(BatchWriteCommand).resolves({ UnprocessedItems: {} });
    const { deleted } = await store.deleteExecution('e1');
    expect(deleted).toBe(30);
    const query = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(query.KeyConditionExpression).toBe('pk = :pk');
    expect(query.ExpressionAttributeValues[':pk']).toBe('EXEC#e1');
    expect(query.ProjectionExpression).toBe('pk, sk');
    const batches = ddb.commandCalls(BatchWriteCommand).map((c) => c.args[0].input);
    expect(batches).toHaveLength(2);
    expect(batches[0].RequestItems['v2-proc']).toHaveLength(25);
    expect(batches[1].RequestItems['v2-proc']).toHaveLength(5);
    expect(batches[0].RequestItems['v2-proc'][0]).toEqual({
      DeleteRequest: { Key: { pk: 'EXEC#e1', sk: 'EVENT#T#00' } },
    });
  });

  it('deleteExecution retries UnprocessedItems until the batch fully lands', async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        pk: 'EXEC#e1',
        sk: 'META',
        projectId: 'p1',
        credentialBinding: { provider: 'bedrock', source: 'user', userId: 'u1' },
      },
    });
    ddb.on(QueryCommand).resolves({
      Items: [
        { pk: 'EXEC#e1', sk: 'META' },
        { pk: 'EXEC#e1', sk: 'STAGE#si-1' },
      ],
    });
    const leftover = [{ DeleteRequest: { Key: { pk: 'EXEC#e1', sk: 'STAGE#si-1' } } }];
    ddb
      .on(BatchWriteCommand)
      .resolvesOnce({ UnprocessedItems: { 'v2-proc': leftover } })
      .resolvesOnce({ UnprocessedItems: {} });
    const { deleted } = await store.deleteExecution('e1');
    expect(deleted).toBe(2);
    const batches = ddb.commandCalls(BatchWriteCommand).map((c) => c.args[0].input);
    expect(batches).toHaveLength(2);
    expect(batches[1].RequestItems['v2-proc']).toEqual(leftover);
    const transaction = ddb.commandCalls(TransactWriteCommand).at(-1).args[0].input;
    expect(transaction.TransactItems.map(({ Delete }) => Delete.Key.pk)).toEqual([
      'EXEC#e1',
      'AGENTAUTH#SCOPE#space#p1',
      'AGENTAUTH#SCOPE#user#u1',
    ]);
    expect(
      batches
        .flatMap((batch) => batch.RequestItems['v2-proc'])
        .every(({ DeleteRequest }) => DeleteRequest.Key.sk !== 'META'),
    ).toBe(true);
  });

  it('deleteExecution is a no-op on an empty partition', async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(QueryCommand).resolves({ Items: [] });
    const { deleted } = await store.deleteExecution('gone');
    expect(deleted).toBe(0);
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(0);
  });

  it('getOutputs filters by stageInstanceId (null → stage-less bucket) and afterSeq', async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.getOutputs('e1', { stageInstanceId: 'si-1', afterSeq: 7 });
    let input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    // afterSeq is an SK range (a filter would still read the whole transcript).
    expect(input.KeyConditionExpression).toBe('pk = :pk AND sk BETWEEN :from AND :to');
    expect(input.ExpressionAttributeValues[':from']).toBe('OUTPUT#000000000008');
    expect(input.ExpressionAttributeValues[':to']).toBe('OUTPUT#999999999999');
    expect(input.FilterExpression).toBe('(stageInstanceId = :sid)');
    expect(input.ExpressionAttributeValues[':sid']).toBe('si-1');

    // A fractional or negative cursor still means seq > afterSeq.
    ddb.reset();
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.getOutputs('e1', { afterSeq: 2.5 });
    expect(ddb.commandCalls(QueryCommand)[0].args[0].input.ExpressionAttributeValues[':from']).toBe(
      'OUTPUT#000000000003',
    );
    ddb.reset();
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.getOutputs('e1', { afterSeq: -4 });
    expect(ddb.commandCalls(QueryCommand)[0].args[0].input.ExpressionAttributeValues[':from']).toBe(
      'OUTPUT#000000000000',
    );

    // Past the largest sequence the SK can hold: nothing to read.
    ddb.reset();
    ddb.on(QueryCommand).resolves({ Items: [] });
    expect(await store.getOutputs('e1', { afterSeq: 999_999_999_999 })).toEqual([]);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(0);

    ddb.reset();
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.getOutputs('e1', { stageInstanceId: null });
    input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.FilterExpression).toBe(
      '(attribute_not_exists(stageInstanceId) OR stageInstanceId = :null)',
    );

    ddb.reset();
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.getOutputs('e1');
    input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.FilterExpression).toBeUndefined();
  });

  it('getOutputs drains every Query page (transcripts exceed 1MB)', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ sk: 'OUTPUT#000000000001', seq: 1 }],
        LastEvaluatedKey: { pk: 'EXEC#e1', sk: 'OUTPUT#000000000001' },
      })
      .resolvesOnce({ Items: [{ sk: 'OUTPUT#000000000002', seq: 2 }] });
    const rows = await store.getOutputs('e1');
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(2);
  });

  it('getOutputsPage stops at the first page boundary past maxBytes', async () => {
    const row = (seq) => ({ sk: `OUTPUT#00000000000${seq}`, seq, content: 'x'.repeat(100) });
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [row(1)], LastEvaluatedKey: { pk: 'EXEC#e1', sk: 'a' } })
      .resolvesOnce({ Items: [row(2)], LastEvaluatedKey: { pk: 'EXEC#e1', sk: 'b' } })
      .resolvesOnce({ Items: [row(3)] });
    const page = await store.getOutputsPage('e1', { stageInstanceId: 'si-1', maxBytes: 150 });
    expect(page.items.map((r) => r.seq)).toEqual([1, 2]);
    expect(page.more).toBe(true);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(2);
    expect(ddb.commandCalls(QueryCommand)[0].args[0].input.FilterExpression).toBe(
      '(stageInstanceId = :sid)',
    );
    expect(await store.getOutputsPage('e1', { afterSeq: 999_999_999_999, maxBytes: 1 })).toEqual({
      items: [],
      more: false,
    });
  });

  it('recordMetric stores the numeric bag', async () => {
    ddb.on(PutCommand).resolves({});
    await store.recordMetric({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      metrics: { tokensInput: 10, contextWindowPct: 42 },
    });
    const item = ddb.commandCalls(PutCommand)[0].args[0].input.Item;
    expect(item.metrics).toEqual({ tokensInput: 10, contextWindowPct: 42 });
    expect(item.sk).toMatch(/^METRIC#T#id-/);
  });

  it('recordGraphRead stores graph read ledger samples', async () => {
    ddb.on(PutCommand).resolves({});
    await store.recordGraphRead({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      tool: 'get_items',
      bytes: 123,
      resultCount: 2,
      args: { itemType: 'Story' },
    });
    const item = ddb.commandCalls(PutCommand)[0].args[0].input.Item;
    expect(item).toMatchObject({
      type: 'GraphRead',
      executionId: 'e1',
      stageInstanceId: 'si-1',
      tool: 'get_items',
      bytes: 123,
      resultCount: 2,
      args: { itemType: 'Story' },
    });
    expect(item.sk).toMatch(/^READ#T#id-/);
  });

  it('listProjectExecutions queries GSI1 newest-first, optionally by status', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ sk: 'META', executionId: 'e1' }] });
    const all = await store.listProjectExecutions({ projectId: 'p1' });
    expect(all).toHaveLength(1);
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.IndexName).toBe('GSI1');
    expect(input.ExpressionAttributeValues[':pk']).toBe('PROJECT#p1');
    expect(input.ScanIndexForward).toBe(false);

    ddb.reset();
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.listProjectExecutions({ projectId: 'p1', status: 'DRAFT' });
    const byStatus = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(byStatus.KeyConditionExpression).toContain('begins_with(GSI1SK, :sk)');
    expect(byStatus.ExpressionAttributeValues[':sk']).toBe('STATUS#DRAFT#');
  });

  it('listProjectExecutions drains 1MB-truncated pages up to `limit` (META rows carry unbounded prompts)', async () => {
    // DynamoDB stops a page at min(Limit, 1MB) — a page can come back with
    // FEWER than `limit` items AND a LastEvaluatedKey. The old single-shot read
    // returned that short page as if it were the whole project.
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ sk: 'META', executionId: 'e1' }],
        LastEvaluatedKey: { pk: 'x', sk: 'y' },
      })
      .resolvesOnce({ Items: [{ sk: 'META', executionId: 'e2' }] });
    const all = await store.listProjectExecutions({ projectId: 'p1', limit: 5 });
    expect(all.map((i) => i.executionId)).toEqual(['e1', 'e2']);
    const calls = ddb.commandCalls(QueryCommand);
    expect(calls).toHaveLength(2);
    // The second page only asks for what is still missing.
    expect(calls[1].args[0].input.Limit).toBe(4);
    expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({ pk: 'x', sk: 'y' });
  });

  it('listProjectExecutions stops paging once `limit` rows have arrived', async () => {
    ddb.on(QueryCommand).resolves({
      Items: [{ sk: 'META', executionId: 'e1' }],
      LastEvaluatedKey: { pk: 'x', sk: 'y' },
    });
    const all = await store.listProjectExecutions({ projectId: 'p1', limit: 1 });
    expect(all).toHaveLength(1);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(1);
  });

  it('listProjectExecutionsPage resumes from the four cursor keys and maps a refused key to 400', async () => {
    const cursor = {
      pk: 'EXEC#e1',
      sk: 'META',
      GSI1PK: 'PROJECT#p1',
      GSI1SK: 'STATUS#RUNNING#STARTED#t#EXEC#e1',
    };
    ddb.on(QueryCommand).resolvesOnce({ Items: [{ sk: 'META', executionId: 'e2' }] });
    const page = await store.listProjectExecutionsPage({ projectId: 'p1', limit: 50, cursor });
    expect(page).toEqual({ items: [{ sk: 'META', executionId: 'e2' }], cursor: null });
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input).toMatchObject({ IndexName: 'GSI1', Limit: 50, ExclusiveStartKey: cursor });
    // The same key condition as the drained list, so both read the same rows.
    expect(input.KeyConditionExpression).toBe('GSI1PK = :pk');

    ddb.reset();
    ddb.on(QueryCommand).rejects(
      Object.assign(new Error('The provided starting key is invalid'), {
        name: 'ValidationException',
      }),
    );
    await expect(
      store.listProjectExecutionsPage({ projectId: 'p1', limit: 50, cursor }),
    ).rejects.toMatchObject({ statusCode: 400 });
    // Without a cursor the error is not the caller's and stays a 500.
    await expect(store.listProjectExecutionsPage({ projectId: 'p1', limit: 50 })).rejects.toThrow(
      'The provided starting key is invalid',
    );
  });

  it('listUnits drains every Query page (lanes must never be invisible to the scheduler)', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ sk: 'UNIT#auth', slug: 'auth' }],
        LastEvaluatedKey: { pk: 'x', sk: 'y' },
      })
      .resolvesOnce({ Items: [{ sk: 'UNIT#billing', slug: 'billing' }] });
    const units = await store.listUnits('e1');
    expect(units.map((u) => u.slug)).toEqual(['auth', 'billing']);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(2);
  });

  it('patchExecutionConfig only sets supplied intent-config fields', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.patchExecutionConfig({
      executionId: 'e1',
      prompt: 'do the thing',
      branch: 'aidlc/i1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':prompt']).toBe('do the thing');
    expect(input.ExpressionAttributeValues[':branch']).toBe('aidlc/i1');
    expect(input.ExpressionAttributeValues[':baseBranch']).toBeUndefined();
    expect(input.ExpressionAttributeValues[':baseBranches']).toBeUndefined();
    expect(input.UpdateExpression).toContain('prompt = :prompt');
  });

  it('patchExecutionConfig sets baseBranches (per-repo override) when supplied', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.patchExecutionConfig({
      executionId: 'e1',
      baseBranches: { 'owner/repo': 'develop' },
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':baseBranches']).toEqual({ 'owner/repo': 'develop' });
    expect(input.UpdateExpression).toContain('baseBranches = :baseBranches');
  });

  it('setGateCallbackId binds the callback and owner with a pending-gate CAS', async () => {
    ddb.on(UpdateCommand).resolves({
      Attributes: { callbackId: 'cb-1', callbackOwner: 'stage:si-1' },
    });
    await store.setGateCallbackId({
      executionId: 'e1',
      humanTaskId: 'h1',
      callbackId: 'cb-1',
      stageInstanceId: 'si-1',
      callbackOwner: 'stage:si-1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.Key).toEqual(humanTaskKey('e1', 'h1'));
    expect(input.ExpressionAttributeValues[':cb']).toBe('cb-1');
    expect(input.ExpressionAttributeValues[':nullCallback']).toBeNull();
    expect(input.ExpressionAttributeValues[':stageInstanceId']).toBe('si-1');
    expect(input.ConditionExpression).toContain('#status = :pending');
    expect(input.ConditionExpression).toContain('callbackId = :nullCallback');
    expect(input.ConditionExpression).toContain('callbackId = :cb');
    expect(input.ConditionExpression).toContain('callbackOwner = :owner');
    expect(input.ConditionExpression).toContain('stageInstanceId = :stageInstanceId');
    expect(input.UpdateExpression).toContain('callbackId = :cb');
  });

  it('setGateCallbackId accepts engine gates with an absent or explicit null stage owner', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { callbackId: 'cb-engine' } });
    await store.setGateCallbackId({
      executionId: 'e1',
      humanTaskId: 'h1',
      callbackId: 'cb-engine',
      stageInstanceId: null,
      callbackOwner: 'engine:h1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toContain(
      '(attribute_not_exists(stageInstanceId) OR stageInstanceId = :nullStage)',
    );
    expect(input.ExpressionAttributeValues[':nullStage']).toBeNull();
  });

  it('setGateCallbackId returns null when another callback already owns the gate', async () => {
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    await expect(
      store.setGateCallbackId({
        executionId: 'e1',
        humanTaskId: 'h1',
        callbackId: 'cb-loser',
        stageInstanceId: 'si-1',
        callbackOwner: 'stage:si-1',
      }),
    ).resolves.toBeNull();
  });
});

describe('listRecentProjectExecutionSummaries', () => {
  const row = (id, startedAt, extra = {}) => ({
    intentId: id,
    executionId: id,
    startedAt,
    ...extra,
  });
  const setup = (read) => {
    const ddb = { send: vi.fn(({ input }) => read(input)) };
    return { ddb, store: createProcessStore({ ddb, tableName: 't' }) };
  };

  it('selects the latest 200 across statuses, with bounded projected reads', async () => {
    const drafts = Array.from({ length: 205 }, (_, i) =>
      row(`draft-${i}`, new Date(Date.UTC(2026, 11, 10, 0, 205 - i)).toISOString()),
    );
    const { ddb, store } = setup(async (input) => ({
      Items: input.ExpressionAttributeValues[':sk'].includes('DRAFT')
        ? drafts.slice(0, input.Limit)
        : [row(input.ExpressionAttributeValues[':sk'], '2025-01-01T00:00:00.000Z')],
      // Even if more history exists, stop once the per-status limit is reached.
      ...(input.ExpressionAttributeValues[':sk'].includes('DRAFT')
        ? { LastEvaluatedKey: { pk: 'older', sk: 'META' } }
        : {}),
    }));
    const result = await store.listRecentProjectExecutionSummaries({ projectId: 'p1' });
    expect(result.complete).toBe(true);
    expect(result.items.map((item) => item.intentId)).toEqual(
      drafts.slice(0, 200).map((item) => item.intentId),
    );
    expect(ddb.send).toHaveBeenCalledTimes(7);
    for (const [{ input }] of ddb.send.mock.calls) {
      expect(input).toMatchObject({
        IndexName: 'GSI1',
        Limit: 200,
        ScanIndexForward: false,
        ExpressionAttributeValues: { ':pk': 'PROJECT#p1' },
      });
      expect(Object.values(input.ExpressionAttributeNames)).not.toContain('prompt');
      expect(Object.values(input.ExpressionAttributeNames)).not.toContain('attachments');
    }
  });

  it('keeps earlier pages and other statuses when a later page fails', async () => {
    const known = row('known', '2026-12-10', { source: { resourceId: 'ISSUE-1' } });
    const other = row('draft', '2026-12-09');
    const cursor = { pk: 'known', sk: 'META' };
    const { ddb, store } = setup(async (input) => {
      if (input.ExpressionAttributeValues[':sk'] === 'STATUS#DRAFT#') return { Items: [other] };
      if (input.ExpressionAttributeValues[':sk'] !== 'STATUS#RUNNING#') return { Items: [] };
      if (input.ExclusiveStartKey) throw new Error('Later page unavailable');
      return { Items: [known], LastEvaluatedKey: cursor };
    });
    expect(await store.listRecentProjectExecutionSummaries({ projectId: 'p1' })).toEqual({
      items: [known, other],
      complete: false,
    });
    const continued = ddb.send.mock.calls.find(([command]) => command.input.ExclusiveStartKey);
    expect(continued[0].input).toMatchObject({ Limit: 199, ExclusiveStartKey: cursor });
  });

  it('returns an empty partial result when every status read fails', async () => {
    const { store } = setup(async () => {
      throw new Error('Unavailable');
    });
    expect(await store.listRecentProjectExecutionSummaries({ projectId: 'p1' })).toEqual({
      items: [],
      complete: false,
    });
  });

  it('keeps the newest version when status and source changes repeat an intent', async () => {
    const old = row('same', '2026-12-01', {
      status: 'DRAFT',
      updatedAt: '2026-12-01',
      source: { resourceId: 'OLD' },
    });
    const current = {
      ...old,
      status: 'RUNNING',
      updatedAt: '2026-12-02',
      source: { resourceId: 'NEW' },
    };
    const { store } = setup(async (input) => ({
      Items:
        input.ExpressionAttributeValues[':sk'] === 'STATUS#DRAFT#'
          ? [old]
          : input.ExpressionAttributeValues[':sk'] === 'STATUS#RUNNING#'
            ? [current]
            : [],
    }));
    expect(await store.listRecentProjectExecutionSummaries({ projectId: 'p1' })).toEqual({
      items: [current],
      complete: true,
    });
  });
});

describe('buildExecutionMeta intent-config + DRAFT', () => {
  it('pins the immutable AI-DLC release alongside the ref and the block pins', () => {
    const methodologyRelease = {
      releaseId: 'aidlc:83ed7a812c4024904f2c5e4d744e28077e0a5acd',
      sourceSha: '83ed7a812c4024904f2c5e4d744e28077e0a5acd',
      importerRevision: 1,
      closureDigest: 'b'.repeat(64),
      catalogKey: 'aidlc-releases/v1/83ed7a812c4024904f2c5e4d744e28077e0a5acd/i1/catalog.json',
      manifestKey: 'aidlc-releases/v1/83ed7a812c4024904f2c5e4d744e28077e0a5acd/i1/manifest.json',
    };
    const pinned = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      startedAt: 'T',
      aidlcRepoRef: '83ed7a812c4024904f2c5e4d744e28077e0a5acd',
      methodologyPins: { AGENT: { 'agent-x': { tenantId: 'SYSTEM', version: 1 } } },
      methodologyRelease,
    });
    const unpinned = buildExecutionMeta({
      executionId: 'e2',
      projectId: 'p1',
      intentId: 'i2',
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      startedAt: 'T',
    });

    expect(pinned.methodologyRelease).toEqual(methodologyRelease);
    expect(pinned.aidlcRepoRef).toBe('83ed7a812c4024904f2c5e4d744e28077e0a5acd');
    expect(pinned.methodologyPins).toEqual({
      AGENT: { 'agent-x': { tenantId: 'SYSTEM', version: 1 } },
    });
    expect(unpinned).not.toHaveProperty('methodologyRelease');
  });

  it('adds the construction autonomy grant attributes only for a granted intent', () => {
    const base = {
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      startedAt: 'T',
    };
    const grant = { source: 'create', grantedAt: 'T', grantedBy: 'u1', grantedByName: 'Ada' };
    const granted = buildExecutionMeta({
      ...base,
      constructionGateAutonomy: 'autonomous',
      constructionGateAutonomyGrant: grant,
    });
    const ungranted = buildExecutionMeta(base);

    expect(granted.constructionGateAutonomy).toBe('autonomous');
    expect(granted.constructionGateAutonomyGrant).toEqual(grant);
    expect(ungranted).not.toHaveProperty('constructionGateAutonomy');
    expect(ungranted).not.toHaveProperty('constructionGateAutonomyGrant');
  });

  it('carries prompt/branch/baseBranch/repos and supports DRAFT status', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      status: 'DRAFT',
      workflowId: 'aidlc-v2',
      workflowVersion: 3,
      scope: 'feature',
      startedAt: 'T',
      title: 'My intent',
      prompt: 'Build X',
      branch: 'aidlc/i1',
      baseBranch: 'main',
      baseBranches: { 'owner/web': 'develop' },
      repos: ['owner/repo', 'owner/web'],
    });
    expect(meta).toMatchObject({
      status: 'DRAFT',
      title: 'My intent',
      prompt: 'Build X',
      branch: 'aidlc/i1',
      baseBranch: 'main',
      baseBranches: { 'owner/web': 'develop' },
      repos: ['owner/repo', 'owner/web'],
    });
    expect(meta.GSI1SK).toBe('STATUS#DRAFT#STARTED#T#EXEC#e1');
  });

  it('carries cliModels + parkReleaseSeconds (the orchestrator run config)', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'w',
      workflowVersion: 1,
      startedAt: 'T',
      agentCli: 'kiro',
      cliModels: { claude: 'us.anthropic.claude-opus-4-8' },
      deriveEnrichment: 'llm',
      parkReleaseSeconds: 120,
    });
    expect(meta.agentCli).toBe('kiro');
    expect(meta.cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });
    expect(meta.deriveEnrichment).toBe('llm');
    expect(meta.parkReleaseSeconds).toBe(120);
  });

  it('defaults the config fields to null when omitted', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'w',
      workflowVersion: 1,
      startedAt: 'T',
    });
    expect(meta).toMatchObject({
      title: null,
      prompt: null,
      branch: null,
      baseBranch: null,
      baseBranches: null,
      repos: null,
      agentCli: null,
      cliModels: null,
      deriveEnrichment: null,
      parkReleaseSeconds: null,
      source: null,
      failureReason: null,
      failure: null,
    });
  });

  it('carries an optional tracker source (kick-off provenance)', () => {
    const source = {
      bindingId: 'tb-1',
      provider: 'github-issues',
      instance: 'public',
      resourceType: 'issue',
      resourceId: '42',
      resourceUrl: 'https://github.com/owner/repo/issues/42',
    };
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'w',
      workflowVersion: 1,
      startedAt: 'T',
      source,
    });
    expect(meta.source).toEqual(source);
  });
});

// ── Steering (docs/v2-steering.md) ──

describe('steering keys + builders', () => {
  it('exposes the steering vocabularies and the superseded gate status', () => {
    expect(STEERING_KINDS).toEqual(['gate-steer', 'revision', 'rewind', 'artifact-edit']);
    expect(STEERING_STATUSES).toEqual(['pending', 'consumed', 'superseded']);
    expect(HUMAN_TASK_STATUSES).toContain('superseded');
  });

  it('sorts STEER rows by creation time under the execution partition', () => {
    expect(steeringKey('e1', 'T', 'st-1')).toEqual({ pk: 'EXEC#e1', sk: 'STEER#T#st-1' });
  });

  it('builds a pending steering row with GSI2 keyed by status', () => {
    const row = buildSteeringRow({
      executionId: 'e1',
      steerId: 'st-1',
      kind: 'gate-steer',
      message: 'stop building REST — use the event bus',
      targetGateId: 'q-1',
      createdBy: 'user-1',
      createdByName: 'Ada',
      now: 'T',
    });
    expect(row).toMatchObject({
      type: 'Steering',
      status: 'pending',
      kind: 'gate-steer',
      targetGateId: 'q-1',
      targetStageId: null,
      consumedAt: null,
      supersededAt: null,
    });
    expect(row.GSI2SK).toBe('TYPE#STEER#STATE#pending#st-1');
  });

  it('META carries the orchestrator ownership token + rewind marker (null by default)', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'w',
      workflowVersion: 1,
      startedAt: 'T',
    });
    expect(meta.orchestratorRunId).toBeNull();
    expect(meta.rewindFromStageId).toBeNull();
  });
});

describe('steering store methods', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    let n = 0;
    store = createProcessStore({
      ddb,
      tableName: 'v2-proc',
      clock: () => 'T',
      ids: () => `id-${++n}`,
    });
  });

  it('createSteering writes an immutable pending row (guarded against overwrite)', async () => {
    ddb.on(PutCommand).resolves({});
    const row = await store.createSteering({
      executionId: 'e1',
      kind: 'rewind',
      message: 'redo the design event-driven',
      targetStageId: 'design',
    });
    expect(row.steerId).toBe('st-id-1');
    const input = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(input.Item.sk).toBe('STEER#T#st-id-1');
    expect(input.ConditionExpression).toContain('attribute_not_exists(pk)');
  });

  it('listPendingSteering strongly reads the execution partition and filters pending rows', async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { sk: 'STEER#T#st-1', steerId: 'st-1', status: 'pending' },
        { sk: 'STEER#T#st-2', steerId: 'st-2', status: 'consumed' },
      ],
    });
    const rows = await store.listPendingSteering('e1');
    expect(rows).toHaveLength(1);
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.IndexName).toBeUndefined();
    expect(input.ConsistentRead).toBe(true);
    expect(input.ExpressionAttributeValues[':p']).toBe('STEER#');
  });

  it('markSteeringConsumed is a CAS on pending; a lost race returns null', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'consumed' } });
    await store.markSteeringConsumed({
      executionId: 'e1',
      steerId: 'st-1',
      createdAt: 'T',
      stageInstanceId: 'si-1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.Key).toEqual(steeringKey('e1', 'T', 'st-1'));
    expect(input.ConditionExpression).toBe('#status = :pending');
    expect(input.ExpressionAttributeValues[':sid']).toBe('si-1');
    expect(input.ExpressionAttributeValues[':g2sk']).toBe('TYPE#STEER#STATE#consumed#st-1');

    ddb.reset();
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    const res = await store.markSteeringConsumed({
      executionId: 'e1',
      steerId: 'st-1',
      createdAt: 'T',
    });
    expect(res).toBeNull();
  });

  it('supersedeHumanTask retires ONLY a pending gate (CAS)', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'superseded' } });
    await store.supersedeHumanTask({ executionId: 'e1', humanTaskId: 'h1', supersededBy: 'st-1' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe('#status = :pending');
    expect(input.ExpressionAttributeValues[':status']).toBe('superseded');
    expect(input.ExpressionAttributeValues[':g2sk']).toBe('TYPE#HUMAN#STATE#superseded#h1');

    ddb.reset();
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    const res = await store.supersedeHumanTask({ executionId: 'e1', humanTaskId: 'h1' });
    expect(res).toBeNull();
  });

  it('markGateRevised stamps the revision marker on a NON-pending gate only', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { revisedAt: 'T' } });
    await store.markGateRevised({ executionId: 'e1', humanTaskId: 'h1', steerId: 'st-1' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toContain('#status <> :pending');
    expect(input.ExpressionAttributeValues[':sid']).toBe('st-1');
    expect(input.UpdateExpression).toContain('revisedAt = :ts');
  });

  it('getStage strongly reads a row when requested', async () => {
    ddb.on(GetCommand).resolves({ Item: { stageInstanceId: 'si-1', attempt: 2 } });
    const row = await store.getStage('e1', 'si-1', { consistentRead: true });
    expect(row).toMatchObject({ stageInstanceId: 'si-1', attempt: 2 });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input.ConsistentRead).toBe(true);
  });

  it('resetStageRow flips a stage back to PENDING with attempt+1 and a cleared session', async () => {
    ddb.on(GetCommand).resolves({ Item: { stageInstanceId: 'si-1', attempt: 1, cli: 'claude' } });
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'PENDING', attempt: 2 } });
    const reset = await store.resetStageRow({ executionId: 'e1', stageInstanceId: 'si-1' });
    expect(reset).toMatchObject({ state: 'PENDING', attempt: 2 });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':state']).toBe('PENDING');
    expect(input.ExpressionAttributeValues[':attempt']).toBe(2);
    expect(input.UpdateExpression).toContain('cliSessionId = :null');
    expect(input.ExpressionAttributeValues[':g2sk']).toBe('TYPE#STAGE#STATE#PENDING#si-1');
  });

  it('stores the loop-back tally on META and applies a committed loop-back only once', async () => {
    let stageRow = { stageInstanceId: 'si-1', state: 'SUCCEEDED', attempt: 1 };
    let metaRow = { executionId: 'e1', loopBackCount: 0, loopBackIds: [] };
    ddb.on(GetCommand).callsFake((input) => ({
      Item: input.Key.sk === 'META' ? { ...metaRow } : { ...stageRow },
    }));
    ddb.on(TransactWriteCommand).callsFake(({ TransactItems }) => {
      const [stage, meta] = TransactItems.map((item) => item.Update);
      const stageValues = stage.ExpressionAttributeValues;
      const metaValues = meta.ExpressionAttributeValues;
      // Enforce the META condition the way DynamoDB would.
      if (metaRow.loopBackIds.includes(metaValues[':loopBackId'])) {
        throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
      }
      stageRow = {
        ...stageRow,
        state: 'PENDING',
        attempt: stageValues[':attempt'],
      };
      metaRow = {
        ...metaRow,
        loopBackCount: metaRow.loopBackCount + 1,
        loopBackIds: [...metaRow.loopBackIds, metaValues[':loopBackId']],
      };
      return {};
    });

    const first = await store.resetStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      loopBackId: 'eg-validation-si-bt-0-run-1',
    });
    await store.putStage({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      stageId: 'code-generation',
    });
    const replay = await store.resetStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      loopBackId: 'eg-validation-si-bt-0-run-1',
    });

    expect(first).toMatchObject({ loopBackCount: 1, attempt: 2 });
    expect(replay).toMatchObject({ loopBackCount: 1, attempt: 2 });
    expect(metaRow).toMatchObject({
      loopBackCount: 1,
      loopBackIds: ['eg-validation-si-bt-0-run-1'],
    });
    // The replay is resolved by the cancelled transaction, not by a META pre-read.
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(2);
    const transaction = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems;
    expect(transaction[0].Update).toMatchObject({
      ConditionExpression: 'attribute_exists(pk) AND attempt = :oldAttempt',
      ExpressionAttributeValues: expect.objectContaining({ ':oldAttempt': 1 }),
    });
    expect(transaction[1].Update).toMatchObject({
      ConditionExpression: expect.stringContaining('loopBackCount < :limit'),
      UpdateExpression: expect.stringContaining(
        'loopBackCount = if_not_exists(loopBackCount, :zero) + :one',
      ),
    });
    expect(transaction[1].Update.ConditionExpression).toContain(
      'NOT contains(loopBackIds, :loopBackId)',
    );
    expect(transaction[1].Update.ExpressionAttributeValues[':limit']).toBe(LOOP_BACK_LIMIT);
    const replacedStage = ddb.commandCalls(PutCommand)[0].args[0].input.Item;
    expect(replacedStage).not.toHaveProperty('loopBackCount');
    expect(replacedStage).not.toHaveProperty('lastLoopBackId');
    expect(await store.getExecution('e1', { consistentRead: true })).toMatchObject({
      loopBackCount: 1,
    });
  });

  it('guards the recommending stage’s reset like the target’s, without a second tally', async () => {
    const stageRow = { stageInstanceId: 'si-bt', state: 'SUCCEEDED', attempt: 1 };
    ddb.on(GetCommand).resolves({ Item: stageRow });
    ddb.on(UpdateCommand).resolves({ Attributes: { ...stageRow, state: 'PENDING', attempt: 2 } });

    const reset = await store.resetStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-bt',
      loopBackId: 'eg-validation-si-bt-0-run-1',
      countsAgainstCap: false,
    });
    expect(reset).toMatchObject({ state: 'PENDING', attempt: 2 });

    // Read consistently, exactly like the target's reset: a stale row would be the
    // very thing the attempt condition below is defending against.
    expect(ddb.commandCalls(GetCommand)[0].args[0].input.ConsistentRead).toBe(true);
    const { input } = ddb.commandCalls(UpdateCommand)[0].args[0];
    expect(input.ConditionExpression).toBe('attribute_exists(pk) AND attempt = :oldAttempt');
    expect(input.ExpressionAttributeValues[':oldAttempt']).toBe(1);
    expect(input.ExpressionAttributeValues[':attempt']).toBe(2);
    // Stamped so a replay of this durable step recognises its own earlier write.
    expect(input.UpdateExpression).toContain('lastLoopBackId = :loopBackId');
    expect(input.ExpressionAttributeValues[':loopBackId']).toBe('eg-validation-si-bt-0-run-1');
    // The cap counts DECISIONS, not rows, so this reset never touches META.
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('treats a replayed recommending-stage reset as already applied', async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        stageInstanceId: 'si-bt',
        state: 'PENDING',
        attempt: 2,
        lastLoopBackId: 'eg-validation-si-bt-0-run-1',
      },
    });

    const replay = await store.resetStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-bt',
      loopBackId: 'eg-validation-si-bt-0-run-1',
      countsAgainstCap: false,
    });

    expect(replay).toMatchObject({ attempt: 2 });
    // The attempt is bumped once per loop-back however often the step re-drives.
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  // The target's replay REPORTS the tally, so it must read META the way every other
  // loop-back read on this path does. An eventually consistent read can hand back a
  // count from before this decision's own transaction, which is the number the
  // orchestrator renders as "loop-back N of 3".
  it('reads META consistently when a replayed target reset reports the tally', async () => {
    const stageRow = {
      stageInstanceId: 'si-cg',
      state: 'PENDING',
      attempt: 2,
      lastLoopBackId: 'eg-validation-si-bt-0-run-1',
    };
    const metaRow = {
      executionId: 'e1',
      loopBackCount: 1,
      loopBackIds: ['eg-validation-si-bt-0-run-1'],
    };
    ddb.on(GetCommand).callsFake((input) => ({
      Item: input.Key.sk === 'META' ? { ...metaRow } : { ...stageRow },
    }));

    const replay = await store.resetStageRow({
      executionId: 'e1',
      stageInstanceId: 'si-cg',
      loopBackId: 'eg-validation-si-bt-0-run-1',
    });

    expect(replay).toMatchObject({ attempt: 2, loopBackCount: 1 });
    const reads = ddb.commandCalls(GetCommand).map((call) => call.args[0].input);
    expect(reads.find((input) => input.Key.sk === 'META')).toMatchObject({ ConsistentRead: true });
    expect(reads.every((input) => input.ConsistentRead === true)).toBe(true);
    // Nothing is re-applied: the attempt is bumped once per decision.
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('returns null when a stale read loses the attempt condition, so the caller fails closed', async () => {
    // The row moved between the read and the write: another writer already used
    // attempt 2, and reusing it would leave this pass's receipts reachable.
    ddb.on(GetCommand).resolves({ Item: { stageInstanceId: 'si-bt', attempt: 1 } });
    ddb
      .on(UpdateCommand)
      .rejects(
        Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' }),
      );

    expect(
      await store.resetStageRow({
        executionId: 'e1',
        stageInstanceId: 'si-bt',
        loopBackId: 'eg-validation-si-bt-0-run-1',
        countsAgainstCap: false,
      }),
    ).toBeNull();
  });

  it('records and clears the loop-back recommendation on the stage row', async () => {
    ddb.on(UpdateCommand).resolves({});
    const where = { executionId: 'e1', stageInstanceId: 'si-1' };
    await store.setLoopBackRecommendation({
      ...where,
      reason: 'generated code ignores the contract',
    });
    await store.setLoopBackRecommendation({ ...where, reason: null });
    const [set, clear] = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
    expect(set).toMatchObject({
      Key: stageKey('e1', 'si-1'),
      UpdateExpression: 'SET loopBackRecommendation = :reason',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: { ':reason': 'generated code ignores the contract' },
    });
    expect(clear).toMatchObject({
      Key: stageKey('e1', 'si-1'),
      UpdateExpression: 'REMOVE loopBackRecommendation',
      ConditionExpression: 'attribute_exists(pk)',
    });
    expect(clear).not.toHaveProperty('ExpressionAttributeValues');
  });

  it('records the commit description on the stage row', async () => {
    ddb.on(UpdateCommand).resolves({});
    const description = { type: 'fix', summary: 'handle empty carts', descriptionId: 'd1' };
    await store.setCommitDescription({ executionId: 'e1', stageInstanceId: 'si-1', description });
    expect(ddb.commandCalls(UpdateCommand)[0].args[0].input).toMatchObject({
      Key: stageKey('e1', 'si-1'),
      UpdateExpression: 'SET commitDescription = :description',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: { ':description': description },
    });
  });

  it('records the repositories a commit used the description in, only while it is current', async () => {
    ddb.on(UpdateCommand).resolvesOnce({});
    const where = { executionId: 'e1', stageInstanceId: 'si-1', descriptionId: 'd1' };
    expect(await store.recordCommitDescriptionUse({ ...where, repos: ['a'] })).toBe(true);
    expect(ddb.commandCalls(UpdateCommand)[0].args[0].input).toMatchObject({
      Key: stageKey('e1', 'si-1'),
      UpdateExpression:
        'SET commitDescription.committedRepos = list_append(if_not_exists(commitDescription.committedRepos, :none), :repos)',
      ConditionExpression: 'commitDescription.descriptionId = :descriptionId',
      ExpressionAttributeValues: { ':descriptionId': 'd1', ':repos': ['a'], ':none': [] },
    });
    ddb
      .on(UpdateCommand)
      .rejects(
        Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' }),
      );
    expect(await store.recordCommitDescriptionUse({ ...where, repos: ['a'] })).toBe(false);
  });

  // Stamped by the target's re-run after it archived both rewound stages, so a
  // replayed re-run recognises its own completed archive and does not version the
  // heads pass 1 has since written.
  it('stamps the loop-back archive marker on the stage row', async () => {
    ddb.on(UpdateCommand).resolves({});

    await store.markLoopBackArchived({
      executionId: 'e1',
      stageInstanceId: 'si-cg',
      loopBackId: 'eg-validation-si-bt-0-run-1',
    });

    expect(ddb.commandCalls(UpdateCommand)[0].args[0].input).toMatchObject({
      Key: stageKey('e1', 'si-cg'),
      UpdateExpression: 'SET loopBackArchiveId = :loopBackId',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: { ':loopBackId': 'eg-validation-si-bt-0-run-1' },
    });
  });

  it('resetStageRow is a no-op (null) for a stage that never ran', async () => {
    ddb.on(GetCommand).resolves({});
    const reset = await store.resetStageRow({ executionId: 'e1', stageInstanceId: 'si-x' });
    expect(reset).toBeNull();
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('resetStageRow is idempotent after an interrupted rewind left it cleanly PENDING', async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        stageInstanceId: 'si-1',
        state: 'PENDING',
        attempt: 2,
        startedAt: null,
        cliSessionId: null,
        runtimeError: null,
      },
    });
    const reset = await store.resetStageRow({ executionId: 'e1', stageInstanceId: 'si-1' });
    expect(reset).toBeNull();
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  // A rewind/retry must start the checkpoint ladder's bounded
  // repair budget fresh, not arrive already "used up" from the prior attempt.
  it('resetStageRow zeroes summaryRepairAttempts and planApprovalRepairAttempts on a rewind/retry', async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        stageInstanceId: 'si-1',
        attempt: 1,
        summaryRepairAttempts: 1,
        planApprovalRepairAttempts: 1,
      },
    });
    ddb.on(UpdateCommand).resolves({
      Attributes: {
        state: 'PENDING',
        attempt: 2,
        summaryRepairAttempts: 0,
        planApprovalRepairAttempts: 0,
      },
    });
    const reset = await store.resetStageRow({ executionId: 'e1', stageInstanceId: 'si-1' });
    expect(reset).toMatchObject({ summaryRepairAttempts: 0, planApprovalRepairAttempts: 0 });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('summaryRepairAttempts = :zero');
    expect(input.UpdateExpression).toContain('planApprovalRepairAttempts = :zero');
    expect(input.ExpressionAttributeValues[':zero']).toBe(0);
  });

  // A row can be otherwise "clean" PENDING (the interrupted-rewind replay guard
  // above) yet still carry a non-zero repair counter; that must NOT be treated as
  // already reset, or the counter would never clear.
  it('resetStageRow does not short-circuit a PENDING row that still carries a stale repair counter', async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        stageInstanceId: 'si-1',
        state: 'PENDING',
        attempt: 2,
        startedAt: null,
        cliSessionId: null,
        runtimeError: null,
        summaryRepairAttempts: 1,
      },
    });
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'PENDING', attempt: 3 } });
    const reset = await store.resetStageRow({ executionId: 'e1', stageInstanceId: 'si-1' });
    expect(reset).not.toBeNull();
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it('updateExecution supports the orchestrator ownership CAS (ifOrchestratorRunId)', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'SUCCEEDED' } });
    await store.updateExecution({
      executionId: 'e1',
      projectId: 'p1',
      status: 'SUCCEEDED',
      startedAt: 'T',
      ifOrchestratorRunId: 'run-1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe(
      '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow) AND (attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow) AND orchestratorRunId = :ifOrid',
    );
    expect(input.ExpressionAttributeValues[':ifOrid']).toBe('run-1');
  });

  it('claims an ended run for branch cleanup only while that run owns it', async () => {
    store = createProcessStore({
      ddb,
      tableName: 'v2-proc',
      clock: () => '2026-11-20T09:00:00.000Z',
    });
    ddb.on(UpdateCommand).resolves({ Attributes: { executionId: 'e1', status: 'FAILED' } });
    const claimed = await store.claimBranchCleanup({
      executionId: 'e1',
      projectId: 'p1',
      runId: 'run-1',
      statuses: ['CANCELLED', 'FAILED'],
      leaseMs: 60_000,
    });
    expect(claimed).toMatchObject({
      status: 'FAILED',
      branchCleanupLeaseUntil: expect.any(String),
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe(
      'orchestratorRunId = :run AND projectId = :project AND #status IN (:s0, :s1) AND (attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :now) AND (attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :now)',
    );
    expect(input.ExpressionAttributeValues).toMatchObject({
      ':run': 'run-1',
      ':project': 'p1',
      ':s0': 'CANCELLED',
      ':s1': 'FAILED',
    });
    ddb.reset();
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    expect(
      await store.claimBranchCleanup({
        executionId: 'e1',
        projectId: 'p1',
        runId: 'run-1',
        statuses: ['FAILED'],
        leaseMs: 60_000,
      }),
    ).toBeNull();
    expect(
      await store.releaseBranchCleanup({ executionId: 'e1', runId: 'run-1', leaseUntil: 'T' }),
    ).toBe(false);
  });
  it('unparks only the expected run and pending gate', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { status: 'RUNNING' } });
    ddb.on(GetCommand).resolves({ Item: { projectId: 'p1' } });
    await store.updateExecution({
      executionId: 'e1',
      status: 'RUNNING',
      pendingHumanTaskId: null,
      fromStatus: 'WAITING',
      ifOrchestratorRunId: 'run1',
      ifPendingHumanTaskId: 'h1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe(
      '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow) AND (attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow) AND #status = :fromStatus AND orchestratorRunId = :ifOrid AND pendingHumanTaskId = :ifPendingHumanTaskId',
    );
    expect(input.ExpressionAttributeValues).toMatchObject({
      ':fromStatus': 'WAITING',
      ':ifOrid': 'run1',
      ':ifPendingHumanTaskId': 'h1',
    });
  });

  it('getExecutionRecords groups STEER rows', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ sk: 'META' }, { sk: 'STEER#T#st-1' }] });
    const grouped = await store.getExecutionRecords('e1');
    expect(grouped.steering).toHaveLength(1);
  });
});

// ── WP3: unit-of-work promotion data model (docs/v2-parallel.md) ──

describe('unit keys + builders', () => {
  it('UNITPLAN is a singleton SK; UNIT#<slug> per lane (no prefix collision)', () => {
    expect(unitPlanKey('e1')).toEqual({ pk: 'EXEC#e1', sk: 'UNITPLAN' });
    expect(unitKey('e1', 'auth')).toEqual({ pk: 'EXEC#e1', sk: 'UNIT#auth' });
    expect(unitKey('e1', 2, 'auth')).toEqual({ pk: 'EXEC#e1', sk: 'UNIT#S2#auth' });
    expect(unitPrKey('e1', 2, 'auth', 'owner/api')).toEqual({
      pk: 'EXEC#e1',
      sk: 'UNITPR#S2#auth#owner%2Fapi',
    });
    expect(feedbackBatchKey('e1', 2, 'auth', 'b1')).toEqual({
      pk: 'EXEC#e1',
      sk: 'FEEDBACK#S2#auth#b1',
    });
  });

  it('builds section-aware unit PR and feedback rows with independent state projections', () => {
    const pr = buildUnitPrRow({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      repository: 'owner/api',
      provider: 'github',
      sourceBranch: 'unit',
      targetBranch: 'intent',
      now: 'T',
    });
    const feedback = buildFeedbackBatchRow({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      batchId: 'b1',
      comments: [{ id: 'c1', version: 'v1' }],
      requestedBy: 'u1',
      now: 'T',
    });
    expect(pr).toMatchObject({
      sk: 'UNITPR#S2#auth#owner%2Fapi',
      state: 'DRAFT',
      GSI2SK: 'TYPE#UNITPR#STATE#DRAFT#S2#auth#owner%2Fapi',
    });
    expect(feedback).toMatchObject({
      sk: 'FEEDBACK#S2#auth#b1',
      state: 'QUEUED',
      changedFileProvenance: null,
      changedFiles: null,
      GSI2SK: 'TYPE#FEEDBACK#STATE#QUEUED#S2#auth#b1',
    });
  });

  it('buildUnitPlanRow freezes the scheduling snapshot with decision defaults', () => {
    const row = buildUnitPlanRow({
      executionId: 'e1',
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'checkout', dependsOn: ['auth'] },
      ],
      batches: [['auth'], ['checkout']],
      sourceArtifactId: 'art-1',
      producedByStageInstanceId: 'si-units',
      walkingSkeleton: 'auth',
      now: 'T',
    });
    expect(row.sk).toBe('UNITPLAN');
    expect(row.type).toBe('UnitPlan');
    expect(row.unitCount).toBe(2);
    expect(row.skipMatrix).toEqual({});
    expect(row.walkingSkeleton).toBe('auth');
    expect(row.autonomyMode).toBeNull();
    expect(row.GSI2SK).toBe('TYPE#UNITPLAN#STATE#ACTIVE#UNITPLAN');
    expect(row.promotedAt).toBe('T');
  });

  it('buildUnitRow starts a lane PENDING with GSI2 keyed on the lane state', () => {
    const row = buildUnitRow({
      executionId: 'e1',
      slug: 'checkout',
      dependsOn: ['auth', 'catalog'],
      batchIndex: 1,
      now: 'T',
    });
    expect(row.sk).toBe('UNIT#checkout');
    expect(row.type).toBe('Unit');
    expect(row.state).toBe('PENDING');
    expect(row.dependsOn).toEqual(['auth', 'catalog']);
    expect(row.GSI2SK).toBe('TYPE#UNIT#STATE#PENDING#checkout');
    expect(row.branch).toBeNull();
    expect(row.mergedAt).toBeNull();
  });

  it('exports the lane-state and autonomy vocabularies', () => {
    expect(UNIT_STATES).toEqual([
      'PENDING',
      'READY',
      'RUNNING',
      'PR_DRAFT',
      'RECONCILING',
      'PR_READY',
      'ADDRESSING_FEEDBACK',
      'MERGING',
      'MERGED',
      'FAILED',
      'BLOCKED',
    ]);
    expect(CONSTRUCTION_AUTONOMY_MODES).toEqual(['gated', 'autonomous']);
  });
});

describe('unit store methods', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });

  it('putUnitPlan is a plain snapshot put (re-promotion replaces it)', async () => {
    ddb.on(PutCommand).resolves({});
    const row = await store.putUnitPlan({
      executionId: 'e1',
      units: [{ slug: 'auth', dependsOn: [] }],
      batches: [['auth']],
    });
    expect(row.sk).toBe('UNITPLAN');
    const input = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBeUndefined();
  });

  it('section-aware getUnit falls back to the legacy slug-only row', async () => {
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { sk: 'UNIT#auth', slug: 'auth', state: 'MERGED' } });
    await expect(store.getUnit('e1', 2, 'auth')).resolves.toMatchObject({
      sk: 'UNIT#auth',
      state: 'MERGED',
    });
    expect(ddb.commandCalls(GetCommand).map((call) => call.args[0].input.Key.sk)).toEqual([
      'UNIT#S2#auth',
      'UNIT#auth',
    ]);
  });

  it('feedback lifecycle is conditional and replay-safe', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const created = await store.createFeedbackBatch({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      batchId: 'b1',
      comments: [{ id: 'c1', version: 'v1' }],
      requestedBy: 'u1',
    });
    expect(created.created).toBe(true);
    const writes = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems;
    expect(writes).toHaveLength(2);
    expect(writes[0].Put.Item.sk).toBe('FEEDBACK#S2#auth#b1');
    expect(writes[1].Put.Item).toMatchObject({
      sk: expect.stringMatching(/^FEEDBACKCOMMENT#S2#auth#/),
      type: 'FeedbackCommentClaim',
      commentId: 'c1',
      version: 'v1',
      batchId: 'b1',
    });
    expect(
      writes.every((write) => write.Put.ConditionExpression.includes('attribute_not_exists')),
    ).toBe(true);

    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'RUNNING' } });
    await store.updateFeedbackBatch({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      batchId: 'b1',
      state: 'RUNNING',
      fromStates: ['QUEUED'],
    });
    const update = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(update.ConditionExpression).toContain('#state IN (:from0)');
    expect(update.ExpressionAttributeValues[':g2sk']).toBe(
      'TYPE#FEEDBACK#STATE#RUNNING#S2#auth#b1',
    );
  });

  it('reports an overlapping comment claim without pretending the new batch exists', async () => {
    const error = new Error('transaction cancelled');
    error.name = 'TransactionCanceledException';
    ddb.on(TransactWriteCommand).rejects(error);
    ddb.on(GetCommand).resolves({});
    await expect(
      store.createFeedbackBatch({
        executionId: 'e1',
        sectionIndex: 2,
        slug: 'auth',
        batchId: 'b2',
        comments: [{ repository: 'owner/repo', id: 'c1', version: 'v1' }],
        requestedBy: 'u1',
      }),
    ).resolves.toMatchObject({ created: false, conflict: true, item: null });
  });

  it('listUnits queries the exact UNIT# prefix (never matches UNITPLAN)', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ sk: 'UNIT#auth', slug: 'auth' }] });
    const rows = await store.listUnits('e1');
    expect(rows).toHaveLength(1);
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues[':p']).toBe('UNIT#');
  });

  it('binds a PR wait onto the sparse index and claims it with callback ownership', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'PR_READY' } });
    await store.bindUnitPrWait({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      callbackId: 'callback-1',
      runId: 'run-1',
      snapshot: [{ repository: 'owner/api', state: 'open', headSha: 'h1' }],
    });
    const bind = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(bind.ConditionExpression).toContain('#state = :ready');
    expect(bind.ExpressionAttributeValues).toMatchObject({
      ':callbackId': 'callback-1',
      ':runId': 'run-1',
      ':g3pk': 'PR_WAITS',
      ':g3sk': 'EXEC#e1#UNIT#S2#auth',
    });

    await store.claimUnitPrWait({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      callbackId: 'callback-1',
      runId: 'run-1',
      claimId: 'claim-1',
      claimExpiresAt: 'T2',
    });
    const claim = ddb.commandCalls(UpdateCommand)[1].args[0].input;
    expect(claim.ConditionExpression).toContain('prWaitCallbackId = :callbackId');
    expect(claim.ConditionExpression).toContain('prWaitRunId = :runId');
  });

  it('completes a claimed PR wait by removing its callback and sparse projection', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.completeUnitPrWait({
      executionId: 'e1',
      sectionIndex: 2,
      slug: 'auth',
      callbackId: 'callback-1',
      runId: 'run-1',
      claimId: 'claim-1',
      reason: 'merged',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('REMOVE prWaitCallbackId');
    expect(input.UpdateExpression).toContain('GSI3PK, GSI3SK');
    expect(input.ConditionExpression).toContain('prWaitWakeClaimId = :claimId');
  });

  it('queries active executions and PR waits through separate GSI3 partitions', async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await store.listActiveExecutions();
    await store.listUnitPrWaits();
    const [active, waits] = ddb.commandCalls(QueryCommand).map((call) => call.args[0].input);
    expect(active).toMatchObject({
      IndexName: 'GSI3',
      ExpressionAttributeValues: { ':pk': 'ACTIVE_EXECUTIONS' },
    });
    expect(waits).toMatchObject({
      IndexName: 'GSI3',
      ExpressionAttributeValues: { ':pk': 'PR_WAITS' },
    });
  });

  it('publishes and queries tracker synchronization through GSI3', async () => {
    ddb.on(PutCommand).resolves({});
    ddb.on(QueryCommand).resolves({ Items: [] });

    await store.putTrackerSync({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      source: { bindingId: 'tb1', resourceId: '42' },
      pullRequests: [{ provider: 'github', repoId: 'o/r', prNumber: 7 }],
    });
    await store.listTrackerSyncs({ limit: 10 });

    const put = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(put.Item).toMatchObject({
      sk: 'TRACKERSYNC',
      state: 'PR_CREATED',
      GSI3PK: 'TRACKER_SYNCS',
    });
    const query = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(query).toMatchObject({
      IndexName: 'GSI3',
      Limit: 10,
      ExpressionAttributeValues: { ':pk': 'TRACKER_SYNCS' },
    });
  });

  it('paginates tracker synchronization queries up to the requested limit', async () => {
    const cursor = { pk: 'EXEC#e1', sk: 'TRACKERSYNC', GSI3PK: 'TRACKER_SYNCS', GSI3SK: 'CHECK#T' };
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ executionId: 'e1' }], LastEvaluatedKey: cursor })
      .resolvesOnce({ Items: [{ executionId: 'e2' }] });

    await expect(store.listTrackerSyncs({ limit: 3 })).resolves.toEqual([
      { executionId: 'e1' },
      { executionId: 'e2' },
    ]);

    const [first, second] = ddb.commandCalls(QueryCommand).map((call) => call.args[0].input);
    expect(first).toMatchObject({ Limit: 3 });
    expect(first.ExclusiveStartKey).toBeUndefined();
    expect(second).toMatchObject({ Limit: 2, ExclusiveStartKey: cursor });
  });

  it('claims tracker synchronization and removes maintenance projection when terminal', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });

    await store.claimTrackerSync({
      executionId: 'e1',
      claimId: 'claim-1',
      claimExpiresAt: 'T2',
      now: 'T1',
    });
    await store.updateTrackerSync({
      executionId: 'e1',
      claimId: 'claim-1',
      state: 'COMPLETED',
      fields: { attempts: 0 },
    });

    const claim = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(claim.ConditionExpression).toContain('trackerSyncClaimExpiresAt < :now');
    const complete = ddb.commandCalls(UpdateCommand)[1].args[0].input;
    expect(complete.ConditionExpression).toBe('trackerSyncClaimId = :claimId');
    expect(complete.UpdateExpression).toContain('REMOVE trackerSyncClaimId');
    expect(complete.UpdateExpression).toContain('GSI3PK, GSI3SK');
  });

  it('syncUnitRows creates missing lanes, refreshes PENDING/READY, preserves active, reports orphans', async () => {
    // Existing: auth (RUNNING — must be preserved), catalog (PENDING — updated),
    // legacy (PENDING — orphaned: not in the new DAG).
    ddb.on(QueryCommand).resolves({
      Items: [
        { sk: 'UNIT#auth', slug: 'auth', state: 'RUNNING' },
        { sk: 'UNIT#catalog', slug: 'catalog', state: 'PENDING' },
        { sk: 'UNIT#legacy', slug: 'legacy', state: 'PENDING' },
      ],
    });
    ddb.on(PutCommand).resolves({});
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    const res = await store.syncUnitRows({
      executionId: 'e1',
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'catalog', dependsOn: ['auth'] },
        { slug: 'payments', dependsOn: [] },
      ],
      batches: [['auth', 'payments'], ['catalog']],
    });
    expect(res).toEqual({
      created: ['payments'],
      updated: ['catalog'],
      preserved: ['auth'],
      orphaned: ['legacy'],
    });
    // The created row is a fresh PENDING lane in wave 0.
    const put = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(put.Item).toMatchObject({ sk: 'UNIT#payments', state: 'PENDING', batchIndex: 0 });
    // The refreshed row re-derives deps + resets to PENDING.
    const upd = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(upd.Key).toEqual(unitKey('e1', 'catalog'));
    expect(upd.ExpressionAttributeValues[':deps']).toEqual(['auth']);
    expect(upd.ExpressionAttributeValues[':state']).toBe('PENDING');
    // The RUNNING lane was never written.
    const touched = [
      ...ddb.commandCalls(PutCommand).map((c) => c.args[0].input.Item?.sk),
      ...ddb.commandCalls(UpdateCommand).map((c) => c.args[0].input.Key?.sk),
    ];
    expect(touched).not.toContain('UNIT#auth');
  });

  it('updateUnitState CASes on fromStates and re-stamps GSI2; a lost race returns null', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'RUNNING' } });
    await store.updateUnitState({
      executionId: 'e1',
      slug: 'auth',
      state: 'RUNNING',
      fromStates: ['READY'],
      fields: { startedAt: true, sessionId: 's-1', branch: 'ai-dlc/i1--unit-auth' },
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe('#state IN (:from0)');
    expect(input.ExpressionAttributeValues[':from0']).toBe('READY');
    expect(input.ExpressionAttributeValues[':g2sk']).toBe('TYPE#UNIT#STATE#RUNNING#auth');
    expect(input.ExpressionAttributeValues[':f_startedAt']).toBe('T'); // true → now
    expect(input.ExpressionAttributeValues[':f_branch']).toBe('ai-dlc/i1--unit-auth');

    ddb.reset();
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    const lost = await store.updateUnitState({
      executionId: 'e1',
      slug: 'auth',
      state: 'RUNNING',
      fromStates: ['READY'],
    });
    expect(lost).toBeNull();
  });

  it('updateUnitState refuses an unknown lane state', async () => {
    await expect(
      store.updateUnitState({ executionId: 'e1', slug: 'auth', state: 'DONE' }),
    ).rejects.toThrow('invalid unit state');
  });

  it('updateUnitPlanDecisions patches only the supplied decision fields on an existing plan', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { autonomyMode: 'autonomous' } });
    await store.updateUnitPlanDecisions({ executionId: 'e1', autonomyMode: 'autonomous' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.Key).toEqual(unitPlanKey('e1'));
    expect(input.UpdateExpression).toContain('autonomyMode = :am');
    expect(input.UpdateExpression).not.toContain('skipMatrix');
    expect(input.ConditionExpression).toBe('attribute_exists(pk)');
  });

  it('getExecutionRecords groups UNITPLAN + UNIT rows', async () => {
    ddb.on(QueryCommand).resolves({
      Items: [{ sk: 'META' }, { sk: 'UNITPLAN' }, { sk: 'UNIT#auth' }, { sk: 'UNIT#catalog' }],
    });
    const grouped = await store.getExecutionRecords('e1');
    expect(grouped.unitPlan).toEqual({ sk: 'UNITPLAN' });
    expect(grouped.units).toHaveLength(2);
    // UNITPLAN never leaks into the units list.
    expect(grouped.units.map((r) => r.sk)).toEqual(['UNIT#auth', 'UNIT#catalog']);
  });
});

// ── WP4: the unit dimension on stage-scoped rows (docs/v2-parallel.md) ───────
// Every row a unit lane writes must be attributable to its lane; rows written
// outside a lane default to unitSlug null so existing writers are untouched.

describe('unit dimension on row builders', () => {
  const base = { executionId: 'e1', now: 'T' };

  it('defaults unitSlug to null on every stage-scoped builder', () => {
    expect(buildStageRow({ ...base, stageInstanceId: 'si-1' }).unitSlug).toBeNull();
    expect(
      buildEventRow({ ...base, type: 'v2.x', actor: 'engine', eventId: 'ev1' }).unitSlug,
    ).toBeNull();
    expect(buildHumanTaskRow({ ...base, humanTaskId: 'h1', kind: 'question' }).unitSlug).toBeNull();
    expect(buildOutputRow({ ...base, seq: 1, content: 'x' }).unitSlug).toBeNull();
    expect(buildMetricRow({ ...base, metricId: 'm1', metrics: {} }).unitSlug).toBeNull();
    expect(buildMetricRow({ ...base, metricId: 'm1', metrics: {} })).not.toHaveProperty('measured');
    expect(
      buildMetricRow({ ...base, metricId: 'm1', metrics: {}, measured: true, incomplete: true }),
    ).toMatchObject({ measured: true, incomplete: true });
    expect(
      buildSensorRow({
        ...base,
        sensorRunId: 's1',
        sensorId: 'lint',
        kind: 'script',
        severity: 'advisory',
        result: 'PASS',
      }).unitSlug,
    ).toBeNull();
  });

  it('carries unitSlug when supplied', () => {
    expect(buildStageRow({ ...base, stageInstanceId: 'si-1', unitSlug: 'auth' }).unitSlug).toBe(
      'auth',
    );
    expect(
      buildEventRow({ ...base, type: 'v2.x', actor: 'engine', eventId: 'ev1', unitSlug: 'auth' })
        .unitSlug,
    ).toBe('auth');
    expect(
      buildHumanTaskRow({ ...base, humanTaskId: 'h1', kind: 'question', unitSlug: 'auth' })
        .unitSlug,
    ).toBe('auth');
    expect(buildOutputRow({ ...base, seq: 1, content: 'x', unitSlug: 'auth' }).unitSlug).toBe(
      'auth',
    );
    expect(
      buildMetricRow({ ...base, metricId: 'm1', metrics: {}, unitSlug: 'auth' }).unitSlug,
    ).toBe('auth');
    expect(
      buildSensorRow({
        ...base,
        sensorRunId: 's1',
        sensorId: 'lint',
        kind: 'script',
        severity: 'advisory',
        result: 'PASS',
        unitSlug: 'auth',
      }).unitSlug,
    ).toBe('auth');
  });
});

describe('unit dimension through the store', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    let n = 0;
    store = createProcessStore({
      ddb,
      tableName: 'v2-proc',
      clock: () => 'T',
      ids: () => `id-${++n}`,
    });
  });

  it('putStage / appendEvent / createHumanTask persist the lane attribution', async () => {
    ddb.on(PutCommand).resolves({});
    await store.putStage({ executionId: 'e1', stageInstanceId: 'si-1', unitSlug: 'auth' });
    await store.appendEvent({
      executionId: 'e1',
      type: 'v2.stage.running',
      stageInstanceId: 'si-1',
      unitSlug: 'auth',
      actor: 'engine',
      summary: 'x',
    });
    await store.createHumanTask({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      unitSlug: 'auth',
      kind: 'question',
    });
    const items = ddb.commandCalls(PutCommand).map((c) => c.args[0].input.Item);
    expect(items.map((i) => i.unitSlug)).toEqual(['auth', 'auth', 'auth']);
  });

  it('recordMetric / recordSensorRun / appendOutput persist the lane attribution', async () => {
    ddb.on(PutCommand).resolves({});
    ddb.on(UpdateCommand).resolves({ Attributes: { outputSeq: 1 } });
    await store.recordMetric({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      unitSlug: 'auth',
      metrics: { tokensInput: 1 },
    });
    await store.recordSensorRun({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      unitSlug: 'auth',
      sensorId: 'lint',
      kind: 'script',
      severity: 'advisory',
      result: 'PASS',
    });
    await store.appendOutput({
      executionId: 'e1',
      stageInstanceId: 'si-1',
      unitSlug: 'auth',
      content: 'hello',
      display: { type: 'message', title: 'Hello' },
    });
    const items = ddb.commandCalls(PutCommand).map((c) => c.args[0].input.Item);
    expect(items.map((i) => i.unitSlug)).toEqual(['auth', 'auth', 'auth']);
    expect(items.at(-1).display).toEqual({ type: 'message', title: 'Hello' });
  });

  it('omitting unitSlug stays null end-to-end (existing writers untouched)', async () => {
    ddb.on(PutCommand).resolves({});
    await store.appendEvent({
      executionId: 'e1',
      type: 'v2.stage.running',
      stageInstanceId: 'si-1',
      actor: 'engine',
      summary: 'x',
    });
    const item = ddb.commandCalls(PutCommand)[0].args[0].input.Item;
    expect(item.unitSlug).toBeNull();
  });
});

// ── WP5: lane concurrency + autonomy-ladder fields on META ──────────────────

describe('WP5 META fields', () => {
  it('buildExecutionMeta carries maxParallelUnits + constructionAutonomyMode (null defaults)', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'w',
      workflowVersion: 1,
      startedAt: 'T',
    });
    expect(meta.maxParallelUnits).toBeNull();
    expect(meta.constructionAutonomyMode).toBeNull();
    const configured = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      workflowId: 'w',
      workflowVersion: 1,
      startedAt: 'T',
      maxParallelUnits: 3,
      constructionAutonomyMode: 'gated',
    });
    expect(configured.maxParallelUnits).toBe(3);
    expect(configured.constructionAutonomyMode).toBe('gated');
  });

  it('updateExecution stamps a VALID constructionAutonomyMode and rejects garbage', async () => {
    const ddb = mockClient(DynamoDBDocumentClient);
    ddb.on(UpdateCommand).resolves({ Attributes: { constructionAutonomyMode: 'autonomous' } });
    const store = createProcessStore({ ddb, tableName: 't', clock: () => 'T' });
    await store.updateExecution({ executionId: 'e1', constructionAutonomyMode: 'autonomous' });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('constructionAutonomyMode = :cam');
    expect(input.ExpressionAttributeValues[':cam']).toBe('autonomous');
    // A malformed ladder answer must never poison the scheduling mode.
    await expect(
      store.updateExecution({ executionId: 'e1', constructionAutonomyMode: 'yolo' }),
    ).rejects.toThrow('invalid constructionAutonomyMode');
    ddb.restore();
  });
});

// ── Quorum-supported artifact edits (QEDIT rows) ─────────────────────────────

describe('quorum edit rows', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });

  it('quorumEditKey namespaces under the execution partition', () => {
    expect(quorumEditKey('e1', 'qe-1')).toEqual({ pk: 'EXEC#e1', sk: 'QEDIT#qe-1' });
  });

  it('buildQuorumEditRow starts PLANNING with the GSI2 state projection', () => {
    const row = buildQuorumEditRow({
      executionId: 'e1',
      editId: 'qe-1',
      artifactId: 'market-research',
      artifactType: 'competitive-analysis',
      artifactTitle: 'Market research',
      changeDescription: 'Target the EU market',
      requestedBy: 'u1',
      requestedByName: 'Uma',
      now: 'T',
    });
    expect(row.pk).toBe('EXEC#e1');
    expect(row.sk).toBe('QEDIT#qe-1');
    expect(row.GSI2SK).toBe('TYPE#QEDIT#STATE#PLANNING#qe-1');
    expect(row.state).toBe('PLANNING');
    expect(row.plan).toBeNull();
    expect(row.callbackId).toBeNull();
    expect(row.completedAt).toBeNull();
    expect(QUORUM_EDIT_STATES).toContain('AWAITING_APPROVAL');
    expect(QUORUM_EDIT_TERMINAL_STATES).toEqual(['SUCCEEDED', 'FAILED', 'REJECTED', 'CANCELLED']);
  });

  it('createQuorumEdit guards against editId reuse', async () => {
    ddb.on(PutCommand).resolves({});
    await store.createQuorumEdit({
      executionId: 'e1',
      editId: 'qe-1',
      artifactId: 'a1',
      changeDescription: 'x',
    });
    const input = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(input.Item.sk).toBe('QEDIT#qe-1');
    expect(input.ConditionExpression).toContain('attribute_not_exists(pk)');
  });

  it('updateQuorumEdit CASes on fromStates, re-stamps GSI2, and coerces decidedAt:true → now', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { state: 'APPLYING' } });
    await store.updateQuorumEdit({
      executionId: 'e1',
      editId: 'qe-1',
      state: 'APPLYING',
      fromStates: ['AWAITING_APPROVAL'],
      fields: { decidedBy: 'u1', decidedAt: true, approvedArtifactIds: ['a2'] },
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBe('attribute_exists(pk) AND #state IN (:from0)');
    expect(input.ExpressionAttributeValues[':from0']).toBe('AWAITING_APPROVAL');
    expect(input.ExpressionAttributeValues[':g2sk']).toBe('TYPE#QEDIT#STATE#APPLYING#qe-1');
    expect(input.ExpressionAttributeValues[':f_decidedAt']).toBe('T'); // true → now
    expect(input.ExpressionAttributeValues[':f_approvedArtifactIds']).toEqual(['a2']);

    ddb.reset();
    ddb
      .on(UpdateCommand)
      .rejects(Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' }));
    const lost = await store.updateQuorumEdit({
      executionId: 'e1',
      editId: 'qe-1',
      state: 'APPLYING',
      fromStates: ['AWAITING_APPROVAL'],
    });
    expect(lost).toBeNull();
  });

  it('updateQuorumEdit supports a fields-only patch (no state, no GSI re-stamp)', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    await store.updateQuorumEdit({
      executionId: 'e1',
      editId: 'qe-1',
      fields: { plan: { summary: 's', items: [] } },
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).not.toContain(':g2sk');
    expect(input.ExpressionAttributeValues[':f_plan']).toEqual({ summary: 's', items: [] });
  });

  it('updateQuorumEdit refuses an unknown lifecycle state', async () => {
    await expect(
      store.updateQuorumEdit({ executionId: 'e1', editId: 'qe-1', state: 'DONE' }),
    ).rejects.toThrow('invalid quorum edit state');
  });

  it('getExecutionRecords groups QEDIT rows (also with includeOutputs:false)', async () => {
    const rows = [
      { pk: 'EXEC#e1', sk: 'META', type: 'Execution' },
      { pk: 'EXEC#e1', sk: 'QEDIT#qe-1', type: 'QuorumEdit', editId: 'qe-1' },
    ];
    ddb.on(QueryCommand).callsFake((input) => {
      const lo = input.ExpressionAttributeValues[':lo'];
      const hi = input.ExpressionAttributeValues[':hi'];
      if (lo) return { Items: rows.filter((r) => r.sk < lo) };
      if (hi) return { Items: rows.filter((r) => r.sk >= hi) };
      return { Items: rows };
    });
    const records = await store.getExecutionRecords('e1', { includeOutputs: false });
    expect(records.quorumEdits.map((q) => q.editId)).toEqual(['qe-1']);
  });
});

describe('buildExecutionMeta — unpinned row shape', () => {
  it('writes no release or resume fields for an unpinned intent', () => {
    const meta = buildExecutionMeta({
      executionId: 'e1',
      projectId: 'p1',
      intentId: 'i1',
      status: 'RUNNING',
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(meta).not.toHaveProperty('methodologyRelease');
    expect(meta).not.toHaveProperty('resumeRequired');
  });
});

describe('createProcessStore — resume marker', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });

  it('removes the marker instead of writing a null attribute', async () => {
    await store.updateExecution({ executionId: 'e1', resumeRequired: null });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toMatch(/ REMOVE (.*, )?resumeRequired\b/);
    expect(input.UpdateExpression).not.toMatch(/SET .*resumeRequired =/);
  });

  it('sets the marker when one is given', async () => {
    const marker = { humanTaskId: 'h1', callbackId: 'cb-1', answeredAt: 'T' };
    await store.updateExecution({ executionId: 'e1', resumeRequired: marker });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('resumeRequired = :rsr');
    expect(input.ExpressionAttributeValues[':rsr']).toEqual(marker);
  });
});

describe('createProcessStore — repair counter per validation revision', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });

  it('raises the counter only while it is below the target', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: {} });

    await expect(
      store.raiseStageCounter({
        executionId: 'e1',
        stageInstanceId: 'si-1',
        field: 'summaryRepairAttempts',
        to: 2,
      }),
    ).resolves.toBe(true);
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toContain('#f = :to');
    expect(input.ConditionExpression).toBe('attribute_not_exists(#f) OR #f < :to');
    expect(input.ExpressionAttributeValues[':to']).toBe(2);
  });

  it('reports a counter already at the target instead of raising it', async () => {
    ddb
      .on(UpdateCommand)
      .rejects(
        Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' }),
      );

    await expect(
      store.raiseStageCounter({
        executionId: 'e1',
        stageInstanceId: 'si-1',
        field: 'summaryRepairAttempts',
        to: 2,
      }),
    ).resolves.toBe(false);
  });
});

describe('createProcessStore — clearing the resume marker of one gate', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });

  it('clears the marker only while it still names that gate', async () => {
    await store.updateExecution({
      executionId: 'e1',
      resumeRequired: null,
      ifResumeRequiredFor: 'h1',
    });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toContain('resumeRequired.humanTaskId = :ifRrh');
    expect(input.ExpressionAttributeValues[':ifRrh']).toBe('h1');
  });
});

describe('createProcessStore — missing execution id', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  const writes = () =>
    [PutCommand, UpdateCommand, TransactWriteCommand, BatchWriteCommand].flatMap((command) =>
      ddb.commandCalls(command),
    );
  beforeEach(() => {
    ddb.reset();
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    ddb.on(PutCommand).resolves({});
    ddb.on(GetCommand).resolves({});
    ddb.on(QueryCommand).resolves({ Items: [] });
    ddb.on(BatchWriteCommand).resolves({});
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });

  const meta = (executionId) => ({
    executionId,
    projectId: 'p1',
    intentId: 'i1',
    status: 'CREATED',
    workflowId: 'w',
    workflowVersion: 1,
  });
  const missing = [undefined, null, '', ' ', 'undefined', 'null'];

  it.each(missing)('createExecution refuses the id %j and writes nothing', async (executionId) => {
    await expect(store.createExecution(meta(executionId))).rejects.toMatchObject({
      name: 'InvalidExecutionIdError',
      statusCode: 400,
    });
    expect(writes()).toHaveLength(0);
  });

  it.each(missing)('updateExecution refuses the id %j and writes nothing', async (executionId) => {
    await expect(store.updateExecution({ executionId, status: 'RUNNING' })).rejects.toMatchObject({
      name: 'InvalidExecutionIdError',
    });
    expect(writes()).toHaveLength(0);
  });

  it.each(missing)('appendEvent refuses the id %j and writes nothing', async (executionId) => {
    await expect(
      store.appendEvent({ executionId, type: 'STAGE_STARTED', actor: 'system', summary: 's' }),
    ).rejects.toMatchObject({ name: 'InvalidExecutionIdError' });
    expect(writes()).toHaveLength(0);
  });

  it.each(missing)(
    'updateStageState refuses the id %j in its transaction and writes nothing',
    async (executionId) => {
      ddb.on(GetCommand).resolves({ Item: { projectId: 'p1', startedAt: 'T' } });
      await expect(
        store.updateStageState({
          executionId,
          stageInstanceId: 's1',
          state: 'FAILED',
          ownership: { orchestratorRunId: 'run1', stageCallbackId: 'cb1', stageInstanceId: 's1' },
        }),
      ).rejects.toMatchObject({ name: 'InvalidExecutionIdError' });
      expect(writes()).toHaveLength(0);
    },
  );

  it('still writes a real execution id', async () => {
    await store.createExecution(meta('e1'));
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it('does not block reads for an unknown id', async () => {
    await expect(store.getExecution(undefined)).resolves.toBeNull();
    expect(ddb.commandCalls(GetCommand)).toHaveLength(1);
  });

  it('lets deleteExecution clean up an orphan partition', async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { pk: 'EXEC#undefined', sk: 'META' },
        { pk: 'EXEC#undefined', sk: 'EVENT#T#e1' },
      ],
    });
    await store.deleteExecution('undefined');
    const deleted = ddb
      .commandCalls(BatchWriteCommand)
      .flatMap((call) => Object.values(call.args[0].input.RequestItems).flat());
    expect(deleted).toEqual([
      { DeleteRequest: { Key: { pk: 'EXEC#undefined', sk: 'EVENT#T#e1' } } },
    ]);
  });
});

describe('createProcessStore — native workspace record', () => {
  // The other suites of this file replace `send` on the DocumentClient class
  // (mockClient), which also covers the client of the table helper. Only
  // DynamoDB evaluates the condition of this write, so this suite sends through
  // the base client's `send`, which the mock leaves alone.
  const baseSend = Object.getPrototypeOf(DynamoDBDocumentClient.prototype).send;
  const ddb = { send: vi.fn((command) => baseSend.call(tableClient, command)) };
  const SHA1 = '0123456789abcdef0123456789abcdef01234567';
  const SHA256 = `${SHA1}${'89abcdef'.repeat(3)}`;
  const PREPARED = '2026-12-02T10:00:00.000Z';
  const LATER = '2026-12-02T11:00:00.000Z';
  const REPOS = [
    { repo: 'acme/api', startCommit: SHA1 },
    { repo: 'acme/web', startCommit: SHA256 },
  ];
  let time;
  let store;
  let tableName;

  beforeAll(async () => {
    requireDynamoDbLocal();
    tableName = await createAuthTable('native-workspace');
    store = createProcessStore({ ddb, tableName, clock: () => time });
  });
  afterAll(cleanup);
  beforeEach(() => {
    time = PREPARED;
  });

  const execution = (executionId, extra = {}) => ({
    executionId,
    projectId: 'p1',
    intentId: executionId,
    status: 'RUNNING',
    repos: ['acme/api', 'acme/web'],
    ...extra,
  });
  const native = (executionId) => execution(executionId, { engine: NATIVE_ENGINE });
  const stored = (executionId) => store.getExecution(executionId, { consistentRead: true });

  it('records the start commits of a native execution and returns the row', async () => {
    await store.createExecution(native('e-record'));
    time = LATER;
    const row = await store.recordNativeWorkspace({
      executionId: 'e-record',
      repos: [{ ...REPOS[0], branch: 'main' }, REPOS[1]],
    });
    expect(row).toMatchObject({ executionId: 'e-record', engine: NATIVE_ENGINE, updatedAt: LATER });
    expect(row.nativeWorkspace).toEqual({ repos: REPOS, preparedAt: LATER });
    expect(await stored('e-record')).toEqual(row);
  });

  it('stores null for a repository without any commit', async () => {
    await store.createExecution(native('e-empty'));
    const row = await store.recordNativeWorkspace({
      executionId: 'e-empty',
      repos: [REPOS[0], { repo: 'acme/web', startCommit: null }],
    });
    expect(row.nativeWorkspace.repos[1]).toEqual({ repo: 'acme/web', startCommit: null });
  });

  it('refuses a second record and keeps the first', async () => {
    await store.createExecution(native('e-twice'));
    const first = await store.recordNativeWorkspace({ executionId: 'e-twice', repos: REPOS });
    time = LATER;
    await expect(
      store.recordNativeWorkspace({
        executionId: 'e-twice',
        repos: [
          { repo: 'acme/api', startCommit: SHA256 },
          { repo: 'acme/web', startCommit: null },
        ],
      }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(await stored('e-twice')).toEqual(first);
  });

  // The launch in which the runtime read the row before it set the workspace
  // up. Start names a new one on the row with every launch.
  describe('for a launch', () => {
    const LAUNCH = 'intent-e-checkouts-0123456789abcdef';
    const NEXT_LAUNCH = 'intent-e-checkouts-fedcba9876543210';
    const createdIn = async (executionId, durableExecutionName) => {
      await store.createExecution(native(executionId));
      if (durableExecutionName !== undefined) {
        await store.updateExecution({ executionId, durableExecutionName });
      }
      return stored(executionId);
    };

    it('records the checkouts while the row names that launch', async () => {
      const before = await createdIn('e-checkouts-launch', LAUNCH);
      time = LATER;
      const row = await store.recordNativeWorkspace({
        executionId: 'e-checkouts-launch',
        repos: REPOS,
        ifDurableExecutionName: LAUNCH,
      });
      expect(row).toEqual({
        ...before,
        updatedAt: LATER,
        nativeWorkspace: { repos: REPOS, preparedAt: LATER },
      });
      expect(await stored('e-checkouts-launch')).toEqual(row);
    });

    it.each([
      ['names another launch', NEXT_LAUNCH],
      ['names none', undefined],
      ['names a launch of null', null],
    ])('refuses them on a row that %s, and leaves the row alone', async (_label, named) => {
      const executionId = `e-checkouts-not-${named ?? String(named)}`;
      const before = await createdIn(executionId, named);
      time = LATER;
      await expect(
        store.recordNativeWorkspace({
          executionId,
          repos: REPOS,
          ifDurableExecutionName: LAUNCH,
        }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      const after = await stored(executionId);
      expect(after).toEqual(before);
      expect(after).not.toHaveProperty('nativeWorkspace');
    });

    it('still refuses a second record in the same launch', async () => {
      await createdIn('e-checkouts-launch-twice', LAUNCH);
      const record = () =>
        store.recordNativeWorkspace({
          executionId: 'e-checkouts-launch-twice',
          repos: REPOS,
          ifDurableExecutionName: LAUNCH,
        });
      const first = await record();
      time = LATER;
      await expect(record()).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      expect(await stored('e-checkouts-launch-twice')).toEqual(first);
    });

    it('asks for no launch of a caller that names none, as a runtime from before', async () => {
      const before = await createdIn('e-checkouts-no-launch', NEXT_LAUNCH);
      ddb.send.mockClear();
      const row = await store.recordNativeWorkspace({
        executionId: 'e-checkouts-no-launch',
        repos: REPOS,
      });
      expect(row).toEqual({ ...before, nativeWorkspace: { repos: REPOS, preparedAt: PREPARED } });
      const [write] = ddb.send.mock.calls.map(([command]) => command.input);
      expect(write.ConditionExpression).toBe(
        'attribute_exists(pk) AND #engine = :native AND attribute_not_exists(nativeWorkspace)',
      );
      expect(write.ExpressionAttributeValues).not.toHaveProperty(':launch');
    });

    it.each([
      ['an empty launch', ''],
      ['a launch of null', null],
      ['a launch that is no string', 7],
    ])('throws on %s before any write', async (_label, ifDurableExecutionName) => {
      ddb.send.mockClear();
      await expect(
        store.recordNativeWorkspace({
          executionId: 'e-checkouts-invalid',
          repos: REPOS,
          ifDurableExecutionName,
        }),
      ).rejects.toThrow('ifDurableExecutionName must be a non-empty string or absent');
      expect(ddb.send).not.toHaveBeenCalled();
    });
  });

  it('refuses a platform execution and writes nothing', async () => {
    await store.createExecution(execution('e-platform'));
    const before = await stored('e-platform');
    time = LATER;
    await expect(
      store.recordNativeWorkspace({ executionId: 'e-platform', repos: REPOS }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    const after = await stored('e-platform');
    expect(after).toEqual(before);
    expect(after).not.toHaveProperty('nativeWorkspace');
  });

  it('refuses an execution that does not exist and creates no row', async () => {
    await expect(
      store.recordNativeWorkspace({ executionId: 'e-absent', repos: REPOS }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(await stored('e-absent')).toBeNull();
  });

  it('refuses a missing execution id like every other write', async () => {
    await expect(
      store.recordNativeWorkspace({ executionId: undefined, repos: REPOS }),
    ).rejects.toMatchObject({ name: 'InvalidExecutionIdError' });
    expect(await stored(undefined)).toBeNull();
  });

  it.each([
    ['no repository', []],
    ['repositories that are not a list', { repo: 'acme/api', startCommit: SHA1 }],
    ['an entry that is not an object', [null]],
    ['an abbreviated commit id', [{ repo: 'acme/api', startCommit: SHA1.slice(0, 7) }]],
    ['an upper-case commit id', [{ repo: 'acme/api', startCommit: SHA1.toUpperCase() }]],
    ['a branch name for a commit id', [{ repo: 'acme/api', startCommit: 'main' }]],
    ['no commit id', [{ repo: 'acme/api' }]],
    ['an empty repository id', [{ repo: '', startCommit: SHA1 }]],
    ['a repository named twice', [REPOS[0], { repo: 'acme/api', startCommit: null }]],
  ])('throws on %s before any write', async (_label, repos) => {
    ddb.send.mockClear();
    await expect(store.recordNativeWorkspace({ executionId: 'e-invalid', repos })).rejects.toThrow(
      /^(repos|repo|startCommit) /,
    );
    expect(ddb.send).not.toHaveBeenCalled();
  });

  describe('the methodology install record', () => {
    const SOURCES = [
      { repository: 'https://github.com/awslabs/aidlc-workflows', ref: 'v2.11.5', commit: SHA1 },
      { provider: 'github', repository: 'acme/aidlc-plugin', ref: null, commit: SHA256 },
    ];
    const INSTALL = { id: 'aidlc', version: '2.11.5', sources: SOURCES };
    const installWith = (source) => ({ ...INSTALL, sources: [{ ...SOURCES[0], ...source }] });

    // A native execution whose checkouts are recorded: the only row the
    // install record is written to.
    const prepared = async (executionId) => {
      await store.createExecution(native(executionId));
      return store.recordNativeWorkspace({ executionId, repos: REPOS });
    };

    it('records the install once the checkouts are recorded and returns the row', async () => {
      const before = await prepared('e-install');
      time = LATER;
      const row = await store.recordNativeInstall({ executionId: 'e-install', install: INSTALL });
      expect(row).toEqual({
        ...before,
        updatedAt: LATER,
        nativeInstall: { ...INSTALL, installedAt: LATER },
      });
      expect(await stored('e-install')).toEqual(row);
    });

    it('refuses a second record and keeps the first', async () => {
      await prepared('e-install-twice');
      const first = await store.recordNativeInstall({
        executionId: 'e-install-twice',
        install: INSTALL,
      });
      time = LATER;
      await expect(
        store.recordNativeInstall({
          executionId: 'e-install-twice',
          install: { ...INSTALL, version: '2.11.6', sources: [SOURCES[0]] },
        }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      expect(await stored('e-install-twice')).toEqual(first);
    });

    // The launch in which the runtime read the setting it installed. Start
    // names a new one on the row with every launch.
    describe('for a launch', () => {
      const LAUNCH = 'intent-e-install-0123456789abcdef';
      const NEXT_LAUNCH = 'intent-e-install-fedcba9876543210';
      const preparedIn = async (executionId, durableExecutionName) => {
        await prepared(executionId);
        if (durableExecutionName !== undefined) {
          await store.updateExecution({ executionId, durableExecutionName });
        }
        return stored(executionId);
      };

      it('records the install while the row names that launch', async () => {
        const before = await preparedIn('e-install-launch', LAUNCH);
        time = LATER;
        const row = await store.recordNativeInstall({
          executionId: 'e-install-launch',
          install: INSTALL,
          ifDurableExecutionName: LAUNCH,
        });
        expect(row).toEqual({
          ...before,
          updatedAt: LATER,
          nativeInstall: { ...INSTALL, installedAt: LATER },
        });
        expect(await stored('e-install-launch')).toEqual(row);
      });

      it.each([
        ['names another launch', NEXT_LAUNCH],
        ['names none', undefined],
        ['names a launch of null', null],
      ])('refuses it on a row that %s, and leaves the row alone', async (_label, named) => {
        const executionId = `e-install-not-${named ?? String(named)}`;
        const before = await preparedIn(executionId, named);
        time = LATER;
        await expect(
          store.recordNativeInstall({
            executionId,
            install: INSTALL,
            ifDurableExecutionName: LAUNCH,
          }),
        ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
        const after = await stored(executionId);
        expect(after).toEqual(before);
        expect(after).not.toHaveProperty('nativeInstall');
      });

      it('still refuses a second record in the same launch', async () => {
        await preparedIn('e-install-launch-twice', LAUNCH);
        const record = () =>
          store.recordNativeInstall({
            executionId: 'e-install-launch-twice',
            install: INSTALL,
            ifDurableExecutionName: LAUNCH,
          });
        const first = await record();
        time = LATER;
        await expect(record()).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
        expect(await stored('e-install-launch-twice')).toEqual(first);
      });

      it.each([
        ['an empty launch', ''],
        ['a launch of null', null],
        ['a launch that is no string', 7],
      ])('throws on %s before any write', async (_label, ifDurableExecutionName) => {
        ddb.send.mockClear();
        await expect(
          store.recordNativeInstall({
            executionId: 'e-install-invalid',
            install: INSTALL,
            ifDurableExecutionName,
          }),
        ).rejects.toThrow('ifDurableExecutionName must be a non-empty string or absent');
        expect(ddb.send).not.toHaveBeenCalled();
      });
    });

    it('refuses a platform execution and writes nothing', async () => {
      await store.createExecution(execution('e-install-platform'));
      // The store never gives a platform execution the workspace record, so it
      // is put on the row directly: the engine alone must refuse the install.
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: executionMetaKey('e-install-platform'),
          UpdateExpression: 'SET nativeWorkspace = :workspace',
          ExpressionAttributeValues: { ':workspace': { repos: REPOS, preparedAt: PREPARED } },
        }),
      );
      const before = await stored('e-install-platform');
      expect(before.nativeWorkspace.repos).toEqual(REPOS);
      time = LATER;
      await expect(
        store.recordNativeInstall({ executionId: 'e-install-platform', install: INSTALL }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      const after = await stored('e-install-platform');
      expect(after).toEqual(before);
      expect(after).not.toHaveProperty('nativeInstall');
    });

    it('refuses a native execution whose checkouts are not recorded', async () => {
      await store.createExecution(native('e-install-early'));
      const before = await stored('e-install-early');
      time = LATER;
      await expect(
        store.recordNativeInstall({ executionId: 'e-install-early', install: INSTALL }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      const after = await stored('e-install-early');
      expect(after).toEqual(before);
      expect(after).not.toHaveProperty('nativeInstall');
    });

    it('refuses an execution that does not exist and creates no row', async () => {
      await expect(
        store.recordNativeInstall({ executionId: 'e-install-absent', install: INSTALL }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      expect(await stored('e-install-absent')).toBeNull();
    });

    it.each([
      ['no install', undefined],
      ['an install that is not an object', [INSTALL]],
      ['an unknown key', { ...INSTALL, installedAt: PREPARED }],
      ['an unknown key in a source', installWith({ branch: 'main' })],
      ['an id with upper case', { ...INSTALL, id: 'AIDLC' }],
      ['an empty id', { ...INSTALL, id: '' }],
      ['an over-long id', { ...INSTALL, id: 'a'.repeat(65) }],
      ['no version', { id: INSTALL.id, sources: SOURCES }],
      ['an over-long version', { ...INSTALL, version: '1'.repeat(101) }],
      ['a version with a control character', { ...INSTALL, version: '2.11.5\n' }],
      ['no sources', { ...INSTALL, sources: [] }],
      ['sources that are not a list', { ...INSTALL, sources: SOURCES[0] }],
      ['too many sources', { ...INSTALL, sources: Array(51).fill(SOURCES[0]) }],
      ['a source that is not an object', { ...INSTALL, sources: [null] }],
      ['an empty provider', installWith({ provider: '' })],
      ['a provider that is not a string', installWith({ provider: null })],
      ['an empty repository', installWith({ repository: '' })],
      ['an over-long repository', installWith({ repository: 'r'.repeat(501) })],
      ['a ref with a space', installWith({ ref: 'release 1' })],
      ['a ref with a control character', installWith({ ref: 'main\u0000' })],
      ['an empty ref', installWith({ ref: '' })],
      ['an over-long ref', installWith({ ref: 'r'.repeat(256) })],
      ['no ref', { ...INSTALL, sources: [{ repository: 'acme/aidlc', commit: SHA1 }] }],
      ['an abbreviated commit id', installWith({ commit: SHA1.slice(0, 7) })],
      ['an upper-case commit id', installWith({ commit: SHA1.toUpperCase() })],
      ['no commit id', installWith({ commit: null })],
    ])('throws on %s before any write', async (_label, install) => {
      ddb.send.mockClear();
      await expect(
        store.recordNativeInstall({ executionId: 'e-install-invalid', install }),
      ).rejects.toThrow(
        /^(install|id|version|sources|source|provider|repository|ref|commit) must /,
      );
      expect(ddb.send).not.toHaveBeenCalled();
    });

    it('accepts every part at its limit', async () => {
      await prepared('e-install-limits');
      const install = {
        id: 'a'.repeat(64),
        version: 'v'.repeat(100),
        sources: Array.from({ length: 50 }, (_unused, index) => ({
          repository: `${'r'.repeat(497)}${String(index).padStart(3, '0')}`,
          ref: 'r'.repeat(255),
          commit: SHA256,
        })),
      };
      const row = await store.recordNativeInstall({ executionId: 'e-install-limits', install });
      expect(row.nativeInstall).toEqual({ ...install, installedAt: PREPARED });
    });
  });

  describe('the conversation record', () => {
    const OPUS = 'claude-opus-4-5';
    const HAIKU = 'claude-haiku-4-5';
    const CONVERSATION = {
      cli: 'claude',
      sessionId: '3f6c1a52-9d1e-4b7a-8c55-0e2f4a6b7c8d',
      usageTotals: {
        [OPUS]: { tokensInput: 120, tokensOutput: 40, tokensCacheRead: 900 },
        [HAIKU]: { tokensInput: 7 },
      },
    };
    const SAMPLES = [
      { metrics: { tokensInput: 120, tokensOutput: 40 }, resolvedModel: OPUS, measured: true },
      { metrics: { tokensInput: 7 }, resolvedModel: HAIKU, measured: true, incomplete: true },
    ];
    // The time the runtime measured the turn's usage at, before the write.
    const RECORDED = '2026-12-02T09:59:30.000Z';
    const NEXT_RECORDED = '2026-12-02T10:59:30.000Z';
    const turn = (executionId, extra = {}) => ({
      executionId,
      conversation: CONVERSATION,
      samples: SAMPLES,
      requestId: 'req-1',
      recordedAt: RECORDED,
      ...extra,
    });
    const withTotals = (usageTotals) => ({ ...CONVERSATION, usageTotals });
    const record = (conversation, extra = {}) =>
      store.recordNativeConversation({ executionId: 'e-conv-invalid', conversation, ...extra });

    // A native execution whose methodology is installed: the only row the
    // conversation record is written to.
    const installed = async (executionId) => {
      await store.createExecution(native(executionId));
      await store.recordNativeWorkspace({ executionId, repos: REPOS });
      return store.recordNativeInstall({
        executionId,
        install: {
          id: 'aidlc',
          version: '2.11.5',
          sources: [{ repository: 'acme/aidlc', ref: null, commit: SHA1 }],
        },
      });
    };
    const metricRows = async (executionId) =>
      (await store.getExecutionRecords(executionId, { consistentRead: true })).metrics;

    it('records the conversation of an installed execution with the time of the write', async () => {
      const before = await installed('e-conv');
      time = LATER;
      const rows = await store.recordNativeConversation({
        executionId: 'e-conv',
        conversation: CONVERSATION,
      });
      expect(rows).toEqual([]);
      expect(await stored('e-conv')).toEqual({
        ...before,
        updatedAt: LATER,
        nativeConversation: { ...CONVERSATION, updatedAt: LATER },
      });
      expect(await metricRows('e-conv')).toEqual([]);
    });

    it('accepts a conversation without any usage yet', async () => {
      await installed('e-conv-unused');
      await store.recordNativeConversation({
        executionId: 'e-conv-unused',
        conversation: withTotals({}),
      });
      expect((await stored('e-conv-unused')).nativeConversation).toEqual({
        ...withTotals({}),
        updatedAt: PREPARED,
      });
    });

    it('replaces the record on every turn and for a new conversation', async () => {
      const before = await installed('e-conv-replaced');
      await store.recordNativeConversation({
        executionId: 'e-conv-replaced',
        conversation: CONVERSATION,
      });
      time = LATER;
      const next = {
        cli: 'claude',
        sessionId: '9b2d7e10-5a44-4f0c-b1d3-6e8f0a1c2d3e',
        usageTotals: { [OPUS]: { tokensInput: 15 } },
      };
      await store.recordNativeConversation({
        executionId: 'e-conv-replaced',
        conversation: next,
      });
      // Nothing of the first conversation is kept, the other records are.
      expect(await stored('e-conv-replaced')).toEqual({
        ...before,
        updatedAt: LATER,
        nativeConversation: { ...next, updatedAt: LATER },
      });
    });

    it('writes the samples of the turn with the totals, on no stage', async () => {
      await installed('e-conv-usage');
      time = LATER;
      const rows = await store.recordNativeConversation(turn('e-conv-usage'));
      expect(rows).toMatchObject([
        {
          executionId: 'e-conv-usage',
          sk: `METRIC#${RECORDED}#req-1-0`,
          metricId: 'req-1-0',
          stageInstanceId: null,
          unitSlug: null,
          sectionIndex: null,
          resolvedModel: OPUS,
          creditRate: null,
          measured: true,
          metrics: SAMPLES[0].metrics,
          timestamp: RECORDED,
        },
        {
          sk: `METRIC#${RECORDED}#req-1-1`,
          metricId: 'req-1-1',
          stageInstanceId: null,
          resolvedModel: HAIKU,
          measured: true,
          incomplete: true,
          metrics: SAMPLES[1].metrics,
          timestamp: RECORDED,
        },
      ]);
      expect(rows[0]).not.toHaveProperty('incomplete');
      expect(await metricRows('e-conv-usage')).toEqual(rows);
      // The record carries the store's time, not the one the samples name.
      expect(await stored('e-conv-usage')).toMatchObject({
        updatedAt: LATER,
        nativeConversation: { ...CONVERSATION, updatedAt: LATER },
      });
    });

    it('stamps the samples with the time of the call when the write names none', async () => {
      await installed('e-conv-unnamed');
      time = LATER;
      const rows = await store.recordNativeConversation(
        turn('e-conv-unnamed', { recordedAt: undefined }),
      );
      expect(rows.map((row) => row.timestamp)).toEqual([LATER, LATER]);
      expect(await metricRows('e-conv-unnamed')).toEqual(rows);
    });

    it('returns the rows of a repeated write and counts no sample twice', async () => {
      await installed('e-conv-repeat');
      const rows = await store.recordNativeConversation(turn('e-conv-repeat'));
      const recorded = await stored('e-conv-repeat');
      time = LATER;
      expect(await store.recordNativeConversation(turn('e-conv-repeat'))).toEqual(rows);
      expect(await metricRows('e-conv-repeat')).toEqual(rows);
      expect(await stored('e-conv-repeat')).toEqual(recorded);
    });

    it('keeps the totals of a later turn when an earlier write is repeated', async () => {
      await installed('e-conv-late');
      const first = await store.recordNativeConversation(turn('e-conv-late'));
      time = LATER;
      const later = withTotals({ [OPUS]: { tokensInput: 300, tokensOutput: 90 } });
      const second = await store.recordNativeConversation(
        turn('e-conv-late', {
          conversation: later,
          samples: [{ metrics: { tokensInput: 180 }, resolvedModel: OPUS, measured: true }],
          requestId: 'req-2',
          recordedAt: NEXT_RECORDED,
        }),
      );
      expect(await store.recordNativeConversation(turn('e-conv-late'))).toEqual(first);
      expect(await metricRows('e-conv-late')).toEqual([...first, ...second]);
      expect((await stored('e-conv-late')).nativeConversation).toEqual({
        ...later,
        updatedAt: LATER,
      });
    });

    it('refuses a write that shares only some of its samples with one that landed', async () => {
      await installed('e-conv-partial');
      const rows = await store.recordNativeConversation(
        turn('e-conv-partial', { samples: [SAMPLES[0]] }),
      );
      const recorded = await stored('e-conv-partial');
      time = LATER;
      await expect(
        store.recordNativeConversation(
          turn('e-conv-partial', {
            conversation: withTotals({ [OPUS]: { tokensInput: 999 } }),
          }),
        ),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      expect(await metricRows('e-conv-partial')).toEqual(rows);
      expect(await stored('e-conv-partial')).toEqual(recorded);
    });

    it.each([
      [
        'a platform execution',
        'e-conv-platform',
        async (executionId) => {
          await store.createExecution(execution(executionId));
          // The store never gives a platform execution the native records, so
          // they are put on the row directly: the engine alone must refuse it.
          await ddb.send(
            new UpdateCommand({
              TableName: tableName,
              Key: executionMetaKey(executionId),
              UpdateExpression: 'SET nativeWorkspace = :workspace, nativeInstall = :install',
              ExpressionAttributeValues: {
                ':workspace': { repos: REPOS, preparedAt: PREPARED },
                ':install': { id: 'aidlc', version: '2.11.5', sources: [], installedAt: PREPARED },
              },
            }),
          );
        },
      ],
      [
        'a native execution whose methodology is not installed',
        'e-conv-early',
        async (executionId) => {
          await store.createExecution(native(executionId));
          await store.recordNativeWorkspace({ executionId, repos: REPOS });
        },
      ],
      ['an execution that does not exist', 'e-conv-absent', async () => {}],
    ])('refuses %s and writes neither the record nor a sample', async (_label, id, prepare) => {
      await prepare(id);
      const before = await stored(id);
      time = LATER;
      for (const write of [turn(id), turn(id, { samples: [] })]) {
        await expect(store.recordNativeConversation(write)).rejects.toMatchObject({
          name: 'ConditionalCheckFailedException',
        });
      }
      expect(await stored(id)).toEqual(before);
      expect(before ?? {}).not.toHaveProperty('nativeConversation');
      expect(await metricRows(id)).toEqual([]);
    });

    it('refuses a missing execution id like every other write', async () => {
      await expect(store.recordNativeConversation(turn(undefined))).rejects.toMatchObject({
        name: 'InvalidExecutionIdError',
      });
      expect(await stored(undefined)).toBeNull();
    });

    it('rethrows a failure that is not a refused condition', async () => {
      ddb.send.mockRejectedValueOnce(
        Object.assign(new Error('slow'), { name: 'ThrottlingException' }),
      );
      await expect(store.recordNativeConversation(turn('e-conv-throttled'))).rejects.toMatchObject({
        name: 'ThrottlingException',
      });
    });

    it.each([
      ['no conversation', undefined],
      ['a conversation that is not an object', [CONVERSATION]],
      ['an unknown key', { ...CONVERSATION, updatedAt: PREPARED }],
      ['no CLI', { sessionId: CONVERSATION.sessionId, usageTotals: {} }],
      ['no session id', { cli: 'claude', usageTotals: {} }],
      ['no usage totals', { cli: 'claude', sessionId: CONVERSATION.sessionId }],
      ['a CLI with upper case', { ...CONVERSATION, cli: 'Claude' }],
      ['a CLI that starts with a digit', { ...CONVERSATION, cli: '1claude' }],
      ['an empty CLI', { ...CONVERSATION, cli: '' }],
      ['an over-long CLI', { ...CONVERSATION, cli: 'c'.repeat(33) }],
      ['a CLI that is not a string', { ...CONVERSATION, cli: ['claude'] }],
      ['an empty session id', { ...CONVERSATION, sessionId: '' }],
      ['a session id with a space', { ...CONVERSATION, sessionId: 'session 1' }],
      ['a session id with a path', { ...CONVERSATION, sessionId: '../session' }],
      ['a session id that starts with "-"', { ...CONVERSATION, sessionId: '-resume' }],
      ['a session id that ends with a line break', { ...CONVERSATION, sessionId: 'session\n' }],
      ['an over-long session id', { ...CONVERSATION, sessionId: 's'.repeat(129) }],
      ['a session id that is not a string', { ...CONVERSATION, sessionId: 7 }],
      ['usage totals that are a list', withTotals([{ tokensInput: 1 }])],
      ['usage totals of null', withTotals(null)],
      [
        'too many models',
        withTotals(
          Object.fromEntries(Array.from({ length: 51 }, (_unused, index) => [`m${index}`, {}])),
        ),
      ],
      ['an empty model name', withTotals({ '': { tokensInput: 1 } })],
      ['an over-long model name', withTotals({ ['m'.repeat(201)]: { tokensInput: 1 } })],
      ['the totals of a model as a list', withTotals({ [OPUS]: [1] })],
      ['the totals of a model as a number', withTotals({ [OPUS]: 1 })],
      ['the totals of a model as null', withTotals({ [OPUS]: null })],
      ['a negative number', withTotals({ [OPUS]: { tokensInput: -1 } })],
      ['a number that is not finite', withTotals({ [OPUS]: { tokensInput: Infinity } })],
      ['a number that is NaN', withTotals({ [OPUS]: { tokensInput: NaN } })],
      ['a number given as text', withTotals({ [OPUS]: { tokensInput: '1' } })],
      [
        'too many metrics for a model',
        withTotals({
          [OPUS]: Object.fromEntries(
            Array.from({ length: 21 }, (_unused, index) => [`metric${index}`, 1]),
          ),
        }),
      ],
      ['an empty metric name', withTotals({ [OPUS]: { '': 1 } })],
      ['an over-long metric name', withTotals({ [OPUS]: { ['t'.repeat(201)]: 1 } })],
    ])('throws on %s before any write', async (_label, conversation) => {
      ddb.send.mockClear();
      await expect(record(conversation)).rejects.toThrow(
        /^(conversation|cli|sessionId|usageTotals) must /,
      );
      expect(ddb.send).not.toHaveBeenCalled();
    });

    it.each([
      ['more than 20 samples', { samples: Array(21).fill(SAMPLES[0]), requestId: 'req-1' }],
      ['samples that are not a list', { samples: SAMPLES[0], requestId: 'req-1' }],
      ['samples of null', { samples: null, requestId: 'req-1' }],
      ['samples without a request id', { samples: SAMPLES }],
      ['samples with an empty request id', { samples: SAMPLES, requestId: '' }],
      ['samples with a request id that is not a string', { samples: SAMPLES, requestId: 7 }],
    ])('throws on %s before any write', async (_label, extra) => {
      ddb.send.mockClear();
      await expect(record(CONVERSATION, { recordedAt: RECORDED, ...extra })).rejects.toThrow(
        /^(samples|requestId) must /,
      );
      expect(ddb.send).not.toHaveBeenCalled();
    });

    it('accepts every part at its limit', async () => {
      await installed('e-conv-limits');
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
      const rows = await store.recordNativeConversation({
        executionId: 'e-conv-limits',
        conversation,
        samples: Array(20).fill(SAMPLES[0]),
        requestId: 'r'.repeat(36),
        recordedAt: RECORDED,
      });
      expect(rows).toHaveLength(20);
      // Read back in key order, where the sample index sorts as text.
      expect(await metricRows('e-conv-limits')).toEqual(
        rows.toSorted((a, b) => (a.sk < b.sk ? -1 : 1)),
      );
      expect((await stored('e-conv-limits')).nativeConversation).toEqual({
        ...conversation,
        updatedAt: PREPARED,
      });
    });
  });

  // Start captures the methodology of the space onto the row, as it captures
  // the sandbox policy: in the conditional first launch, and its rollback
  // takes it off again. An intent follows its space until its methodology is
  // installed, so a launch that starts the intent again captures it anew
  // while the row records no install.
  describe('the methodology an intent is started with', () => {
    const NOT_A_LAUNCH =
      'The methodology of a native intent can only be captured during a conditional launch';
    const DEFAULT = { id: 'aidlc', settings: null };
    const FORK = {
      id: 'aidlc',
      settings: { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3', plugins: [] },
    };
    const draft = (executionId) =>
      store.createExecution({ ...native(executionId), status: 'DRAFT' });
    const launch = (executionId, nativeMethodology, more = {}) =>
      store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: 'DRAFT',
        nativeMethodology,
        ...more,
      });
    const rollBack = (executionId, more = {}) =>
      store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'DRAFT',
        fromStatus: 'CREATED',
        nativeMethodology: null,
        ...more,
      });

    it.each([
      ['the default of the methodology', DEFAULT],
      ['settings of the space', FORK],
    ])('captures %s in the first launch and returns the row', async (_label, captured) => {
      const executionId = `e-capture-${captured.settings ? 'fork' : 'default'}`;
      await draft(executionId);
      time = LATER;
      const row = await launch(executionId, captured);
      expect(row).toMatchObject({ status: 'CREATED', updatedAt: LATER });
      expect(row.nativeMethodology).toEqual(captured);
      expect(await stored(executionId)).toEqual(row);
    });

    it('removes it in the rollback of that launch, so the draft follows its space again', async () => {
      await draft('e-rollback');
      const before = await stored('e-rollback');
      await launch('e-rollback', FORK);
      const row = await rollBack('e-rollback');
      expect(row.status).toBe('DRAFT');
      expect(row).not.toHaveProperty('nativeMethodology');
      expect(await stored('e-rollback')).toEqual({ ...before, GSI1SK: row.GSI1SK });
    });

    // The write of Start: it pins the credential in the same update, which
    // makes the update one item of a transaction.
    it('is captured and removed in the transaction that pins the credential', async () => {
      await draft('e-transaction');
      const pinned = {
        agentCli: 'claude',
        credentialBinding: { provider: 'bedrock', source: 'platform' },
        agentSandbox: { enabled: false, version: null, settings: {} },
      };
      const launched = await launch('e-transaction', FORK, pinned);
      expect(launched).toMatchObject({ status: 'CREATED', ...pinned, nativeMethodology: FORK });
      const rolledBack = await rollBack('e-transaction', {
        agentCli: null,
        credentialBinding: null,
        agentSandbox: null,
      });
      expect(rolledBack.status).toBe('DRAFT');
      expect(rolledBack).not.toHaveProperty('nativeMethodology');
    });

    it('captures nothing when the row is no draft any more', async () => {
      await store.createExecution(native('e-not-draft'));
      const before = await stored('e-not-draft');
      await expect(launch('e-not-draft', DEFAULT)).rejects.toMatchObject({
        name: 'ConditionalCheckFailedException',
      });
      expect(await stored('e-not-draft')).toEqual(before);
    });

    // The launch of an intent that failed, or that was started and never
    // picked up, and the rollback of such a launch.
    describe('in a launch that starts the intent again', () => {
      const CONDITION_FAILED = { name: 'ConditionalCheckFailedException' };
      const OTHER = {
        id: 'aidlc',
        settings: { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v4', plugins: [] },
      };
      const INSTALL = {
        id: 'aidlc',
        version: '3.0.0',
        sources: [{ provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3', commit: SHA1 }],
      };
      const STARTED_BEFORE = [
        ['a failed intent', 'FAILED'],
        ['an intent that was never picked up', 'CREATED'],
      ];
      // A native intent whose first start captured FORK, in the status that
      // start left it in: FAILED, or CREATED for one that no run picked up.
      const startedBefore = async (executionId, status) => {
        await draft(executionId);
        await launch(executionId, FORK);
        if (status !== 'CREATED') {
          await store.updateExecution({
            executionId,
            projectId: 'p1',
            status,
            fromStatus: 'CREATED',
          });
        }
        return stored(executionId);
      };
      // The same intent with the install of its methodology recorded.
      const installed = async (executionId, status) => {
        await startedBefore(executionId, status);
        await store.recordNativeWorkspace({ executionId, repos: REPOS });
        await store.recordNativeInstall({ executionId, install: INSTALL });
        return stored(executionId);
      };
      // What Start writes when it starts the intent again.
      const relaunch = (executionId, fromStatus, more = {}) =>
        store.updateExecution({
          executionId,
          projectId: 'p1',
          status: 'CREATED',
          fromStatus,
          orchestratorStartedAt: null,
          failureReason: null,
          failure: null,
          ...more,
        });
      // What Start writes when the hand-off of that launch failed.
      const rollBackRelaunch = (executionId, more = {}) =>
        store.updateExecution({
          executionId,
          projectId: 'p1',
          status: 'FAILED',
          fromStatus: 'CREATED',
          ...more,
        });

      it.each(STARTED_BEFORE)(
        'captures the setting anew for %s whose row records no install',
        async (_label, status) => {
          const executionId = `e-recapture-${status.toLowerCase()}`;
          const before = await startedBefore(executionId, status);
          expect(before).toMatchObject({ status, nativeMethodology: FORK });
          expect(before).not.toHaveProperty('nativeInstall');
          time = LATER;
          const row = await relaunch(executionId, status, { nativeMethodology: OTHER });
          expect(row).toMatchObject({ status: 'CREATED', updatedAt: LATER });
          expect(row.nativeMethodology).toEqual(OTHER);
          expect(await stored(executionId)).toEqual(row);
        },
      );

      it.each(STARTED_BEFORE)(
        'removes it with null for %s whose row records no install',
        async (_label, status) => {
          const executionId = `e-recapture-null-${status.toLowerCase()}`;
          await startedBefore(executionId, status);
          const row = await relaunch(executionId, status, { nativeMethodology: null });
          expect(row.status).toBe('CREATED');
          expect(row).not.toHaveProperty('nativeMethodology');
          expect(await stored(executionId)).toEqual(row);
        },
      );

      it('puts back in the rollback what the row held, a value or none', async () => {
        const before = await startedBefore('e-recapture-rollback', 'FAILED');
        await relaunch('e-recapture-rollback', 'FAILED', { nativeMethodology: OTHER });
        const restored = await rollBackRelaunch('e-recapture-rollback', {
          nativeMethodology: FORK,
        });
        expect(restored.status).toBe('FAILED');
        expect(restored.nativeMethodology).toEqual(before.nativeMethodology);
        expect(await stored('e-recapture-rollback')).toEqual(restored);

        await relaunch('e-recapture-rollback', 'FAILED', { nativeMethodology: OTHER });
        const emptied = await rollBackRelaunch('e-recapture-rollback', {
          nativeMethodology: null,
        });
        expect(emptied.status).toBe('FAILED');
        expect(emptied).not.toHaveProperty('nativeMethodology');
        expect(await stored('e-recapture-rollback')).toEqual(emptied);
      });

      it.each(STARTED_BEFORE)(
        'fails the whole write for %s whose row records an install, and leaves the row alone',
        async (_label, status) => {
          const executionId = `e-installed-${status.toLowerCase()}`;
          const before = await installed(executionId, status);
          expect(before).toMatchObject({ status, nativeMethodology: FORK });
          expect(before.nativeInstall).toMatchObject(INSTALL);
          time = LATER;
          for (const nativeMethodology of [OTHER, FORK, null]) {
            await expect(
              relaunch(executionId, status, { nativeMethodology }),
            ).rejects.toMatchObject(CONDITION_FAILED);
            // Not the status either: nothing of the launch has landed.
            expect(await stored(executionId)).toEqual(before);
          }
        },
      );

      it('fails the rollback on a row that records an install, and leaves the row alone', async () => {
        const before = await installed('e-installed-rollback', 'CREATED');
        time = LATER;
        for (const nativeMethodology of [OTHER, null]) {
          await expect(
            rollBackRelaunch('e-installed-rollback', { nativeMethodology }),
          ).rejects.toMatchObject(CONDITION_FAILED);
          expect(await stored('e-installed-rollback')).toEqual(before);
        }
      });

      // The condition belongs to the methodology: a launch that brings none
      // starts an installed intent again, as it did.
      it.each(STARTED_BEFORE)(
        'starts %s again without a methodology on a row that records an install',
        async (_label, status) => {
          const executionId = `e-installed-plain-${status.toLowerCase()}`;
          const before = await installed(executionId, status);
          time = LATER;
          const row = await relaunch(executionId, status);
          expect(row).toMatchObject({ status: 'CREATED', updatedAt: LATER });
          expect(row.nativeMethodology).toEqual(FORK);
          expect(row.nativeInstall).toEqual(before.nativeInstall);
          expect(await stored(executionId)).toEqual(row);

          const rolledBack = await rollBackRelaunch(executionId);
          expect(rolledBack.status).toBe('FAILED');
          expect(rolledBack.nativeMethodology).toEqual(FORK);
          expect(rolledBack.nativeInstall).toEqual(before.nativeInstall);
        },
      );

      // A loop that began although the hand-off of a first start threw may
      // have installed by the time of the rollback.
      it('asks nothing of an install in the first launch and its rollback', async () => {
        await draft('e-first-installed');
        await launch('e-first-installed', FORK);
        await store.recordNativeWorkspace({ executionId: 'e-first-installed', repos: REPOS });
        await store.recordNativeInstall({ executionId: 'e-first-installed', install: INSTALL });

        const rolledBack = await rollBack('e-first-installed');
        expect(rolledBack.status).toBe('DRAFT');
        expect(rolledBack).not.toHaveProperty('nativeMethodology');
        expect(rolledBack.nativeInstall).toMatchObject(INSTALL);

        const launched = await launch('e-first-installed', OTHER);
        expect(launched.status).toBe('CREATED');
        expect(launched.nativeMethodology).toEqual(OTHER);
        expect(await stored('e-first-installed')).toEqual(launched);
      });

      // A job of the run before can still be installing when the intent is
      // resumed: its loop died, or its dispatch was never answered. It read
      // the setting in the launch before, and the resume captures the setting
      // of the space as it is now. The two writes exclude each other on the
      // row, whichever comes first, so the row never names one setting beside
      // the install of another.
      describe('beside the install of a job that read the setting in the launch before', () => {
        const BEFORE = 'intent-e-0123456789abcdef';
        const RESUMED = 'intent-e-fedcba9876543210';
        const OTHER_INSTALL = {
          id: 'aidlc',
          version: '4.0.0',
          sources: [
            { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v4', commit: SHA256 },
          ],
        };
        // The intent as the job of the launch before read it: its checkouts
        // are recorded, and its install is still due.
        const installDue = async (executionId, status) => {
          await draft(executionId);
          await launch(executionId, FORK, { durableExecutionName: BEFORE });
          if (status !== 'CREATED') {
            await store.updateExecution({
              executionId,
              projectId: 'p1',
              status,
              fromStatus: 'CREATED',
            });
          }
          await store.recordNativeWorkspace({ executionId, repos: REPOS });
          return stored(executionId);
        };
        const resume = (executionId, status) =>
          relaunch(executionId, status, {
            nativeMethodology: OTHER,
            durableExecutionName: RESUMED,
          });
        const recordIn = (executionId, ifDurableExecutionName, install = INSTALL) =>
          store.recordNativeInstall({ executionId, install, ifDurableExecutionName });

        it.each(STARTED_BEFORE)(
          'refuses the install of that job once %s was resumed, and takes the one of the resumed run',
          async (_label, status) => {
            const executionId = `e-late-install-${status.toLowerCase()}`;
            await installDue(executionId, status);
            const resumed = await resume(executionId, status);
            expect(resumed).toMatchObject({
              status: 'CREATED',
              nativeMethodology: OTHER,
              durableExecutionName: RESUMED,
            });
            time = LATER;

            await expect(recordIn(executionId, BEFORE)).rejects.toMatchObject(CONDITION_FAILED);

            // The row names the setting of the resume, and no install.
            const after = await stored(executionId);
            expect(after).toEqual(resumed);
            expect(after).not.toHaveProperty('nativeInstall');

            // The job of the resumed run read the row as it is now.
            const row = await recordIn(executionId, RESUMED, OTHER_INSTALL);
            expect(row.nativeMethodology).toEqual(OTHER);
            expect(row.nativeInstall).toEqual({ ...OTHER_INSTALL, installedAt: LATER });
            expect(await stored(executionId)).toEqual(row);
          },
        );

        it.each(STARTED_BEFORE)(
          'refuses the launch that captures anew once that job has recorded its install for %s',
          async (_label, status) => {
            const executionId = `e-early-install-${status.toLowerCase()}`;
            await installDue(executionId, status);
            const installed = await recordIn(executionId, BEFORE);
            expect(installed.nativeInstall).toMatchObject(INSTALL);
            time = LATER;

            await expect(resume(executionId, status)).rejects.toMatchObject(CONDITION_FAILED);

            // The intent keeps the setting it was installed with, in the
            // launch it was in.
            const after = await stored(executionId);
            expect(after).toEqual(installed);
            expect(after).toMatchObject({
              status,
              nativeMethodology: FORK,
              durableExecutionName: BEFORE,
            });
          },
        );

        // A hand-off that failed puts the launch of before back on the row,
        // with the setting it held.
        it('takes the install of that job again once the resume was rolled back', async () => {
          await installDue('e-late-install-rollback', 'FAILED');
          await resume('e-late-install-rollback', 'FAILED');
          await expect(recordIn('e-late-install-rollback', BEFORE)).rejects.toMatchObject(
            CONDITION_FAILED,
          );
          const restored = await rollBackRelaunch('e-late-install-rollback', {
            nativeMethodology: FORK,
            durableExecutionName: BEFORE,
          });
          expect(restored).toMatchObject({
            status: 'FAILED',
            nativeMethodology: FORK,
            durableExecutionName: BEFORE,
          });

          const row = await recordIn('e-late-install-rollback', BEFORE);

          expect(row.nativeMethodology).toEqual(FORK);
          expect(row.nativeInstall).toMatchObject(INSTALL);
          // The job of the resume that was taken back writes nothing.
          await expect(
            recordIn('e-late-install-rollback', RESUMED, OTHER_INSTALL),
          ).rejects.toMatchObject(CONDITION_FAILED);
          expect(await stored('e-late-install-rollback')).toEqual(row);
        });
      });

      it('still asks for the other conditions of the write', async () => {
        // No install: only the other condition stands against each write.
        const failed = await startedBefore('e-recapture-status', 'FAILED');
        time = LATER;
        await expect(
          relaunch('e-recapture-status', 'CREATED', { nativeMethodology: OTHER }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored('e-recapture-status')).toEqual(failed);

        time = PREPARED;
        await startedBefore('e-recapture-claimed', 'CREATED');
        await store.updateExecution({
          executionId: 'e-recapture-claimed',
          orchestratorRunId: 'run-a',
          orchestratorStartedAt: LATER,
          fromStatus: 'CREATED',
        });
        const claimed = await stored('e-recapture-claimed');
        time = LATER;
        await expect(
          relaunch('e-recapture-claimed', 'CREATED', {
            nativeMethodology: OTHER,
            ifOrchestratorUnclaimed: true,
          }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored('e-recapture-claimed')).toEqual(claimed);
      });
    });

    it.each([
      ['a write without a status', {}],
      ['a launch without a condition', { status: 'CREATED' }],
      ['a launch of a running intent', { status: 'CREATED', fromStatus: 'RUNNING' }],
      ['a launch of a waiting intent', { status: 'CREATED', fromStatus: 'WAITING' }],
      ['a launch of an intent that is done', { status: 'CREATED', fromStatus: 'SUCCEEDED' }],
      ['a launch of a cancelled intent', { status: 'CREATED', fromStatus: 'CANCELLED' }],
      ['a write of a running intent', { status: 'RUNNING', fromStatus: 'CREATED' }],
      ['a draft that was never launched', { status: 'DRAFT', fromStatus: 'DRAFT' }],
      ['a failed intent that becomes a draft', { status: 'DRAFT', fromStatus: 'FAILED' }],
      ['a cancel', { status: 'CANCELLED', fromStatus: 'CREATED' }],
      ['the failure of a run', { status: 'FAILED', fromStatus: 'RUNNING' }],
      ['a failure without a condition', { status: 'FAILED' }],
      ['the end of a run', { status: 'SUCCEEDED', fromStatus: 'RUNNING' }],
    ])('throws on %s before any write', async (_label, write) => {
      for (const nativeMethodology of [DEFAULT, null]) {
        ddb.send.mockClear();
        await expect(
          store.updateExecution({
            executionId: 'e-lifecycle',
            projectId: 'p1',
            startedAt: PREPARED,
            ...write,
            nativeMethodology,
          }),
        ).rejects.toThrow(NOT_A_LAUNCH);
        expect(ddb.send).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['a string', 'aidlc'],
      ['a list', [DEFAULT]],
      ['no id', { settings: null }],
      ['an empty id', { id: '', settings: null }],
      ['an id that is not a string', { id: 7, settings: null }],
      ['no settings', { id: 'aidlc' }],
      ['settings that are a string', { id: 'aidlc', settings: 'v3' }],
      ['settings that are a list', { id: 'aidlc', settings: [] }],
      ['another key', { ...DEFAULT, connections: [] }],
    ])('throws on %s before any write', async (_label, nativeMethodology) => {
      // The first launch, and a launch that starts the intent again.
      for (const fromStatus of ['DRAFT', 'FAILED', 'CREATED']) {
        ddb.send.mockClear();
        await expect(
          store.updateExecution({
            executionId: 'e-shape',
            projectId: 'p1',
            startedAt: PREPARED,
            status: 'CREATED',
            fromStatus,
            nativeMethodology,
          }),
        ).rejects.toThrow(NOT_A_LAUNCH);
        expect(ddb.send).not.toHaveBeenCalled();
      }
    });
  });

  // The loop of a native intent marks the row once a turn has reported work of
  // the intent in the records of its methodology. A resume reads the mark, so
  // only the run that owns the row may set it, and nothing takes it off but
  // the launch that starts the intent over (below).
  describe('the mark that the work of a native intent has begun', () => {
    const CONDITION_FAILED = { name: 'ConditionalCheckFailedException' };
    // A native execution that a run has claimed.
    const claimed = async (executionId, orchestratorRunId = 'run-own') => {
      await store.createExecution(native(executionId));
      await store.updateExecution({ executionId, orchestratorRunId });
      return stored(executionId);
    };

    it('sets the mark under the run that owns the row, and nothing else', async () => {
      const before = await claimed('e-begun');
      expect(before).not.toHaveProperty('nativeBegun');
      time = LATER;
      const row = await store.updateExecution({
        executionId: 'e-begun',
        ifOrchestratorRunId: 'run-own',
        nativeBegun: true,
      });
      expect(row).toEqual({ ...before, nativeBegun: true, updatedAt: LATER });
      expect(await stored('e-begun')).toEqual(row);
    });

    it('keeps the mark through the writes that follow, also a relaunch', async () => {
      await claimed('e-begun-kept');
      await store.updateExecution({
        executionId: 'e-begun-kept',
        ifOrchestratorRunId: 'run-own',
        nativeBegun: true,
      });
      await store.updateExecution({
        executionId: 'e-begun-kept',
        projectId: 'p1',
        status: 'FAILED',
        ifOrchestratorRunId: 'run-own',
      });
      const relaunched = await store.updateExecution({
        executionId: 'e-begun-kept',
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: 'FAILED',
        orchestratorStartedAt: null,
        failureReason: null,
        failure: null,
      });
      expect(relaunched).toMatchObject({ status: 'CREATED', nativeBegun: true });
    });

    it.each([
      ['names another run', 'run-other'],
      // A cancel takes the run id off the row.
      ['names no run any more', null],
    ])('fails the write on a row that %s, and leaves the row alone', async (_label, runOnRow) => {
      const executionId = `e-begun-${runOnRow ?? 'none'}`;
      await claimed(executionId);
      await store.updateExecution({ executionId, orchestratorRunId: runOnRow });
      const before = await stored(executionId);
      time = LATER;
      await expect(
        store.updateExecution({ executionId, ifOrchestratorRunId: 'run-own', nativeBegun: true }),
      ).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored(executionId)).toEqual(before);
    });

    it.each([
      ['false', false],
      ['null', null],
      ['a string', 'true'],
      ['a number', 1],
      ['an object', { begun: true }],
    ])('throws on %s before any write', async (_label, nativeBegun) => {
      const before = await claimed(`e-begun-value-${_label.replace(/\W/g, '-')}`);
      ddb.send.mockClear();
      await expect(
        store.updateExecution({
          executionId: before.executionId,
          ifOrchestratorRunId: 'run-own',
          nativeBegun,
        }),
      ).rejects.toThrow(/marked as begun by the run that owns it/);
      expect(ddb.send).not.toHaveBeenCalled();
      expect(await stored(before.executionId)).toEqual(before);
    });

    it.each([
      ['no condition at all', {}],
      ['a run id that is null', { ifOrchestratorRunId: null }],
      ['a run id that is empty', { ifOrchestratorRunId: '' }],
      ['a condition on the status alone', { fromStatus: 'RUNNING' }],
      ['the run id as a value to write', { orchestratorRunId: 'run-own' }],
    ])('throws on a mark with %s before any write', async (_label, condition) => {
      const before = await claimed(`e-begun-run-${_label.replace(/\W/g, '-')}`);
      ddb.send.mockClear();
      await expect(
        store.updateExecution({
          executionId: before.executionId,
          projectId: 'p1',
          startedAt: before.startedAt,
          ...condition,
          nativeBegun: true,
        }),
      ).rejects.toThrow(/marked as begun by the run that owns it/);
      expect(ddb.send).not.toHaveBeenCalled();
      expect(await stored(before.executionId)).toEqual(before);
    });
  });

  // A member starts over an intent that failed or was cancelled. The launch of
  // that start takes the four records of the workspace off the row, so that
  // the runtime sets the workspace up anew, and the rollback of that launch
  // puts them back while no loop has claimed it. No other write takes them
  // off, and none puts one back. The same launch marks the row for a start
  // over, which the loop of the intent reads: the mark stays until a loop
  // claims the launch the row is in, whatever becomes of the intent meanwhile,
  // and nothing but that launch sets it.
  describe('the records of a native workspace when the intent is started over', () => {
    const CONDITION_FAILED = { name: 'ConditionalCheckFailedException' };
    const NOT_A_START_OVER =
      'The records of a native workspace are only taken off the row by the launch that starts the intent over';
    const NOT_THE_RECORDS = 'Only the records of a native workspace are put back';
    const NOT_THE_MARK = 'nativeStartOver is the mark of a start over, or it is not there';
    const NOT_A_CLAIM = 'The mark of a start over is taken off the row by the claim of its loop';
    const MARK = 'nativeStartOver';
    const NOT_A_LAUNCH =
      'The methodology of a native intent can only be captured during a conditional launch';
    const RECORDS = ['nativeWorkspace', 'nativeInstall', 'nativeConversation', 'nativeBegun'];
    const CLAIMED_AT = '2026-12-02T10:00:05.000Z';
    const ENDED_AT = '2026-12-02T10:30:00.000Z';
    const LATEST = '2026-12-02T12:00:00.000Z';
    const FIRST = 'intent-e-launch-1';
    const SECOND = 'intent-e-launch-2';
    const THIRD = 'intent-e-launch-3';
    const RUN = 'run-ended';
    // What the first start captured, and what the space names by the time the
    // intent is started over.
    const FORK = {
      id: 'aidlc',
      settings: { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3', plugins: [] },
    };
    const NOW = {
      id: 'aidlc',
      settings: { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v4', plugins: [] },
    };
    const INSTALL = {
      id: 'aidlc',
      version: '3.0.0',
      sources: [{ provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3', commit: SHA1 }],
    };
    const CONVERSATION = {
      cli: 'claude',
      sessionId: 'conversation-of-the-run-that-ended',
      usageTotals: { 'claude-opus-4-5': { tokensInput: 120, tokensOutput: 40 } },
    };
    const FAILURE = {
      failureReason: 'cli_nonzero_exit: exit code 1',
      failure: { code: 'cli_nonzero_exit', message: 'exit code 1' },
    };
    // A file that an answer brought.
    const FILE = {
      attachmentId: 'sketch',
      filename: 'sketch.pdf',
      mimeType: 'application/pdf',
      size: 42,
      humanTaskId: 'native-question',
      questionIndex: null,
    };
    const ENDED = [
      ['a failed intent', 'FAILED'],
      ['a cancelled intent', 'CANCELLED'],
    ];
    const without = (row, fields) =>
      Object.fromEntries(Object.entries(row).filter(([field]) => !fields.includes(field)));
    // What Start hands to the rollback of a row it read: the four records and
    // the mark of a start over, each null where the row does not hold it.
    const recordsOf = (row) =>
      Object.fromEntries([...RECORDS, MARK].map((field) => [field, row[field] ?? null]));
    const expectRecordsOff = (row) => {
      for (const field of RECORDS) expect(row, field).not.toHaveProperty(field);
    };

    // A native intent as a run leaves it that ended. Start launched it, its
    // loop claimed it, and the runtime and the loop wrote the records through
    // their writers, in their order; `records` says how many of the four the
    // run got to. An answer brought a file. Then the run failed, or a member
    // cancelled it. Returns the row, and the row as its first launch left it.
    const ended = async (executionId, status, { records = RECORDS.length } = {}) => {
      await store.createExecution({ ...native(executionId), status: 'DRAFT' });
      await store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: 'DRAFT',
        nativeMethodology: FORK,
        durableExecutionName: FIRST,
        orchestratorStartedAt: null,
        failureReason: null,
        failure: null,
        startedBy: 'u-first',
      });
      const launched = await stored(executionId);
      await store.updateExecution({
        executionId,
        orchestratorRunId: RUN,
        orchestratorStartedAt: CLAIMED_AT,
        fromStatus: 'CREATED',
        ifDurableExecutionName: FIRST,
      });
      await store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'RUNNING',
        ifOrchestratorRunId: RUN,
      });
      const writers = [
        () => store.recordNativeWorkspace({ executionId, repos: REPOS }),
        () => store.recordNativeInstall({ executionId, install: INSTALL }),
        () => store.recordNativeConversation({ executionId, conversation: CONVERSATION }),
        () => store.updateExecution({ executionId, ifOrchestratorRunId: RUN, nativeBegun: true }),
      ];
      for (const write of writers.slice(0, records)) await write();
      await store.updateExecution({
        executionId,
        ifOrchestratorRunId: RUN,
        answerAttachments: [FILE],
        ifAttachmentRevision: 0,
      });
      await store.updateExecution(
        status === 'FAILED'
          ? {
              executionId,
              projectId: 'p1',
              status,
              ifOrchestratorRunId: RUN,
              completedAt: ENDED_AT,
              ...FAILURE,
            }
          : // What a cancel writes: it takes the run id off the row.
            {
              executionId,
              projectId: 'p1',
              status,
              fromStatus: 'RUNNING',
              orchestratorRunId: null,
              completedAt: ENDED_AT,
            },
      );
      return { before: await stored(executionId), launched };
    };
    // What Start writes when it starts the intent over.
    const startOver = (executionId, fromStatus, more = {}) =>
      store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'CREATED',
        fromStatus,
        durableExecutionName: SECOND,
        orchestratorStartedAt: null,
        failureReason: null,
        failure: null,
        startedBy: 'u-again',
        nativeRecords: null,
        ...more,
      });
    // What Start writes when the hand-off of that launch failed: the row as
    // it read it, for the launch of its own request, which no loop has claimed.
    const putBack = (before, more = {}) =>
      store.updateExecution({
        executionId: before.executionId,
        projectId: 'p1',
        status: before.status,
        fromStatus: 'CREATED',
        ifDurableExecutionName: SECOND,
        ifOrchestratorUnclaimed: true,
        durableExecutionName: before.durableExecutionName,
        orchestratorStartedAt: before.orchestratorStartedAt,
        orchestratorRunId: before.orchestratorRunId,
        failureReason: before.failureReason,
        failure: before.failure,
        startedBy: before.startedBy,
        nativeRecords: recordsOf(before),
        ...more,
      });
    // What the loop of a start over writes first: its claim of the launch
    // that Start named, which takes the mark off the row.
    const claim = (executionId, more = {}) =>
      store.updateExecution({
        executionId,
        orchestratorRunId: 'run-new',
        orchestratorStartedAt: LATER,
        orchestratorExpiresAt: LATEST,
        fromStatus: 'CREATED',
        ifDurableExecutionName: SECOND,
        nativeStartOver: null,
        ...more,
      });
    // What the watchdog writes for an intent whose launch no loop claimed.
    const repair = (row) =>
      store.updateExecution({
        executionId: row.executionId,
        projectId: 'p1',
        status: 'FAILED',
        fromStatus: 'CREATED',
        startedAt: row.startedAt,
        completedAt: ENDED_AT,
        failureReason: 'durable_execution_not_found',
        pendingHumanTaskId: null,
        resumeRequired: null,
        ...(row.orchestratorRunId ? { ifOrchestratorRunId: row.orchestratorRunId } : {}),
      });
    // What a cancel writes for an intent that is being started.
    const cancel = (row) =>
      store.updateExecution({
        executionId: row.executionId,
        projectId: 'p1',
        status: 'CANCELLED',
        fromStatus: 'CREATED',
        repairRelaunch: null,
        startedAt: row.startedAt,
        pendingHumanTaskId: null,
        resumeRequired: null,
        completedAt: ENDED_AT,
        orchestratorRunId: null,
      });
    // What Start writes for a plain start of an intent that was started
    // before, its resume: a launch from the one the row is in, which says
    // nothing of the records. The row records no install, so the methodology
    // is captured anew.
    const resume = (row, more = {}) =>
      store.updateExecution({
        executionId: row.executionId,
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: row.status,
        startedAt: row.startedAt,
        durableExecutionName: THIRD,
        durableExecutionArn: null,
        orchestratorStartedAt: null,
        orchestratorExpiresAt: null,
        failureReason: null,
        failure: null,
        startedBy: 'u-resume',
        nativeMethodology: NOW,
        ifDurableExecutionName: row.durableExecutionName,
        ...(row.status === 'CREATED' ? { ifOrchestratorUnclaimed: true } : {}),
        ...more,
      });
    // A record that something other than the launch left on the row.
    const putOnRow = (executionId, field, value) =>
      baseSend.call(
        tableClient,
        new UpdateCommand({
          TableName: tableName,
          Key: executionMetaKey(executionId),
          UpdateExpression: 'SET #field = :value',
          ExpressionAttributeNames: { '#field': field },
          ExpressionAttributeValues: { ':value': value },
        }),
      );

    it.each(ENDED)(
      'takes exactly the four records off the row of %s and marks it for a start over, and captures the methodology although the row records an install',
      async (_label, status) => {
        const executionId = `e-over-${status.toLowerCase()}`;
        const { before, launched } = await ended(executionId, status);
        expect(before).toMatchObject({
          status,
          nativeMethodology: FORK,
          nativeWorkspace: { repos: REPOS },
          nativeInstall: INSTALL,
          nativeConversation: CONVERSATION,
          nativeBegun: true,
          answerAttachments: [FILE],
        });
        expect(before).not.toHaveProperty(MARK);
        time = LATER;
        const row = await startOver(executionId, status, { nativeMethodology: NOW });
        expectRecordsOff(row);
        expect(row[MARK]).toBe(true);
        // Nothing else of the row differs but what a launch writes: the
        // status with its index entries, the time, and what Start gave. The
        // mark is the one attribute the row gains.
        expect(row).toEqual({
          ...without(before, RECORDS),
          nativeStartOver: true,
          status: 'CREATED',
          GSI1SK: launched.GSI1SK,
          GSI2SK: launched.GSI2SK,
          GSI3PK: launched.GSI3PK,
          GSI3SK: launched.GSI3SK,
          updatedAt: LATER,
          durableExecutionName: SECOND,
          orchestratorStartedAt: null,
          failureReason: null,
          failure: null,
          startedBy: 'u-again',
          nativeMethodology: NOW,
        });
        expect(await stored(executionId)).toEqual(row);
      },
    );

    it.each([
      ['recorded nothing yet', 0],
      ['got to its checkouts and no further', 1],
    ])('starts an intent over whose run %s', async (_label, records) => {
      const executionId = `e-over-early-${records}`;
      const { before } = await ended(executionId, 'FAILED', { records });
      expect(RECORDS.filter((field) => field in before)).toEqual(RECORDS.slice(0, records));
      time = LATER;
      const row = await startOver(executionId, 'FAILED', { nativeMethodology: NOW });
      expect(row).toMatchObject({
        status: 'CREATED',
        nativeMethodology: NOW,
        nativeStartOver: true,
        updatedAt: LATER,
      });
      expectRecordsOff(row);
      expect(await stored(executionId)).toEqual(row);
    });

    // The rule of the methodology is as it was for every other launch: only
    // the launch that takes the install off the row captures over it.
    it('still refuses the methodology of a launch that takes no record off a row with an install', async () => {
      const { before } = await ended('e-over-plain', 'FAILED');
      time = LATER;
      for (const nativeMethodology of [NOW, FORK, null]) {
        await expect(
          startOver('e-over-plain', 'FAILED', { nativeRecords: undefined, nativeMethodology }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored('e-over-plain')).toEqual(before);
      }
      // Without a methodology that launch lands and keeps the records: a
      // resume, which marks nothing.
      const row = await startOver('e-over-plain', 'FAILED', { nativeRecords: undefined });
      expect(row).toMatchObject({ status: 'CREATED', nativeMethodology: FORK });
      for (const field of RECORDS) expect(row[field], field).toEqual(before[field]);
      expect(row).not.toHaveProperty(MARK);
    });

    it.each([
      ['a write without a status', {}],
      ['a write under the run that owns the row', { ifOrchestratorRunId: RUN }],
      ['a launch without a condition', { status: 'CREATED' }],
      ['the first launch of a draft', { status: 'CREATED', fromStatus: 'DRAFT' }],
      ['a launch of an intent that is being started', { status: 'CREATED', fromStatus: 'CREATED' }],
      [
        'a launch of an intent that was never picked up',
        {
          status: 'CREATED',
          fromStatus: 'CREATED',
          ifOrchestratorUnclaimed: true,
          ifDurableExecutionName: FIRST,
        },
      ],
      ['a launch of a running intent', { status: 'CREATED', fromStatus: 'RUNNING' }],
      ['a launch of a waiting intent', { status: 'CREATED', fromStatus: 'WAITING' }],
      ['a launch of an intent that is done', { status: 'CREATED', fromStatus: 'SUCCEEDED' }],
      ['the rollback of a launch', { status: 'FAILED', fromStatus: 'CREATED' }],
      [
        'the rollback of a start over, with its conditions',
        {
          status: 'CANCELLED',
          fromStatus: 'CREATED',
          ifOrchestratorUnclaimed: true,
          ifDurableExecutionName: SECOND,
        },
      ],
      ['a cancel', { status: 'CANCELLED', fromStatus: 'FAILED' }],
      ['the failure of a run', { status: 'FAILED', fromStatus: 'RUNNING' }],
      ['a failure without a condition', { status: 'FAILED' }],
      ['a failed intent that becomes a draft', { status: 'DRAFT', fromStatus: 'FAILED' }],
      ['a failed intent that is set running', { status: 'RUNNING', fromStatus: 'FAILED' }],
      ['a cancelled intent that is set waiting', { status: 'WAITING', fromStatus: 'CANCELLED' }],
      ['the end of a run', { status: 'SUCCEEDED', fromStatus: 'RUNNING' }],
    ])('throws on %s that takes the records off, before any write', async (_label, write) => {
      ddb.send.mockClear();
      await expect(
        store.updateExecution({
          executionId: 'e-over-unsent',
          projectId: 'p1',
          startedAt: PREPARED,
          ...write,
          nativeRecords: null,
        }),
      ).rejects.toThrow(NOT_A_START_OVER);
      expect(ddb.send).not.toHaveBeenCalled();
    });

    it.each([
      ['false', false],
      ['zero', 0],
      ['an empty text', ''],
      ['the word null', 'null'],
      ['a list', []],
      ['an object without a record', {}],
      ['the records themselves', { nativeBegun: true }],
    ])(
      'throws on %s in the place of null in the launch of a start over, before any write',
      async (_label, nativeRecords) => {
        for (const fromStatus of ['FAILED', 'CANCELLED']) {
          ddb.send.mockClear();
          await expect(
            store.updateExecution({
              executionId: 'e-over-unsent',
              projectId: 'p1',
              startedAt: PREPARED,
              status: 'CREATED',
              fromStatus,
              nativeRecords,
            }),
          ).rejects.toThrow(NOT_A_START_OVER);
          expect(ddb.send).not.toHaveBeenCalled();
        }
      },
    );

    it('refuses a platform execution by the condition, and leaves the row alone', async () => {
      await store.createExecution({ ...execution('e-over-platform'), status: 'FAILED' });
      // The store never gives a platform execution the records, so they are
      // put on the row directly: the engine alone must refuse the launch.
      const records = {
        nativeWorkspace: { repos: REPOS, preparedAt: PREPARED },
        nativeInstall: { ...INSTALL, installedAt: PREPARED },
        nativeConversation: { ...CONVERSATION, updatedAt: PREPARED },
        nativeBegun: true,
      };
      for (const field of RECORDS) await putOnRow('e-over-platform', field, records[field]);
      const before = await stored('e-over-platform');
      expect(before).toMatchObject({ status: 'FAILED', ...records });
      expect(before).not.toHaveProperty('engine');
      time = LATER;
      await expect(startOver('e-over-platform', 'FAILED')).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored('e-over-platform')).toEqual(before);
      // The same launch without the word on the records restarts it, as it
      // did: with what the row held, and without a mark.
      const restarted = await startOver('e-over-platform', 'FAILED', { nativeRecords: undefined });
      expect(restarted).toMatchObject({ status: 'CREATED', ...records });
      expect(restarted).not.toHaveProperty(MARK);
    });

    it.each([
      ['a cancelled intent', 'CANCELLED', 'FAILED'],
      ['a failed intent', 'FAILED', 'CANCELLED'],
    ])(
      'refuses %s by the condition when the launch names the other status',
      async (_label, status, named) => {
        const executionId = `e-over-named-${named.toLowerCase()}`;
        const { before } = await ended(executionId, status);
        time = LATER;
        await expect(
          startOver(executionId, named, { nativeMethodology: NOW }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored(executionId)).toEqual(before);
      },
    );

    it.each(['DRAFT', 'CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED'])(
      'refuses a row that is %s by the condition, whichever status the launch names',
      async (status) => {
        const executionId = `e-over-row-${status.toLowerCase()}`;
        await store.createExecution({ ...native(executionId), status });
        await store.recordNativeWorkspace({ executionId, repos: REPOS });
        const before = await stored(executionId);
        time = LATER;
        for (const named of ['FAILED', 'CANCELLED']) {
          await expect(startOver(executionId, named)).rejects.toMatchObject(CONDITION_FAILED);
          expect(await stored(executionId)).toEqual(before);
        }
      },
    );

    it('refuses an execution that does not exist and creates no row', async () => {
      await expect(
        startOver('e-over-absent', 'FAILED', { startedAt: PREPARED }),
      ).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored('e-over-absent')).toBeNull();
    });

    // The launch empties the files of the answers in the same write, on the
    // revision of the attachments that Start read.
    it('takes no record off when the launch is refused for the revision of the attachments', async () => {
      const { before } = await ended('e-over-revision', 'FAILED');
      expect(before.attachmentRevision).toBe(1);
      time = LATER;
      await expect(
        startOver('e-over-revision', 'FAILED', {
          nativeMethodology: NOW,
          answerAttachments: [],
          ifAttachmentRevision: 0,
        }),
      ).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored('e-over-revision')).toEqual(before);
    });

    describe('the rollback of that launch', () => {
      // The rollback of a start over, without what it puts back.
      const ROLLBACK = {
        status: 'FAILED',
        fromStatus: 'CREATED',
        ifDurableExecutionName: SECOND,
        ifOrchestratorUnclaimed: true,
      };
      const GIVEN = {
        nativeWorkspace: { repos: REPOS, preparedAt: PREPARED },
        nativeBegun: true,
      };
      const unsent = (write) =>
        store.updateExecution({
          executionId: 'e-back-unsent',
          projectId: 'p1',
          startedAt: PREPARED,
          ...write,
        });

      it.each(ENDED)(
        'puts the four back exactly as the launch found them on %s, with the methodology and the files of before, and takes the mark off again',
        async (_label, status) => {
          const executionId = `e-back-${status.toLowerCase()}`;
          const { before } = await ended(executionId, status);
          time = LATER;
          const launched = await startOver(executionId, status, {
            nativeMethodology: NOW,
            answerAttachments: [],
            ifAttachmentRevision: before.attachmentRevision,
          });
          expect(launched).toMatchObject({
            status: 'CREATED',
            nativeMethodology: NOW,
            nativeStartOver: true,
            answerAttachments: [],
            attachmentRevision: before.attachmentRevision + 1,
          });
          expectRecordsOff(launched);

          time = LATEST;
          // The row held no mark before the launch, which Start says with null.
          expect(recordsOf(before)[MARK]).toBeNull();
          const row = await putBack(before, {
            nativeMethodology: before.nativeMethodology,
            answerAttachments: before.answerAttachments,
            ifAttachmentRevision: launched.attachmentRevision,
          });

          // The whole row is the one of before, but for the time and for the
          // revision that the two writes of the attachments moved on: the
          // mark that the launch set is gone with the rest.
          expect(row).toEqual({
            ...before,
            updatedAt: LATEST,
            attachmentRevision: before.attachmentRevision + 2,
          });
          expect(row.status).toBe(status);
          expect(row).not.toHaveProperty(MARK);
          expect(await stored(executionId)).toEqual(row);
        },
      );

      // A start over that no loop began: its launch stayed unclaimed, and the
      // watchdog repaired the intent to failed, or a member cancelled it. The
      // row holds the mark of that start over and none of the records. A
      // member starts it over again, and the hand-off of that launch fails.
      it.each([
        ['the watchdog repaired to failed', 'FAILED', repair],
        ['a member cancelled', 'CANCELLED', cancel],
      ])(
        'leaves the mark on a row that held it before this launch, of a start over that no loop began and that %s',
        async (_label, status, end) => {
          const executionId = `e-back-marked-${status.toLowerCase()}`;
          await ended(executionId, 'FAILED');
          await end(await startOver(executionId, 'FAILED', { nativeMethodology: NOW }));
          const before = await stored(executionId);
          expect(before).toMatchObject({
            status,
            nativeStartOver: true,
            durableExecutionName: SECOND,
          });
          expectRecordsOff(before);

          time = LATER;
          const launched = await startOver(executionId, status, {
            durableExecutionName: THIRD,
            ifDurableExecutionName: SECOND,
          });
          expect(launched).toMatchObject({
            status: 'CREATED',
            nativeStartOver: true,
            durableExecutionName: THIRD,
          });

          time = LATEST;
          // Start read the mark on the row, and hands it to the rollback.
          expect(recordsOf(before)).toEqual({
            nativeWorkspace: null,
            nativeInstall: null,
            nativeConversation: null,
            nativeBegun: null,
            nativeStartOver: true,
          });
          const row = await putBack(before, { ifDurableExecutionName: THIRD });

          expect(row).toEqual({ ...before, updatedAt: LATEST });
          expect(row[MARK]).toBe(true);
          expectRecordsOff(row);
          expect(await stored(executionId)).toEqual(row);
        },
      );

      // The store does what the rollback says of the mark, and reads nothing
      // of it on the row: null and no word take it off, also where the row
      // held it before the launch.
      it.each([
        ['null for the mark', (records) => ({ ...records, nativeStartOver: null })],
        ['no word of the mark', (records) => without(records, [MARK])],
      ])('takes the mark off a row that is given %s in its rollback', async (label, given) => {
        const executionId = `e-back-unmarked-${label.replace(/\W/g, '-')}`;
        await ended(executionId, 'FAILED');
        await repair(await startOver(executionId, 'FAILED'));
        const before = await stored(executionId);
        expect(before[MARK]).toBe(true);
        await startOver(executionId, 'FAILED', {
          durableExecutionName: THIRD,
          ifDurableExecutionName: SECOND,
        });
        time = LATER;
        const row = await putBack(before, {
          ifDurableExecutionName: THIRD,
          nativeRecords: given(recordsOf(before)),
        });
        expect(row).toEqual({ ...without(before, [MARK]), updatedAt: LATER });
        expect(await stored(executionId)).toEqual(row);
      });

      it.each([
        ['null', (records) => records],
        [
          'missing',
          (records) =>
            Object.fromEntries(Object.entries(records).filter(([, value]) => value !== null)),
        ],
      ])(
        'skips an entry that is %s: a row that held its checkouts alone gets them back, and nothing else',
        async (label, given) => {
          const executionId = `e-back-skipped-${label}`;
          const { before } = await ended(executionId, 'FAILED', { records: 1 });
          const nativeRecords = given(recordsOf(before));
          expect(nativeRecords.nativeWorkspace).toEqual(before.nativeWorkspace);
          expect(Object.values(nativeRecords).filter(Boolean)).toHaveLength(1);
          await startOver(executionId, 'FAILED');
          time = LATER;
          const row = await putBack(before, { nativeRecords });
          expect(row).toEqual({ ...before, updatedAt: LATER });
          for (const field of RECORDS.slice(1)) expect(row, field).not.toHaveProperty(field);
          // The mark of the launch is gone, for null and for no word of it.
          expect(row).not.toHaveProperty(MARK);
          expect(await stored(executionId)).toEqual(row);
        },
      );

      it('puts nothing back with no entry at all, on a row that held none, and takes the mark off', async () => {
        const { before } = await ended('e-back-none', 'CANCELLED', { records: 0 });
        const launched = await startOver('e-back-none', 'CANCELLED');
        expect(launched[MARK]).toBe(true);
        time = LATER;
        const row = await putBack(before, { nativeRecords: {} });
        expect(row).toEqual({ ...before, updatedAt: LATER });
        expectRecordsOff(row);
        expect(row).not.toHaveProperty(MARK);
      });

      it.each([
        ['no launch that the row has to name', { ifDurableExecutionName: undefined }],
        ['null for that launch', { ifDurableExecutionName: null }],
        ['an empty name for that launch', { ifDurableExecutionName: '' }],
        ['no word on a claim', { ifOrchestratorUnclaimed: undefined }],
        ['a claim that may have landed', { ifOrchestratorUnclaimed: false }],
        ['a word on a claim that is a text', { ifOrchestratorUnclaimed: 'true' }],
        ['a word on a claim that is a number', { ifOrchestratorUnclaimed: 1 }],
        ['no status to come from', { fromStatus: undefined }],
        ['a failed intent to come from', { fromStatus: 'FAILED' }],
        ['a running intent to come from', { fromStatus: 'RUNNING' }],
        ['a draft to come from', { fromStatus: 'DRAFT' }],
        ['no status to go back to', { status: undefined }],
        ['a draft to go back to', { status: 'DRAFT' }],
        ['an intent that is being started to go back to', { status: 'CREATED' }],
        ['a running intent to go back to', { status: 'RUNNING' }],
        ['a waiting intent to go back to', { status: 'WAITING' }],
        ['an intent that is done to go back to', { status: 'SUCCEEDED' }],
      ])('throws on a rollback with %s, before any write', async (_label, change) => {
        for (const status of ['FAILED', 'CANCELLED']) {
          ddb.send.mockClear();
          await expect(
            unsent({ ...ROLLBACK, status, ...change, nativeRecords: GIVEN }),
          ).rejects.toThrow(NOT_A_START_OVER);
          expect(ddb.send).not.toHaveBeenCalled();
        }
      });

      it.each([
        ['records that are a list', [GIVEN], NOT_A_START_OVER],
        ['records that are a text', 'nativeBegun', NOT_A_START_OVER],
        ['records that are `true`', true, NOT_A_START_OVER],
        ['a key that is no record', { ...GIVEN, agentCli: 'claude' }, NOT_THE_RECORDS],
        [
          'the methodology among the records',
          { ...GIVEN, nativeMethodology: FORK },
          NOT_THE_RECORDS,
        ],
        ['the status among the records', { status: 'RUNNING' }, NOT_THE_RECORDS],
        ['the mark as false', { nativeBegun: false }, 'nativeBegun is not a record of the row'],
        ['the mark as a text', { nativeBegun: 'true' }, 'nativeBegun is not a record of the row'],
        ['the mark as a number', { nativeBegun: 1 }, 'nativeBegun is not a record of the row'],
        [
          'the mark as an object',
          { nativeBegun: { begun: true } },
          'nativeBegun is not a record of the row',
        ],
        [
          'checkouts that are a text',
          { nativeWorkspace: 'acme/api' },
          'nativeWorkspace is not a record of the row',
        ],
        [
          'checkouts that are a list',
          { nativeWorkspace: REPOS },
          'nativeWorkspace is not a record of the row',
        ],
        [
          'checkouts that are `true`',
          { nativeWorkspace: true },
          'nativeWorkspace is not a record of the row',
        ],
        [
          'an install that is a list',
          { nativeInstall: [INSTALL] },
          'nativeInstall is not a record of the row',
        ],
        [
          'an install that is a number',
          { nativeInstall: 7 },
          'nativeInstall is not a record of the row',
        ],
        [
          'a conversation that is a text',
          { nativeConversation: 'session' },
          'nativeConversation is not a record of the row',
        ],
        [
          'a conversation that is false',
          { nativeConversation: false },
          'nativeConversation is not a record of the row',
        ],
        // The mark of a start over is `true`, or the row did not hold it.
        ['the mark of a start over as false', { ...GIVEN, nativeStartOver: false }, NOT_THE_MARK],
        ['the mark of a start over as a text', { ...GIVEN, nativeStartOver: 'true' }, NOT_THE_MARK],
        ['the mark of a start over as a number', { ...GIVEN, nativeStartOver: 1 }, NOT_THE_MARK],
        ['the mark of a start over as zero', { nativeStartOver: 0 }, NOT_THE_MARK],
        ['the mark of a start over as an empty text', { nativeStartOver: '' }, NOT_THE_MARK],
        [
          'the mark of a start over as an object',
          { ...GIVEN, nativeStartOver: { startOver: true } },
          NOT_THE_MARK,
        ],
        ['the mark of a start over as a list', { nativeStartOver: [true] }, NOT_THE_MARK],
      ])('throws on %s, before any write', async (_label, nativeRecords, message) => {
        ddb.send.mockClear();
        await expect(unsent({ ...ROLLBACK, nativeRecords })).rejects.toThrow(new Error(message));
        expect(ddb.send).not.toHaveBeenCalled();
      });

      // A rollback to a cancelled intent is no rollback of a relaunch: its
      // methodology goes back only in the write that is the rollback of a
      // start over.
      it.each([
        ['no records', { nativeRecords: undefined }],
        ['null for the records', { nativeRecords: null }],
        ['no launch that the row has to name', { ifDurableExecutionName: undefined }],
        ['a claim that may have landed', { ifOrchestratorUnclaimed: false }],
      ])(
        'throws on the methodology in a rollback to a cancelled intent with %s, before any write',
        async (_label, change) => {
          for (const nativeMethodology of [FORK, null]) {
            ddb.send.mockClear();
            await expect(
              unsent({
                ...ROLLBACK,
                status: 'CANCELLED',
                nativeRecords: GIVEN,
                ...change,
                nativeMethodology,
              }),
            ).rejects.toThrow(NOT_A_LAUNCH);
            expect(ddb.send).not.toHaveBeenCalled();
          }
        },
      );

      it.each([
        ['a loop has claimed the launch', (executionId) => claim(executionId)],
        [
          'the row names another launch',
          (executionId) =>
            store.updateExecution({
              executionId,
              projectId: 'p1',
              status: 'CREATED',
              fromStatus: 'CREATED',
              durableExecutionName: THIRD,
              orchestratorStartedAt: null,
              ifOrchestratorUnclaimed: true,
              ifDurableExecutionName: SECOND,
            }),
        ],
        [
          'a job has recorded the checkouts meanwhile',
          (executionId) => store.recordNativeWorkspace({ executionId, repos: [REPOS[0]] }),
        ],
        [
          'the loop that began all the same is running',
          async (executionId) => {
            await claim(executionId);
            await store.updateExecution({
              executionId,
              projectId: 'p1',
              status: 'RUNNING',
              ifOrchestratorRunId: 'run-new',
            });
          },
        ],
      ])('is refused when %s, and leaves the row alone', async (label, meanwhile) => {
        const executionId = `e-back-refused-${label.replace(/\W/g, '-')}`;
        const { before } = await ended(executionId, 'FAILED');
        await startOver(executionId, 'FAILED', {
          nativeMethodology: NOW,
          answerAttachments: [],
          ifAttachmentRevision: before.attachmentRevision,
        });
        time = LATER;
        await meanwhile(executionId);
        const left = await stored(executionId);
        time = LATEST;
        await expect(
          putBack(before, {
            nativeMethodology: before.nativeMethodology,
            answerAttachments: before.answerAttachments,
            ifAttachmentRevision: before.attachmentRevision + 1,
          }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored(executionId)).toEqual(left);
      });

      // Each of the four stands against the rollback by itself. The store
      // writes an install only beside the checkouts, and a conversation only
      // beside an install, so each is put on the row directly; the rollback
      // brings no methodology, whose own condition asks for the install.
      it.each(RECORDS)(
        'is refused when %s is on the row again, and leaves that record alone',
        async (field) => {
          const executionId = `e-back-again-${field}`;
          const { before } = await ended(executionId, 'FAILED');
          await startOver(executionId, 'FAILED');
          const newer = field === 'nativeBegun' ? true : { ...before[field], newer: true };
          await putOnRow(executionId, field, newer);
          const left = await stored(executionId);
          expect(RECORDS.filter((record) => record in left)).toEqual([field]);
          time = LATER;
          await expect(putBack(before)).rejects.toMatchObject(CONDITION_FAILED);
          expect(await stored(executionId)).toEqual(left);
        },
      );

      it('is refused on a platform execution, and leaves the row alone', async () => {
        // A platform intent that is being started, in a launch no run claimed.
        const beingStarted = (executionId, extra) =>
          store.createExecution({
            ...execution(executionId, extra),
            status: 'CREATED',
            durableExecutionName: SECOND,
          });
        await beingStarted('e-back-platform');
        const before = await stored('e-back-platform');
        expect(before).toMatchObject({ status: 'CREATED', orchestratorStartedAt: null });
        expect(before).not.toHaveProperty('engine');
        const rollBack = (executionId) =>
          store.updateExecution({
            executionId,
            projectId: 'p1',
            ...ROLLBACK,
            nativeRecords: GIVEN,
          });
        time = LATER;
        await expect(rollBack('e-back-platform')).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored('e-back-platform')).toEqual(before);
        // The engine alone refused it: the same row of a native intent takes it.
        await beingStarted('e-back-native', { engine: NATIVE_ENGINE });
        await expect(rollBack('e-back-native')).resolves.toMatchObject({
          status: 'FAILED',
          ...GIVEN,
        });
      });

      it('puts the files of the answers back on the revision the launch left, and on no other', async () => {
        const { before } = await ended('e-back-files', 'FAILED');
        const launched = await startOver('e-back-files', 'FAILED', {
          answerAttachments: [],
          ifAttachmentRevision: before.attachmentRevision,
        });
        // The launch moved the revision on by one.
        expect(launched).toMatchObject({
          answerAttachments: [],
          attachmentRevision: before.attachmentRevision + 1,
        });
        const back = (ifAttachmentRevision) =>
          putBack(before, { answerAttachments: before.answerAttachments, ifAttachmentRevision });
        time = LATER;
        // The revision that Start read before the launch.
        await expect(back(before.attachmentRevision)).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored('e-back-files')).toEqual(launched);

        const row = await back(launched.attachmentRevision);
        expect(row).toMatchObject({
          status: 'FAILED',
          answerAttachments: [FILE],
          attachmentRevision: before.attachmentRevision + 2,
        });
        for (const field of RECORDS) expect(row[field], field).toEqual(before[field]);
      });

      it('puts nothing back once another write of the attachments has moved the revision on', async () => {
        const { before } = await ended('e-back-files-moved', 'FAILED');
        const launched = await startOver('e-back-files-moved', 'FAILED', {
          answerAttachments: [],
          ifAttachmentRevision: before.attachmentRevision,
        });
        // A reservation for an upload, written meanwhile.
        await store.updateExecution({
          executionId: 'e-back-files-moved',
          pendingAttachmentUploads: [{ attachmentId: 'reserved' }],
          answerAttachments: [],
          ifAttachmentRevision: launched.attachmentRevision,
        });
        const left = await stored('e-back-files-moved');
        time = LATER;
        await expect(
          putBack(before, {
            answerAttachments: before.answerAttachments,
            ifAttachmentRevision: launched.attachmentRevision,
          }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored('e-back-files-moved')).toEqual(left);
        for (const field of RECORDS) expect(left, field).not.toHaveProperty(field);
      });
    });

    // The mark says that the launch the row is in starts the intent over. The
    // loop of the intent reads it, and takes it off the row with its claim.
    // Until then it stays, whatever becomes of the intent: a start over that
    // no loop began is still one when the intent is launched again.
    describe('the mark of a start over', () => {
      // A start over that no loop has begun: the row as its launch left it.
      const startedOver = async (executionId, status = 'FAILED') => {
        await ended(executionId, status);
        return startOver(executionId, status, { nativeMethodology: NOW });
      };
      const unsent = (write) =>
        store.updateExecution({
          executionId: 'e-mark-unsent',
          projectId: 'p1',
          startedAt: PREPARED,
          ...write,
        });
      // The claim of a loop, without what it says of the mark.
      const CLAIM = {
        orchestratorRunId: 'run-new',
        orchestratorStartedAt: LATER,
        orchestratorExpiresAt: LATEST,
        fromStatus: 'CREATED',
        ifDurableExecutionName: SECOND,
      };

      it.each(ENDED)(
        'goes off the row of %s with the claim of the loop that begins the start over, which writes nothing else but its run',
        async (_label, status) => {
          const executionId = `e-mark-claimed-${status.toLowerCase()}`;
          const launched = await startedOver(executionId, status);
          expect(launched[MARK]).toBe(true);
          time = LATER;
          const row = await claim(executionId);
          expect(row).not.toHaveProperty(MARK);
          expect(row).toEqual({
            ...without(launched, [MARK]),
            orchestratorRunId: 'run-new',
            orchestratorStartedAt: LATER,
            orchestratorExpiresAt: LATEST,
            updatedAt: LATER,
          });
          expect(await stored(executionId)).toEqual(row);
        },
      );

      it('is taken off a row that holds none as well: the claim lands, and the row gains nothing', async () => {
        await ended('e-mark-none', 'FAILED');
        // The launch of a resume, which marks nothing.
        const launched = await startOver('e-mark-none', 'FAILED', { nativeRecords: undefined });
        expect(launched).not.toHaveProperty(MARK);
        time = LATER;
        const row = await claim('e-mark-none');
        expect(row).toEqual({
          ...launched,
          orchestratorRunId: 'run-new',
          orchestratorStartedAt: LATER,
          orchestratorExpiresAt: LATEST,
          updatedAt: LATER,
        });
        expect(await stored('e-mark-none')).toEqual(row);
      });

      // The mark goes with the claim, so under the conditions of the claim:
      // the launch that the loop was invoked for, and an intent that is still
      // being started.
      it.each([
        [
          'names another launch than the one the row is in',
          () => {},
          (executionId) => claim(executionId, { ifDurableExecutionName: FIRST }),
        ],
        ['finds an intent that the watchdog has repaired to failed', repair, claim],
        ['finds an intent that a member has cancelled', cancel, claim],
        [
          'finds an intent that was launched again meanwhile',
          (row) => resume(row),
          (executionId) => claim(executionId),
        ],
      ])(
        'stays on the row when the claim %s: the claim is refused, and the row is left alone',
        async (label, meanwhile, late) => {
          const executionId = `e-mark-kept-${label.replace(/\W/g, '-')}`;
          await meanwhile(await startedOver(executionId));
          const before = await stored(executionId);
          time = LATER;
          await expect(late(executionId)).rejects.toMatchObject(CONDITION_FAILED);
          expect(await stored(executionId)).toEqual(before);
          expect(before[MARK]).toBe(true);
        },
      );

      // What can become of an intent that was started over before a loop
      // claims it. None of it is the claim, and none of it takes the mark off
      // or puts a record back.
      it.each([
        [
          'the launch of a plain start when no loop picked the intent up',
          (row) => resume(row),
          { status: 'CREATED', durableExecutionName: THIRD, startedBy: 'u-resume' },
        ],
        [
          'the repair of the watchdog',
          repair,
          { status: 'FAILED', failureReason: 'durable_execution_not_found' },
        ],
        [
          'the launch of a plain start after that repair',
          async (row) => resume(await repair(row)),
          { status: 'CREATED', durableExecutionName: THIRD, failureReason: null },
        ],
        [
          'the rollback of that plain start, whose hand-off failed',
          async (row) => {
            const repaired = await repair(row);
            await resume(repaired);
            return store.updateExecution({
              executionId: row.executionId,
              projectId: 'p1',
              status: 'FAILED',
              fromStatus: 'CREATED',
              startedAt: row.startedAt,
              startedBy: repaired.startedBy,
              failureReason: repaired.failureReason,
              failure: repaired.failure,
              orchestratorRunId: repaired.orchestratorRunId,
              durableExecutionName: repaired.durableExecutionName,
              orchestratorStartedAt: repaired.orchestratorStartedAt,
              nativeMethodology: repaired.nativeMethodology,
              ifDurableExecutionName: THIRD,
            });
          },
          { status: 'FAILED', durableExecutionName: SECOND, startedBy: 'u-again' },
        ],
        [
          'a cancel while the intent is being started',
          cancel,
          { status: 'CANCELLED', orchestratorRunId: null },
        ],
        [
          'the name of its durable execution, written after the hand-off',
          (row) =>
            store.updateExecution({
              executionId: row.executionId,
              durableExecutionArn: 'arn:of:the:launch',
              ifDurableExecutionName: SECOND,
            }),
          { status: 'CREATED', durableExecutionArn: 'arn:of:the:launch' },
        ],
      ])('stays on the row through %s, and the records stay off', async (label, write, left) => {
        const executionId = `e-mark-through-${label.replace(/\W/g, '-')}`;
        const launched = await startedOver(executionId);
        time = LATER;
        const row = await write(launched);
        expect(row).toMatchObject({ ...left, nativeStartOver: true, updatedAt: LATER });
        expectRecordsOff(row);
        expect(await stored(executionId)).toEqual(row);
      });

      // The claim of a run and nothing else: a write that is no claim does
      // not take the mark off, whatever else it is.
      it.each([
        ['a launch, as a write with a status', { status: 'CREATED' }],
        ['a relaunch of the intent', { status: 'CREATED', orchestratorRunId: undefined }],
        ['a write that sets the intent running', { status: 'RUNNING' }],
        ['the rollback of a launch', { status: 'FAILED' }],
        ['a cancel', { status: 'CANCELLED', orchestratorRunId: null }],
        ['a write without a run to claim for', { orchestratorRunId: undefined }],
        ['a write that takes the run off the row', { orchestratorRunId: null }],
        ['a claim for a run without a name', { orchestratorRunId: '' }],
        ['a claim for a run that is a number', { orchestratorRunId: 7 }],
        ['a claim for a run that is `true`', { orchestratorRunId: true }],
        [
          'a write under the run that owns the row',
          { orchestratorRunId: undefined, fromStatus: undefined, ifOrchestratorRunId: RUN },
        ],
        ['a claim of a failed intent', { fromStatus: 'FAILED' }],
        ['a claim of a cancelled intent', { fromStatus: 'CANCELLED' }],
        ['a claim of a running intent', { fromStatus: 'RUNNING' }],
        ['a claim of a draft', { fromStatus: 'DRAFT' }],
        ['a claim that names no status to come from', { fromStatus: undefined }],
        ['a claim that names null to come from', { fromStatus: null }],
      ])('throws on null for the mark in %s, before any write', async (_label, change) => {
        ddb.send.mockClear();
        await expect(unsent({ ...CLAIM, ...change, nativeStartOver: null })).rejects.toThrow(
          new Error(NOT_A_CLAIM),
        );
        expect(ddb.send).not.toHaveBeenCalled();
      });

      it.each([
        ['`true`', true],
        ['false', false],
        ['zero', 0],
        ['an empty text', ''],
        ['the word null', 'null'],
        ['the word true', 'true'],
        ['an object', {}],
        ['a list', []],
      ])(
        'throws on %s in the place of null in the claim of a loop, before any write',
        async (_label, nativeStartOver) => {
          ddb.send.mockClear();
          await expect(unsent({ ...CLAIM, nativeStartOver })).rejects.toThrow(
            new Error(NOT_A_CLAIM),
          );
          expect(ddb.send).not.toHaveBeenCalled();
        },
      );

      // Only the launch of a start over marks a row, by itself: no write of
      // an execution takes the mark as a value.
      it.each([
        [
          'the launch of a start over',
          { status: 'CREATED', fromStatus: 'FAILED', nativeRecords: null },
        ],
        [
          'the rollback of a start over',
          {
            status: 'CANCELLED',
            fromStatus: 'CREATED',
            ifDurableExecutionName: SECOND,
            ifOrchestratorUnclaimed: true,
            nativeRecords: { nativeBegun: true },
          },
        ],
        ['the first launch of a draft', { status: 'CREATED', fromStatus: 'DRAFT' }],
        ['the launch of a resume', { status: 'CREATED', fromStatus: 'FAILED' }],
        [
          'the launch of an intent that was never picked up',
          {
            status: 'CREATED',
            fromStatus: 'CREATED',
            ifOrchestratorUnclaimed: true,
            ifDurableExecutionName: SECOND,
          },
        ],
        ['the claim of a loop', CLAIM],
        ['a write under the run that owns the row', { ifOrchestratorRunId: RUN }],
        ['a write without a condition', {}],
      ])('throws on a mark that %s would set, before any write', async (_label, write) => {
        ddb.send.mockClear();
        await expect(unsent({ ...write, nativeStartOver: true })).rejects.toThrow(
          new Error(NOT_A_CLAIM),
        );
        expect(ddb.send).not.toHaveBeenCalled();
      });

      // The words of the two operations do not mix: the rollback of a start
      // over says what becomes of the mark among its records.
      it('throws on null for the mark beside the records of a rollback, before any write', async () => {
        ddb.send.mockClear();
        await expect(
          unsent({
            status: 'FAILED',
            fromStatus: 'CREATED',
            ifDurableExecutionName: SECOND,
            ifOrchestratorUnclaimed: true,
            nativeRecords: { nativeBegun: true },
            nativeStartOver: null,
          }),
        ).rejects.toThrow(new Error(NOT_A_CLAIM));
        expect(ddb.send).not.toHaveBeenCalled();
      });
    });

    // After the launch the row is the one of an intent whose workspace was
    // never set up: the writers of the records ask of it what they ask of a
    // row after a first start.
    it.each(ENDED)(
      'leaves a row of %s that takes the records again in their order, and each once',
      async (_label, status) => {
        const executionId = `e-over-again-${status.toLowerCase()}`;
        await ended(executionId, status);
        const launched = await startOver(executionId, status, { nativeMethodology: NOW });
        const repos = [{ repo: 'acme/api', startCommit: SHA256 }];
        const install = { ...INSTALL, version: '4.0.0' };
        const conversation = { ...CONVERSATION, sessionId: 'conversation-of-the-new-run' };
        time = LATER;

        // No install before the checkouts, and no conversation before the install.
        await expect(store.recordNativeInstall({ executionId, install })).rejects.toMatchObject(
          CONDITION_FAILED,
        );
        await expect(
          store.recordNativeConversation({ executionId, conversation }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored(executionId)).toEqual(launched);

        const prepared = await store.recordNativeWorkspace({ executionId, repos });
        expect(prepared.nativeWorkspace).toEqual({ repos, preparedAt: LATER });
        await expect(
          store.recordNativeConversation({ executionId, conversation }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        const installed = await store.recordNativeInstall({ executionId, install });
        expect(installed.nativeInstall).toEqual({ ...install, installedAt: LATER });
        await store.recordNativeConversation({ executionId, conversation });

        // The loop of the start over claims the launch, which takes the mark
        // of the start over off the row, and marks the work.
        expect((await stored(executionId))[MARK]).toBe(true);
        await claim(executionId);
        await expect(
          store.updateExecution({ executionId, ifOrchestratorRunId: RUN, nativeBegun: true }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        const row = await store.updateExecution({
          executionId,
          ifOrchestratorRunId: 'run-new',
          nativeBegun: true,
        });
        expect(row).toEqual({
          ...without(launched, [MARK]),
          orchestratorRunId: 'run-new',
          orchestratorStartedAt: LATER,
          orchestratorExpiresAt: LATEST,
          updatedAt: LATER,
          nativeWorkspace: { repos, preparedAt: LATER },
          nativeInstall: { ...install, installedAt: LATER },
          nativeConversation: { ...conversation, updatedAt: LATER },
          nativeBegun: true,
        });

        // Each is written once, as on any row.
        await expect(
          store.recordNativeWorkspace({ executionId, repos: REPOS }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        await expect(
          store.recordNativeInstall({ executionId, install: INSTALL }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored(executionId)).toEqual(row);
      },
    );

    // A job of the run before can still be setting the workspace up when the
    // intent is started over: its loop died, or its dispatch was never
    // answered. It read the row in the launch before. Its record is refused on
    // the row of the start over, so the run that follows finds no record,
    // empties the workspace and sets it up itself. The record of that run
    // names the launch of the start over, and lands.
    describe('beside the checkouts of a job that read the row in the launch before', () => {
      const late = (executionId) =>
        store.recordNativeWorkspace({ executionId, repos: REPOS, ifDurableExecutionName: FIRST });
      const NEW_REPOS = [{ repo: 'acme/api', startCommit: SHA256 }];

      it.each(ENDED)(
        'refuses them on the row of %s that was started over, and takes those of the run that follows',
        async (_label, status) => {
          const executionId = `e-over-late-checkouts-${status.toLowerCase()}`;
          // The run before ended before it recorded its checkouts.
          await ended(executionId, status, { records: 0 });
          const launched = await startOver(executionId, status, { nativeMethodology: NOW });
          time = LATER;

          await expect(late(executionId)).rejects.toMatchObject(CONDITION_FAILED);

          expect(await stored(executionId)).toEqual(launched);
          expectRecordsOff(launched);

          const row = await store.recordNativeWorkspace({
            executionId,
            repos: NEW_REPOS,
            ifDurableExecutionName: SECOND,
          });
          expect(row).toEqual({
            ...launched,
            updatedAt: LATER,
            nativeWorkspace: { repos: NEW_REPOS, preparedAt: LATER },
          });
          expect(await stored(executionId)).toEqual(row);
        },
      );

      // A hand-off that failed puts the launch of before back on the row,
      // with no record of the checkouts, as the request read it.
      it('takes the checkouts of that job again once the start over was rolled back, and none of the run that was taken back', async () => {
        const executionId = 'e-over-late-checkouts-rollback';
        const { before } = await ended(executionId, 'FAILED', { records: 0 });
        await startOver(executionId, 'FAILED', { nativeMethodology: NOW });
        await expect(late(executionId)).rejects.toMatchObject(CONDITION_FAILED);
        const restored = await putBack(before, { nativeMethodology: before.nativeMethodology });
        expect(restored).toMatchObject({ status: 'FAILED', durableExecutionName: FIRST });
        expectRecordsOff(restored);
        time = LATER;

        await expect(
          store.recordNativeWorkspace({
            executionId,
            repos: NEW_REPOS,
            ifDurableExecutionName: SECOND,
          }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        const row = await late(executionId);

        expect(row.nativeWorkspace).toEqual({ repos: REPOS, preparedAt: LATER });
        expect(await stored(executionId)).toEqual(row);
      });
    });
  });

  // A launch clears `orchestratorStartedAt` and the claim of a run sets it, so
  // a write that carries this condition lands only while no run has claimed
  // the launch the row is in. Start carries it when it launches again an
  // intent that was never picked up.
  describe('a write that needs a launch no run has claimed', () => {
    const CONDITION_FAILED = { name: 'ConditionalCheckFailedException' };
    const CLAIMED_AT = '2026-12-02T10:00:05.000Z';
    const created = (executionId) =>
      store.createExecution({ ...native(executionId), status: 'CREATED' });
    // A claim that carries the condition.
    const claim = (executionId, orchestratorRunId, more = {}) =>
      store.updateExecution({
        executionId,
        orchestratorRunId,
        orchestratorStartedAt: CLAIMED_AT,
        fromStatus: 'CREATED',
        ifOrchestratorUnclaimed: true,
        ...more,
      });
    // What Start writes: it clears the time of the claim.
    const launch = (executionId, more = {}) =>
      store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: 'CREATED',
        orchestratorStartedAt: null,
        ...more,
      });
    const dropClaimTime = (executionId) =>
      baseSend.call(
        tableClient,
        new UpdateCommand({
          TableName: tableName,
          Key: executionMetaKey(executionId),
          UpdateExpression: 'REMOVE orchestratorStartedAt',
        }),
      );

    it('passes on a row that has no time of a claim', async () => {
      await created('e-unclaimed-absent');
      await dropClaimTime('e-unclaimed-absent');
      expect(await stored('e-unclaimed-absent')).not.toHaveProperty('orchestratorStartedAt');
      const row = await claim('e-unclaimed-absent', 'run-a');
      expect(row).toMatchObject({ orchestratorRunId: 'run-a', orchestratorStartedAt: CLAIMED_AT });
      expect(await stored('e-unclaimed-absent')).toEqual(row);
    });

    it('passes on a row whose time of a claim a launch has set to null', async () => {
      await created('e-unclaimed-null');
      await launch('e-unclaimed-null');
      const launched = await stored('e-unclaimed-null');
      expect(launched).toHaveProperty('orchestratorStartedAt', null);
      const row = await claim('e-unclaimed-null', 'run-a');
      expect(row).toMatchObject({ orchestratorRunId: 'run-a', orchestratorStartedAt: CLAIMED_AT });
    });

    it('fails on a row that a run has claimed, and leaves the row to that run', async () => {
      await created('e-claimed');
      await claim('e-claimed', 'run-a');
      const before = await stored('e-claimed');
      time = LATER;
      // A second claim with the condition, and a second launch.
      await expect(claim('e-claimed', 'run-b')).rejects.toMatchObject(CONDITION_FAILED);
      await expect(launch('e-claimed', { ifOrchestratorUnclaimed: true })).rejects.toMatchObject(
        CONDITION_FAILED,
      );
      expect(await stored('e-claimed')).toEqual(before);
    });

    it('is claimed again after the next launch has cleared the time of the claim', async () => {
      await created('e-relaunched');
      await claim('e-relaunched', 'run-a');
      await launch('e-relaunched');
      const row = await claim('e-relaunched', 'run-b');
      expect(row).toMatchObject({ orchestratorRunId: 'run-b', orchestratorStartedAt: CLAIMED_AT });
    });

    it('still asks for the other conditions of the write', async () => {
      await store.createExecution(native('e-unclaimed-running'));
      const before = await stored('e-unclaimed-running');
      expect(before).toMatchObject({ status: 'RUNNING', orchestratorStartedAt: null });
      await expect(claim('e-unclaimed-running', 'run-a')).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored('e-unclaimed-running')).toEqual(before);
    });

    it.each([
      ['without the option', {}],
      ['with the option switched off', { ifOrchestratorUnclaimed: false }],
    ])('writes a claimed row as before %s', async (_label, option) => {
      const executionId = `e-claimed-${Object.keys(option).length}`;
      await created(executionId);
      await claim(executionId, 'run-a');
      time = LATER;
      const row = await launch(executionId, option);
      expect(row).toMatchObject({
        status: 'CREATED',
        orchestratorRunId: 'run-a',
        orchestratorStartedAt: null,
        updatedAt: LATER,
      });
      // A claim without the condition takes a row that is claimed, as it did.
      await claim(executionId, 'run-b');
      await expect(
        store.updateExecution({
          executionId,
          orchestratorRunId: 'run-c',
          orchestratorStartedAt: CLAIMED_AT,
          fromStatus: 'CREATED',
          ...option,
        }),
      ).resolves.toMatchObject({ orchestratorRunId: 'run-c' });
    });
  });

  // Start names a new durable execution on the row with every launch. The
  // loop of a launch writes its claim, and a failure it has no run for, only
  // while the row still names that execution: the loop of an earlier launch
  // that wakes up late then claims nothing and fails nothing.
  describe('a write that needs the row to name a durable execution', () => {
    const CONDITION_FAILED = { name: 'ConditionalCheckFailedException' };
    const CLAIMED_AT = '2026-12-02T10:00:05.000Z';
    const FIRST = 'intent-e-launch-1';
    const SECOND = 'intent-e-launch-2';
    // A native intent as Start leaves it: being started, and naming `launch`.
    const launched = async (executionId, launch = FIRST) => {
      await store.createExecution({
        ...native(executionId),
        status: 'CREATED',
        durableExecutionName: launch,
      });
      return stored(executionId);
    };
    // What the loop of `launch` writes first.
    const claim = (executionId, orchestratorRunId, launch, more = {}) =>
      store.updateExecution({
        executionId,
        orchestratorRunId,
        orchestratorStartedAt: CLAIMED_AT,
        fromStatus: 'CREATED',
        ifDurableExecutionName: launch,
        ...more,
      });
    // What Start writes when it launches the intent again.
    const relaunch = (executionId, launch) =>
      store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: 'CREATED',
        durableExecutionName: launch,
        orchestratorStartedAt: null,
        ifOrchestratorUnclaimed: true,
      });
    const dropName = (executionId) =>
      baseSend.call(
        tableClient,
        new UpdateCommand({
          TableName: tableName,
          Key: executionMetaKey(executionId),
          UpdateExpression: 'REMOVE durableExecutionName',
        }),
      );

    it('passes while the row names the execution, and writes what it carries', async () => {
      const before = await launched('e-named');
      expect(before.durableExecutionName).toBe(FIRST);
      time = LATER;
      const row = await claim('e-named', 'run-a', FIRST);
      expect(row).toEqual({
        ...before,
        orchestratorRunId: 'run-a',
        orchestratorStartedAt: CLAIMED_AT,
        updatedAt: LATER,
      });
      expect(await stored('e-named')).toEqual(row);
    });

    it('fails on a row that names another execution, and leaves the row alone', async () => {
      await launched('e-named-other');
      await relaunch('e-named-other', SECOND);
      const before = await stored('e-named-other');
      expect(before).toMatchObject({ status: 'CREATED', durableExecutionName: SECOND });
      time = LATER;
      // The claim of the loop of the earlier launch, and its failure.
      await expect(claim('e-named-other', 'run-late', FIRST)).rejects.toMatchObject(
        CONDITION_FAILED,
      );
      await expect(
        store.updateExecution({
          executionId: 'e-named-other',
          projectId: 'p1',
          status: 'FAILED',
          fromStatus: 'CREATED',
          failureReason: 'orchestrator_error',
          ifDurableExecutionName: FIRST,
        }),
      ).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored('e-named-other')).toEqual(before);

      // The loop of the launch that the row names claims it.
      await expect(claim('e-named-other', 'run-own', SECOND)).resolves.toMatchObject({
        orchestratorRunId: 'run-own',
        durableExecutionName: SECOND,
      });
    });

    it.each([
      ['holds null for the name', async (executionId) => launched(executionId, null)],
      [
        'has no name at all',
        async (executionId) => {
          await launched(executionId);
          await dropName(executionId);
        },
      ],
    ])('fails on a row that %s, and leaves the row alone', async (_label, arrange) => {
      const executionId = `e-unnamed-${_label.replace(/\W/g, '-')}`;
      await arrange(executionId);
      const before = await stored(executionId);
      expect(before.durableExecutionName ?? null).toBeNull();
      time = LATER;
      await expect(claim(executionId, 'run-a', FIRST)).rejects.toMatchObject(CONDITION_FAILED);
      expect(await stored(executionId)).toEqual(before);
    });

    // A step of the loop runs at least once: the claim that ran before does
    // not stand against the one that runs again.
    it('passes again for the same execution after a claim has landed', async () => {
      await launched('e-named-twice');
      await claim('e-named-twice', 'run-a', FIRST);
      time = LATER;
      const row = await claim('e-named-twice', 'run-b', FIRST);
      expect(row).toMatchObject({
        status: 'CREATED',
        orchestratorRunId: 'run-b',
        orchestratorStartedAt: CLAIMED_AT,
        durableExecutionName: FIRST,
        updatedAt: LATER,
      });
      expect(await stored('e-named-twice')).toEqual(row);
    });

    it('follows the name through a launch and its rollback', async () => {
      await launched('e-named-rollback');
      await relaunch('e-named-rollback', SECOND);
      await expect(claim('e-named-rollback', 'run-late', FIRST)).rejects.toMatchObject(
        CONDITION_FAILED,
      );
      // The hand-off of the second launch failed: Start puts the name back.
      await store.updateExecution({
        executionId: 'e-named-rollback',
        projectId: 'p1',
        status: 'CREATED',
        fromStatus: 'CREATED',
        durableExecutionName: FIRST,
        orchestratorStartedAt: null,
      });
      await expect(claim('e-named-rollback', 'run-second', SECOND)).rejects.toMatchObject(
        CONDITION_FAILED,
      );
      await expect(claim('e-named-rollback', 'run-first', FIRST)).resolves.toMatchObject({
        orchestratorRunId: 'run-first',
        durableExecutionName: FIRST,
      });
    });

    it.each([
      ['the status', { fromStatus: 'RUNNING' }],
      ['the run', { ifOrchestratorRunId: 'run-other' }],
      ['a launch that no run has claimed', { ifOrchestratorUnclaimed: true }],
    ])(
      'still asks for %s: the name alone does not let the write pass',
      async (_label, condition) => {
        const executionId = `e-named-and-${Object.keys(condition)[0]}`;
        await launched(executionId);
        await claim(executionId, 'run-a', FIRST);
        const before = await stored(executionId);
        time = LATER;
        await expect(
          store.updateExecution({
            executionId,
            projectId: 'p1',
            failureReason: 'late',
            ifDurableExecutionName: FIRST,
            ...condition,
          }),
        ).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored(executionId)).toEqual(before);
      },
    );

    it.each([
      ['the status', { fromStatus: 'CREATED' }],
      ['the run', { ifOrchestratorRunId: 'run-a' }],
    ])(
      'fails beside %s that holds when the row names another execution',
      async (_label, condition) => {
        const executionId = `e-other-and-${Object.keys(condition)[0]}`;
        await launched(executionId);
        await claim(executionId, 'run-a', FIRST);
        const before = await stored(executionId);
        time = LATER;
        const write = (ifDurableExecutionName) =>
          store.updateExecution({
            executionId,
            projectId: 'p1',
            failureReason: 'late',
            ifDurableExecutionName,
            ...condition,
          });
        await expect(write(SECOND)).rejects.toMatchObject(CONDITION_FAILED);
        expect(await stored(executionId)).toEqual(before);
        // With the name of the row the same write lands.
        await expect(write(FIRST)).resolves.toMatchObject({
          failureReason: 'late',
          updatedAt: LATER,
        });
      },
    );

    it.each([
      ['without the option', 'absent', {}],
      ['with null for the option', 'null', { ifDurableExecutionName: null }],
      ['with an empty name for the option', 'empty', { ifDurableExecutionName: '' }],
    ])('writes a row that names another execution as before %s', async (_label, id, option) => {
      const executionId = `e-named-plain-${id}`;
      await launched(executionId, SECOND);
      time = LATER;
      // A claim on the status alone, as a loop wrote it before Start named
      // the launch in its event.
      const row = await store.updateExecution({
        executionId,
        orchestratorRunId: 'run-a',
        orchestratorStartedAt: CLAIMED_AT,
        fromStatus: 'CREATED',
        ...option,
      });
      expect(row).toMatchObject({
        orchestratorRunId: 'run-a',
        durableExecutionName: SECOND,
        updatedAt: LATER,
      });
    });
  });

  // ── The stage rows of a native intent ──
  // The loop of a native intent writes what a turn reported of its progress as
  // stage rows, and as the plan and the place on the row of the intent. The
  // rows are a projection for the pages: one writer, the loop, and made anew
  // from the next report. The role of that loop may put and update items of
  // the table and may not delete them, so no row is deleted: the plan says
  // which rows are the stages of the intent, and the rows and the row of the
  // intent are one transaction. Only DynamoDB evaluates the conditions of that
  // write and commits its transaction, so these tests send to DynamoDB Local,
  // with a client built as the Lambda of the loop builds its own: without
  // options for the marshalling (v2-orchestrator/index.js).
  describe('the stage rows of a native intent', () => {
    const CONDITION_FAILED = { name: 'ConditionalCheckFailedException' };
    const RUN = 'run-loop';
    const OTHER_RUN = 'run-other';
    const LATEST = '2026-12-02T12:00:00.000Z';
    const loopClient = DynamoDBDocumentClient.from(localDynamoDb);
    const send = vi.fn((command) => baseSend.call(loopClient, command));
    let loop;

    beforeAll(() => {
      loop = createProcessStore({ ddb: { send }, tableName, clock: () => time });
    });
    beforeEach(() => {
      send.mockClear();
    });

    // The plan of a report, and the plan of a later one.
    const PLAN = {
      scope: 'feature',
      phases: [
        {
          id: 'inception',
          name: 'Inception',
          stages: [
            { id: 'intent-capture' },
            { id: 'reverse-engineering', excluded: true },
            { id: 'requirements-analysis' },
          ],
        },
        { id: 'construction', name: 'Construction', stages: [{ id: 'code-generation' }] },
      ],
    };
    const NEXT_PLAN = {
      scope: null,
      phases: [{ id: 'construction', name: 'Construction', stages: [{ id: 'code-generation' }] }],
    };
    const PLACE = { currentPhase: 'inception', currentStage: 'requirements-analysis' };

    const row = (executionId) => loop.getExecution(executionId, { consistentRead: true });
    const rowsOf = (executionId) => loop.listStages(executionId);
    const bySk = (a, b) => (a.sk < b.sk ? -1 : 1);
    const idOf = (stage) => stage.stageInstanceId;
    const without = (item, fields) =>
      Object.fromEntries(Object.entries(item).filter(([field]) => !fields.includes(field)));
    // The writes of every transaction that was sent, one list per transaction.
    const transactions = () =>
      send.mock.calls
        .filter(([command]) => command instanceof TransactWriteCommand)
        .map(([command]) => command.input.TransactItems);
    // What was sent to change the table since the last clearing, as the role of
    // the loop would be asked for it: each command that is no read, with the
    // kind of each of its writes, in the order of their names.
    const READS = [GetCommand, QueryCommand];
    const writesSent = () =>
      send.mock.calls
        .map(([command]) => command)
        .filter((command) => !READS.some((read) => command instanceof read))
        .map((command) =>
          command instanceof TransactWriteCommand
            ? command.input.TransactItems.flatMap((item) => Object.keys(item)).toSorted()
            : command.constructor.name,
        );
    // One transaction: the update of the row of the intent, and a put per row.
    const oneTransactionOf = (rows) => [[...Array.from({ length: rows }, () => 'Put'), 'Update']];

    // A stage row as the loop asks for it.
    const stage = (executionId, stageId, state, phase = 'inception') => ({
      stageInstanceId: nativeStageInstanceId(executionId, stageId),
      stageId,
      phase,
      state,
    });
    const many = (executionId, count, { from = 0, state = 'PENDING' } = {}) =>
      Array.from({ length: count }, (_unused, index) =>
        stage(executionId, `stage-${from + index}`, state),
      );
    // An intent that a loop has claimed: its row names the run of that loop.
    const ownedBy = async (executionId, run = RUN, make = native) => {
      await loop.createExecution(make(executionId));
      await loop.updateExecution({ executionId, orchestratorRunId: run });
      return row(executionId);
    };
    const write = (executionId, input, run = RUN) =>
      loop.writeNativeStages({ executionId, ifOrchestratorRunId: run, ...input });
    // What a report left: three stage rows, the plan and the place.
    const reported = async (executionId, run = RUN) => {
      await write(
        executionId,
        {
          stages: [
            stage(executionId, 'intent-capture', 'SUCCEEDED'),
            stage(executionId, 'requirements-analysis', 'WAITING_FOR_HUMAN'),
            stage(executionId, 'code-generation', 'PENDING', 'construction'),
          ],
          nativePlan: PLAN,
          ...PLACE,
        },
        run,
      );
      return { meta: await row(executionId), stages: await rowsOf(executionId) };
    };
    // What a cancel writes: it takes the run off the row.
    const cancel = (executionId) =>
      store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'CANCELLED',
        fromStatus: 'RUNNING',
        orchestratorRunId: null,
        completedAt: LATER,
      });

    it('writes each row as a whole stage row, without a time of a start and without a run', async () => {
      const executionId = 'e-stages-written';
      await ownedBy(executionId);
      const due = [
        stage(executionId, 'intent-capture', 'SUCCEEDED'),
        stage(executionId, 'requirements-analysis', 'WAITING_FOR_HUMAN'),
        stage(executionId, 'functional-design', 'RUNNING', 'construction'),
        stage(executionId, 'code-generation', 'PENDING', 'construction'),
        stage(executionId, 'build-and-test', 'SKIPPED', 'construction'),
        stage(executionId, 'deployment', 'FAILED', 'operations'),
      ];
      time = LATER;
      const written = await write(executionId, { stages: due });

      const held = await rowsOf(executionId);
      expect(held).toHaveLength(due.length);
      for (const { stageInstanceId, stageId, phase, state } of due) {
        const item = held.find((entry) => entry.stageInstanceId === stageInstanceId);
        expect(item, stageId).toMatchObject({
          pk: `EXEC#${executionId}`,
          sk: `STAGE#${stageInstanceId}`,
          GSI2PK: `EXEC#${executionId}`,
          GSI2SK: `TYPE#STAGE#STATE#${state}#${stageInstanceId}`,
          type: 'Stage',
          executionId,
          stageInstanceId,
          stageId,
          phase,
          state,
          attempt: 0,
          // A report says how far a stage is and not when it began, also of
          // the stage that runs.
          startedAt: null,
          completedAt: null,
          updatedAt: LATER,
        });
        // Whole: every field that a stage row of the engine has, and no other.
        // It names no run: a row that a later report leaves as it is is not
        // written again, and would name the run of an attempt before.
        expect(item, stageId).not.toHaveProperty('orchestratorRunId');
        expect(Object.keys(item).toSorted(), stageId).toEqual(
          Object.keys(
            buildStageRow({ executionId, stageInstanceId, stageId, now: LATER }),
          ).toSorted(),
        );
      }
      // The rows it answers with are the rows it wrote.
      expect(written.map(idOf)).toEqual(due.map(idOf));
      expect(written.toSorted(bySk)).toEqual(held);
    });

    it('writes rows that the readers of an execution find among its stages', async () => {
      const executionId = 'e-stages-read';
      await ownedBy(executionId);
      const { stages } = await reported(executionId);
      expect(stages.map((entry) => entry.stageId).toSorted()).toEqual([
        'code-generation',
        'intent-capture',
        'requirements-analysis',
      ]);
      const records = await loop.getExecutionRecords(executionId, { consistentRead: true });
      expect(records.stages).toEqual(stages);
      expect(records.meta).toMatchObject({ executionId, nativePlan: PLAN, ...PLACE });
      expect(
        await loop.getStage(executionId, nativeStageInstanceId(executionId, 'code-generation'), {
          consistentRead: true,
        }),
      ).toMatchObject({ stageId: 'code-generation', phase: 'construction', state: 'PENDING' });
    });

    it('leaves the row of a stage that a later call does not name in the table, untouched', async () => {
      const executionId = 'e-stages-unnamed';
      await ownedBy(executionId);
      const { stages: before } = await reported(executionId);
      const left = (stageId) => before.find((entry) => entry.stageId === stageId);
      send.mockClear();
      time = LATER;
      await write(executionId, {
        stages: [
          stage(executionId, 'requirements-analysis', 'SUCCEEDED'),
          stage(executionId, 'user-stories', 'RUNNING'),
        ],
      });
      // The row of the intent with the row that changed and the one that came,
      // and nothing that takes a row out of the table.
      expect(writesSent()).toEqual(oneTransactionOf(2));

      const held = await rowsOf(executionId);
      expect(held.map((entry) => [entry.stageId, entry.state, entry.updatedAt]).toSorted()).toEqual(
        [
          ['code-generation', 'PENDING', PREPARED],
          ['intent-capture', 'SUCCEEDED', PREPARED],
          ['requirements-analysis', 'SUCCEEDED', LATER],
          ['user-stories', 'RUNNING', LATER],
        ],
      );
      // The two that the call did not name are the items they were.
      for (const stageId of ['intent-capture', 'code-generation']) {
        expect(
          held.find((entry) => entry.stageId === stageId),
          stageId,
        ).toEqual(left(stageId));
      }
    });

    it('sets the plan and the place of the intent on its row, and moves the time of the row', async () => {
      const executionId = 'e-stages-plan';
      const before = await ownedBy(executionId);
      expect(before).not.toHaveProperty('nativePlan');
      time = LATER;
      await write(executionId, { nativePlan: PLAN, ...PLACE });
      expect(await row(executionId)).toEqual({
        ...before,
        nativePlan: PLAN,
        ...PLACE,
        updatedAt: LATER,
      });
    });

    it.each([
      ['a plan', { nativePlan: NEXT_PLAN }],
      ['null for the plan', { nativePlan: null }],
      ['a phase', { currentPhase: 'construction' }],
      ['null for the phase', { currentPhase: null }],
      ['a stage', { currentStage: 'code-generation' }],
      ['null for the stage', { currentStage: null }],
      ['none of the three', {}],
    ])(
      'changes what a call gives with %s, leaves the rest of the plan and the place as it is, and moves the time',
      async (label, given) => {
        const executionId = `e-stages-given-${label.replace(/\W/g, '-')}`;
        await ownedBy(executionId);
        const { meta: before } = await reported(executionId);
        expect(before).toMatchObject({ nativePlan: PLAN, ...PLACE, updatedAt: PREPARED });
        time = LATER;
        await write(executionId, {
          stages: [stage(executionId, 'intent-capture', 'SUCCEEDED')],
          ...given,
        });

        const after = await row(executionId);
        // Null takes the plan off the row, and is held for the phase and the stage.
        const expected = { ...before, ...given, updatedAt: LATER };
        expect(after).toEqual(
          given.nativePlan === null ? without(expected, ['nativePlan']) : expected,
        );
        if (given.nativePlan === null) expect(after).not.toHaveProperty('nativePlan');
      },
    );

    it('gives a page no plan and no stage row once a report took the plan off the row, and leaves the rows in the table', async () => {
      const executionId = 'e-stages-unread';
      await ownedBy(executionId);
      const { meta, stages } = await reported(executionId);
      expect(shownNativeProgress(meta, stages)).toMatchObject({ stages });
      send.mockClear();
      // What the loop writes for a report that it cannot show.
      await write(executionId, {
        nativePlan: null,
        currentPhase: null,
        currentStage: null,
      });
      expect(writesSent()).toEqual(oneTransactionOf(0));

      const after = await row(executionId);
      expect(after).not.toHaveProperty('nativePlan');
      expect(after).toMatchObject({ currentPhase: null, currentStage: null });
      // The rows are the items they were, and a page is given none of them.
      expect(await rowsOf(executionId)).toEqual(stages);
      expect(shownNativeProgress(after, await rowsOf(executionId))).toEqual({
        plan: null,
        stages: [],
      });
      expect(shownNativePlace(after)).toEqual({
        scope: null,
        currentPhase: null,
        currentStage: null,
      });
    });

    // A loop that a cancel or a later launch has retired writes nothing, and a
    // runtime of a platform execution has no such rows.
    it.each([
      [
        'names another run',
        async (executionId) => {
          await ownedBy(executionId, OTHER_RUN);
          await reported(executionId, OTHER_RUN);
        },
      ],
      [
        'names no run, after a cancel',
        async (executionId) => {
          await ownedBy(executionId);
          await reported(executionId);
          await cancel(executionId);
        },
      ],
      [
        'never named a run',
        async (executionId) => {
          await loop.createExecution(native(executionId));
        },
      ],
      [
        'is of a platform execution, and names the run',
        async (executionId) => {
          await ownedBy(executionId, RUN, execution);
          await loop.putStage({
            executionId,
            stageInstanceId: 'si-of-the-engine',
            stageId: 'requirements-analysis',
            phase: 'inception',
            state: 'RUNNING',
          });
          await loop.putStage({
            executionId,
            stageInstanceId: 'si-of-the-engine-2',
            stageId: 'code-generation',
            phase: 'construction',
            state: 'PENDING',
          });
        },
      ],
    ])(
      'is refused on a row that %s, and writes nothing at all: no row, no plan, no place',
      async (label, arrange) => {
        const executionId = `e-stages-refused-${label.replace(/\W/g, '-')}`;
        await arrange(executionId);
        const before = await row(executionId);
        const held = await rowsOf(executionId);
        time = LATER;

        await expect(
          write(executionId, {
            // The rows there are changed, and one that is new.
            stages: [
              ...held.map(({ stageInstanceId, stageId, phase }) => ({
                stageInstanceId,
                stageId,
                phase,
                state: 'SUCCEEDED',
              })),
              stage(executionId, 'user-stories', 'RUNNING'),
            ],
            nativePlan: NEXT_PLAN,
            currentPhase: 'construction',
            currentStage: 'user-stories',
          }),
        ).rejects.toMatchObject(CONDITION_FAILED);

        expect(await row(executionId)).toEqual(before);
        expect(await rowsOf(executionId)).toEqual(held);
      },
    );

    it('is refused for an execution that does not exist, and creates neither its row nor a stage row', async () => {
      const executionId = 'e-stages-absent';
      await expect(
        write(executionId, {
          stages: [stage(executionId, 'intent-capture', 'RUNNING')],
          nativePlan: PLAN,
          ...PLACE,
        }),
      ).rejects.toMatchObject(CONDITION_FAILED);
      expect(await row(executionId)).toBeNull();
      expect(await rowsOf(executionId)).toEqual([]);
    });

    it('refuses a missing execution id like every other write', async () => {
      await expect(
        write(undefined, { stages: [stage('e-stages-no-id', 'intent-capture', 'RUNNING')] }),
      ).rejects.toMatchObject({ name: 'InvalidExecutionIdError' });
      expect(await rowsOf(undefined)).toEqual([]);
    });

    // A transaction of DynamoDB holds a hundred writes, and the row of the
    // intent is one of them. A report holds fewer stages than that.
    describe('as one transaction with the row of the intent', () => {
      const AT_MOST = 'At most 99 stage rows are written at once';

      // One row, the rows of the widest report that a turn can make, and as
      // many as a transaction holds beside the row of the intent.
      it.each([1, NATIVE_PROGRESS_STAGES, 99])(
        'writes %i rows, the plan and the place in one transaction',
        async (count) => {
          const executionId = `e-stages-one-${count}`;
          const before = await ownedBy(executionId);
          const due = many(executionId, count);
          send.mockClear();
          time = LATER;
          const written = await write(executionId, { stages: due, nativePlan: PLAN, ...PLACE });
          expect(writesSent()).toEqual(oneTransactionOf(count));
          const [writes] = transactions();
          expect(writes).toHaveLength(count + 1);
          expect(writes.filter((item) => item.Update).map((item) => item.Update.Key)).toEqual([
            executionMetaKey(executionId),
          ]);

          const held = await rowsOf(executionId);
          expect(held.map(idOf).toSorted()).toEqual(due.map(idOf).toSorted());
          expect(
            held.every((entry) => entry.state === 'PENDING' && entry.updatedAt === LATER),
          ).toBe(true);
          expect(written).toHaveLength(count);
          expect(await row(executionId)).toEqual({
            ...before,
            nativePlan: PLAN,
            ...PLACE,
            updatedAt: LATER,
          });
        },
      );

      it.each([100, 101, 150])(
        'throws on %i rows before any write: no row, no plan and no place',
        async (count) => {
          const executionId = `e-stages-over-${count}`;
          const before = await ownedBy(executionId);
          send.mockClear();
          time = LATER;
          await expect(
            write(executionId, { stages: many(executionId, count), nativePlan: PLAN, ...PLACE }),
          ).rejects.toThrow(new Error(AT_MOST));
          expect(send).not.toHaveBeenCalled();
          expect(await row(executionId)).toEqual(before);
          expect(await rowsOf(executionId)).toEqual([]);
        },
      );

      it('changes and adds rows beside the rows that stay, in one transaction each time, so the table can hold more rows than a call writes', async () => {
        const executionId = 'e-stages-many-mixed';
        await ownedBy(executionId);
        const first = many(executionId, 99);
        await write(executionId, { stages: first });
        send.mockClear();
        time = LATER;
        // Forty rows change and fifty-nine are new: 99 rows, and none goes.
        const changed = many(executionId, 40, { from: 59, state: 'SUCCEEDED' });
        const added = many(executionId, 59, { from: 99, state: 'RUNNING' });
        await write(executionId, { stages: [...changed, ...added] });
        expect(writesSent()).toEqual(oneTransactionOf(99));

        const held = await rowsOf(executionId);
        const state = (rows) =>
          Object.fromEntries(rows.map((entry) => [entry.stageInstanceId, entry.state]));
        expect(state(held)).toEqual(state([...first, ...changed, ...added]));
        expect(held).toHaveLength(158);
        // The fifty-nine that the second call did not name were not written again.
        expect(held.filter((entry) => entry.updatedAt === PREPARED)).toHaveLength(59);
      });

      // The condition on the run is in the transaction of the rows: a loop
      // that a cancel or a later launch has retired, after rows of its own
      // landed, writes nothing of it.
      it.each([
        [
          'names the run of a later launch, which claimed the intent since',
          async (executionId) => {
            await ownedBy(executionId);
            await reported(executionId);
            await store.updateExecution({ executionId, orchestratorRunId: OTHER_RUN });
          },
        ],
        [
          'names no run, after a cancel',
          async (executionId) => {
            await ownedBy(executionId);
            await reported(executionId);
            await cancel(executionId);
          },
        ],
        [
          'is of a platform execution, and names the run',
          async (executionId) => {
            await ownedBy(executionId, RUN, execution);
          },
        ],
        ['does not exist', async () => {}],
      ])(
        'writes none of 99 rows, no plan and no place on a row that %s, and sends it once',
        async (label, arrange) => {
          const executionId = `e-stages-many-refused-${label.replace(/\W/g, '-')}`;
          await arrange(executionId);
          const before = await row(executionId);
          const held = await rowsOf(executionId);
          send.mockClear();
          time = LATER;

          await expect(
            write(executionId, {
              stages: many(executionId, 99),
              nativePlan: NEXT_PLAN,
              currentPhase: 'construction',
              currentStage: 'stage-0',
            }),
          ).rejects.toMatchObject(CONDITION_FAILED);
          // The one transaction that was refused, and nothing after it.
          expect(writesSent()).toEqual(oneTransactionOf(99));

          expect(await row(executionId)).toEqual(before);
          expect(await rowsOf(executionId)).toEqual(held);
        },
      );
    });

    it('leaves the same rows, the same plan and the same place when the same call is made again', async () => {
      const executionId = 'e-stages-again';
      await ownedBy(executionId);
      await reported(executionId);
      time = LATER;
      const call = () =>
        write(executionId, {
          stages: [
            stage(executionId, 'requirements-analysis', 'SUCCEEDED'),
            stage(executionId, 'code-generation', 'RUNNING', 'construction'),
          ],
          nativePlan: NEXT_PLAN,
          currentPhase: 'construction',
          currentStage: 'code-generation',
        });

      const first = await call();
      const meta = await row(executionId);
      const held = await rowsOf(executionId);
      // The two it names, and the one of before that it does not.
      expect(held).toHaveLength(3);
      await expect(call()).resolves.toEqual(first);
      expect(await rowsOf(executionId)).toEqual(held);
      expect(await row(executionId)).toEqual(meta);
    });

    describe('for a call that is not one of the loop', () => {
      const NO_RUN = 'The stage rows of a native intent are written by the run that owns it';
      const NO_PLAN = 'nativePlan must be the plan of a report, or null';
      const NO_IDS = 'A stage row needs the id of its stage and an id of its own';
      const executionId = 'e-stages-invalid';
      const right = stage(executionId, 'intent-capture', 'RUNNING');
      const twice = {
        phases: [
          {
            id: 'inception',
            name: 'Inception',
            stages: [{ id: 'intent-capture' }, { id: 'intent-capture' }],
          },
        ],
      };

      it.each([
        ['no run', { ifOrchestratorRunId: undefined }, NO_RUN],
        ['an empty run', { ifOrchestratorRunId: '' }, NO_RUN],
        ['a run of null', { ifOrchestratorRunId: null }, NO_RUN],
        ['a run that is no text', { ifOrchestratorRunId: 7 }, NO_RUN],
        [
          'the state of a report in the place of the state of a row',
          { stages: [{ ...right, state: 'running' }] },
          'running is no state of a stage row',
        ],
        [
          'a state that no stage row has',
          { stages: [{ ...right, state: 'CANCELLED' }] },
          'CANCELLED is no state of a stage row',
        ],
        [
          'a row without a state',
          { stages: [without(right, ['state'])] },
          'undefined is no state of a stage row',
        ],
        [
          'a row without an id of its own',
          { stages: [without(right, ['stageInstanceId'])] },
          NO_IDS,
        ],
        [
          'a row with an empty id of its own',
          { stages: [{ ...right, stageInstanceId: '' }] },
          NO_IDS,
        ],
        ['a row without the id of its stage', { stages: [without(right, ['stageId'])] }, NO_IDS],
        [
          'a row with null for the id of its stage',
          { stages: [{ ...right, stageId: null }] },
          NO_IDS,
        ],
        [
          'a row with a number for the id of its stage',
          { stages: [{ ...right, stageId: 7 }] },
          NO_IDS,
        ],
        [
          'a row of another form after rows that are right',
          { stages: [right, { ...right, stageInstanceId: undefined }] },
          NO_IDS,
        ],
        ['a plan without phases', { nativePlan: { scope: 'feature' } }, NO_PLAN],
        ['an empty plan', { nativePlan: {} }, NO_PLAN],
        ['a plan without any stage', { nativePlan: { phases: [] } }, NO_PLAN],
        ['a plan that names a stage twice', { nativePlan: twice }, NO_PLAN],
        ['a plan that is a text', { nativePlan: JSON.stringify(PLAN) }, NO_PLAN],
        ['a plan that is a list', { nativePlan: PLAN.phases }, NO_PLAN],
        ['false for the plan', { nativePlan: false }, NO_PLAN],
      ])('throws on %s before any write', async (_label, change, message) => {
        if (!(await row(executionId))) await ownedBy(executionId);
        const before = await row(executionId);
        send.mockClear();
        time = LATER;
        await expect(
          loop.writeNativeStages({
            executionId,
            ifOrchestratorRunId: RUN,
            stages: [right],
            nativePlan: PLAN,
            ...PLACE,
            ...change,
          }),
        ).rejects.toThrow(new Error(message));
        expect(send).not.toHaveBeenCalled();
        expect(await row(executionId)).toEqual(before);
        expect(await rowsOf(executionId)).toEqual([]);
      });
    });

    // The claim of the loop that begins a start over takes what the row says
    // of the progress of the attempt before off the row, with the mark of the
    // start over: its plan, and the stage it was at. The stage rows stay, and
    // a page shows none of them without a plan. No other claim does.
    describe('when the intent is launched again', () => {
      const FIRST = 'intent-e-stages-launch-1';
      const SECOND = 'intent-e-stages-launch-2';
      // A native intent whose run reported its progress and then failed.
      const failed = async (executionId) => {
        await loop.createExecution({
          ...native(executionId),
          status: 'CREATED',
          durableExecutionName: FIRST,
        });
        await loop.updateExecution({
          executionId,
          orchestratorRunId: RUN,
          orchestratorStartedAt: PREPARED,
          fromStatus: 'CREATED',
          ifDurableExecutionName: FIRST,
        });
        await loop.updateExecution({
          executionId,
          projectId: 'p1',
          status: 'RUNNING',
          ifOrchestratorRunId: RUN,
        });
        const { stages } = await reported(executionId);
        await loop.updateExecution({
          executionId,
          projectId: 'p1',
          status: 'FAILED',
          ifOrchestratorRunId: RUN,
          completedAt: PREPARED,
          failureReason: 'native_turn_failed',
        });
        return stages;
      };
      // What Start writes: the launch of a resume, and with `nativeRecords`
      // the launch that starts the intent over.
      const launch = (executionId, more = {}) =>
        loop.updateExecution({
          executionId,
          projectId: 'p1',
          status: 'CREATED',
          fromStatus: 'FAILED',
          durableExecutionName: SECOND,
          orchestratorStartedAt: null,
          failureReason: null,
          failure: null,
          ...more,
        });
      // What the loop of that launch writes first.
      const claim = (executionId, more = {}) =>
        loop.updateExecution({
          executionId,
          orchestratorRunId: 'run-new',
          orchestratorStartedAt: LATER,
          orchestratorExpiresAt: LATEST,
          fromStatus: 'CREATED',
          ifDurableExecutionName: SECOND,
          ...more,
        });
      const CLAIMED = {
        orchestratorRunId: 'run-new',
        orchestratorStartedAt: LATER,
        orchestratorExpiresAt: LATEST,
        updatedAt: LATER,
      };

      it('takes the plan and the place off the row with the claim of the loop that begins a start over, and leaves the stage rows', async () => {
        const executionId = 'e-stages-over';
        const stages = await failed(executionId);
        // The launch itself leaves the progress: no loop has begun yet.
        const launched = await launch(executionId, { nativeRecords: null });
        expect(launched).toMatchObject({ nativeStartOver: true, nativePlan: PLAN, ...PLACE });
        time = LATER;

        const claimed = await claim(executionId, { nativeStartOver: null });

        // The plan goes, and the intent is at no stage, as a row says it.
        expect(claimed).not.toHaveProperty('nativePlan');
        expect(claimed).toEqual({
          ...without(launched, ['nativeStartOver', 'nativePlan']),
          currentPhase: null,
          currentStage: null,
          ...CLAIMED,
        });
        expect(await row(executionId)).toEqual(claimed);
        expect(await rowsOf(executionId)).toEqual(stages);
        // The rows of the attempt before are not shown as the progress of this one.
        expect(shownNativeProgress(claimed, await rowsOf(executionId))).toEqual({
          plan: null,
          stages: [],
        });
      });

      it('gives a page nothing of the attempt before from the launch of a start over on, while the row still holds its plan and its place', async () => {
        const executionId = 'e-stages-over-launched';
        const stages = await failed(executionId);
        const before = await row(executionId);
        expect(shownNativeProgress(before, stages)).toEqual({
          plan: nativePlanView(PLAN),
          stages,
        });
        expect(shownNativePlace(before)).toEqual({ scope: 'feature', ...PLACE });

        // No loop has claimed yet: the launch marks the row and leaves the rest.
        const launched = await launch(executionId, { nativeRecords: null });
        expect(launched).toMatchObject({ nativeStartOver: true, nativePlan: PLAN, ...PLACE });
        expect(await rowsOf(executionId)).toEqual(stages);
        expect(shownNativeProgress(launched, await rowsOf(executionId))).toEqual({
          plan: null,
          stages: [],
        });
        expect(shownNativePlace(launched)).toEqual({
          scope: null,
          currentPhase: null,
          currentStage: null,
        });
      });

      it('takes the first report of the new attempt as the plan, and gives a page the rows of its stages alone: the rows of the attempt before stay in the table', async () => {
        const executionId = 'e-stages-over-anew';
        const stages = await failed(executionId);
        const left = (stageId) => stages.find((entry) => entry.stageId === stageId);
        await launch(executionId, { nativeRecords: null });
        await claim(executionId, { nativeStartOver: null });
        time = LATER;
        // The new attempt runs one of the stages of before, leaves another of
        // them out, and names the third no longer.
        const plan = {
          scope: 'bugfix',
          phases: [
            {
              id: 'inception',
              name: 'Inception',
              stages: [{ id: 'intent-capture', excluded: true }],
            },
            { id: 'construction', name: 'Construction', stages: [{ id: 'code-generation' }] },
          ],
        };
        const next = {
          stages: [stage(executionId, 'code-generation', 'RUNNING', 'construction')],
          nativePlan: plan,
          currentPhase: 'construction',
          currentStage: 'code-generation',
        };

        await expect(write(executionId, next, RUN)).rejects.toMatchObject(CONDITION_FAILED);
        expect(await rowsOf(executionId)).toEqual(stages);
        expect(await row(executionId)).not.toHaveProperty('nativePlan');

        send.mockClear();
        await write(executionId, next, 'run-new');
        expect(writesSent()).toEqual(oneTransactionOf(1));
        const meta = await row(executionId);
        expect(meta).toMatchObject({
          nativePlan: plan,
          currentPhase: 'construction',
          currentStage: 'code-generation',
        });
        // The rows of the two stages that the new plan does not run are the
        // items the attempt before left.
        const held = await rowsOf(executionId);
        expect(held.map((entry) => [entry.stageId, entry.state]).toSorted()).toEqual([
          ['code-generation', 'RUNNING'],
          ['intent-capture', 'SUCCEEDED'],
          ['requirements-analysis', 'WAITING_FOR_HUMAN'],
        ]);
        for (const stageId of ['intent-capture', 'requirements-analysis']) {
          expect(
            held.find((entry) => entry.stageId === stageId),
            stageId,
          ).toEqual(left(stageId));
        }
        // A page is given the plan of the new attempt and the row of its stage.
        const shown = shownNativeProgress(meta, held);
        expect(shown.plan).toEqual(nativePlanView(plan));
        expect(shown.stages).toEqual([held.find((entry) => entry.stageId === 'code-generation')]);
        expect(shown.stages[0]).toMatchObject({ state: 'RUNNING', updatedAt: LATER });
        expect(shownNativePlace(meta)).toEqual({
          scope: 'bugfix',
          currentPhase: 'construction',
          currentStage: 'code-generation',
        });
      });

      it.each([
        [
          'a resume',
          async (executionId) => {
            await failed(executionId);
            return launch(executionId);
          },
        ],
        [
          'a first start',
          async (executionId) => {
            await loop.createExecution({
              ...native(executionId),
              status: 'CREATED',
              durableExecutionName: SECOND,
            });
            return row(executionId);
          },
        ],
      ])(
        'leaves the plan, the place and the stage rows as they are with the claim of %s, which says nothing of a start over',
        async (label, arrange) => {
          const executionId = `e-stages-claim-of-${label.replace(/\W/g, '-')}`;
          const launched = await arrange(executionId);
          const stages = await rowsOf(executionId);
          time = LATER;

          const claimed = await claim(executionId);

          expect(claimed).toEqual({ ...launched, ...CLAIMED });
          expect(claimed).toHaveProperty('currentPhase', launched.currentPhase);
          expect(claimed).toHaveProperty('currentStage', launched.currentStage);
          expect(await row(executionId)).toEqual(claimed);
          expect(await rowsOf(executionId)).toEqual(stages);
        },
      );

      it('keeps the plan and the place of a resume: the row that the claim leaves still holds them', async () => {
        const executionId = 'e-stages-resumed';
        const stages = await failed(executionId);
        await launch(executionId);
        const claimed = await claim(executionId);
        expect(claimed).toMatchObject({ nativePlan: PLAN, ...PLACE });
        expect(shownNativeProgress(claimed, stages).stages).toEqual(stages);
      });
    });
  });
});
