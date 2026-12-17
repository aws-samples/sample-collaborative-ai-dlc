import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createPlatformAuthorization } from '../authorization.js';
import { generateStagePolicies } from '../../stage-responsibilities.js';
import { createPostgresArtifactRepository } from '../postgres/artifacts.js';
import { createPostgresRoleResolver } from '../postgres/roles.js';

let pool, platform, container;
const issuer = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0';
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`authorization-test-${randomUUID()}`);
  await container.create();
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs: createAzureBlobStore({ service, containerName: container.containerName }),
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
    businessRoles: {
      issuer,
      mappings: { developer: ['DLC.Developer'], 'product-owner': ['DLC.ProductOwner'] },
    },
  });
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});
const setup = async () => {
  const projectId = randomUUID();
  const users = [];
  const issuedAt = Math.floor(Date.now() / 1000);
  await platform.knowledge.createProject({ projectId, name: 'Stage permissions' });
  for (const [role, roles] of [
    ['owner', []],
    ['member', ['DLC.Developer']],
    ['member', ['DLC.ProductOwner']],
  ]) {
    const userId = await platform.identities.resolve({ issuer, subject: randomUUID() });
    users.push(userId);
    await platform.roles.recordClaims({ userId, issuer, issuedAt, roles });
    await platform.membership.change({
      spaceId: projectId,
      userId,
      actorId: users[0],
      role,
      action: role === 'owner' ? 'space-created' : 'member-added',
    });
  }
  const workflowId = randomUUID();
  const placements = [
    {
      stageId: 'design',
      stageTenant: 'default',
      pinnedVersion: 1,
      permissions: { decisionMakerRoles: ['product-owner'], contributorRoles: ['developer'] },
    },
  ];
  await platform.library.repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 1,
    content: {
      id: workflowId,
      workflowId,
      workflowVersion: 1,
      sourceRef: null,
      placements,
      ruleRefs: [],
      scopeRefs: [],
      phases: [],
      cedarPolicies: generateStagePolicies(placements),
    },
  });
  await platform.library.repository.putBlock({
    tenantId: 'default',
    type: 'STAGE',
    blockId: 'design',
    version: 1,
    content: { id: 'design', tenantId: 'default', type: 'STAGE', version: 1 },
  });
  return {
    projectId,
    users,
    issuedAt,
    meta: {
      projectId,
      intentId: randomUUID(),
      workflowId,
      workflowVersion: 1,
      platform: platform.binding,
      status: 'WAITING',
    },
  };
};

it('uses the same Cedar contributor/decision-maker fallback rules and fresh membership, not a space-owner bypass', async () => {
  const {
    meta,
    users: [owner, developer, decisionMaker],
  } = await setup();
  const allowed = (userId, action = 'decide') =>
    platform.authorization.stage({ meta, stageIds: ['design'], userId, action });
  expect(await allowed(owner)).toBe(false);
  expect(await allowed(developer)).toBe(false);
  expect(await allowed(developer, 'edit')).toBe(true);
  expect(await allowed(decisionMaker)).toBe(true);
  await platform.membership.change({
    spaceId: meta.projectId,
    userId: decisionMaker,
    actorId: owner,
    before: await platform.membership.get(meta.projectId, decisionMaker),
    role: 'member',
    action: 'role-excluded',
    excludedRoles: ['product-owner'],
  });
  expect(await allowed(developer)).toBe(true);
  await platform.membership.change({
    spaceId: meta.projectId,
    userId: developer,
    actorId: owner,
    before: await platform.membership.get(meta.projectId, developer),
    role: null,
    action: 'member-removed',
  });
  expect(await allowed(developer, 'edit')).toBe(false);
  expect(await allowed(owner)).toBe(true);
});

it('does not let an older role token overwrite newer claims or a foreign issuer grant business roles', async () => {
  const {
    projectId,
    issuedAt,
    users: [, developer],
  } = await setup();
  await platform.roles.recordClaims({
    userId: developer,
    issuer,
    issuedAt: issuedAt - 1,
    roles: [],
  });
  expect(
    (await platform.roles.members(projectId)).find((member) => member.userId === developer)
      .effectiveRoles,
  ).toEqual(['developer']);
  await expect(
    platform.roles.recordClaims({
      userId: developer,
      issuer: 'https://other.example.invalid',
      issuedAt: issuedAt + 1,
      roles: ['DLC.ProductOwner'],
    }),
  ).rejects.toMatchObject({ statusCode: 401 });
});

it('requires explicit role configuration and denies missing stages and historical/cross-host writes', async () => {
  const {
    meta,
    users: [owner],
  } = await setup();
  const unconfigured = createPlatformAuthorization({ ...platform, roles: undefined });
  await expect(
    unconfigured.stage({ meta, stageIds: ['design'], userId: owner, action: 'decide' }),
  ).rejects.toMatchObject({ code: 'ROLE_MAPPING_REQUIRED' });
  expect(
    await platform.authorization.stage({
      meta,
      stageIds: ['missing'],
      userId: owner,
      action: 'edit',
    }),
  ).toBe(false);
  expect(
    await platform.authorization.stage({
      meta: { ...meta, migration: { historical: true } },
      stageIds: ['design'],
      userId: owner,
      action: 'edit',
    }),
  ).toBe(false);
  expect(
    await platform.authorization.stage({
      meta: { ...meta, platform: { ...meta.platform, workflowVersion: 'another-host' } },
      stageIds: ['design'],
      userId: owner,
      action: 'edit',
    }),
  ).toBe(false);
});

it('requires owner-controlled policy changes and never relaxes viewer or historical fences', async () => {
  const {
    meta,
    users: [owner, developer],
  } = await setup();
  const allowed = (userId) =>
    platform.authorization.stage({ meta, stageIds: ['design'], userId, action: 'decide' });
  expect(await allowed(developer)).toBe(false);
  await expect(
    platform.membership.setStageRoleOverride({
      spaceId: meta.projectId,
      actorId: developer,
      override: false,
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(
    await platform.membership.setStageRoleOverride({
      spaceId: meta.projectId,
      actorId: owner,
      override: false,
    }),
  ).toEqual({ platformDefault: true, override: false, enforceStageRoles: false });
  expect(await allowed(developer)).toBe(true);
  await platform.membership.change({
    spaceId: meta.projectId,
    actorId: owner,
    userId: developer,
    role: 'viewer',
    before: await platform.membership.get(meta.projectId, developer),
    action: 'role-changed',
  });
  expect(await allowed(developer)).toBe(false);
  expect(
    await platform.authorization.stage({
      meta: { ...meta, migration: { historical: true } },
      stageIds: ['design'],
      userId: owner,
      action: 'decide',
    }),
  ).toBe(false);
  await platform.membership.setStageRoleOverride({
    spaceId: meta.projectId,
    actorId: owner,
    override: null,
  });
  expect(await platform.membership.getStageRoleEnforcement(meta.projectId)).toEqual({
    platformDefault: true,
    override: null,
    enforceStageRoles: true,
  });
  expect(
    (await platform.membership.listHistory(meta.projectId)).items.filter(
      (item) => item.action === 'stage-role-enforcement-changed',
    ),
  ).toHaveLength(2);
});

it('locks fallback-defining role claims until the authorized artifact mutation commits', async () => {
  const {
    meta,
    issuedAt,
    users: [, developer, decisionMaker],
  } = await setup();
  await platform.roles.recordClaims({
    userId: decisionMaker,
    issuer,
    issuedAt: issuedAt + 1,
    roles: [],
  });
  await platform.knowledge.ensureIntent({ projectId: meta.projectId, intentId: meta.intentId });
  await platform.execution.createExecution({ ...meta, executionId: meta.intentId });
  const stageInstanceId = 'human-design';
  await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    meta.intentId,
    `STAGE#${stageInstanceId}`,
    {
      executionId: meta.intentId,
      sk: `STAGE#${stageInstanceId}`,
      type: 'Stage',
      stageInstanceId,
      stageId: 'design',
    },
  ]);
  const scope = { projectId: meta.projectId, intentId: meta.intentId };
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'human-plan',
    artifactType: 'plan',
    content: '# Before\n',
    provenance: { stageInstanceId },
  });
  let release, reached, writerPid;
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  const atWrite = new Promise((resolve) => {
    reached = resolve;
  });
  const fencedPool = {
    query: (...args) => pool.query(...args),
    connect: async () => {
      const client = await pool.connect();
      writerPid = client.processID;
      return {
        query: async (sql, params) => {
          if (
            sql.startsWith('UPDATE artifact_heads SET revision=') &&
            params[2] === artifact.storageId
          ) {
            reached();
            await paused;
          }
          return client.query(sql, params);
        },
        release: (discard) => client.release(discard),
      };
    },
  };
  const editor = createPostgresArtifactRepository(fencedPool, {
    binding: platform.binding,
    library: platform.library,
    roles: platform.roles,
  });
  const editing = editor.editArtifact(scope, {
    actor: { userId: developer },
    artifactId: artifact.logicalKey,
    content: '# Authorized revision\n',
    ifEditRevision: null,
    collaborationEpoch: artifact.collaborationEpoch,
  });
  const roleClient = await pool.connect();
  let updating,
    discardRoleClient = false;
  try {
    await Promise.race([
      atWrite,
      editing.then(() => {
        throw new Error('Artifact write barrier was not reached');
      }),
    ]);
    const resolver = createPostgresRoleResolver(
      {
        query: (...args) => roleClient.query(...args),
        connect: async () => ({
          query: (...args) => roleClient.query(...args),
          release: (discard) => {
            discardRoleClient ||= discard;
          },
        }),
      },
      {
        issuer,
        mappings: { developer: ['DLC.Developer'], 'product-owner': ['DLC.ProductOwner'] },
      },
    );
    updating = resolver.recordClaims({
      userId: decisionMaker,
      issuer,
      issuedAt: issuedAt + 2,
      roles: ['DLC.ProductOwner'],
    });
    await expect
      .poll(
        async () =>
          (await pool.query('SELECT pg_blocking_pids($1) AS blockers', [roleClient.processID]))
            .rows[0].blockers,
        { timeout: 5000, interval: 20 },
      )
      .toContain(writerPid);
    release();
    await editing;
    await updating;
    const state = await platform.knowledge.getArtifactEditState(scope, artifact.logicalKey);
    await expect(
      platform.knowledge.editArtifact(scope, {
        actor: { userId: developer },
        artifactId: artifact.logicalKey,
        content: '# No longer permitted\n',
        ifEditRevision: state.editRevision,
        collaborationEpoch: state.collaborationEpoch,
      }),
    ).rejects.toMatchObject({ code: 'STAGE_PERMISSION_DENIED', statusCode: 403 });
    expect(
      (await platform.knowledge.getArtifactContent(scope, { artifactId: artifact.logicalKey }))
        .content,
    ).toBe('# Authorized revision\n');
  } finally {
    release();
    await Promise.allSettled([editing, ...(updating ? [updating] : [])]);
    roleClient.release(discardRoleClient);
  }
});
