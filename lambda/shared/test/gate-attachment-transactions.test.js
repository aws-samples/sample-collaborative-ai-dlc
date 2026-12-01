import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createProcessStore } from '../v2-process-store.js';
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
    { sk: 'STAGE#s1', stageCallbackId: 'cb1' },
    { sk: 'HUMAN#h1', humanTaskId: 'h1', status: 'pending', callbackId: 'durable1' },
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
  stageInstanceId: 's1',
  attachments: [file],
  attachmentUpdate: {
    ifAttachmentRevision: 0,
    answerAttachments: [file],
    pendingGateAttachments: [],
  },
});

describe('gate attachment acceptance', () => {
  it('cannot recreate a deleted intent while accepting an answer', async () => {
    await ddb.send(new DeleteCommand({ TableName: tableName, Key: { pk: 'EXEC#i1', sk: 'META' } }));
    expect(await store.answerHumanTask(input())).toBeNull();
    expect(await store.getExecution('i1')).toBeNull();
    expect((await store.getHumanTask('i1', 'h1')).status).toBe('pending');
  });
  it.each([false, true])(
    'records the files, answer and optional steering atomically (%s)',
    async (steering) => {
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

  it.each(['run', 'stage', 'revision'])(
    'refuses a stale %s without accepting any files or answer',
    async (changed) => {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: 'EXEC#i1', sk: changed === 'stage' ? 'STAGE#s1' : 'META' },
          UpdateExpression: 'SET #field = :value',
          ExpressionAttributeNames: {
            '#field':
              changed === 'run'
                ? 'orchestratorRunId'
                : changed === 'stage'
                  ? 'stageCallbackId'
                  : 'attachmentRevision',
          },
          ExpressionAttributeValues: { ':value': changed === 'revision' ? 1 : 'new-owner' },
        }),
      );
      expect(await store.answerHumanTask(input())).toBeNull();
      expect((await store.getHumanTask('i1', 'h1')).status).toBe('pending');
      expect((await store.getExecution('i1')).answerAttachments).toBeUndefined();
    },
  );
});
