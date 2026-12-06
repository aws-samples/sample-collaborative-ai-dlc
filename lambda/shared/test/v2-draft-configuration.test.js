import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProcessStore } from '../v2-process-store.js';
import { cleanup, createAuthTable, ddb, requireDynamoDbLocal } from './helpers/auth-table.js';

describe('draft configuration persistence', () => {
  let store;

  beforeAll(async () => {
    requireDynamoDbLocal();
    const tableName = await createAuthTable('draft-configuration');
    store = createProcessStore({ ddb, tableName, clock: () => '2026-12-04T10:00:00.000Z' });
  });
  afterAll(cleanup);

  const createDraft = (executionId) =>
    store.createExecution({
      executionId,
      intentId: executionId,
      projectId: 'project',
      configurationPending: true,
      title: 'Build the catalogue',
      prompt: 'Show the available books.',
      source: { provider: 'github-issues', bindingId: 'tracker', resourceId: '42' },
      startedBy: 'member',
    });
  const readDraft = (executionId) => store.getExecution(executionId, { consistentRead: true });
  const configure = (executionId, draftConfiguration, ifDraftRevision = 0) =>
    store.updateExecution({
      executionId,
      fromStatus: 'DRAFT',
      ifDraftRevision,
      draftConfiguration,
    });

  it('stores configuration values and preserves the business draft and its attachments', async () => {
    const executionId = 'configure-with-attachments';
    await createDraft(executionId);
    await store.updateExecution({
      executionId,
      attachments: [{ attachmentId: 'brief', filename: 'brief.md', size: 42 }],
      ifAttachmentRevision: 0,
    });
    const before = await readDraft(executionId);
    const configuration = {
      configurationPending: false,
      workflowId: 'aidlc-v2',
      workflowVersion: 4,
      methodologyRelease: null,
      scope: 'feature',
      repos: ['owner/api', 'owner/web'],
      baseBranches: { 'owner/api': 'develop' },
      sparseCheckout: { 'owner/api': ['services/api', 'packages/shared'] },
      cliModels: { claude: 'model' },
      environment: {
        environmentId: 'environment',
        revisionId: 'revision',
        verification: { status: 'PASSED', source: 'core-runtime' },
      },
      mcpServersByTier: { global: {}, project: {} },
      maxParallelUnits: 0,
      skipStageIds: null,
    };

    const saved = await configure(executionId, configuration);

    expect(saved).toEqual({ ...before, ...configuration, draftRevision: 1 });
    expect(await readDraft(executionId)).toEqual(saved);
  });

  it('rejects a stale configuration revision without changing the saved draft', async () => {
    const executionId = 'configure-stale-revision';
    await createDraft(executionId);
    const saved = await configure(executionId, {
      configurationPending: false,
      workflowVersion: 4,
    });

    await expect(configure(executionId, { workflowVersion: 5 })).rejects.toMatchObject({
      name: 'ConditionalCheckFailedException',
    });
    expect(await readDraft(executionId)).toEqual(saved);
  });

  it('rejects configuration after the draft has started without changing the execution', async () => {
    const executionId = 'configure-after-start';
    await createDraft(executionId);
    await configure(executionId, { configurationPending: false, workflowVersion: 4 });
    const started = await store.updateExecution({
      executionId,
      fromStatus: 'DRAFT',
      status: 'RUNNING',
    });

    await expect(configure(executionId, { workflowVersion: 5 }, 1)).rejects.toMatchObject({
      name: 'ConditionalCheckFailedException',
    });
    expect(await readDraft(executionId)).toEqual(started);
  });

  it('rejects Start when its prepared draft revision was changed by another editor', async () => {
    const executionId = 'start-stale-configuration';
    await createDraft(executionId);
    const prepared = await configure(executionId, {
      configurationPending: false,
      workflowVersion: 4,
    });
    const edited = await configure(executionId, { workflowVersion: 5 }, prepared.draftRevision);

    await expect(
      store.updateExecution({
        executionId,
        fromStatus: 'DRAFT',
        status: 'CREATED',
        ifDraftRevision: prepared.draftRevision,
      }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(await readDraft(executionId)).toEqual(edited);
  });
});
