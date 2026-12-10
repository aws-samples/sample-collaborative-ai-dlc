import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createProcessStore } from '../v2-process-store.js';
import { currentAnswerAttachments, supportsGateAttachments } from '../intent-attachment-keys.js';
import { createAuthTable, cleanup, ddb, requireDynamoDbLocal } from './helpers/auth-table.js';

beforeAll(requireDynamoDbLocal);
afterAll(cleanup);
let tableName;
let store;
const original = { attachmentId: 'original', s3VersionId: 'v0' };
const file = { attachmentId: 'new', s3VersionId: 'v1', humanTaskId: 'h1' };
beforeEach(async () => {
  tableName = await createAuthTable('gate-attachments');
  store = createProcessStore({ ddb, tableName });
  const rows = [
    {
      sk: 'META',
      executionId: 'i1',
      projectId: 'p1',
      status: 'WAITING',
      orchestratorRunId: 'run1',
      attachments: [original],
      pendingGateAttachments: [file],
      attachmentRevision: 0,
    },
    {
      sk: 'STAGE#s1',
      stageInstanceId: 's1',
      state: 'WAITING_FOR_HUMAN',
      attempt: 0,
      startedAt: '2026-12-01T10:00:00Z',
      stageCallbackId: 'cb1',
    },
    {
      sk: 'HUMAN#h1',
      humanTaskId: 'h1',
      stageInstanceId: 's1',
      createdAt: '2026-12-01T10:30:00Z',
      status: 'pending',
      callbackId: 'durable1',
    },
  ];
  for (const row of rows)
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { pk: 'EXEC#i1', ...row },
      }),
    );
});
const input = () => ({
  executionId: 'i1',
  humanTaskId: 'h1',
  status: 'answered',
  answer: 'See the file',
  ifOrchestratorRunId: 'run1',
  ifStageCallbackId: 'cb1',
  ifStageAttempt: 0,
  stageInstanceId: 's1',
  attachments: [file],
  attachmentUpdate: {
    ifAttachmentRevision: 0,
    answerAttachments: [file],
    pendingGateAttachments: [],
  },
});

describe('gate attachment acceptance', () => {
  it.each([false, true])(
    'refuses an answer after a reset without accepting its files (steering: %s)',
    async (steering) => {
      const pendingAnswer = input();
      await store.resetStageRow({ executionId: 'i1', stageInstanceId: 's1' });
      const result = steering
        ? await store.answerHumanTaskWithSteering({
            ...pendingAnswer,
            steering: { kind: 'gate-steer', message: 'Use this file', targetGateId: 'h1' },
          })
        : await store.answerHumanTask(pendingAnswer);
      expect(result).toBeNull();
      expect((await store.getHumanTask('i1', 'h1')).status).toBe('pending');
      expect((await store.getExecution('i1')).pendingGateAttachments).toEqual([file]);
      expect((await store.getExecution('i1')).answerAttachments).toBeUndefined();
      expect(await store.listSteering('i1')).toEqual([]);
    },
  );
  it('keeps a loop-back instruction after its target starts and removes it on a new run', async () => {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: 'EXEC#i1', sk: 'HUMAN#h1' },
        UpdateExpression: 'SET loopBackTarget = :target, orchestratorRunId = :run',
        ExpressionAttributeValues: { ':target': 'build', ':run': 'run1' },
      }),
    );
    await store.answerHumanTask({ ...input(), answer: { decision: 'loop-back' } });
    await store.resetStageRow({
      executionId: 'i1',
      stageInstanceId: 's1',
      loopBackId: 'h1',
      countsAgainstCap: false,
    });
    await store.putStage({ executionId: 'i1', stageInstanceId: 's1', state: 'RUNNING' });
    const records = await store.getApprovalGuidanceRecords('i1');
    expect(currentAnswerAttachments(await store.getExecution('i1'), records)).toEqual([file]);
    await store.updateExecution({ executionId: 'i1', orchestratorRunId: 'run2' });
    expect(currentAnswerAttachments(await store.getExecution('i1'), records)).toEqual([]);
    expect((await store.getHumanTask('i1', 'h1')).attachments).toEqual([file]);
  });
  it.each([null, 'loop-back-1'])(
    'keeps saved files in history while a reset removes them from current inputs (%s)',
    async (loopBackId) => {
      await store.answerHumanTask(input());
      const meta = await store.getExecution('i1');
      expect(currentAnswerAttachments(meta, await store.getApprovalGuidanceRecords('i1'))).toEqual([
        file,
      ]);
      await store.resetStageRow({
        executionId: 'i1',
        stageInstanceId: 's1',
        loopBackId,
        countsAgainstCap: false,
      });
      expect(currentAnswerAttachments(meta, await store.getApprovalGuidanceRecords('i1'))).toEqual(
        [],
      );
      expect((await store.getHumanTask('i1', 'h1')).attachments).toEqual([file]);
      expect((await store.getExecution('i1')).attachments).toEqual([original]);
    },
  );
  it('enables confirmed support only for the current run and fences stale confirmations', async () => {
    expect(supportsGateAttachments(await store.getExecution('i1'))).toBe(false);
    await store.updateExecution({
      executionId: 'i1',
      ifOrchestratorRunId: 'run1',
      gateAttachmentsRunId: 'run1',
    });
    expect(supportsGateAttachments(await store.getExecution('i1'))).toBe(true);
    await store.updateExecution({ executionId: 'i1', orchestratorRunId: 'run2' });
    expect(supportsGateAttachments(await store.getExecution('i1'))).toBe(false);
    await expect(
      store.updateExecution({
        executionId: 'i1',
        ifOrchestratorRunId: 'run1',
        gateAttachmentsRunId: 'run1',
      }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(supportsGateAttachments(await store.getExecution('i1'))).toBe(false);
  });
  it('stamps a fresh startedAt when a reset stage is run again', async () => {
    const before = createProcessStore({ ddb, tableName, clock: () => '2026-12-01T10:00:00Z' });
    await before.putStage({
      executionId: 'i1',
      stageInstanceId: 's1',
      stageId: 'design',
      state: 'RUNNING',
    });
    await before.resetStageRow({ executionId: 'i1', stageInstanceId: 's1' });
    expect((await before.getStage('i1', 's1')).startedAt).toBeNull();
    const after = createProcessStore({ ddb, tableName, clock: () => '2026-12-01T13:00:00Z' });
    await after.putStage({
      executionId: 'i1',
      stageInstanceId: 's1',
      stageId: 'design',
      state: 'RUNNING',
    });
    expect((await after.getStage('i1', 's1')).startedAt).toBe('2026-12-01T13:00:00Z');
  });
  it('cannot recreate a deleted intent while accepting an answer', async () => {
    await ddb.send(new DeleteCommand({ TableName: tableName, Key: { pk: 'EXEC#i1', sk: 'META' } }));
    expect(await store.answerHumanTask(input())).toBeNull();
    expect(await store.getExecution('i1')).toBeNull();
    expect((await store.getHumanTask('i1', 'h1')).status).toBe('pending');
  });
  it.each(
    ['RUNNING', 'WAITING'].flatMap((status) =>
      [false, true].map((steering) => ({ status, steering })),
    ),
  )(
    'records the files, answer and optional steering atomically ($status, steering: $steering)',
    async ({ status, steering }) => {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: 'EXEC#i1', sk: 'META' },
          UpdateExpression: 'SET #status = :status',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':status': status },
        }),
      );
      const result = steering
        ? (
            await store.answerHumanTaskWithSteering({
              ...input(),
              steering: { kind: 'gate-steer', message: 'Use this spec', targetGateId: 'h1' },
            })
          ).answered
        : await store.answerHumanTask(input());
      expect(result).toMatchObject({
        attachments: [file],
        answer: 'See the file',
        callbackId: 'durable1',
      });
      expect(await store.getExecution('i1')).toMatchObject({
        attachments: [original],
        answerAttachments: [file],
        pendingGateAttachments: [],
        attachmentRevision: 1,
      });
      expect(await store.answerHumanTask(input())).toBeNull();
    },
  );

  it('accepts only one of two competing answers without duplicating inputs', async () => {
    const outcomes = await Promise.allSettled([
      store.answerHumanTask(input()),
      store.answerHumanTask(input()),
    ]);
    expect(outcomes.filter((entry) => entry.status === 'fulfilled' && entry.value)).toHaveLength(1);
    expect((await store.getExecution('i1')).answerAttachments).toEqual([file]);
  });

  it('keeps another question and its files pending until that question is answered', async () => {
    const sibling = { attachmentId: 'sibling', humanTaskId: 'h2', s3VersionId: 'v2' };
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: 'EXEC#i1', sk: 'META' },
        UpdateExpression: 'SET pendingGateAttachments = :files',
        ExpressionAttributeValues: { ':files': [file, sibling] },
      }),
    );
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { pk: 'EXEC#i1', sk: 'HUMAN#h2', status: 'pending' },
      }),
    );
    const first = input();
    first.attachmentUpdate.pendingGateAttachments = [sibling];
    await store.answerHumanTask(first);
    expect((await store.getHumanTask('i1', 'h2')).status).toBe('pending');
    expect((await store.getExecution('i1')).pendingGateAttachments).toEqual([sibling]);
    await store.answerHumanTask({
      ...input(),
      humanTaskId: 'h2',
      attachments: [sibling],
      attachmentUpdate: {
        ifAttachmentRevision: 1,
        answerAttachments: [file, sibling],
        pendingGateAttachments: [],
      },
    });
    expect((await store.getExecution('i1')).answerAttachments).toEqual([file, sibling]);
  });

  it.each(
    [
      { changed: 'run', row: 'META', field: 'orchestratorRunId', value: 'new-owner' },
      { changed: 'stage', row: 'STAGE#s1', field: 'stageCallbackId', value: 'new-owner' },
      { changed: 'revision', row: 'META', field: 'attachmentRevision', value: 1 },
      ...['CANCELLED', 'FAILED', 'SUCCEEDED'].map((status) => ({
        changed: status,
        row: 'META',
        field: 'status',
        value: status,
      })),
    ].flatMap((change) => [false, true].map((steering) => ({ ...change, steering }))),
  )(
    'refuses a stale $changed without accepting files, answer or steering (steering: $steering)',
    async ({ row, field, value, steering }) => {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: 'EXEC#i1', sk: row },
          UpdateExpression: 'SET #field = :value',
          ExpressionAttributeNames: { '#field': field },
          ExpressionAttributeValues: { ':value': value },
        }),
      );
      const result = steering
        ? await store.answerHumanTaskWithSteering({
            ...input(),
            steering: { kind: 'gate-steer', message: 'Use this spec', targetGateId: 'h1' },
          })
        : await store.answerHumanTask(input());
      expect(result).toBeNull();
      expect((await store.getHumanTask('i1', 'h1')).status).toBe('pending');
      expect(await store.getExecution('i1')).toMatchObject({
        attachments: [original],
        pendingGateAttachments: [file],
      });
      expect((await store.getExecution('i1')).answerAttachments).toBeUndefined();
      expect(await store.listSteering('i1')).toEqual([]);
    },
  );
});

// The gate of a native intent has no stage (shared/native-gate.js): the answer
// that brings files is held to the run of the gate alone.
describe('gate attachment acceptance for a gate without a stage', () => {
  const nativeFile = { attachmentId: 'native', s3VersionId: 'v1', humanTaskId: 'n1' };
  const nativeInput = () => ({
    executionId: 'i1',
    humanTaskId: 'n1',
    status: 'answered',
    answer: { answers: [{ selectedOptions: [] }] },
    ifOrchestratorRunId: 'run1',
    ifStageCallbackId: null,
    ifStageAttempt: undefined,
    stageInstanceId: null,
    attachments: [nativeFile],
    attachmentUpdate: {
      ifAttachmentRevision: 0,
      answerAttachments: [nativeFile],
      pendingGateAttachments: [file],
    },
  });
  const setMeta = (field, value) =>
    ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: 'EXEC#i1', sk: 'META' },
        UpdateExpression: 'SET #field = :value',
        ExpressionAttributeNames: { '#field': field },
        ExpressionAttributeValues: { ':value': value },
      }),
    );
  beforeEach(async () => {
    await setMeta('engine', 'native');
    await setMeta('pendingGateAttachments', [file, nativeFile]);
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: 'EXEC#i1',
          sk: 'HUMAN#n1',
          humanTaskId: 'n1',
          kind: 'question',
          stageInstanceId: null,
          orchestratorRunId: 'run1',
          createdAt: '2026-12-01T10:30:00Z',
          status: 'pending',
          callbackId: 'durable-native',
        },
      }),
    );
  });

  it('records the files and the answer in one write, under the run of the gate', async () => {
    const answered = await store.answerHumanTask(nativeInput());
    expect(answered).toMatchObject({
      status: 'answered',
      attachments: [nativeFile],
      callbackId: 'durable-native',
    });
    expect(await store.getExecution('i1')).toMatchObject({
      answerAttachments: [nativeFile],
      pendingGateAttachments: [file],
      attachmentRevision: 1,
    });
    // The second of two answers finds the gate answered and adds nothing.
    expect(await store.answerHumanTask(nativeInput())).toBeNull();
    expect((await store.getExecution('i1')).answerAttachments).toEqual([nativeFile]);
  });

  it.each([
    // A resume claimed the intent under a new run while the answer was on its way.
    { changed: 'run', field: 'orchestratorRunId', value: 'run2' },
    { changed: 'revision', field: 'attachmentRevision', value: 1 },
    ...['CREATED', 'CANCELLED', 'FAILED', 'SUCCEEDED'].map((status) => ({
      changed: `status ${status}`,
      field: 'status',
      value: status,
    })),
  ])('refuses a stale $changed without accepting files or answer', async ({ field, value }) => {
    await setMeta(field, value);
    expect(await store.answerHumanTask(nativeInput())).toBeNull();
    expect((await store.getHumanTask('i1', 'n1')).status).toBe('pending');
    const row = await store.getExecution('i1');
    expect(row.pendingGateAttachments).toEqual([file, nativeFile]);
    expect(row.answerAttachments).toBeUndefined();
  });
});
