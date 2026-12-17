import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createPlatform } from '../index.js';
import { createDatabase } from '../postgres/database.js';
import { createProcessStore } from '../../v2-process-store.js';
import { createMembershipStore } from '../../space-membership.js';
import { createAuthTable, cleanup, ddb } from '../../test/helpers/auth-table.js';
import { createTestMembershipStore } from '../../../../test/membership-store.js';

const clock = () => '2026-12-15T12:00:00.000Z';
let pool;
let postgres;
let aws;
let membership;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  postgres = await createPlatform({
    provider: 'local',
    pool,
    clock,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
  aws = createProcessStore({
    ddb,
    tableName: await createAuthTable('platform-conformance'),
    clock,
  });
  membership = await createTestMembershipStore(createMembershipStore);
});
afterAll(async () => {
  await membership?.cleanup();
  await cleanup();
  await pool?.end();
});

for (const name of ['AWS', 'PostgreSQL'])
  describe(`${name} shared execution contract`, () => {
    const store = () => (name === 'AWS' ? aws : postgres.execution);
    it('preserves started lanes and orphan history while fencing run and scheduling-snapshot changes', async () => {
      const repo = store();
      const executionId = randomUUID();
      await repo.createExecution({
        executionId,
        projectId: 'contract-space',
        intentId: executionId,
        status: 'RUNNING',
        orchestratorRunId: 'run-a',
      });
      const units = [
        { slug: 'api', dependsOn: [] },
        { slug: 'ui', dependsOn: ['api'] },
      ];
      const plan = await repo.putUnitPlan({ executionId, units });
      expect(await repo.syncUnitRows({ executionId, units, sectionIndexes: [0, 1] })).toMatchObject(
        { created: ['s0:api', 's0:ui', 's1:api', 's1:ui'] },
      );
      const transition = {
        executionId,
        sectionIndex: 0,
        slug: 'api',
        state: 'RUNNING',
        fromStates: ['PENDING'],
        ifOrchestratorRunId: 'run-a',
        ifUnitPlan: plan,
      };
      const claims = await Promise.all([
        repo.updateUnitState(transition),
        repo.updateUnitState(transition),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const revised = [{ slug: 'api', dependsOn: ['retained-history'] }];
      await repo.putUnitPlan({ executionId, units: revised });
      expect(
        await repo.syncUnitRows({ executionId, units: revised, sectionIndexes: [0, 1] }),
      ).toMatchObject({
        preserved: ['s0:api'],
        updated: ['s1:api'],
        orphaned: ['s0:ui', 's1:ui'],
      });
      expect(await repo.getUnit(executionId, 0, 'api')).toMatchObject({
        state: 'RUNNING',
        dependsOn: [],
      });
      expect(await repo.listUnits(executionId)).toHaveLength(4);
      expect(
        await repo.updateUnitState({ ...transition, state: 'MERGING', fromStates: ['RUNNING'] }),
      ).toBeNull();
      await repo.updateExecution({
        executionId,
        status: 'CANCELLED',
        ifOrchestratorRunId: 'run-a',
      });
      expect(await repo.updateUnitState({ ...transition, ifUnitPlan: undefined })).toBeNull();
    });
    it('resumes the same conversation, deduplicates measured usage and keeps repair receipts attempt-scoped', async () => {
      const executionId = randomUUID();
      const repo = store();
      const ownership = {
        orchestratorRunId: 'run-a',
        stageCallbackId: 'cb-a',
        stageInstanceId: 's1',
      };
      await repo.createExecution({
        executionId,
        projectId: 'contract-space',
        intentId: executionId,
        status: 'RUNNING',
        orchestratorRunId: 'run-a',
      });
      await repo.claimStageAttempt({ executionId, ownership, stageId: 'stage' });
      await repo.putStage({
        executionId,
        ownership,
        stageInstanceId: 's1',
        stageCallbackId: 'cb-a',
        state: 'RUNNING',
      });
      await repo.updateStageState({
        executionId,
        ownership,
        stageInstanceId: 's1',
        state: 'WAITING_FOR_HUMAN',
        parkedAt: '2026-12-15T11:59:30.000Z',
        cli: 'copilot',
        cliSessionId: 'saved-session',
      });
      const resumed = await repo.resumeStageRow({ executionId, ownership, stageInstanceId: 's1' });
      expect(resumed).toMatchObject({
        state: 'RUNNING',
        cli: 'copilot',
        cliSessionId: 'saved-session',
        waitMs: 30_000,
        parkedAt: null,
        pendingHumanTaskId: null,
      });
      const usage = {
        executionId,
        ownership,
        stageInstanceId: 's1',
        requestId: 'usage-1',
        recordedAt: clock(),
        samples: [
          { metrics: { tokensInput: 10, tokensOutput: 4 }, resolvedModel: 'model', measured: true },
        ],
        cliUsageTotals: {
          sessionId: 'saved-session',
          totals: { model: { tokensInput: 10, tokensOutput: 4 } },
        },
      };
      const measured = await repo.recordStageUsage(usage);
      expect(await repo.recordStageUsage(usage)).toEqual(measured);
      expect((await repo.getExecutionRecords(executionId)).metrics).toHaveLength(1);
      expect((await repo.getStage(executionId, 's1')).cliUsageTotals).toEqual(usage.cliUsageTotals);
      const receipt = {
        executionId,
        kind: 'plan-approval',
        stageInstanceId: 's1',
        attempt: 1,
        choice: 'approve',
      };
      const saved = await repo.putReceipt(receipt);
      expect(await repo.putReceipt({ ...receipt, choice: 'different retry' })).toEqual(saved);
      expect(await repo.listReceipts(executionId, { stageInstanceId: 's1', attempt: 2 })).toEqual(
        [],
      );
      const claims = await Promise.all([
        repo.raiseStageCounter({
          executionId,
          stageInstanceId: 's1',
          field: 'planApprovalRepairAttempts',
          to: 1,
        }),
        repo.raiseStageCounter({
          executionId,
          stageInstanceId: 's1',
          field: 'planApprovalRepairAttempts',
          to: 1,
        }),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      await repo.updateExecution({
        executionId,
        status: 'CANCELLED',
        ifOrchestratorRunId: 'run-a',
      });
      await expect(repo.recordStageUsage({ ...usage, requestId: 'usage-2' })).rejects.toMatchObject(
        { code: 'run_fence' },
      );
    });
    it('keeps run/callback ownership, gate answers and immutable history across cancellation', async () => {
      const executionId = randomUUID();
      const repo = store();
      await repo.createExecution({
        executionId,
        projectId: 'contract-space',
        intentId: executionId,
        status: 'RUNNING',
        orchestratorRunId: 'run-a',
      });
      const ownership = {
        orchestratorRunId: 'run-a',
        stageCallbackId: 'callback-a',
        stageInstanceId: 's1',
      };
      await repo.claimStageAttempt({ executionId, ownership, stageId: 'stage' });
      await repo.putStage({
        executionId,
        ownership,
        stageInstanceId: 's1',
        stageId: 'stage',
        stageCallbackId: 'callback-a',
        state: 'RUNNING',
      });
      const gate = await repo.createHumanTask({
        executionId,
        ownership,
        stageInstanceId: 's1',
        kind: 'question',
        prompt: 'Continue?',
      });
      expect((await repo.getExecution(executionId)).status).toBe('WAITING');
      expect(await repo.getStage(executionId, 's1')).toMatchObject({
        state: 'WAITING_FOR_HUMAN',
        pendingHumanTaskId: gate.humanTaskId,
        stageCallbackId: 'callback-a',
      });
      const answer = {
        executionId,
        humanTaskId: gate.humanTaskId,
        status: 'approved',
        answer: 'yes',
        ifOrchestratorRunId: 'run-a',
        ifStageCallbackId: 'callback-a',
        stageInstanceId: 's1',
      };
      const replies = await Promise.all([
        repo.answerHumanTask(answer),
        repo.answerHumanTask(answer),
      ]);
      expect(replies.filter(Boolean)).toHaveLength(1);
      await repo.updateExecution({
        executionId,
        status: 'CANCELLED',
        ifOrchestratorRunId: 'run-a',
      });
      await expect(
        repo.updateStageState({
          executionId,
          ownership,
          stageInstanceId: 's1',
          state: 'SUCCEEDED',
        }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      const records = await repo.getExecutionRecords(executionId);
      expect(records.humanTasks).toHaveLength(1);
      expect(records.humanTasks[0]).toMatchObject({ answer: 'yes', status: 'approved' });
      expect(records.stages).toHaveLength(1);
      expect(records.meta.status).toBe('CANCELLED');
    });
    it('cannot overwrite a created execution', async () => {
      const input = {
        executionId: randomUUID(),
        projectId: 'p',
        intentId: 'i',
        prompt: 'original',
      };
      await store().createExecution(input);
      await expect(
        store().createExecution({ ...input, prompt: 'overwritten' }),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      expect((await store().getExecution(input.executionId)).prompt).toBe('original');
    });
    it('keeps valid ownership after a failed competing attempt claim', async () => {
      const executionId = randomUUID();
      const ownership = { orchestratorRunId: 'r1', stageCallbackId: 'cb1', stageInstanceId: 's1' };
      await store().createExecution({
        executionId,
        projectId: 'p',
        intentId: 'i',
        status: 'RUNNING',
        orchestratorRunId: 'r1',
      });
      await store().claimStageAttempt({ executionId, ownership, stageId: 'stage' });
      await store().putStage({
        executionId,
        ownership,
        stageInstanceId: 's1',
        stageCallbackId: 'cb1',
        state: 'RUNNING',
      });
      await expect(
        store().claimStageAttempt({
          executionId,
          ownership: { ...ownership, stageCallbackId: 'cb2' },
        }),
      ).rejects.toThrow();
      await store().updateStageState({
        executionId,
        ownership,
        stageInstanceId: 's1',
        state: 'SUCCEEDED',
      });
      expect((await store().getStage(executionId, 's1')).state).toBe('SUCCEEDED');
    });
  });

for (const name of ['AWS', 'PostgreSQL'])
  it(`${name} commits membership and audit together with revision fences`, async () => {
    const store = name === 'AWS' ? membership.store : postgres.membership;
    const owner = await postgres.identities.resolve({
      issuer: 'https://conformance.invalid',
      subject: randomUUID(),
    });
    const member = await postgres.identities.resolve({
      issuer: 'https://conformance.invalid',
      subject: randomUUID(),
    });
    const spaceId = randomUUID();
    await store.change({
      spaceId,
      userId: owner,
      actorId: owner,
      role: 'owner',
      action: 'space-created',
    });
    const before = await store.change({
      spaceId,
      userId: member,
      actorId: owner,
      role: 'member',
      action: 'member-added',
    });
    await store.change({
      spaceId,
      userId: member,
      actorId: owner,
      role: 'viewer',
      before,
      action: 'role-changed',
    });
    await expect(
      store.change({
        spaceId,
        userId: member,
        actorId: owner,
        role: 'owner',
        before,
        action: 'role-changed',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await store.get(spaceId, member)).membershipRole).toBe('viewer');
    expect((await store.listHistory(spaceId)).items).toHaveLength(3);
  });
