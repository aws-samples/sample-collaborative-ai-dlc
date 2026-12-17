import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { createAzureApi } from '../../../azure-api/http.js';
import { createEntraIdentity } from '../azure/identity.js';
import { createDatabase } from '../postgres/database.js';
import { createPlatform } from '../index.js';
import { BlobServiceClient } from '@azure/storage-blob';
import { createAzureBlobStore } from '../azure/blob.js';
import { generateStagePolicies } from '../../stage-responsibilities.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';

let pool, platform, handle, key, container, identity;
const tenantId = '11111111-2222-3333-4444-555555555555';
const audience = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const token = (sub, claims = {}, issuedAt = Math.floor(Date.now() / 1000)) =>
  new SignJWT({ tid: tenantId, ver: '2.0', scp: 'access_as_user', ...claims })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(sub)
    .setIssuedAt(issuedAt)
    .setExpirationTime('5m')
    .setProtectedHeader({ alg: 'RS256', kid: 'api-test' })
    .sign(key);
const call = async (path, accessToken, method = 'GET', body, apiHandle = handle) => {
  const r = await apiHandle(
    new Request(`https://api.example.invalid/api${path}`, {
      method,
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: r.status, body: r.status === 204 ? null : JSON.parse(r.body) };
};
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  container = BlobServiceClient.fromConnectionString(
    process.env.PLATFORM_TEST_BLOB_CONNECTION,
  ).getContainerClient(`api-test-${randomUUID()}`);
  await container.create();
  platform = await createPlatform({
    provider: 'local',
    pool,
    blobs: createAzureBlobStore({
      service: BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION),
      containerName: container.containerName,
    }),
    businessRoles: { issuer, mappings: { developer: ['Engineering.Developer'] } },
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'none',
    },
  });
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  identity = createEntraIdentity({
    tenantId,
    audience,
    requiredScope: 'access_as_user',
    adminRole: 'Platform.Admin',
    identities: platform.identities,
    roles: platform.roles,
    keySet: createLocalJWKSet({
      keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'api-test' }],
    }),
  });
  handle = createAzureApi({
    platform: { ...platform, identity },
    origin: 'https://app.example.invalid',
  });
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});

it('retires application access without deleting the workforce identity or losing authored history', async () => {
  const adminToken = await token(randomUUID(), {
    roles: ['Platform.Admin'],
    name: 'Account administrator',
  });
  const targetToken = await token(randomUUID(), {
    name: 'Retiring user',
    email: 'retiring@example.invalid',
    roles: ['Engineering.Developer'],
  });
  const admin = (await call('/auth/me', adminToken)).body;
  const target = (await call('/auth/me', targetToken)).body;
  const project = (await call('/projects', targetToken, 'POST', { name: 'Retained project' })).body;
  const path = `/admin/users/${target.userId}`;
  expect((await call('/admin/users', targetToken)).status).toBe(403);
  const directory = (await call('/admin/users', adminToken)).body;
  expect(directory.find((user) => user.userId === target.userId)).toMatchObject({
    username: target.userId,
    roleManagedExternally: true,
    deletionMode: 'application-access',
    platformAdmin: false,
    platformRoleObserved: true,
  });
  expect(directory.find((user) => user.userId === admin.userId).platformAdmin).toBe(true);
  expect((await call(`${path}/spaces?userId=${target.userId}`, adminToken)).body).toContainEqual({
    id: project.id,
    name: 'Retained project',
  });
  expect((await call(`/projects/${project.id}`, adminToken)).status).toBe(403);
  expect(
    (await call(`/admin/users/${admin.userId}`, adminToken, 'DELETE', { userId: admin.userId }))
      .body.code,
  ).toBe('SELF_DELETION_FORBIDDEN');
  expect((await call(path, adminToken, 'DELETE', { userId: randomUUID() })).body.code).toBe(
    'USER_IDENTITY_CHANGED',
  );
  expect(await call(path, adminToken, 'DELETE', { userId: target.userId })).toMatchObject({
    status: 409,
    body: { code: 'LAST_SPACE_OWNER', spaces: [{ id: project.id, name: 'Retained project' }] },
  });
  expect(await platform.membership.getUserDeletion(target.userId)).toBeNull();
  await pool.query('UPDATE platform_users SET deletion=$2 WHERE user_id=$1', [
    target.userId,
    {
      actorId: admin.userId,
      startedAt: new Date().toISOString(),
      operationId: randomUUID(),
      state: 'checking',
    },
  ]);
  expect((await call(path, adminToken, 'DELETE', { userId: target.userId })).body.code).toBe(
    'LAST_SPACE_OWNER',
  );
  expect(await platform.membership.getUserDeletion(target.userId)).toBeNull();
  expect(
    (await call(`${path}/platform-admin`, adminToken, 'PUT', { isAdmin: true })).body.code,
  ).toBe('ROLE_MANAGED_EXTERNALLY');
  await call(`/projects/${project.id}/members`, targetToken, 'POST', {
    userId: admin.userId,
    role: 'owner',
  });
  const draft = (
    await call(`/projects/${project.id}/intents`, targetToken, 'POST', {
      draftOnly: true,
      title: 'Retained work',
    })
  ).body;
  const requestedProject = (
    await call('/projects', adminToken, 'POST', {
      name: 'Pending request cleanup',
      discoverable: true,
    })
  ).body;
  expect(
    (
      await call(`/projects/${requestedProject.id}/access-requests`, targetToken, 'POST', {
        message: 'Private request',
      })
    ).status,
  ).toBe(201);
  const consents = createCopilotAuthorizationRepository(pool);
  await consents.connect({
    userId: target.userId,
    expectedRevision: 0,
    connection: {
      connectionId: randomUUID(),
      status: 'connected',
      githubUserId: '123',
      oauthClientId: 'test-app',
      secretReference: { name: 'test-only-secret', version: 'a'.repeat(32) },
    },
  });
  await consents.begin({
    userId: target.userId,
    stateHash: randomUUID(),
    expiresAt: Date.now() + 60_000,
    verifierReference: { name: 'test-only-verifier', version: 'b'.repeat(32) },
    previousRevision: 1,
  });
  expect((await call(path, adminToken, 'DELETE', { userId: target.userId })).status).toBe(204);
  expect((await call('/auth/me', targetToken)).body.code).toBe('USER_DELETING');
  expect(await platform.membership.get(project.id, target.userId)).toBeNull();
  expect((await platform.membership.get(project.id, admin.userId)).membershipRole).toBe('owner');
  expect(
    (await call(`/projects/${project.id}/intents/${draft.id}`, adminToken)).body.intent.title,
  ).toBe('Retained work');
  expect(await consents.get(target.userId)).toBeNull();
  const saved = (
    await pool.query('SELECT data FROM copilot_user_connections WHERE user_id=$1', [target.userId])
  ).rows[0].data;
  expect(saved.status).toBe('revoked');
  expect(saved).not.toHaveProperty('secretReference');
  expect(
    (await pool.query('SELECT 1 FROM copilot_oauth_requests WHERE user_id=$1', [target.userId]))
      .rowCount,
  ).toBe(0);
  expect(
    (await pool.query('SELECT 1 FROM platform_role_claims WHERE user_id=$1', [target.userId]))
      .rowCount,
  ).toBe(0);
  expect((await platform.membership.listRequests(requestedProject.id, admin.userId)).items).toEqual(
    [],
  );
  expect(
    (await call('/admin/users', adminToken)).body.some((user) => user.userId === target.userId),
  ).toBe(false);
  const marker = await platform.membership.getUserDeletion(target.userId);
  expect(marker).toMatchObject({ state: 'deleted', membershipsRemoved: 1, requestsRemoved: 1 });
  expect((await call(path, adminToken, 'DELETE', { userId: target.userId })).status).toBe(204);
  expect(await platform.membership.getUserDeletion(target.userId)).toEqual(marker);
  expect(
    (
      await pool.query(
        "SELECT 1 FROM membership_audits WHERE data->>'targetUserId'=$1 AND data->>'action'='user-deleted'",
        [target.userId],
      )
    ).rowCount,
  ).toBe(1);
});

it('keeps failed account cleanup fenced and resumes it without accepting late consent or role writes', async () => {
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  const targetToken = await token(randomUUID(), { email: 'pending@example.invalid' });
  const admin = (await call('/auth/me', adminToken)).body;
  const target = (await call('/auth/me', targetToken)).body;
  const project = (await call('/projects', adminToken, 'POST', { name: 'Retry retirement' })).body;
  await call(`/projects/${project.id}/members`, adminToken, 'POST', {
    userId: target.userId,
    role: 'member',
  });
  const disconnectUser = vi.fn(async () => {
    throw new Error('Injected managed connection failure');
  });
  const retiringApi = createAzureApi({
    platform: { ...platform, identity, realtime: { disconnectUser } },
    origin: 'https://app.example.invalid',
  });
  const path = `/admin/users/${target.userId}`;
  expect(
    await call(path, adminToken, 'DELETE', { userId: target.userId }, retiringApi),
  ).toMatchObject({
    status: 502,
    body: { code: 'USER_RETIREMENT_PENDING' },
  });
  const marker = await platform.membership.getUserDeletion(target.userId);
  expect(marker.state).toBe('removing');
  expect(
    await platform.membership.cancelUserDeletion({
      userId: target.userId,
      operationId: marker.operationId,
    }),
  ).toEqual({ cancelled: false });
  expect(await platform.membership.get(project.id, target.userId)).not.toBeNull();
  expect(
    (await call('/admin/users', adminToken)).body.find((user) => user.userId === target.userId),
  ).toMatchObject({ retirementPending: true, enabled: false });
  await expect(
    platform.identities.recordClaims({
      userId: target.userId,
      issuer,
      issuedAt: Math.floor(Date.now() / 1000) + 1,
      roles: ['Platform.Admin'],
    }),
  ).rejects.toMatchObject({ code: 'USER_DELETING' });
  await expect(
    createCopilotAuthorizationRepository(pool).begin({
      stateHash: randomUUID(),
      userId: target.userId,
      expiresAt: Date.now() + 60_000,
      verifierReference: { name: 'not-created', version: 'c'.repeat(32) },
      previousRevision: 0,
    }),
  ).rejects.toMatchObject({ code: 'USER_DELETING' });
  disconnectUser.mockResolvedValue(undefined);
  expect(
    (await call(path, adminToken, 'DELETE', { userId: target.userId }, retiringApi)).status,
  ).toBe(204);
  expect(disconnectUser).toHaveBeenLastCalledWith(target.userId);
  expect(await platform.membership.get(project.id, target.userId)).toBeNull();
  expect((await platform.membership.getUserDeletion(target.userId)).operationId).toBe(
    marker.operationId,
  );
  expect((await platform.membership.get(project.id, admin.userId)).membershipRole).toBe('owner');
});

it('does not retire both remaining owners through concurrent administrator requests', async () => {
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  const aToken = await token(randomUUID()),
    bToken = await token(randomUUID());
  const a = (await call('/auth/me', aToken)).body,
    b = (await call('/auth/me', bToken)).body;
  const project = (
    await call('/projects', aToken, 'POST', { name: 'Concurrent account retirement' })
  ).body;
  await call(`/projects/${project.id}/members`, aToken, 'POST', {
    userId: b.userId,
    role: 'owner',
  });
  const results = await Promise.all(
    [a, b].map((user) =>
      call(`/admin/users/${user.userId}`, adminToken, 'DELETE', { userId: user.userId }),
    ),
  );
  expect(results.map((result) => result.status).toSorted()).toEqual([204, 409]);
  const owners = await platform.membership.listOwners(project.id);
  expect(owners.items).toHaveLength(1);
  expect(await platform.membership.getUserDeletion(owners.items[0].userId)).toBeNull();
});

it('uses the existing directory and access-request routes with signed identity and owner-only decisions', async () => {
  const ownerToken = await token(randomUUID(), { email: 'owner@example.invalid' });
  const requesterToken = await token(randomUUID(), { email: 'requester@example.invalid' });
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  const requester = (await call('/auth/me', requesterToken)).body;
  const created = await call('/projects', ownerToken, 'POST', {
    name: 'Directory route',
    description: 'Public description',
    discoverable: true,
    gitRepo: 'private/repository',
  });
  expect(created.status).toBe(201);
  const projectId = created.body.id;
  const path = `/projects/${projectId}/access-requests`;
  const directory = await call('/projects?discoverable=1', requesterToken);
  expect(directory.body.find((space) => space.id === projectId)).toEqual({
    id: projectId,
    name: 'Directory route',
    description: 'Public description',
    owners: [{ email: 'owner@example.invalid' }],
    access: 'none',
  });
  expect((await call(`/projects/${projectId}`, requesterToken)).status).toBe(403);
  expect(
    (await call(path, requesterToken, 'POST', { email: 'spoof@example.invalid' })).status,
  ).toBe(400);
  const requested = await call(path, requesterToken, 'POST', { message: 'x'.repeat(500) });
  expect(requested).toMatchObject({
    status: 201,
    body: {
      projectId,
      userId: requester.userId,
      email: 'requester@example.invalid',
      status: 'pending',
    },
  });
  expect((await call(path, requesterToken, 'POST', {})).status).toBe(409);
  expect((await call('/projects', requesterToken)).body).toEqual([]);
  for (const actor of [requesterToken, adminToken]) {
    expect((await call(path, actor)).status).toBe(403);
    expect(
      (await call(`${path}/${requester.userId}`, actor, 'PUT', { decision: 'approve' })).status,
    ).toBe(403);
  }
  expect((await call(path, ownerToken)).body.items).toHaveLength(1);
  expect(
    await call(`${path}/${requester.userId}`, ownerToken, 'PUT', {
      decision: 'approve',
      role: 'viewer',
    }),
  ).toMatchObject({
    status: 200,
    body: { projectId, userId: requester.userId, decision: 'approved', role: 'viewer' },
  });
  expect((await call(`/projects/${projectId}`, requesterToken)).body.permissions).toEqual({
    read: true,
    write: false,
    manage: false,
  });
  expect((await call(path, requesterToken)).status).toBe(403);
  expect((await call(path, ownerToken)).body.items).toEqual([]);
  expect((await call(`/projects/${projectId}/intents`, requesterToken)).body).toEqual([]);
});

it('withdraws only the caller request and clears pending requests when hidden or directly admitted', async () => {
  const ownerToken = await token(randomUUID());
  const firstToken = await token(randomUUID());
  const secondToken = await token(randomUUID());
  const first = (await call('/auth/me', firstToken)).body;
  const second = (await call('/auth/me', secondToken)).body;
  const created = await call('/projects', ownerToken, 'POST', { name: 'Request lifecycle' });
  const projectId = created.body.id,
    path = `/projects/${projectId}/access-requests`;
  expect((await call(path, firstToken, 'POST', {})).status).toBe(404);
  expect(
    (await call(`/projects/${randomUUID()}/access-requests`, firstToken, 'POST', {})).status,
  ).toBe(404);
  expect(
    (await call(`/projects/${projectId}`, ownerToken, 'PUT', { discoverable: true })).status,
  ).toBe(200);
  await call(path, firstToken, 'POST', { message: 'Private request note' });
  expect((await call(`${path}/${first.userId}`, secondToken, 'DELETE')).status).toBe(403);
  expect((await call(`${path}/${first.userId}`, firstToken, 'DELETE')).status).toBe(204);
  expect(
    (await call(`${path}/${first.userId}`, ownerToken, 'PUT', { decision: 'approve' })).status,
  ).toBe(404);
  await call(path, firstToken, 'POST', {});
  expect(
    (await call(`/projects/${projectId}/members`, ownerToken, 'POST', { userId: first.userId }))
      .status,
  ).toBe(201);
  expect((await call(path, ownerToken)).body.items).toEqual([]);
  await call(path, secondToken, 'POST', {});
  expect(
    (await call(`/projects/${projectId}`, ownerToken, 'PUT', { discoverable: false })).status,
  ).toBe(200);
  expect((await call(path, ownerToken)).body.items).toEqual([]);
  expect(
    (await call(`${path}/${second.userId}`, ownerToken, 'PUT', { decision: 'approve' })).status,
  ).toBe(404);
  expect(
    JSON.stringify((await call(`/projects/${projectId}/membership-history`, firstToken)).body),
  ).not.toContain('Private request note');
});

it('authors workflow compositions atomically while keeping live choices separate from published pins', async () => {
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  const memberToken = await token(randomUUID());
  const id = `workflow-${randomUUID()}`;
  const stageId = `stage-${randomUUID()}`;
  const permissions = { decisionMakerRoles: ['developer'], contributorRoles: [] };
  expect(
    (await call('/workflows', memberToken, 'POST', { id, name: 'Not an administrator' })).status,
  ).toBe(403);
  expect(
    (await call('/blocks/stage', adminToken, 'POST', { id: stageId, name: 'Stage', permissions }))
      .status,
  ).toBe(201);
  const created = await call('/workflows', adminToken, 'POST', {
    id,
    name: 'Authoring contract',
  });
  expect(created).toMatchObject({ status: 201, body: { version: 1, authoringSupported: true } });
  const path = `/workflows/${id}`;
  expect(
    (
      await call(`${path}/phases`, adminToken, 'PUT', {
        phases: [
          { phaseId: 'build', path: '01', name: 'Build' },
          { phaseId: 'review', path: '01.01' },
        ],
      })
    ).body.phases[1],
  ).toMatchObject({ parentPath: '01', order: 1 });
  const placed = await call(`${path}/placements`, adminToken, 'POST', {
    stageId,
    phasePath: '01',
    scopeMembership: { feature: 'EXECUTE' },
  });
  expect(placed).toMatchObject({
    status: 201,
    body: { stageId, stageTenant: 'default', pinnedVersion: null, permissions },
  });
  const snapshot = await call(`${path}?version=3`, memberToken);
  expect(snapshot.body.placements[0].pinnedVersion).toBe(1);
  expect(snapshot.body.cedarPolicies).toBeTruthy();
  await call(`/blocks/stage/${stageId}`, adminToken, 'PUT', {
    name: 'Changed stage',
    permissions: null,
  });
  expect(
    (await platform.library.loadLibrary({ workflowId: id, workflowVersion: 3 })).library.stagesById[
      stageId
    ].version,
  ).toBe(1);
  expect(
    (await platform.library.loadAuthoringLibrary({ workflowId: id })).library.stagesById[stageId]
      .version,
  ).toBe(2);
  expect((await call(path, memberToken)).body.placements[0].permissions).toEqual(permissions);
  const changed = await call(`${path}/placements/${stageId}`, adminToken, 'PUT', { order: 2 });
  expect(changed.body.permissions).toEqual(permissions);
  expect((await call(`${path}?version=4`, memberToken)).body.placements[0].pinnedVersion).toBe(2);
  const invalid = await call(`${path}/placements/${stageId}`, adminToken, 'PUT', {
    permissions: { decisionMakerRoles: ['not-a-business-role'], contributorRoles: [] },
  });
  expect(invalid.status).toBe(400);
  expect((await call(path, memberToken)).body.version).toBe(4);
  expect((await call(`${path}/scopes`, adminToken, 'POST', { scopeId: 'feature' })).status).toBe(
    201,
  );
  expect(
    (await call(`${path}/scopes/feature/membership`, adminToken, 'PUT', { stageIds: [stageId] }))
      .body.defaultScope,
  ).toBe('feature');
  await call(`${path}/scopes`, adminToken, 'POST', { scopeId: 'bugfix' });
  await call(`${path}/scopes/bugfix/membership`, adminToken, 'PUT', { stageIds: [] });
  expect((await call(`${path}/scopes/feature`, adminToken, 'DELETE')).status).toBe(204);
  const scoped = (await call(path, memberToken)).body;
  expect(scoped.defaultScope).toBe('bugfix');
  expect(scoped.placements[0].scopeMembership).toEqual({ bugfix: 'SKIP' });
  expect(
    (
      await call(`${path}/scopes/bugfix/membership`, adminToken, 'PUT', {
        stageIds: ['missing-stage'],
      })
    ).status,
  ).toBe(400);
  const ruleId = `rule-${randomUUID()}`;
  await call('/blocks/rule', adminToken, 'POST', {
    id: ruleId,
    name: 'Organization rule',
    layer: 'org',
  });
  expect(
    (
      await call(`${path}/rules`, adminToken, 'POST', {
        ruleId,
        layer: 'org',
        ruleTenant: 'SYSTEM',
      })
    ).body,
  ).toEqual({ ruleId, layer: 'org', ruleTenant: 'default' });
  expect(
    (await call(`${path}/rules`, adminToken, 'POST', { ruleId, layer: 'project' })).status,
  ).toBe(409);
  expect((await call(`${path}/rules/org/${ruleId}`, adminToken, 'DELETE')).status).toBe(204);
  expect(
    (await call(`${path}/rules`, adminToken, 'POST', { ruleId, layer: 'phase' })).body.code,
  ).toBe('rule_layer_mismatch');
  const latest = (await call(path, memberToken)).body;
  const conflicts = await Promise.all([
    call(path, adminToken, 'PUT', { name: 'Writer A', ifVersion: latest.version }),
    call(path, adminToken, 'PUT', { name: 'Writer B', ifVersion: latest.version }),
  ]);
  expect(conflicts.map((response) => response.status).toSorted()).toEqual([200, 409]);
  const forkId = `fork-${randomUUID()}`;
  expect(
    (await call('/workflows', adminToken, 'POST', { id: forkId, name: 'Fork', basedOn: id }))
      .status,
  ).toBe(201);
  expect((await call(`/workflows/${forkId}`, memberToken)).body.placements[0].permissions).toEqual(
    permissions,
  );
  expect((await call(`${path}/compiled`, memberToken)).status).toBe(200);
  expect(
    (await call(`${path}/execution-preview?scope=bugfix`, memberToken)).body.executionEnabled,
  ).toBe(false);
  expect((await call(`${path}/placements/${stageId}`, adminToken, 'DELETE')).status).toBe(204);
  expect((await call(`${path}/scopes/bugfix`, adminToken, 'DELETE')).status).toBe(204);
  expect((await call(path, adminToken, 'DELETE')).status).toBe(204);
  expect((await call(path, memberToken)).status).toBe(404);
  expect((await call(`${path}?version=3`, memberToken)).body).toEqual(snapshot.body);
  expect(
    (await platform.library.loadLibrary({ workflowId: id, workflowVersion: 3 })).library.stagesById[
      stageId
    ].version,
  ).toBe(1);
  expect(
    (await call('/workflows', adminToken, 'POST', { id, name: 'New generation' })).body.version,
  ).toBeGreaterThan(latest.version);
  expect((await call(path, memberToken)).body.placements).toEqual([]);
  expect(
    (await pool.query("SELECT count(*) FROM executions WHERE data->>'workflowId'=$1", [id])).rows[0]
      .count,
  ).toBe('0');
});

it('keeps SYSTEM workflow identities reserved while allowing an administrator to fork to a new identity', async () => {
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  const id = `baseline-${randomUUID()}`;
  const content = {
    workflowId: id,
    workflowVersion: 1,
    name: 'Baseline',
    placements: [],
    phases: [],
    scopeRefs: [],
    ruleRefs: [],
  };
  await platform.library.repository.putWorkflowVersion({
    tenantId: 'SYSTEM',
    workflowId: id,
    workflowVersion: 1,
    content,
  });
  expect(
    (await call('/workflows', adminToken, 'POST', { id, name: 'Ambiguous identity' })).body.code,
  ).toBe('WORKFLOW_BASELINE_ID_RESERVED');
  expect(
    (await call(`/workflows/${id}`, adminToken, 'PUT', { name: 'Not a user workflow' })).status,
  ).toBe(404);
  const fork = await call('/workflows', adminToken, 'POST', {
    id: `fork-${randomUUID()}`,
    name: 'Copy',
    basedOn: id,
  });
  expect(fork).toMatchObject({ status: 201, body: { basedOn: id, readOnly: false } });
  expect(
    await platform.library.repository.getWorkflowVersion({
      tenantId: 'SYSTEM',
      workflowId: id,
      workflowVersion: 1,
    }),
  ).toEqual(content);
});
it('authors blocks only as a platform administrator and preserves pinned history through deletion and recreation', async () => {
  const ownerToken = await token(randomUUID());
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  const id = `stage-${randomUUID()}`;
  const repository = platform.library.repository;
  const systemBody = await repository.putBlockContent({ kind: 'body', text: 'System baseline' });
  await repository.putBlock({
    tenantId: 'SYSTEM',
    type: 'STAGE',
    blockId: id,
    version: 1,
    content: {
      id,
      type: 'STAGE',
      tenantId: 'SYSTEM',
      version: 1,
      name: 'System stage',
      bodyRef: systemBody,
    },
  });
  await call('/projects', ownerToken, 'POST', { name: 'Owner is not platform admin' });
  expect((await call('/blocks/stage', ownerToken, 'POST', { id, name: 'User stage' })).status).toBe(
    403,
  );
  expect(
    (await call(`/blocks/stage/${id}`, adminToken, 'PUT', { name: 'Not a user fork' })).status,
  ).toBe(404);
  const created = await call('/blocks/stage', adminToken, 'POST', {
    id,
    name: 'User stage',
    body: 'Original user prompt',
    script: 'test-only script',
    tenantId: 'SYSTEM',
    version: 100,
    sourceRef: 'not-authoritative',
    deletedAt: '2020-01-01',
    createdAt: 'not-authoritative',
  });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({
    id,
    tenantId: 'default',
    version: 1,
    readOnly: false,
    authoringSupported: true,
    hasBody: true,
    hasScript: true,
  });
  expect(created.body.createdAt).not.toBe('not-authoritative');
  expect(created.body).not.toHaveProperty('sourceRef');
  expect(created.body).not.toHaveProperty('bodyRef');
  const workflowId = `wf-${randomUUID()}`;
  await repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 1,
    content: {
      workflowId,
      workflowVersion: 1,
      phases: [],
      scopeRefs: [],
      ruleRefs: [],
      placements: [{ stageId: id, stageTenant: 'default', pinnedVersion: 1 }],
    },
  });
  const updates = await Promise.all([
    call(`/blocks/stage/${id}`, adminToken, 'PUT', {
      name: 'Editor one',
      body: 'Updated one',
      ifVersion: 1,
    }),
    call(`/blocks/stage/${id}`, adminToken, 'PUT', {
      name: 'Editor two',
      body: 'Updated two',
      ifVersion: 1,
    }),
  ]);
  expect(updates.map((response) => response.status).toSorted()).toEqual([200, 409]);
  expect(updates.find((response) => response.status === 200).body.version).toBe(2);
  expect((await call(`/blocks/stage/${id}/body?version=1`, ownerToken)).body.body).toBe(
    'Original user prompt',
  );
  expect((await call(`/blocks/stage/${id}/script`, ownerToken)).body.script).toBe(
    'test-only script',
  );
  const cleared = await call(`/blocks/stage/${id}`, adminToken, 'PUT', {
    name: 'Cleared content',
    body: '',
    script: '',
    ifVersion: 2,
  });
  expect(cleared.body).toMatchObject({ version: 3, hasBody: false, hasScript: false });
  expect((await call(`/blocks/stage/${id}/script`, ownerToken)).body.script).toBe('');
  expect((await call(`/blocks/stage/${id}`, adminToken, 'DELETE')).status).toBe(204);
  expect((await call(`/blocks/stage/${id}`, ownerToken)).body).toMatchObject({
    tenantId: 'SYSTEM',
    readOnly: true,
  });
  expect((await call(`/blocks/stage/${id}/body?version=1`, ownerToken)).body.body).toBe(
    'Original user prompt',
  );
  const pinned = await platform.library.loadLibrary({ workflowId, workflowVersion: 1 });
  expect(pinned.library.stagesById[id].version).toBe(1);
  expect(await repository.readText(pinned.library.stagesById[id].bodyRef.s3Key)).toBe(
    'Original user prompt',
  );
  const recreated = await call('/blocks/stage', adminToken, 'POST', { id, name: 'New generation' });
  expect(recreated.body).toMatchObject({ version: 5, hasBody: false, hasScript: false });
  expect((await call(`/blocks/stage/${id}/body`, ownerToken)).body.body).toBe('');
  expect((await call(`/blocks/stage/${id}/body?version=1`, ownerToken)).body.body).toBe(
    'Original user prompt',
  );
  expect(
    (await repository.getBlock({ tenantId: 'SYSTEM', type: 'STAGE', blockId: id })).bodyRef,
  ).toEqual(systemBody);
  expect(
    (await call('/blocks/stage', ownerToken)).body.blocks.filter(
      (block) => block.id === id && block.tenantId === 'default',
    ),
  ).toMatchObject([{ version: 5 }]);
  expect(
    (await call(`/blocks/stage/${id}/body`, adminToken, 'PUT', { body: 'Wrong endpoint' })).status,
  ).toBe(405);
});

it('reads recorded execution history through shared DTOs without exposing authority or enabling recovery', async () => {
  const accessToken = await token(randomUUID());
  const project = (await call('/projects', accessToken, 'POST', { name: 'Stored history' })).body;
  const scope = { projectId: project.id, intentId: randomUUID() };
  const now = new Date().toISOString();
  await platform.knowledge.ensureIntent({ ...scope, title: 'Completed work' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'SUCCEEDED',
    title: 'Completed work',
    orchestratorRunId: 'source-run',
    repos: ['org/repo'],
    branch: 'intent/work',
    gitProvider: 'github',
    deliveryPolicyVersion: 1,
  });
  const privateAuthority = randomUUID();
  const rows = [
    [
      'STAGE#stage',
      {
        type: 'Stage',
        stageInstanceId: 'stage',
        stageId: 'design',
        state: 'SUCCEEDED',
        resolvedModel: 'copilot-model',
        stageCallbackId: privateAuthority,
      },
    ],
    [
      'HUMAN#gate',
      {
        type: 'HumanTask',
        humanTaskId: 'gate',
        kind: 'question',
        status: 'answered',
        stageInstanceId: 'stage',
        questions: JSON.stringify([{ text: 'Which design?' }]),
        answer: 'The approved design',
        answeredAt: now,
        callbackId: privateAuthority,
      },
    ],
    [
      'EVENT#event',
      {
        type: 'Event',
        eventId: 'event',
        eventType: 'v2.stage.completed',
        timestamp: now,
        detail: { round: 2, authorization: privateAuthority },
      },
    ],
    [
      'METRIC#metric',
      {
        type: 'Metric',
        metricId: 'metric',
        stageInstanceId: 'stage',
        metrics: { tokensInput: 40, tokensOutput: 10, constructor: 5 },
        timestamp: now,
        measured: true,
      },
    ],
    [
      'SENSOR#sensor',
      {
        type: 'Sensor',
        sensorRunId: 'sensor',
        sensorId: 'coverage',
        result: 'PASS',
        timestamp: now,
        detail: {
          provenance: privateAuthority,
          artifacts: [
            { id: 'doc', reason: 'Requires review' },
            { id: 'other', passed: true },
          ],
        },
      },
    ],
    [
      'STEER#steer',
      {
        type: 'Steering',
        steerId: 'steer',
        kind: 'course-correction',
        status: 'consumed',
        message: 'Keep the chosen design',
        createdAt: now,
        invocationGrant: privateAuthority,
      },
    ],
    [
      'UNITPLAN',
      {
        type: 'UnitPlan',
        units: [{ slug: 'api', dependsOn: [] }],
        batches: [['api']],
        promotedAt: now,
      },
    ],
    [
      'UNIT#api',
      {
        type: 'Unit',
        slug: 'api',
        sectionIndex: 0,
        state: 'MERGED',
        dependsOn: [],
        branch: 'unit/api',
      },
    ],
    [
      'UNITPR#api',
      {
        type: 'UnitPr',
        unitSlug: 'api',
        sectionIndex: 0,
        repository: 'org/repo',
        provider: 'github',
        state: 'MERGED',
        number: 5,
        url: 'https://example.invalid/unit/5',
      },
    ],
    [
      'FEEDBACK#batch',
      {
        type: 'Feedback',
        batchId: 'batch',
        unitSlug: 'api',
        sectionIndex: 0,
        state: 'COMPLETED',
        comments: [{ body: 'Reviewed' }],
        callbackId: privateAuthority,
      },
    ],
    [
      'QEDIT#edit',
      {
        type: 'QuorumEdit',
        editId: 'edit',
        artifactId: 'plan',
        state: 'COMPLETED',
        changeDescription: 'Clarify the design',
        credentialLease: privateAuthority,
      },
    ],
    [
      'COMPOSE#compose',
      {
        type: 'Compose',
        composeId: 'compose',
        state: 'COMPLETED',
        proposal: { scope: 'feature' },
        runtimeGrant: privateAuthority,
      },
    ],
    [
      'DELIVERY#source-run',
      {
        type: 'Delivery',
        orchestratorRunId: 'source-run',
        status: 'succeeded',
        repositories: [
          {
            repoId: 'org/repo',
            provider: 'github',
            branch: 'intent/work',
            baseBranch: 'main',
            status: 'succeeded',
            pr: { prUrl: 'https://example.invalid/pull/7', prNumber: 7, branch: 'intent/work' },
          },
        ],
      },
    ],
  ];
  rows.push(
    [
      'EVENT#derive',
      { type: 'Event', eventId: 'derive', eventType: 'v2.derive.completed', timestamp: now },
    ],
    [
      'READ#read',
      { type: 'GraphRead', readId: 'read', tool: 'constructor', bytes: 100, resultCount: 1 },
    ],
  );
  for (const [sk, row] of rows)
    await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
      scope.intentId,
      sk,
      { ...row, executionId: scope.intentId, sk },
    ]);
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'plan',
    artifactType: 'plan',
    title: 'Plan',
    content: '# Stored plan\n',
    provenance: { stageInstanceId: 'stage' },
  });
  await platform.execution.appendOutput({
    executionId: scope.intentId,
    stageInstanceId: 'stage',
    kind: 'text',
    content: 'Stored transcript',
  });
  const before = await platform.execution.getExecutionRecords(scope.intentId);
  const path = `/projects/${project.id}/intents/${scope.intentId}`;
  const response = await call(`${path}?artifactContent=separate`, accessToken);
  expect(response.status).toBe(200);
  const body = response.body;
  expect(body.intent).toMatchObject({
    status: 'SUCCEEDED',
    executionEnabled: false,
    readOnly: false,
  });
  expect(body.stages).toMatchObject([
    { stageInstanceId: 'stage', state: 'SUCCEEDED', laneResuming: false },
  ]);
  expect(body.gates).toMatchObject([
    { humanTaskId: 'gate', answer: 'The approved design', resumeAvailable: false },
  ]);
  expect(body.events).toContainEqual(
    expect.objectContaining({ eventId: 'human-answer-gate', answer: 'The approved design' }),
  );
  expect(body.metrics[0]).toMatchObject({
    model: 'copilot-model',
    cost: { priced: false },
    metrics: { tokensInput: 40 },
  });
  expect(body.sensorRuns[0].detail.artifacts).toHaveLength(1);
  expect(body.steering[0].message).toBe('Keep the chosen design');
  expect(body.unitPlan.unitCount).toBe(1);
  expect(body.units[0].state).toBe('MERGED');
  expect(body.unitPrs[0].number).toBe(5);
  expect(body.feedbackBatches[0].batchId).toBe('batch');
  expect(body.quorumEdits[0].editId).toBe('edit');
  expect(body.composes[0].composeId).toBe('compose');
  expect(body.unitCompletion).toMatchObject({
    state: 'unknown',
    reason: 'legacy_workflow_unpinned',
  });
  expect(body.delivery.status).toBe('succeeded');
  expect(body.pullRequests[0]).toMatchObject({
    prUrl: 'https://example.invalid/pull/7',
    prNumber: '7',
  });
  expect(body.outputs).toEqual([]);
  expect(body.artifacts[0]).toMatchObject({ contentKey: artifact.logicalKey });
  expect(body.artifacts[0]).not.toHaveProperty('content');
  expect(JSON.stringify(body)).not.toContain(privateAuthority);
  const audit = (await call(`${path}/audit`, accessToken)).body;
  expect(audit.summary).toMatchObject({ graphReadCalls: 1, graphReadBytes: 100 });
  expect(audit.derivation.runs).toBe(1);
  expect(audit.metrics).toContainEqual({ key: 'constructor', samples: 1, total: 5, max: 5 });
  expect(audit.graphReads.byTool).toEqual([
    { tool: 'constructor', calls: 1, bytes: 100, resultCount: 1 },
  ]);
  expect(JSON.stringify(audit)).not.toContain(privateAuthority);
  const composes = (await call(`${path}/composes`, accessToken)).body;
  expect(composes.composes[0]).toMatchObject({ composeId: 'compose', state: 'COMPLETED' });
  expect(JSON.stringify(composes)).not.toContain(privateAuthority);
  expect((await call(path, accessToken)).body.artifacts[0].content).toBe('# Stored plan\n');
  expect((await call(`${path}/resume`, accessToken, 'POST', {})).status).toBe(501);
  expect((await call(path, await token(randomUUID()))).status).toBe(403);
  expect(await platform.execution.getExecutionRecords(scope.intentId)).toEqual(before);
  await pool.query(
    "UPDATE executions SET data=jsonb_set(data,'{migration}',$2::jsonb) WHERE execution_id=$1",
    [scope.intentId, { historical: true }],
  );
  expect((await call(path, accessToken)).body.intent.readOnly).toBe(true);
  expect(
    (await call(`/projects/${project.id}/intents?paged=1`, accessToken)).body.items[0],
  ).toMatchObject({ readOnly: true, executionEnabled: false });
});

it('pages stored transcripts with cross-stage cursors and preserves late chunks behind a gap', async () => {
  const accessToken = await token(randomUUID());
  const project = (await call('/projects', accessToken, 'POST', { name: 'Transcript history' }))
    .body;
  const draft = (
    await call(`/projects/${project.id}/intents`, accessToken, 'POST', {
      draftOnly: true,
      title: 'Transcript',
    })
  ).body;
  const executionId = draft.id;
  await platform.execution.appendOutput({ executionId, kind: 'text', content: 'Setup' });
  const second = await platform.execution.appendOutput({
    executionId,
    stageInstanceId: 'first-stage',
    kind: 'text',
    content: 'First lane',
  });
  await platform.execution.appendOutput({
    executionId,
    stageInstanceId: 'second-stage',
    kind: 'text',
    content: 'Second lane',
  });
  const path = `/projects/${project.id}/intents/${executionId}/outputs`;
  expect(
    (await call(`${path}?stageInstanceId=intent`, accessToken)).body.outputs.map(
      (row) => row.content,
    ),
  ).toEqual(['Setup']);
  expect(
    (await call(`${path}?stageInstanceId=first-stage&afterSeq=0`, accessToken)).body,
  ).toMatchObject({
    cursor: 3,
    outputs: [{ seq: 2, content: 'First lane' }],
  });
  await pool.query('DELETE FROM process_records WHERE execution_id=$1 AND record_key=$2', [
    executionId,
    second.sk,
  ]);
  expect((await call(`${path}?stageInstanceId=first-stage&afterSeq=1`, accessToken)).body).toEqual({
    cursor: 1,
    outputs: [],
  });
  await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    executionId,
    second.sk,
    second,
  ]);
  expect(
    (await call(`${path}?stageInstanceId=first-stage&afterSeq=1`, accessToken)).body.outputs[0].seq,
  ).toBe(2);
  expect((await call(`${path}?afterSeq=bad`, accessToken)).status).toBe(400);
  expect((await call(`${path}?afterSeq=999999999999`, accessToken)).body.outputs).toEqual([]);
  expect((await call(path, await token(randomUUID()))).status).toBe(403);
});

it('bounds transcript pages and refuses oversized history metadata instead of truncating it', async () => {
  const accessToken = await token(randomUUID());
  const project = (await call('/projects', accessToken, 'POST', { name: 'Bounded history' })).body;
  const draft = (
    await call(`/projects/${project.id}/intents`, accessToken, 'POST', {
      draftOnly: true,
      title: 'Bounded output',
    })
  ).body;
  await pool.query(
    `INSERT INTO process_records(execution_id,record_key,data)
     SELECT $1,'OUTPUT#'||lpad(n::text,12,'0'),jsonb_build_object(
       'executionId',$1::text,'sk','OUTPUT#'||lpad(n::text,12,'0'),'type','Output',
       'seq',n,'kind','text','content','Chunk','timestamp',$2::text)
     FROM generate_series(1,1001) AS n`,
    [draft.id, new Date().toISOString()],
  );
  const path = `/projects/${project.id}/intents/${draft.id}`;
  const first = await call(`${path}/outputs`, accessToken);
  expect(first.body).toMatchObject({ more: true, cursor: 1000 });
  expect(first.body.outputs).toHaveLength(1000);
  const last = await call(`${path}/outputs?afterSeq=${first.body.cursor}`, accessToken);
  expect(last.body).toMatchObject({ cursor: 1001, outputs: [{ seq: 1001 }] });
  expect(last.body.more).toBeUndefined();
  await pool.query(
    `INSERT INTO process_records(execution_id,record_key,data)
     SELECT $1,'EVENT#'||n::text,jsonb_build_object('executionId',$1::text,'sk','EVENT#'||n::text,'type','Event')
     FROM generate_series(1,10001) AS n`,
    [draft.id],
  );
  expect(await call(path, accessToken)).toMatchObject({
    status: 413,
    body: { code: 'EXECUTION_RECORD_LIMIT' },
  });
});

it('serves scoped stored graph projections, refusing stale content rather than reporting an empty graph', async () => {
  const ownerToken = await token(randomUUID());
  const viewerToken = await token(randomUUID());
  const owner = (await call('/auth/me', ownerToken)).body;
  const viewer = (await call('/auth/me', viewerToken)).body;
  const project = (await call('/projects', ownerToken, 'POST', { name: 'Graph projection' })).body;
  await call(`/projects/${project.id}?section=stageRoles`, ownerToken, 'PUT', { override: false });
  await platform.membership.change({
    spaceId: project.id,
    userId: viewer.userId,
    actorId: owner.userId,
    role: 'viewer',
    action: 'member-added',
  });
  const draft = (
    await call(`/projects/${project.id}/intents`, ownerToken, 'POST', {
      draftOnly: true,
      title: 'Historical graph',
    })
  ).body;
  const scope = { projectId: project.id, intentId: draft.id };
  const path = `/projects/${project.id}/intents/${draft.id}/graph`;
  const sourceScope = { projectId: project.id, intentId: randomUUID() };
  await platform.knowledge.ensureIntent({ ...sourceScope, title: 'Prior work' });
  await platform.execution.createExecution({
    ...sourceScope,
    executionId: sourceScope.intentId,
    status: 'RUNNING',
    orchestratorRunId: 'corpus-source-run',
  });
  await platform.knowledge.recordLearningRule(
    sourceScope,
    {
      id: 'preserve-history',
      title: 'Preserve history',
      content: 'Canonical guidance '.repeat(40),
    },
    { ifOrchestratorRunId: 'corpus-source-run' },
  );
  await platform.execution.updateExecution({
    executionId: sourceScope.intentId,
    status: 'SUCCEEDED',
  });
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'requirements',
    artifactType: 'requirements',
    title: 'Requirements',
    content:
      '## Requirements\n```yaml\nrequirements:\n  - id: readable\n    title: Readable graph\n```\n',
    provenance: { stageInstanceId: 'requirements' },
  });
  expect(await call(path, viewerToken)).toMatchObject({
    status: 409,
    body: { code: 'DERIVATION_REQUIRED' },
  });
  await platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: artifact.logicalKey,
    sourceHash: artifact.contentHash,
  });
  const response = await call(path, viewerToken);
  expect(response.status).toBe(200);
  expect(response.body.scope).toBe('stored-knowledge');
  expect(response.body.nodes).toContainEqual(
    expect.objectContaining({
      type: 'Requirement',
      label: 'Readable graph',
      artifactId: artifact.logicalKey,
    }),
  );
  expect(response.body.nodes.every((node) => !Object.hasOwn(node, 'content'))).toBe(true);
  const learning = response.body.nodes.find((node) => node.type === 'LearningRule');
  expect(learning).toMatchObject({
    label: 'Preserve history',
    createdByIntentId: sourceScope.intentId,
    contentLength: 760,
  });
  expect(learning.contentPreview.length).toBe(401);
  expect(response.body.edges).toContainEqual({
    source: learning.id,
    target: draft.id,
    label: 'INFORMS',
  });
  expect(
    (
      await call(
        `/projects/${project.id}/intents/${draft.id}/artifacts/${encodeURIComponent(artifact.logicalKey)}/verify`,
        ownerToken,
        'POST',
        { note: 'Checked the document' },
      )
    ).status,
  ).toBe(200);
  expect((await call(path, viewerToken)).status).toBe(200);
  expect((await platform.knowledge.getItems(scope))[0].source_revision).toBe(artifact.revision);
  expect((await call(path, await token(randomUUID(), { roles: ['Platform.Admin'] }))).status).toBe(
    403,
  );
  expect(
    (await call(`/projects/${project.id}/intents/${randomUUID()}/graph`, ownerToken)).status,
  ).toBe(404);
  expect((await call(`${path}/derive`, ownerToken, 'POST', {})).status).toBe(501);
  expect((await platform.execution.getExecution(draft.id)).status).toBe('DRAFT');
});

it('uses real signature validation and membership without a platform-admin scope bypass', async () => {
  expect((await call('/auth/me')).status).toBe(401);
  const ownerToken = await token(randomUUID());
  const owner = (await call('/auth/me', ownerToken)).body;
  const spaceId = randomUUID();
  await platform.knowledge.createProject({ projectId: spaceId, name: 'Permission proof' });
  await platform.membership.change({
    spaceId,
    userId: owner.userId,
    actorId: owner.userId,
    role: 'owner',
    action: 'space-created',
  });
  expect((await call(`/projects/${spaceId}`, ownerToken)).body.permissions.manage).toBe(true);
  const adminToken = await token(randomUUID(), { roles: ['Platform.Admin'] });
  expect((await call('/auth/me', adminToken)).body.groups).toEqual(['platform-admin']);
  expect((await call(`/projects/${spaceId}`, adminToken)).status).toBe(403);
  const guestToken = await token(randomUUID(), { idp: 'https://outside-tenant.invalid' });
  const guest = (await call('/auth/me', guestToken)).body;
  await platform.membership.change({
    spaceId,
    userId: guest.userId,
    actorId: owner.userId,
    role: 'viewer',
    action: 'member-added',
  });
  expect((await call(`/projects/${spaceId}`, guestToken)).body.permissions).toEqual({
    read: true,
    write: false,
    manage: false,
  });
  const list = await call('/projects?paged=1', guestToken);
  expect(list.body.items.map((item) => item.id)).toEqual([spaceId]);
});

it('persists real spaces and collaborative business drafts without starting an execution', async () => {
  const accessToken = await token(randomUUID());
  const created = await call('/projects', accessToken, 'POST', {
    name: 'Collaborative draft',
    gitProvider: 'azure-devops',
    repos: [
      { url: 'example/app', role: 'primary' },
      { url: 'example/api', role: 'backend' },
    ],
  });
  expect(created.status).toBe(201);
  const projectId = created.body.id;
  expect(created.body).toMatchObject({
    kind: 'v2',
    userRole: 'owner',
    permissions: { manage: true },
  });
  const changed = await call(`/projects/${projectId}`, accessToken, 'PUT', {
    gitRepo: 'example/api',
  });
  expect(changed.status).toBe(200);
  expect(changed.body.repos).toHaveLength(2);
  expect(changed.body.repos.every((repo) => repo.provider === 'azure-devops')).toBe(true);
  const drafts = `/projects/${projectId}/intents`;
  const draft = await call(drafts, accessToken, 'POST', {
    draftOnly: true,
    title: 'Joint requirements',
    prompt: 'Capture the requirements before any work starts.',
  });
  expect(draft.status).toBe(201);
  expect(draft.body).toMatchObject({
    status: 'DRAFT',
    configurationPending: true,
    draftRevision: 0,
  });
  const url = `${drafts}/${draft.body.id}`;
  const read = await call(url, accessToken);
  expect(read).toMatchObject({
    status: 200,
    body: { intent: { id: draft.body.id, status: 'DRAFT' }, stages: [] },
  });
  const updates = await Promise.all([
    call(url, accessToken, 'PATCH', { title: 'Editor A', ifDraftRevision: 0 }),
    call(url, accessToken, 'PATCH', { title: 'Editor B', ifDraftRevision: 0 }),
  ]);
  expect(updates.map((entry) => entry.status).toSorted()).toEqual([200, 409]);
  expect((await call(`${url}?editState=draft`, accessToken)).body).toEqual({
    draftRevision: 1,
    status: 'DRAFT',
  });
  expect((await call(`${url}/start`, accessToken, 'POST', {})).status).toBe(501);
  const meta = await platform.execution.getExecution(draft.body.id);
  expect(meta.orchestratorRunId).toBeUndefined();
  expect(meta.status).toBe('DRAFT');
});

it('supports two identities discussing a saved draft, deduplicates messages and preserves redactions', async () => {
  const ownerToken = await token(randomUUID());
  const memberToken = await token(randomUUID());
  const viewerToken = await token(randomUUID());
  const owner = (await call('/auth/me', ownerToken)).body;
  const member = (await call('/auth/me', memberToken)).body;
  const viewer = (await call('/auth/me', viewerToken)).body;
  const project = (await call('/projects', ownerToken, 'POST', { name: 'Discussion contract' }))
    .body;
  for (const [user, role] of [
    [member, 'member'],
    [viewer, 'viewer'],
  ])
    await platform.membership.change({
      spaceId: project.id,
      userId: user.userId,
      actorId: owner.userId,
      role,
      action: 'member-added',
    });
  const base = `/projects/${project.id}/intents`;
  const draft = (await call(base, ownerToken, 'POST', { draftOnly: true, title: 'Shared draft' }))
    .body;
  const scope = `${base}/${draft.id}/discussions`;
  const [a, b] = await Promise.all([
    call(scope, ownerToken, 'POST', { entityType: 'intent' }),
    call(scope, memberToken, 'POST', { entityType: 'intent' }),
  ]);
  expect(a.status).toBe(200);
  expect(b.body.id).toBe(a.body.id);
  expect((await call(scope, viewerToken, 'POST', { entityType: 'intent' })).status).toBe(403);
  const discussion = `${scope}/${a.body.id}`;
  const input = {
    id: `dm-${randomUUID()}`,
    content: 'Original message to remove',
    mentions: [member.userId, randomUUID()],
  };
  const [first, retry] = await Promise.all([
    call(`${discussion}/messages`, ownerToken, 'POST', input),
    call(`${discussion}/messages`, ownerToken, 'POST', input),
  ]);
  expect(first.status).toBe(201);
  expect(retry.body).toEqual(first.body);
  expect(first.body.mentions).toEqual([member.userId]);
  expect((await call(scope, memberToken)).body[0]).toMatchObject({
    messageCount: 1,
    unreadCount: 1,
  });
  expect(
    (await call(`${discussion}/messages/${input.id}/redact`, memberToken, 'POST', {})).status,
  ).toBe(403);
  const redacted = await call(`${discussion}/messages/${input.id}/redact`, ownerToken, 'POST', {});
  expect(redacted.status).toBe(200);
  expect(redacted.body.redacted).toBe(true);
  expect((await call(`${discussion}/messages`, ownerToken, 'POST', input)).body.redacted).toBe(
    true,
  );
  const cursor = `${first.body.updatedAt},${first.body.id}`;
  const delta = await call(
    `${discussion}/messages?after=${encodeURIComponent(cursor)}`,
    memberToken,
  );
  expect(delta.body.messages).toEqual([redacted.body]);
  expect(
    (
      await call(`${discussion}/read`, viewerToken, 'PUT', {
        lastReadAt: first.body.createdAt,
        lastReadMessageId: first.body.id,
      })
    ).status,
  ).toBe(200);
  const queued = await pool.query('SELECT payload FROM application_events WHERE intent_id=$1', [
    draft.id,
  ]);
  expect(JSON.stringify(queued.rows)).not.toContain(input.content);
  expect(
    queued.rows.filter(
      (row) =>
        row.payload.action === 'discussion.updated' && row.payload.discussionId === a.body.id,
    ),
  ).toHaveLength(1);
  const graph = await call(`${base}/${draft.id}/graph`, viewerToken);
  expect(graph.status).toBe(200);
  expect(graph.body.nodes).toContainEqual(
    expect.objectContaining({
      id: a.body.id,
      type: 'Discussion',
      entityType: 'intent',
      label: 'Shared draft',
    }),
  );
  expect(graph.body.edges).toContainEqual({
    source: draft.id,
    target: a.body.id,
    label: 'HAS_DISCUSSION',
  });
  expect(graph.body.edges).toContainEqual({
    source: a.body.id,
    target: draft.id,
    label: 'DISCUSSES',
  });
  expect(JSON.stringify(graph.body)).not.toContain(input.content);
  expect(JSON.stringify(graph.body)).not.toContain('mentions');
  const oldMembership = await platform.membership.get(project.id, member.userId);
  await platform.membership.change({
    spaceId: project.id,
    userId: member.userId,
    actorId: owner.userId,
    role: null,
    before: oldMembership,
    action: 'member-removed',
  });
  expect((await call(`${discussion}/messages`, memberToken)).status).toBe(403);
  expect((await call(`${base}/${draft.id}/graph`, memberToken)).status).toBe(403);
  expect(
    (await call(`${base}/${draft.id}`, await token(randomUUID(), { roles: ['Platform.Admin'] })))
      .status,
  ).toBe(403);
});

it('refuses execution and unported endpoints rather than routing to AWS or returning empty success', async () => {
  const access = await token(randomUUID());
  expect((await call('/platform/capabilities', access)).body).toMatchObject({
    executionEnabled: false,
    cloudQualified: false,
  });
  expect(await call('/projects/p/intents/i/start', access, 'POST')).toMatchObject({
    status: 501,
    body: { code: 'AZURE_ROUTE_UNAVAILABLE' },
  });
});

it('serves canonical artifact bodies/history and anchors discussions after the physical storage key changes', async () => {
  const accessToken = await token(randomUUID());
  const project = (await call('/projects', accessToken, 'POST', { name: 'Artifact views' })).body;
  const draft = (
    await call(`/projects/${project.id}/intents`, accessToken, 'POST', {
      draftOnly: true,
      title: 'Artifact read contract',
    })
  ).body;
  const scope = { projectId: project.id, intentId: draft.id };
  const created = await platform.knowledge.createArtifact(scope, {
    id: 'plan',
    title: 'Saved plan',
    artifactType: 'plan',
    content: '# First version\n',
    provenance: { stageInstanceId: 'plan-stage' },
  });
  const base = `/projects/${project.id}/intents/${draft.id}`;
  const discussed = await call(`${base}/discussions`, accessToken, 'POST', {
    entityType: 'artifact',
    entityId: created.id,
  });
  expect(discussed).toMatchObject({ status: 200, body: { entityTitle: 'Saved plan' } });
  const detail = await call(`${base}?artifactContent=separate`, accessToken);
  expect(detail.body.artifacts[0]).toMatchObject({ id: 'plan', contentKey: created.logicalKey });
  expect(detail.body.artifacts[0]).not.toHaveProperty('content');
  const bodies = await call(`${base}/artifacts`, accessToken);
  expect(bodies.body.artifacts[0]).toMatchObject({
    content: '# First version\n',
    contentKey: created.logicalKey,
  });
  const edited = await platform.knowledge.updateArtifact(scope, {
    artifactId: created.logicalKey,
    expectedRevision: 1,
    expectedHash: created.contentHash,
    content: '# Second version\n',
    editedBy: 'fixture-writer',
  });
  expect(
    (await call(`${base}?editState=${encodeURIComponent(created.logicalKey)}`, accessToken)).body,
  ).toEqual({ editRevision: edited.editRevision, collaborationEpoch: edited.collaborationEpoch });
  const historyPath = `${base}/artifacts/${encodeURIComponent(created.logicalKey)}/versions`;
  const history = await call(historyPath, accessToken);
  expect(history.status).toBe(200);
  expect(history.body.versions).toHaveLength(1);
  const version = await call(
    `${historyPath}/${encodeURIComponent(history.body.versions[0].versionId)}`,
    accessToken,
  );
  expect(version.body.content).toBe('# First version\n');
  expect((await call(historyPath, await token(randomUUID()))).status).toBe(403);
});

it('uses verified subject mappings and current display profiles without linking people by email', async () => {
  const sub = randomUUID();
  const email = `${randomUUID()}@example.invalid`;
  const now = Math.floor(Date.now() / 1000);
  const original = await token(sub, { name: 'Current profile', email }, now);
  const older = await token(
    sub,
    { name: 'Stale profile', email: 'stale@example.invalid' },
    now - 60,
  );
  const another = await token(randomUUID(), { name: 'Different subject', email });
  const first = (await call('/auth/me', original)).body;
  const second = (await call('/auth/me', another)).body;
  expect(second.userId).not.toBe(first.userId);
  expect((await call('/auth/me', older)).body.userId).toBe(first.userId);
  const foreign = await platform.identities.resolve({
    issuer: 'https://another.example.invalid',
    subject: randomUUID(),
  });
  const directory = (await call('/users', original)).body;
  expect(directory.find((user) => user.userId === first.userId)).toMatchObject({
    displayName: 'Current profile',
    email,
    status: 'SIGNED_IN',
    identitySource: 'sso',
  });
  expect(directory.some((user) => user.userId === foreign)).toBe(false);
  expect(directory.find((user) => user.userId === second.userId).email).toBe(email);
});

it('serves the existing member/role API with transactional authorization, audit and last-owner protection', async () => {
  const ownerToken = await token(randomUUID(), { name: 'Space owner' });
  const memberToken = await token(randomUUID(), {
    name: 'Contributor',
    email: 'contributor@example.invalid',
    roles: ['Engineering.Developer'],
  });
  const owner = (await call('/auth/me', ownerToken)).body;
  const member = (await call('/auth/me', memberToken)).body;
  const project = (await call('/projects', ownerToken, 'POST', { name: 'Member role APIs' })).body;
  const base = `/projects/${project.id}`;
  const roles = await call(`${base}/business-roles`, ownerToken);
  expect(roles.body).toContainEqual(expect.objectContaining({ id: 'developer' }));
  expect(
    (await call(`${base}/members`, memberToken, 'POST', { userId: member.userId, role: 'owner' }))
      .status,
  ).toBe(403);
  const added = await call(`${base}/members`, ownerToken, 'POST', {
    userId: member.userId,
    role: 'member',
    email: 'spoofed@example.invalid',
  });
  expect(added).toMatchObject({
    status: 201,
    body: {
      userId: member.userId,
      role: 'member',
      email: 'contributor@example.invalid',
      ssoRoles: ['developer'],
      effectiveRoles: ['developer'],
    },
  });
  expect(
    (await call(`${base}/members`, ownerToken, 'POST', { userId: member.userId, role: 'member' }))
      .status,
  ).toBe(409);
  const memberPath = `${base}/members/${member.userId}`;
  expect(
    (
      await call(`${memberPath}/business-roles`, memberToken, 'PUT', {
        localRoles: ['product-owner'],
      })
    ).status,
  ).toBe(403);
  expect((await call(`${memberPath}/business-roles`, ownerToken, 'PUT', {})).status).toBe(400);
  expect(
    (
      await call(`${memberPath}/business-roles`, ownerToken, 'PUT', {
        localRoles: ['not-a-role'],
      })
    ).status,
  ).toBe(400);
  expect(
    (await call(`${memberPath}/business-roles`, ownerToken, 'PUT', { localRoles: ['developer'] }))
      .status,
  ).toBe(200);
  expect(
    (
      await call(`${memberPath}/excluded-roles`, ownerToken, 'PUT', {
        excludedRoles: ['developer'],
      })
    ).body,
  ).toMatchObject({
    localRoles: ['developer'],
    excludedRoles: ['developer'],
    effectiveRoles: ['developer'],
  });
  expect(
    (await call(`${memberPath}/business-roles`, ownerToken, 'PUT', { localRoles: [] })).body
      .effectiveRoles,
  ).toEqual([]);
  expect(
    (
      await call(`${memberPath}/excluded-roles`, ownerToken, 'PUT', {
        excludedRoles: ['architect'],
      })
    ).status,
  ).toBe(400);
  expect(
    (await call(`${base}/members/${owner.userId}`, ownerToken, 'PUT', { role: 'viewer' })).body
      .code,
  ).toBe('LAST_OWNER');
  expect((await call(memberPath, ownerToken, 'PUT', { role: 'viewer' })).status).toBe(200);
  expect(
    (await call(`${base}/intents`, memberToken, 'POST', { draftOnly: true, title: 'Denied' }))
      .status,
  ).toBe(403);
  expect((await call(`${base}/members?paged=1`, memberToken)).body.items).toContainEqual(
    expect.objectContaining({
      userId: member.userId,
      role: 'viewer',
      excludedRoles: ['developer'],
    }),
  );
  const history = await call(`${base}/membership-history`, ownerToken);
  expect(history.body.items.map((entry) => entry.action)).toEqual(
    expect.arrayContaining([
      'space-created',
      'member-added',
      'local-roles-changed',
      'excluded-roles-changed',
      'role-changed',
    ]),
  );
  const unrelatedAdmin = await token(randomUUID(), { roles: ['Platform.Admin'] });
  expect((await call(`${base}/membership-history`, unrelatedAdmin)).status).toBe(403);
  expect((await call(memberPath, unrelatedAdmin, 'DELETE')).status).toBe(403);
  expect((await call(`${base}/members/${owner.userId}`, ownerToken, 'DELETE')).body.code).toBe(
    'LAST_OWNER',
  );
  expect((await call(`${memberPath}/business-roles`, ownerToken, 'DELETE')).status).toBe(405);
  expect((await call(memberPath, ownerToken, 'DELETE')).status).toBe(204);
  expect(await platform.membership.get(project.id, member.userId)).toBeNull();
  expect((await call(`${base}/members`, memberToken)).status).toBe(403);
  expect((await call(memberPath, ownerToken, 'DELETE')).status).toBe(204);
  expect(
    (await call(`${base}/membership-history`, ownerToken)).body.items.filter(
      (entry) => entry.action === 'member-removed' && entry.targetUserId === member.userId,
    ),
  ).toHaveLength(1);
  const foreign = await platform.identities.resolve({
    issuer: 'https://different.example.invalid',
    subject: randomUUID(),
  });
  expect(
    (await call(`${base}/members`, ownerToken, 'POST', { userId: foreign, role: 'owner' })).status,
  ).toBe(404);
});

it('pages immutable membership audit history without reusing a cursor in a different space', async () => {
  const accessToken = await token(randomUUID());
  const owner = (await call('/auth/me', accessToken)).body;
  const project = (await call('/projects', accessToken, 'POST', { name: 'Paged member history' }))
    .body;
  const base = `/projects/${project.id}`;
  for (let index = 0; index < 51; index++)
    await platform.membership.change({
      spaceId: project.id,
      userId: owner.userId,
      actorId: owner.userId,
      role: 'owner',
      before: await platform.membership.get(project.id, owner.userId),
      localRoles: index % 2 ? [] : ['developer'],
      action: 'local-roles-changed',
    });
  const first = (await call(`${base}/membership-history`, accessToken)).body;
  const second = (
    await call(
      `${base}/membership-history?nextToken=${encodeURIComponent(first.nextToken)}`,
      accessToken,
    )
  ).body;
  expect(first.items).toHaveLength(50);
  expect(second.items).toHaveLength(2);
  expect(new Set([...first.items, ...second.items].map((row) => row.changeId)).size).toBe(52);
  expect(second.nextToken).toBeNull();
  const other = (await call('/projects', accessToken, 'POST', { name: 'Other audit scope' })).body;
  expect(
    (
      await call(
        `/projects/${other.id}/membership-history?nextToken=${encodeURIComponent(first.nextToken)}`,
        accessToken,
      )
    ).status,
  ).toBe(400);
  expect((await call(`${base}/membership-history?from=not-a-date`, accessToken)).status).toBe(400);
});

it('exposes persisted stage-role settings through the production settings route', async () => {
  const accessToken = await token(randomUUID());
  const project = (await call('/projects', accessToken, 'POST', { name: 'Stage role policy' }))
    .body;
  const route = `/projects/${project.id}?section=stageRoles`;
  expect((await call(route, accessToken)).body).toEqual({
    platformDefault: true,
    override: null,
    enforceStageRoles: true,
  });
  expect((await call(route, accessToken, 'PUT', { override: false })).body).toEqual({
    platformDefault: true,
    override: false,
    enforceStageRoles: false,
  });
  expect((await call(route, accessToken, 'PUT', {})).status).toBe(400);
  expect((await call(route, accessToken, 'PUT', { override: null })).body.enforceStageRoles).toBe(
    true,
  );
  expect(
    (
      await call(route, await token(randomUUID(), { roles: ['Platform.Admin'] }), 'PUT', {
        override: false,
      })
    ).status,
  ).toBe(403);
});

it('reads pinned stage responsibilities through the existing dashboard contract without enabling imported history', async () => {
  const ownerToken = await token(randomUUID(), { name: 'Workflow owner' });
  const developerToken = await token(randomUUID(), {
    name: 'Workflow developer',
    roles: ['Engineering.Developer'],
  });
  const developer = (await call('/auth/me', developerToken)).body;
  const project = (await call('/projects', ownerToken, 'POST', { name: 'Responsibility views' }))
    .body;
  const base = `/projects/${project.id}`;
  expect(
    (
      await call(`${base}/members`, ownerToken, 'POST', {
        userId: developer.userId,
        role: 'member',
      })
    ).status,
  ).toBe(201);
  const workflowId = randomUUID();
  const designId = `design-${randomUUID()}`;
  const placements = [
    {
      stageId: designId,
      stageTenant: 'default',
      pinnedVersion: 1,
      scopeMembership: { feature: 'EXECUTE' },
      order: 0,
      permissions: { decisionMakerRoles: ['product-owner'], contributorRoles: ['developer'] },
    },
  ];
  const workflow = {
    id: workflowId,
    workflowId,
    workflowVersion: 1,
    placements,
    ruleRefs: [],
    scopeRefs: [],
    phases: [],
    cedarPolicies: generateStagePolicies(placements),
  };
  await platform.library.repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 1,
    content: workflow,
  });
  await platform.library.repository.putBlock({
    tenantId: 'default',
    type: 'STAGE',
    blockId: designId,
    version: 1,
    content: {
      id: designId,
      blockId: designId,
      tenantId: 'default',
      type: 'STAGE',
      version: 1,
      phase: 'inception',
      mode: 'inline',
      leadAgent: 'orchestrator',
      supportAgents: [],
      produces: [],
      consumes: [],
      requires: [],
      blocksOn: [],
      sensors: [],
      reviewer: null,
      humanValidation: 'required',
    },
  });
  const query = new URLSearchParams({ workflowId, actorAccess: 'true' });
  const preview = await call(`${base}/stage-responsibilities?${query}`, developerToken);
  expect(preview.status).toBe(200);
  expect(preview.body.stages[0]).toMatchObject({
    stageId: designId,
    reason: 'contributors',
    access: { edit: true, decide: true },
  });
  expect(preview.body.stages[0].decisionMakers[0]).toMatchObject({
    userId: developer.userId,
    name: 'Workflow developer',
  });
  const intentId = randomUUID();
  await platform.execution.createExecution({
    executionId: intentId,
    intentId,
    projectId: project.id,
    workflowId,
    workflowVersion: 1,
    scope: 'feature',
    status: 'SUCCEEDED',
  });
  const stageId = 'recorded-design';
  for (const record of [
    {
      sk: `STAGE#${stageId}`,
      type: 'Stage',
      stageInstanceId: stageId,
      stageId: designId,
      status: 'SUCCEEDED',
    },
    {
      sk: 'HUMAN#answered-gate',
      type: 'HumanTask',
      humanTaskId: 'answered-gate',
      stageInstanceId: stageId,
      status: 'answered',
    },
  ])
    await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
      intentId,
      record.sk,
      { ...record, executionId: intentId },
    ]);
  await platform.library.repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 2,
    content: { ...workflow, workflowVersion: 2 },
  });
  expect(
    (await call(`${base}/stage-responsibilities?${query}`, developerToken)).body.workflowVersion,
  ).toBe(2);
  const intentQuery = new URLSearchParams({
    intentId,
    actorAccess: 'true',
    stageInstanceId: stageId,
  });
  const pinned = await call(`${base}/stage-responsibilities?${intentQuery}`, developerToken);
  expect(pinned.status).toBe(200);
  expect(pinned.body.workflowVersion).toBe(1);
  expect(pinned.body.stages[0]).toMatchObject({
    stageInstanceId: stageId,
    gateIds: ['answered-gate'],
    access: { edit: true, decide: true },
  });
  await pool.query(
    "UPDATE executions SET data=jsonb_set(data,'{migration}',$2::jsonb) WHERE execution_id=$1",
    [intentId, { historical: true }],
  );
  const historical = await call(`${base}/stage-responsibilities?${intentQuery}`, developerToken);
  expect(historical.status).toBe(200);
  expect(historical.body.stages[0].access).toEqual({ edit: false, decide: false });
  const other = (await call('/projects', ownerToken, 'POST', { name: 'Wrong intent space' })).body;
  expect(
    (await call(`/projects/${other.id}/stage-responsibilities?${intentQuery}`, ownerToken)).status,
  ).toBe(404);
  const draft = (
    await call(`${base}/intents`, ownerToken, 'POST', { draftOnly: true, title: 'Unconfigured' })
  ).body;
  expect(
    (await call(`${base}/stage-responsibilities?intentId=${draft.id}`, ownerToken)).body,
  ).toMatchObject({
    previewOnly: true,
    stages: [],
    enforceStageRoles: true,
  });
});

it('reconciles concurrent repository edits without changing captured execution repositories', async () => {
  const ownerToken = await token(randomUUID());
  const viewerToken = await token(randomUUID());
  const viewer = (await call('/auth/me', viewerToken)).body;
  const project = (
    await call('/projects', ownerToken, 'POST', {
      name: 'Repository metadata',
      gitRepo: 'org/primary',
      gitProvider: 'gitlab',
    })
  ).body;
  const base = `/projects/${project.id}`;
  expect(
    (await call(`${base}/members`, ownerToken, 'POST', { userId: viewer.userId, role: 'viewer' }))
      .status,
  ).toBe(201);
  const intentId = randomUUID();
  await platform.execution.createExecution({
    projectId: project.id,
    intentId,
    executionId: intentId,
    status: 'SUCCEEDED',
    repos: ['org/primary'],
    primaryRepo: 'org/primary',
    gitProvider: 'gitlab',
  });
  const [backend, frontend] = await Promise.all([
    call(`${base}/repos`, ownerToken, 'POST', {
      url: 'org/backend',
      provider: 'gitlab',
      role: 'backend',
    }),
    call(`${base}/repos`, ownerToken, 'POST', {
      url: 'org/frontend',
      provider: 'github',
      role: 'frontend',
    }),
  ]);
  expect(backend.status).toBe(201);
  expect(frontend.status).toBe(201);
  expect(
    (await call(`${base}/repos`, viewerToken)).body.map((repo) => repo.url).toSorted(),
  ).toEqual(['org/backend', 'org/frontend', 'org/primary']);
  expect((await call(`${base}/repos`, viewerToken, 'POST', { url: 'org/forbidden' })).status).toBe(
    403,
  );
  expect((await call(`${base}/repos`, ownerToken, 'POST', { url: 'org/backend' })).status).toBe(
    409,
  );
  expect(
    (await call(`${base}/repos`, ownerToken, 'POST', { url: 'org/backend/nested' })).body.code,
  ).toBe('REPOSITORY_PATH_COLLISION');
  expect((await call(`${base}/repos`, ownerToken, 'POST', { url: '../escape' })).status).toBe(400);
  const results = await Promise.all([
    call(base, ownerToken, 'PUT', { gitRepo: 'org/backend' }),
    call(`${base}/repos`, ownerToken, 'POST', { url: 'org/docs', role: 'docs' }),
  ]);
  expect(results.map((result) => result.status)).toEqual([200, 201]);
  const changed = (await call(base, ownerToken)).body;
  expect(changed.repos).toHaveLength(4);
  expect(changed.gitRepo).toBe('org/backend');
  expect(changed.repos.filter((repo) => repo.role === 'primary').map((repo) => repo.url)).toEqual([
    'org/backend',
  ]);
  expect(changed.repos.find((repo) => repo.url === 'org/frontend').addedAt).toBe(
    frontend.body.addedAt,
  );
  expect((await call(`${base}/repos?url=org%2Fbackend`, ownerToken, 'DELETE')).body).toEqual({
    removed: 'org/backend',
  });
  const remaining = (await call(base, ownerToken)).body;
  expect(remaining.repos.some((repo) => repo.url === remaining.gitRepo)).toBe(true);
  expect(remaining.repos.find((repo) => repo.role === 'primary').url).toBe(remaining.gitRepo);
  expect((await platform.execution.getExecution(intentId)).repos).toEqual(['org/primary']);
});

it('serves real catalog bodies and workflow previews while preserving version pins and disabled execution', async () => {
  const accessToken = await token(randomUUID());
  const repository = platform.library.repository;
  const id = `catalog-stage-${randomUUID()}`,
    workflowId = `catalog-flow-${randomUUID()}`;
  const body = `# Canonical stage ${id}\n`;
  const bodyRef = await repository.putBlockContent({ kind: 'body', text: body });
  const stage = {
    id,
    blockId: id,
    type: 'STAGE',
    tenantId: 'default',
    version: 1,
    name: 'Catalog stage',
    bodyRef,
    phase: 'inception',
    mode: 'inline',
    leadAgent: 'orchestrator',
    produces: [],
    consumes: [],
    requires: [],
    blocksOn: [],
    sensors: [],
    humanValidation: 'required',
  };
  await repository.putBlock({
    tenantId: 'default',
    type: 'STAGE',
    blockId: id,
    version: 1,
    content: stage,
  });
  await repository.putBlock({
    tenantId: 'SYSTEM',
    type: 'STAGE',
    blockId: id,
    version: 1,
    content: { ...stage, tenantId: 'SYSTEM', name: 'Baseline stage' },
  });
  const laterBody = await repository.putBlockContent({ kind: 'body', text: `${body}Later text\n` });
  await repository.putBlock({
    tenantId: 'default',
    type: 'STAGE',
    blockId: id,
    version: 2,
    content: { ...stage, version: 2, bodyRef: laterBody },
  });
  const list = (await call('/blocks/stage', accessToken)).body;
  expect(list.authoringSupported).toBe(true);
  expect(list.blocks.filter((block) => block.id === id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: 'Catalog stage',
        tenantId: 'default',
        version: 2,
        hasBody: true,
        readOnly: false,
      }),
      expect.objectContaining({ name: 'Baseline stage', tenantId: 'SYSTEM', readOnly: true }),
    ]),
  );
  expect((await call(`/blocks/stage/${id}`, accessToken)).body).not.toHaveProperty('bodyRef');
  expect((await call(`/blocks/stage/${id}/body?version=1`, accessToken)).body.body).toBe(body);
  expect((await call(`/blocks/stage/${id}/body`, accessToken)).body.body).toBe(
    `${body}Later text\n`,
  );
  expect((await call(`/blocks/stage/${id}?version=0`, accessToken)).status).toBe(400);
  const placements = [
    {
      stageId: id,
      stageTenant: 'default',
      pinnedVersion: 1,
      order: 0,
      scopeMembership: { feature: 'EXECUTE' },
    },
  ];
  const workflow = {
    id: workflowId,
    workflowId,
    workflowVersion: 1,
    name: 'Catalog workflow',
    placements,
    phases: [],
    scopeRefs: [],
    ruleRefs: [],
  };
  await repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 1,
    content: workflow,
  });
  await repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 2,
    content: { ...workflow, workflowVersion: 2 },
  });
  expect((await call('/workflows', accessToken)).body.workflows).toContainEqual(
    expect.objectContaining({ id: workflowId, version: 2, authoringSupported: true }),
  );
  expect((await call(`/workflows/${workflowId}?version=1`, accessToken)).body).toMatchObject({
    id: workflowId,
    version: 1,
    placements: [expect.objectContaining({ pinnedVersion: 1 })],
  });
  const compiled = await call(`/workflows/${workflowId}/compiled?version=1`, accessToken);
  expect(compiled.status).toBe(200);
  expect(compiled.body.graph.nodes).toContainEqual(expect.objectContaining({ stageId: id }));
  const preview = await call(
    `/workflows/${workflowId}/execution-preview?version=1&scope=feature`,
    accessToken,
  );
  expect(preview.body).toMatchObject({
    valid: true,
    executionEnabled: false,
    plan: { workflowVersion: 1 },
  });
  const grid = await call(`/workflows/${workflowId}/validate-grid?version=1`, accessToken, 'POST', {
    composedGrid: { [id]: 'EXECUTE' },
  });
  expect(grid.body).toMatchObject({ valid: true, executionEnabled: false });
  expect(
    (await call(`/workflows/${workflowId}/compiled?release=unconfigured`, accessToken)).body.code,
  ).toBe('release_not_found');
  expect(
    (await pool.query("SELECT count(*) FROM executions WHERE data->>'workflowId'=$1", [workflowId]))
      .rows[0].count,
  ).toBe('0');
  const project = (
    await call('/projects', accessToken, 'POST', { name: 'Captured catalog context' })
  ).body;
  const intentId = randomUUID();
  await platform.execution.createExecution({
    executionId: intentId,
    intentId,
    projectId: project.id,
    workflowId,
    workflowVersion: 1,
    status: 'SUCCEEDED',
  });
  const context = new URLSearchParams({ projectId: project.id, intentId, scope: 'feature' });
  expect(
    (await call(`/workflows/${workflowId}/execution-preview?${context}`, accessToken)).body.plan
      .workflowVersion,
  ).toBe(1);
  expect(
    (await call(`/workflows/${workflowId}/compiled?${context}&version=2`, accessToken)).status,
  ).toBe(409);
  expect(
    (
      await call(
        `/workflows/${workflowId}/compiled?${context}`,
        await token(randomUUID(), { roles: ['Platform.Admin'] }),
      )
    ).status,
  ).toBe(403);
  expect(
    (await call('/blocks/stage', accessToken, 'POST', { id: 'not-created', name: 'Not created' }))
      .status,
  ).toBe(403);
});

it('uses the production human-edit contract without dispatching derivation or losing concurrent edits', async () => {
  const accessToken = await token(randomUUID(), { name: 'Document editor' });
  const viewerToken = await token(randomUUID());
  const viewer = (await call('/auth/me', viewerToken)).body;
  const project = (await call('/projects', accessToken, 'POST', { name: 'Canonical edit API' }))
    .body;
  const base = `/projects/${project.id}`;
  await call(`${base}/members`, accessToken, 'POST', { userId: viewer.userId, role: 'viewer' });
  await call(`${base}?section=stageRoles`, accessToken, 'PUT', { override: false });
  const draft = (
    await call(`${base}/intents`, accessToken, 'POST', { draftOnly: true, title: 'Editing' })
  ).body;
  const scope = { projectId: project.id, intentId: draft.id };
  const original = await platform.knowledge.createArtifact(scope, {
    id: 'editable-plan',
    title: 'Plan',
    artifactType: 'plan',
    content: '# Original\n',
    provenance: { stageInstanceId: 'planning' },
  });
  const dependent = await platform.knowledge.createArtifact(scope, {
    id: 'dependent-design',
    title: 'Design',
    artifactType: 'design',
    content: 'Design based on [[plan]].\n',
    provenance: { stageInstanceId: 'design' },
  });
  expect(
    await platform.knowledge.fetchDownstreamClosure(scope, { artifactId: original.logicalKey }),
  ).toContainEqual(expect.objectContaining({ id: dependent.logicalKey, via: ['CITES'] }));
  const path = `${base}/intents/${draft.id}/artifacts/${encodeURIComponent(original.logicalKey)}`;
  const state = (
    await call(
      `${base}/intents/${draft.id}?editState=${encodeURIComponent(original.logicalKey)}`,
      accessToken,
    )
  ).body;
  expect(
    (await call(`${path}/content`, accessToken, 'PUT', { content: 'Missing preconditions' }))
      .status,
  ).toBe(428);
  const input = {
    content: '# Human edit\n',
    ifEditRevision: state.editRevision,
    collaborationEpoch: state.collaborationEpoch,
  };
  expect((await call(`${path}/content`, viewerToken, 'PUT', input)).status).toBe(403);
  expect(
    (await call(`${path}/content`, accessToken, 'PUT', { ...input, editedBy: viewer.userId }))
      .status,
  ).toBe(400);
  const writes = await Promise.all([
    call(`${path}/content`, accessToken, 'PUT', input),
    call(`${path}/content`, accessToken, 'PUT', { ...input, content: '# Concurrent edit\n' }),
  ]);
  expect(writes.map((response) => response.status).toSorted()).toEqual([200, 409]);
  expect(writes.find((response) => response.status === 200).body).toMatchObject({
    artifactId: original.logicalKey,
    derived: false,
    steering: null,
  });
  expect(
    (await platform.knowledge.getArtifactMetadata(scope, { artifactId: dependent.logicalKey }))
      .staleSince,
  ).toBeTruthy();
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: original.logicalKey }))
      .relationships,
  ).toContainEqual(
    expect.objectContaining({ direction: 'in', edge: 'CITES', logicalKey: dependent.logicalKey }),
  );
  const impact = await call(`${path}/impact`, viewerToken);
  expect(impact).toMatchObject({
    status: 200,
    body: {
      artifactId: original.logicalKey,
      declaredEvidenceAvailable: false,
      editBlocked: false,
    },
  });
  expect((await call(`${path}/verify`, viewerToken, 'POST', {})).status).toBe(403);
  expect((await call(`${path}/verify`, accessToken, 'POST', { note: 'Reviewed' })).status).toBe(
    200,
  );
  await pool.query(
    "UPDATE executions SET data=jsonb_set(data,'{migration}',$2::jsonb) WHERE execution_id=$1",
    [draft.id, { historical: true }],
  );
  expect((await call(`${path}/impact`, accessToken)).body).toMatchObject({
    editBlocked: true,
    blockReason: 'platform_read_only',
  });
});
