// The in-place reshape against the production process store on DynamoDB Local
// and the real durable runner: the write is fenced by DynamoDB, and the run
// replays across its park without repeating the stage it was parked on.
//
// The root test runner starts DynamoDB Local (test/dynamodb-setup.js).

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from '@aws/durable-execution-sdk-js-testing';
import { __durableHandler } from '../index.js';
import { createProcessStore } from '../../shared/v2-process-store.js';
import { supportsInPlaceReshape } from '../../shared/in-place-reshape.js';

const stage = (stageId, humanValidation = 'none') => ({
  stageId,
  stageInstanceId: `si-${stageId}`,
  phase: 'inception',
  execution: 'CONDITIONAL',
  humanValidation,
  outputArtifacts: [],
});
const catalog = [stage('a', 'required'), stage('b'), stage('c')];

describe.skipIf(!process.env.DYNAMODB_LOCAL_ENDPOINT)(
  'in-place reshape against the production process store',
  () => {
    const table = `v2-proc-reshape-${randomUUID()}`;
    let raw;
    let store;

    beforeAll(async () => {
      await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
      raw = new DynamoDBClient({
        endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
        region: process.env.AWS_REGION || 'us-east-1',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      });
      await raw.send(
        new CreateTableCommand({
          TableName: table,
          BillingMode: 'PAY_PER_REQUEST',
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'sk', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' },
          ],
        }),
      );
      store = createProcessStore({
        ddb: DynamoDBDocumentClient.from(raw, {
          marshallOptions: { removeUndefinedValues: true },
        }),
        tableName: table,
      });
    }, 60_000);

    afterAll(async () => {
      await LocalDurableTestRunner.teardownTestEnvironment();
      await raw?.send(new DeleteTableCommand({ TableName: table })).catch(() => {});
      raw?.destroy();
    });

    const seed = async () => {
      const executionId = `i-${randomUUID()}`;
      await store.createExecution({
        executionId,
        intentId: executionId,
        projectId: 'p1',
        status: 'CREATED',
        workflowId: 'aidlc-v2',
        workflowVersion: 1,
        scope: 'feature',
        startedBy: 'u1',
        repos: ['owner/repo'],
        branch: `aidlc/${executionId}`,
        baseBranch: 'main',
        gitProvider: 'github',
        agentCli: 'kiro',
      });
      return executionId;
    };
    const reshape = (meta, over = {}) =>
      store.updateExecution({
        executionId: meta.executionId,
        fromStatus: 'WAITING',
        ifOrchestratorRunId: meta.orchestratorRunId,
        ifPendingHumanTaskId: meta.pendingHumanTaskId,
        ifReshapeId: meta.reshapeId ?? null,
        reshapeId: randomUUID(),
        composedGrid: { a: 'EXECUTE', b: 'SKIP', c: 'EXECUTE' },
        ...over,
      });

    it('refuses a reshape checked against another selection, gate, run or status', async () => {
      const executionId = await seed();
      await store.updateExecution({
        executionId,
        projectId: 'p1',
        status: 'WAITING',
        startedAt: 'T',
        orchestratorRunId: 'run-1',
        pendingHumanTaskId: 'h1',
      });
      const meta = await store.getExecution(executionId, { consistentRead: true });
      const refused = { name: 'ConditionalCheckFailedException' };
      await expect(reshape(meta, { ifPendingHumanTaskId: 'h0' })).rejects.toMatchObject(refused);
      await expect(reshape(meta, { ifOrchestratorRunId: 'run-0' })).rejects.toMatchObject(refused);
      await expect(reshape(meta, { fromStatus: 'RUNNING' })).rejects.toMatchObject(refused);
      const first = await reshape(meta);
      // The second member still holds the selection from before the first one.
      await expect(reshape(meta)).rejects.toMatchObject(refused);
      expect((await reshape(first)).reshapeId).not.toBe(first.reshapeId);
    });

    it('takes a reshape made at an open gate over across a suspend and replay', async () => {
      const executionId = await seed();
      const dispatched = [];
      const deps = {
        store,
        loadPlan: async ({ composedGrid }) => ({
          valid: true,
          plan: {
            stages: catalog.filter((s) => !composedGrid || composedGrid[s.stageId] === 'EXECUTE'),
          },
        }),
        invokeRuntime: async (payload) => {
          if (payload.command === 'init-ws-start') return { ok: false, error: 'unknown command' };
          if (payload.command === 'run-stage-start') {
            dispatched.push(payload.stageId);
            return { ok: true, accepted: true };
          }
          return { ok: true };
        },
        stopSession: async () => ({ stopped: true }),
        broadcast: async () => {},
        openPr: async () => [],
        applicationUrl: 'https://aidlc.example.test/',
      };
      const runner = new LocalDurableTestRunner({
        handlerFunction: withDurableExecution((event, ctx) => __durableHandler(event, ctx, deps)),
      });
      const completion = runner.run({
        payload: { action: 'start', intentId: executionId, executionId },
      });
      const succeed = async (name) => {
        const op = await runner.getOperation(name).waitForData(WaitingOperationStatus.STARTED);
        await op.sendCallbackSuccess(JSON.stringify({ ok: true, state: 'SUCCEEDED' }));
      };
      await succeed('stage-cb-a');
      await expect
        .poll(async () => (await store.getExecution(executionId)).status, { timeout: 10_000 })
        .toBe('WAITING');
      const meta = await store.getExecution(executionId, { consistentRead: true });
      expect(supportsInPlaceReshape(meta)).toBe(true);
      const humanTaskId = meta.pendingHumanTaskId;
      const gate = runner.getOperation(`await-${humanTaskId}`);
      await gate.waitForData(WaitingOperationStatus.STARTED);
      await expect
        .poll(async () => Boolean((await store.getHumanTask(executionId, humanTaskId)).callbackId))
        .toBe(true);

      await reshape(meta);
      await store.answerHumanTask({
        executionId,
        humanTaskId,
        status: 'approved',
        answer: { decision: 'approve' },
        answeredBy: 'u1',
      });
      await gate.sendCallbackSuccess(JSON.stringify({ ok: true }));
      await succeed('stage-cb-c');
      await completion;
      expect(dispatched).toEqual(['a', 'c']);
    }, 60_000);
  },
);
