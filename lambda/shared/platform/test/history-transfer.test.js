import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, stat, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import {
  exportHistory,
  importHistory,
  validateHistoryBundle,
} from '../postgres/history-transfer.js';
import { PostgresStore } from '../../../yjs-server/postgres-store.js';
import { canonicalJson } from '../../../shared/workflow-checkpoint.js';
import { buildUnitPrRow, deliveryKey } from '../../v2-process-keys.js';

let admin,
  source,
  target,
  sourcePool,
  targetPool,
  sourceBlobs,
  targetBlobs,
  sourceContainer,
  targetContainer;
let bundle,
  userId,
  requesterId,
  scope,
  document,
  originalAuthority,
  discussionId,
  attachmentId,
  messageId,
  artifactReference;
const codeOwnership = {
  orchestratorRunId: 'history-corpus',
  stageInstanceId: 'history-files',
  stageCallbackId: 'file-history-attempt',
};
const databases = [];
const connectionUrls = new Map();
const run = promisify(execFile);
const issuer = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0';
const binding = {
  provider: 'local',
  adapterVersion: 1,
  schemaVersion: 1,
  workflowHost: 'contract-test',
  workflowVersion: '1',
  runtimeProfile: 'no-inference',
};
const database = async () => {
  const name = `history_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  databases.push(name);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${name}`;
  const pool = createDatabase({
    provider: 'local',
    connectionString: url.toString(),
  });
  connectionUrls.set(pool, url.toString());
  await migrateDatabase(pool);
  return pool;
};
const identities = () => ({
  [userId]: { issuer, subject: 'explicit-target-subject' },
  [requesterId]: { issuer, subject: 'explicit-requester-subject' },
});
const reseal = (bundle) => {
  const { digest: _digest, ...content } = bundle;
  bundle.digest = createHash('sha256')
    .update(
      canonicalJson({
        ...content,
        blobs: bundle.blobs.map(({ sha256, bytes }) => ({ sha256, bytes })),
      }),
    )
    .digest('hex');
  return bundle;
};

it('preserves completed retirement tombstones without re-enabling the mapped identity', async () => {
  const from = await database(),
    to = await database();
  try {
    const sourceApp = await createPostgresPlatform({ provider: 'local', pool: from, binding });
    const targetApp = await createPostgresPlatform({ provider: 'local', pool: to, binding });
    const sourceIssuer = 'https://retirement-source.example.invalid';
    const administrator = await sourceApp.identities.resolve({
      issuer: sourceIssuer,
      subject: 'administrator',
    });
    const retired = await sourceApp.identities.resolve({
      issuer: sourceIssuer,
      subject: 'retired',
    });
    const marker = await sourceApp.membership.beginUserDeletion({
      userId: retired,
      actorId: administrator,
    });
    await sourceApp.membership.activateUserDeletion({
      userId: retired,
      operationId: marker.operationId,
    });
    await sourceApp.adminUsers.completeRetirement({
      actor: { userId: administrator, issuer: sourceIssuer, groups: ['platform-admin'] },
      username: retired,
      userId: retired,
      operationId: marker.operationId,
    });
    const archive = await exportHistory(from, null, { provider: 'local' });
    const pending = structuredClone(archive);
    pending.datasets.users.find((user) => user.user_id === retired).deletion.state = 'removing';
    expect(() => validateHistoryBundle(reseal(pending))).toThrow(/pending user deletion/);
    await importHistory(to, null, archive, {
      identities: {
        [administrator]: { issuer, subject: 'mapped-administrator' },
        [retired]: { issuer, subject: 'mapped-retired' },
      },
      expectedIssuer: issuer,
      apply: true,
    });
    expect((await targetApp.membership.getUserDeletion(retired)).state).toBe('deleted');
    await expect(
      targetApp.identities.resolve({ issuer, subject: 'mapped-retired' }),
    ).rejects.toMatchObject({ code: 'USER_DELETING' });
    expect(
      (
        await targetApp.adminUsers.list({
          actor: { userId: administrator, issuer, groups: ['platform-admin'] },
          adminRole: 'Platform.Admin',
        })
      ).map((user) => user.userId),
    ).toEqual([administrator]);
  } finally {
    await from.end();
    await to.end();
  }
});

beforeAll(async () => {
  admin = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  sourcePool = await database();
  targetPool = await database();
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  sourceContainer = service.getContainerClient(`history-source-${randomUUID()}`);
  targetContainer = service.getContainerClient(`history-target-${randomUUID()}`);
  await sourceContainer.create();
  await targetContainer.create();
  sourceBlobs = createAzureBlobStore({
    service,
    containerName: sourceContainer.containerName,
  });
  targetBlobs = createAzureBlobStore({
    service,
    containerName: targetContainer.containerName,
  });
  source = await createPostgresPlatform({
    provider: 'local',
    pool: sourcePool,
    binding,
    blobs: sourceBlobs,
  });
  target = await createPostgresPlatform({
    provider: 'local',
    pool: targetPool,
    binding,
    blobs: targetBlobs,
  });
  userId = await source.identities.resolve({
    issuer: 'https://source.example.invalid',
    subject: 'source-user',
  });
  requesterId = await source.identities.resolve({
    issuer: 'https://source.example.invalid',
    subject: 'source-requester',
  });
  await sourcePool.query(
    "UPDATE platform_users SET created_at='2026-12-15 08:09:10.123456+00' WHERE user_id=$1",
    [userId],
  );
  const catalogActor = { userId, groups: ['platform-admin'] };
  await source.library.repository.changeBlock({
    actor: catalogActor,
    action: 'create',
    type: 'STAGE',
    input: { id: 'history-stage', name: 'Original stage' },
  });
  await source.library.repository.changeWorkflow({
    actor: catalogActor,
    action: 'create',
    input: { id: 'history-catalog', name: 'Authored history' },
  });
  await source.library.repository.changeWorkflow({
    actor: catalogActor,
    workflowId: 'history-catalog',
    action: 'add-placement',
    input: { stageId: 'history-stage' },
  });
  await source.library.repository.changeBlock({
    actor: catalogActor,
    action: 'update',
    type: 'STAGE',
    blockId: 'history-stage',
    input: { name: 'Later stage' },
  });
  scope = { projectId: randomUUID(), intentId: randomUUID() };
  await source.knowledge.createProject({
    projectId: scope.projectId,
    name: 'Historical source',
    settings: { kind: 'v2', discoverable: true },
  });
  await source.membership.change({
    spaceId: scope.projectId,
    userId,
    actorId: userId,
    role: 'owner',
    action: 'space-created',
  });
  await source.membership.createRequest({
    spaceId: scope.projectId,
    requesterId,
    message: 'Pending request survives transfer',
  });
  await source.knowledge.ensureIntent({ ...scope, title: 'Historical intent' });
  await source.execution.createExecution({
    executionId: scope.intentId,
    ...scope,
    status: 'SUCCEEDED',
    title: 'Historical intent',
    startedBy: userId,
    repos: ['org/repo'],
    gitProvider: 'github',
    branch: 'history/work',
    deliveryPolicyVersion: 1,
  });
  await source.execution.updateExecution({
    executionId: scope.intentId,
    status: 'RUNNING',
    orchestratorRunId: 'history-corpus',
  });
  const corpusOwner = { ifOrchestratorRunId: 'history-corpus' };
  await source.knowledge.recordTeamKnowledge(
    scope,
    {
      id: 'corpus',
      content: 'Keep existing evidence',
    },
    corpusOwner,
  );
  await source.knowledge.recordLearningRule(
    scope,
    {
      id: 'corpus',
      content: 'Original guardrail',
    },
    corpusOwner,
  );
  await source.knowledge.recordLearningRule(
    scope,
    {
      id: 'corpus',
      content: 'Refined guardrail',
    },
    corpusOwner,
  );
  await source.execution.updateExecution({
    executionId: scope.intentId,
    status: 'SUCCEEDED',
  });
  originalAuthority = randomBytes(24).toString('base64url');
  await sourcePool.query(
    'INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)',
    [
      scope.intentId,
      'HUMAN#history-gate',
      {
        executionId: scope.intentId,
        sk: 'HUMAN#history-gate',
        type: 'HumanTask',
        humanTaskId: 'history-gate',
        kind: 'question',
        stageInstanceId: 'requirements',
        questions: JSON.stringify([{ text: 'Preserve the source history?' }]),
        callbackId: originalAuthority,
        stageCallbackId: originalAuthority,
        status: 'answered',
        answer: 'Approved in the source deployment',
        answeredAt: '2026-12-16T20:00:00.000Z',
        answeredBy: userId,
      },
    ],
  );
  const delivered = {
    ...deliveryKey(scope.intentId, 'history-corpus'),
    executionId: scope.intentId,
    orchestratorRunId: 'history-corpus',
    status: 'succeeded',
    repositories: [
      {
        repoId: 'org/repo',
        provider: 'github',
        branch: 'history/work',
        status: 'succeeded',
        pr: {
          prUrl: 'https://example.invalid/org/repo/pull/7',
          prNumber: 7,
          branch: 'history/work',
        },
      },
    ],
  };
  const unitPr = buildUnitPrRow({
    executionId: scope.intentId,
    sectionIndex: 0,
    slug: 'api',
    repository: 'org/repo',
    provider: 'github',
    number: 8,
    url: 'https://example.invalid/org/repo/pull/8',
    sourceBranch: 'unit/api',
    targetBranch: 'history/work',
    state: 'MERGED',
    now: '2026-12-16T19:00:00.000Z',
  });
  for (const record of [delivered, unitPr])
    await sourcePool.query(
      'INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)',
      [scope.intentId, record.sk, record],
    );
  const plan = await source.knowledge.createArtifact(scope, {
    id: 'historical-plan',
    title: 'Plan',
    artifactType: 'plan',
    content: '# Preserved text\n',
    provenance: { stageInstanceId: 'plan', actor: userId },
  });
  await source.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: plan.logicalKey,
    sourceHash: plan.contentHash,
  });
  const requirements = await source.knowledge.createArtifact(scope, {
    id: 'historical-requirements',
    title: 'Requirements',
    artifactType: 'requirements',
    content:
      '## Requirements\n```yaml\nrequirements:\n  - id: preserve-history\n    title: Preserve authored history\n```\n',
    provenance: { stageInstanceId: 'requirements', actor: userId },
  });
  await source.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: requirements.id,
    sourceHash: requirements.contentHash,
  });
  await source.execution.updateExecution({
    executionId: scope.intentId,
    status: 'RUNNING',
  });
  await source.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership: codeOwnership,
    stageId: 'code',
  });
  const requirementsOwner = {
    ...codeOwnership,
    stageInstanceId: 'requirements',
    stageCallbackId: 'requirements-history-attempt',
  };
  await source.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership: requirementsOwner,
    stageId: 'requirements',
  });
  const influenced = await source.knowledge.createArtifact(scope, {
    id: requirements.id,
    title: requirements.title,
    artifactType: requirements.artifactType,
    content: requirements.content,
    provenance: requirements.provenance,
    ownership: requirementsOwner,
  });
  await source.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: influenced.logicalKey,
    sourceHash: influenced.contentHash,
  });
  await source.execution.putStage({
    executionId: scope.intentId,
    ownership: codeOwnership,
    stageInstanceId: codeOwnership.stageInstanceId,
    stageCallbackId: codeOwnership.stageCallbackId,
    stageId: 'code',
    state: 'RUNNING',
  });
  for (const commitRef of ['a'.repeat(40), 'b'.repeat(40)])
    await source.knowledge.ingestCodeFiles(
      scope,
      {
        repository: 'org/repo',
        commitRef,
        files: [
          {
            filePath: 'src/preserved.ts',
            evidenceIds: ['preserve-history'],
            traceabilitySource: 'aidlc-traceability',
          },
        ],
      },
      { ownership: codeOwnership },
    );
  await source.execution.updateStageState({
    executionId: scope.intentId,
    stageInstanceId: codeOwnership.stageInstanceId,
    ownership: codeOwnership,
    state: 'SUCCEEDED',
  });
  await source.execution.updateExecution({ executionId: scope.intentId, status: 'SUCCEEDED' });
  document = `intent-draft-${scope.intentId}`;
  const store = new PostgresStore({ pool: sourcePool, blobs: sourceBlobs });
  const now = Date.now();
  const lease = await store.claim(
    {
      documentId: document,
      ownerId: 'source-writer',
      ownerAddress: 'ws://127.0.0.1:1234',
      leaseToken: randomUUID(),
      leaseUntil: now + 60000,
    },
    now,
  );
  await store.save(lease, Buffer.from('Immutable checkpoint bytes'), now);
  await expect(exportHistory(sourcePool, sourceBlobs, { provider: 'local' })).rejects.toMatchObject(
    { code: 'DOCUMENT_WRITER_ACTIVE' },
  );
  await store.release(lease);
  const actor = { userId, displayName: 'History author' };
  const discussion = await source.discussions.getOrCreate(scope, actor, {
    entityType: 'intent',
  });
  discussionId = discussion.id;
  attachmentId = randomUUID();
  const fileScope = { ...scope, discussionId };
  const fileBytes = Buffer.from('Preserved file bytes');
  await source.files.reserve(fileScope, actor, {
    attachmentId,
    filename: 'history.txt',
    mimeType: 'text/plain',
    size: fileBytes.length,
  });
  await source.files.upload(fileScope, actor, attachmentId, fileBytes);
  const fileRef = await source.files.commit(fileScope, actor, attachmentId);
  artifactReference = await source.knowledge.pinArtifactReference(scope, {
    artifactId: 'historical-plan',
    versionId: 'current',
  });
  messageId = `dm-${randomUUID()}`;
  await source.discussions.post(scope, actor, discussionId, {
    id: messageId,
    content: 'Retained references',
    attachments: [fileRef, artifactReference],
  });
  bundle = await exportHistory(sourcePool, sourceBlobs, { provider: 'local' });
});
afterAll(async () => {
  await sourceContainer?.delete();
  await targetContainer?.delete();
  await sourcePool?.end();
  await targetPool?.end();
  for (const name of databases) await admin.query(`DROP DATABASE "${name}"`);
  await admin?.end();
});

it('validates content and identity mappings before writes, with credentials and live authority excluded', async () => {
  expect(validateHistoryBundle(bundle).rows).toBeGreaterThan(0);
  expect(JSON.stringify(bundle)).not.toContain(originalAuthority);
  expect(JSON.stringify(bundle)).not.toContain(codeOwnership.stageCallbackId);
  expect(bundle.omissions).toHaveProperty('copilot_user_connections');
  expect(
    bundle.datasets.processRecords.find((row) => row.record_key === 'HUMAN#history-gate').data
      .answer,
  ).toBe('Approved in the source deployment');
  const original = (
    await sourcePool.query(
      "SELECT data FROM process_records WHERE execution_id=$1 AND record_key='HUMAN#history-gate'",
      [scope.intentId],
    )
  ).rows[0].data;
  expect(original.callbackId).toBe(originalAuthority);
  const damaged = structuredClone(bundle);
  damaged.datasets.artifacts[0].data.content += ' corruption';
  expect(() => validateHistoryBundle(damaged)).toThrow(/checksum/);
  const badProjection = structuredClone(bundle);
  badProjection.datasets.derivedNodes[0].data.title = 'Not derived from the canonical document';
  expect(() => validateHistoryBundle(reseal(badProjection))).toThrow(/canonical source/);
  const badCorpus = structuredClone(bundle);
  badCorpus.datasets.projectKnowledge[0].data.content = 'Corrupt corpus';
  expect(() => validateHistoryBundle(reseal(badCorpus))).toThrow(/project knowledge checksum/);
  const missingCorpusHistory = structuredClone(bundle);
  missingCorpusHistory.datasets.projectKnowledgeVersions = [];
  expect(() => validateHistoryBundle(reseal(missingCorpusHistory))).toThrow(/history closure/);
  const badCode = structuredClone(bundle);
  badCode.datasets.codeFiles[0].data.metadata.file_path = 'src/changed.ts';
  expect(() => validateHistoryBundle(reseal(badCode))).toThrow(/integrity check/);
  const missingCodeHistory = structuredClone(bundle);
  missingCodeHistory.datasets.codeFileVersions = [];
  expect(() => validateHistoryBundle(reseal(missingCodeHistory))).toThrow(
    /file metadata history closure/,
  );
  const invalidRequest = structuredClone(bundle);
  const alteredInfluence = structuredClone(bundle);
  alteredInfluence.datasets.influenceSources[0].data.answer = 'An answer never given';
  expect(() => validateHistoryBundle(reseal(alteredInfluence))).toThrow(
    /influence source checksum/,
  );
  const missingInfluenceTarget = structuredClone(bundle);
  missingInfluenceTarget.datasets.artifactInfluences[0].target_revision = 999;
  expect(() => validateHistoryBundle(reseal(missingInfluenceTarget))).toThrow(
    /immutable source and target/,
  );
  invalidRequest.datasets.accessRequests[0].requester_id = randomUUID();
  expect(() => validateHistoryBundle(reseal(invalidRequest))).toThrow(/access request/);
  const hiddenSpace = structuredClone(bundle);
  hiddenSpace.datasets.projects[0].data.discoverable = false;
  expect(() => validateHistoryBundle(reseal(hiddenSpace))).toThrow(/pending access request/);
  await expect(
    importHistory(targetPool, targetBlobs, bundle, {
      identities: {},
      expectedIssuer: issuer,
    }),
  ).rejects.toThrow(/explicit target identity mapping/);
  expect(
    await importHistory(targetPool, targetBlobs, bundle, {
      identities: identities(),
      expectedIssuer: issuer,
    }),
  ).toMatchObject({
    applied: false,
    historicalOnly: true,
    requiresReauthorization: true,
  });
  expect((await targetPool.query('SELECT count(*) FROM platform_users')).rows[0].count).toBe('0');
});

it('runs the offline CLI with private files, dry-run defaults and no remote endpoint fallback', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'aidlc-history-cli-'));
  const script = fileURLToPath(
    new URL('../../../../scripts/platform-history.mjs', import.meta.url),
  );
  const file = path.join(directory, 'history.json');
  const mappingFile = path.join(directory, 'identities.json');
  const env = {
    PATH: process.env.PATH,
    HISTORY_DATABASE_URL: connectionUrls.get(sourcePool),
    HISTORY_BLOB_CONNECTION: process.env.PLATFORM_TEST_BLOB_CONNECTION,
    HISTORY_BLOB_CONTAINER: sourceContainer.containerName,
  };
  try {
    const exported = await run(
      process.execPath,
      [script, '--operation', 'export', '--file', file],
      { env, timeout: 15000 },
    );
    expect(JSON.parse(exported.stdout).exported).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const validated = await run(process.execPath, [script, '--file', file], {
      env: { PATH: process.env.PATH },
      timeout: 15000,
    });
    expect(JSON.parse(validated.stdout).rows).toBeGreaterThan(0);
    await expect(
      run(process.execPath, [script, '--file', directory], {
        env: { PATH: process.env.PATH },
        timeout: 5000,
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('HISTORY_FILE_INVALID'),
    });
    const oversized = path.join(directory, 'oversized.json');
    await writeFile(oversized, '');
    await truncate(oversized, 128 * 1024 * 1024 + 1);
    await expect(
      run(process.execPath, [script, '--file', oversized], {
        env: { PATH: process.env.PATH },
        timeout: 5000,
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('HISTORY_FILE_INVALID'),
    });
    await writeFile(mappingFile, JSON.stringify(identities()), { mode: 0o600 });
    const preview = await run(
      process.execPath,
      [
        script,
        '--operation',
        'import',
        '--file',
        file,
        '--identities',
        mappingFile,
        '--issuer',
        issuer,
      ],
      {
        env: {
          ...env,
          HISTORY_DATABASE_URL: connectionUrls.get(targetPool),
          HISTORY_BLOB_CONTAINER: targetContainer.containerName,
        },
        timeout: 15000,
      },
    );
    expect(JSON.parse(preview.stdout).applied).toBe(false);
    expect((await targetPool.query('SELECT count(*) FROM platform_users')).rows[0].count).toBe('0');
    await expect(
      run(process.execPath, [script, '--operation', 'export', '--file', file], {
        env: {
          PATH: process.env.PATH,
          HISTORY_DATABASE_URL: 'postgresql://offline@remote.example.invalid/aidlc',
        },
        timeout: 5000,
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('LOCAL_ENDPOINT_REQUIRED'),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rolls back failed imports, resumes by receipt, preserves IDs/checkpoints, and never resumes imported executions', async () => {
  const faulty = {
    query: (...args) => targetPool.query(...args),
    connect: async () => {
      const client = await targetPool.connect();
      return {
        query: (sql, params) =>
          sql.startsWith('INSERT INTO artifact_versions')
            ? Promise.reject(
                Object.assign(new Error('Injected write failure'), {
                  code: '23514',
                }),
              )
            : client.query(sql, params),
        release: (discard) => client.release(discard),
      };
    },
  };
  const options = {
    identities: identities(),
    expectedIssuer: issuer,
    apply: true,
  };
  await expect(importHistory(faulty, targetBlobs, bundle, options)).rejects.toThrow(
    /Injected write failure/,
  );
  expect((await targetPool.query('SELECT count(*) FROM platform_users')).rows[0].count).toBe('0');
  expect((await targetPool.query('SELECT count(*) FROM history_imports')).rows[0].count).toBe('0');
  const imported = await importHistory(targetPool, targetBlobs, bundle, options);
  expect(imported.applied).toBe(true);
  expect(await importHistory(targetPool, targetBlobs, bundle, options)).toEqual(imported);
  expect(await target.identities.resolve(identities()[userId])).toBe(userId);
  expect(
    (
      await targetPool.query('SELECT created_at::text FROM platform_users WHERE user_id=$1', [
        userId,
      ])
    ).rows,
  ).toEqual(
    (
      await sourcePool.query('SELECT created_at::text FROM platform_users WHERE user_id=$1', [
        userId,
      ])
    ).rows,
  );
  expect(await target.knowledge.getProject(scope.projectId)).toEqual(
    await source.knowledge.getProject(scope.projectId),
  );
  const sourceMember = await source.membership.get(scope.projectId, userId);
  const targetMember = await target.membership.get(scope.projectId, userId);
  expect(targetMember).toEqual({ ...sourceMember, accessGeneration: expect.any(String) });
  expect(targetMember.accessGeneration).not.toBe(
    sourceMember.accessGeneration ?? sourceMember.revision,
  );
  expect(await target.membership.listRequests(scope.projectId, userId)).toEqual(
    await source.membership.listRequests(scope.projectId, userId),
  );
  expect(await target.membership.get(scope.projectId, requesterId)).toBeNull();
  expect((await target.membership.listDiscoverableSpaces(requesterId))[0].access).toBe('pending');
  expect(await target.knowledge.getTeamKnowledge(scope)).toEqual(
    await source.knowledge.getTeamKnowledge(scope),
  );
  expect(await target.knowledge.getLearningRules(scope)).toEqual(
    await source.knowledge.getLearningRules(scope),
  );
  expect(await target.knowledge.getKnowledgeGraph(scope)).toEqual(
    await source.knowledge.getKnowledgeGraph(scope),
  );
  expect(
    (
      await targetPool.query(
        'SELECT data FROM code_file_versions WHERE intent_id=$1 ORDER BY code_file_id,revision',
        [scope.intentId],
      )
    ).rows,
  ).toEqual(
    (
      await sourcePool.query(
        'SELECT data FROM code_file_versions WHERE intent_id=$1 ORDER BY code_file_id,revision',
        [scope.intentId],
      )
    ).rows,
  );
  await expect(
    target.knowledge.ingestCodeFiles(
      scope,
      {
        repository: 'org/repo',
        commitRef: 'c'.repeat(40),
        files: [{ filePath: 'src/preserved.ts' }],
      },
      { ownership: codeOwnership },
    ),
  ).rejects.toMatchObject({ code: 'HISTORICAL_EXECUTION' });
  expect(
    (
      await targetPool.query(
        'SELECT data FROM project_knowledge_versions WHERE project_id=$1 ORDER BY kind,revision',
        [scope.projectId],
      )
    ).rows,
  ).toEqual(
    (
      await sourcePool.query(
        'SELECT data FROM project_knowledge_versions WHERE project_id=$1 ORDER BY kind,revision',
        [scope.projectId],
      )
    ).rows,
  );
  const published = await target.library.loadLibrary({
    workflowId: 'history-catalog',
    workflowVersion: 2,
  });
  const authoring = await target.library.loadAuthoringLibrary({ workflowId: 'history-catalog' });
  expect(published.library.stagesById['history-stage'].name).toBe('Original stage');
  expect(authoring.library.stagesById['history-stage'].name).toBe('Later stage');
  expect(
    (
      await target.library.repository.getWorkflowDefinition({
        tenantId: 'default',
        workflowId: 'history-catalog',
      })
    ).placements[0].pinnedVersion,
  ).toBeNull();
  expect(
    await target.knowledge.getArtifactContent(scope, {
      artifactId: 'historical-plan',
    }),
  ).toEqual(
    await source.knowledge.getArtifactContent(scope, {
      artifactId: 'historical-plan',
    }),
  );
  const restored = await target.execution.getExecution(scope.intentId);
  expect(restored.platform).toEqual(binding);
  expect(restored.migration.historical).toBe(true);
  const records = await target.execution.getExecutionRecords(scope.intentId, {
    includeOutputs: false,
  });
  expect(records.meta).toEqual(restored);
  expect(records.humanTasks).toHaveLength(1);
  expect(records.humanTasks[0]).not.toHaveProperty('callbackId');
  expect((await target.knowledge.getItems(scope)).map((item) => item.id)).toEqual([
    `requirement:${scope.intentId}:preserve-history`,
  ]);
  expect(await target.knowledge.getKnowledgeGraph(scope)).toEqual(
    await source.knowledge.getKnowledgeGraph(scope),
  );
  const artifactState = await target.knowledge.getArtifactEditState(scope, 'historical-plan');
  await expect(
    target.knowledge.editArtifact(scope, {
      artifactId: 'historical-plan',
      actor: { userId },
      content: '# History must stay read-only\n',
      ifEditRevision: artifactState.editRevision,
      collaborationEpoch: artifactState.collaborationEpoch,
    }),
  ).rejects.toMatchObject({ code: 'HISTORICAL_EXECUTION' });
  await expect(
    target.execution.updateExecution({
      executionId: scope.intentId,
      status: 'RUNNING',
    }),
  ).rejects.toMatchObject({ code: 'HISTORICAL_EXECUTION' });
  const checkpoint = new PostgresStore({
    pool: targetPool,
    blobs: targetBlobs,
  });
  const record = await checkpoint.get(document);
  expect(record.ownerId).toBeUndefined();
  expect((await checkpoint.load(record)).toString()).toBe('Immutable checkpoint bytes');
  expect(
    (
      await target.files.download({ ...scope, discussionId }, { userId }, attachmentId, messageId)
    ).bytes.toString(),
  ).toBe('Preserved file bytes');
  expect(await target.knowledge.readArtifactReference(scope, artifactReference)).toMatchObject({
    available: true,
    content: '# Preserved text\n',
  });
  expect((await source.execution.getExecution(scope.intentId)).migration).toBeUndefined();
});

it('refuses active execution transfer and a changed target identity mapping', async () => {
  await source.execution.updateExecution({
    executionId: scope.intentId,
    status: 'RUNNING',
  });
  await expect(exportHistory(sourcePool, sourceBlobs, { provider: 'local' })).rejects.toMatchObject(
    { code: 'ACTIVE_EXECUTION_NOT_PORTABLE' },
  );
  await source.execution.updateExecution({
    executionId: scope.intentId,
    status: 'SUCCEEDED',
  });
  await expect(
    importHistory(targetPool, targetBlobs, bundle, {
      identities: { ...identities(), [userId]: { issuer, subject: 'different-person' } },
      expectedIssuer: issuer,
      apply: true,
    }),
  ).rejects.toThrow(/previous import identity mapping/);
});

it.each(['changed', 'newer'])(
  'refuses %s source schema histories before importing data',
  async (variant) => {
    const altered = structuredClone(bundle);
    if (variant === 'changed') altered.source.schema[0].checksum = '0'.repeat(64);
    else
      altered.source.schema.push({
        version: altered.source.schema.length + 1,
        checksum: '0'.repeat(64),
      });
    await expect(
      importHistory(targetPool, targetBlobs, reseal(altered), {
        identities: identities(),
        expectedIssuer: issuer,
        apply: true,
      }),
    ).rejects.toMatchObject({ code: 'HISTORY_SCHEMA_UNSUPPORTED' });
  },
);

it('imports pre-file-schema history without inventing attachment claims', async () => {
  const legacy = structuredClone(bundle);
  legacy.source.schema = legacy.source.schema.slice(0, 6);
  delete legacy.datasets.accessRequests;
  delete legacy.datasets.projectKnowledge;
  delete legacy.datasets.projectKnowledgeVersions;
  delete legacy.datasets.codeFiles;
  delete legacy.datasets.codeFileVersions;
  delete legacy.datasets.influenceSources;
  delete legacy.datasets.artifactInfluences;
  delete legacy.datasets.derivations;
  delete legacy.datasets.derivedNodes;
  delete legacy.datasets.derivedCitations;
  for (const policy of legacy.datasets.membershipScopes) delete policy.stage_role_override;
  for (const user of legacy.datasets.users) {
    delete user.profile;
    delete user.profile_issued_at;
  }
  delete legacy.datasets.discussionFiles;
  delete legacy.datasets.fileLinks;
  delete legacy.datasets.artifactLinks;
  legacy.datasets.messages = [];
  const checkpointHash = legacy.datasets.documents[0].data.snapshotKey.split(':').at(-1);
  legacy.blobs = legacy.blobs.filter((blob) => blob.sha256 === checkpointHash);
  const legacyPool = await database();
  try {
    expect(
      await importHistory(legacyPool, targetBlobs, reseal(legacy), {
        identities: identities(),
        expectedIssuer: issuer,
        apply: true,
      }),
    ).toMatchObject({ applied: true, historicalOnly: true });
    expect((await legacyPool.query('SELECT count(*) FROM discussion_files')).rows[0].count).toBe(
      '0',
    );
    const legacyPlatform = await createPostgresPlatform({
      provider: 'local',
      pool: legacyPool,
      binding,
    });
    expect((await legacyPlatform.membership.listRequests(scope.projectId, userId)).items).toEqual(
      [],
    );
    await expect(legacyPlatform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
      code: 'DERIVATION_REQUIRED',
    });
    const canonical = await legacyPool.query(
      'SELECT data FROM artifact_heads WHERE intent_id=$1 ORDER BY artifact_id',
      [scope.intentId],
    );
    const execution = await legacyPlatform.execution.getExecution(scope.intentId);
    const script = fileURLToPath(
      new URL('../../../../scripts/platform-history.mjs', import.meta.url),
    );
    const args = [
      script,
      '--operation',
      'rebuild-projections',
      '--project',
      scope.projectId,
      '--intent',
      scope.intentId,
    ];
    const env = { PATH: process.env.PATH, HISTORY_DATABASE_URL: connectionUrls.get(legacyPool) };
    const preview = await run(process.execPath, args, { env, timeout: 15000 });
    expect(JSON.parse(preview.stdout)).toMatchObject({
      applied: false,
      pending: 2,
      rebuilt: 0,
      historicalOnly: true,
    });
    expect(
      (await legacyPool.query('SELECT count(*) FROM artifact_derivations')).rows[0].count,
    ).toBe('0');
    const applied = await run(process.execPath, [...args, '--apply'], { env, timeout: 15000 });
    expect(JSON.parse(applied.stdout)).toMatchObject({
      applied: true,
      pending: 0,
      rebuilt: 2,
      historicalOnly: true,
    });
    const retry = await run(process.execPath, [...args, '--apply'], { env, timeout: 15000 });
    expect(JSON.parse(retry.stdout)).toMatchObject({ alreadyProjected: 2, rebuilt: 0 });
    const graph = await legacyPlatform.knowledge.getKnowledgeGraph(scope);
    expect(graph.nodes.some((node) => node.type === 'Requirement')).toBe(true);
    expect(
      (
        await legacyPool.query(
          'SELECT data FROM artifact_heads WHERE intent_id=$1 ORDER BY artifact_id',
          [scope.intentId],
        )
      ).rows,
    ).toEqual(canonical.rows);
    expect(await legacyPlatform.execution.getExecution(scope.intentId)).toEqual(execution);
    await expect(
      legacyPlatform.execution.updateExecution({
        executionId: scope.intentId,
        status: 'RUNNING',
      }),
    ).rejects.toMatchObject({ code: 'HISTORICAL_EXECUTION' });
    const checkpoint = new PostgresStore({
      pool: legacyPool,
      blobs: targetBlobs,
    });
    expect((await checkpoint.load(await checkpoint.get(document))).toString()).toBe(
      'Immutable checkpoint bytes',
    );
  } finally {
    await legacyPool.end();
  }
});
