import { randomUUID, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createEntraIdentity } from '../azure/identity.js';
import { createCollaborationAccess } from '../collaboration.js';
import { PostgresStore } from '../../../yjs-server/postgres-store.js';
import { createPlatformCollaborationServer } from '../../../yjs-server/platform-service.js';
import { readConfig } from '../../../yjs-server/config.js';
import { connectClient } from '../../../yjs-server/test/helpers.js';

const secret = randomBytes(32).toString('base64url');
const tenantId = '11111111-2222-3333-4444-555555555555';
const audience = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
let pool, container, platform, access, privateKey;
const clients = [],
  servers = [];
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`collaboration-test-${randomUUID()}`);
  await container.create();
  const blobs = createAzureBlobStore({ service, containerName: container.containerName });
  const stored = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  platform = {
    ...stored,
    identity: createEntraIdentity({
      tenantId,
      audience,
      requiredScope: 'access_as_user',
      adminRole: 'Platform.Admin',
      identities: stored.identities,
      keySet: createLocalJWKSet({
        keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'collaboration-test' }],
      }),
    }),
  };
  access = createCollaborationAccess(platform, { secret });
});
afterAll(async () => {
  for (const client of clients) client.close();
  for (const server of servers) await server.close();
  await container?.delete();
  await pool?.end();
});
const user = async (name) => {
  const jwt = await new SignJWT({ tid: tenantId, ver: '2.0', scp: 'access_as_user', name })
    .setProtectedHeader({ alg: 'RS256', kid: 'collaboration-test' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  return { ...(await platform.identity.validateAccessToken(jwt)), jwt };
};
const start = async () => {
  const server = createPlatformCollaborationServer({
    platform,
    store: new PostgresStore({ pool, blobs: platform.blobs }),
    secret,
    id: randomUUID(),
    allowLoopback: true,
    config: {
      ...readConfig({ YJS_BIND_HOST: '127.0.0.1', YJS_CLUSTER_ENABLED: 'true' }),
      port: 0,
      saveMs: 25,
      shutdownMs: 2000,
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  servers.push(server);
  await server.listen();
  return server;
};
const join = async (server, document, who, scope) => {
  const signed = await access.issueToken(who, scope);
  expect(signed.exp).toBeLessThanOrEqual(who.expiresAt);
  const client = await connectClient(server, document, {
    user: who.displayName,
    jwt: who.jwt,
    token: signed.token,
  });
  clients.push(client);
  return client;
};

it('syncs two authenticated members, denies viewers and revoked members, and restores after a real server restart', async () => {
  const owner = await user('Owner'),
    member = await user('Member'),
    viewer = await user('Viewer');
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Persistent collaboration',
    settings: { kind: 'v2' },
  });
  for (const [who, role] of [
    [owner, 'owner'],
    [member, 'member'],
    [viewer, 'viewer'],
  ])
    await platform.membership.change({
      spaceId: projectId,
      userId: who.userId,
      actorId: owner.userId,
      role,
      action: role === 'owner' ? 'space-created' : 'member-added',
    });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Draft' },
  });
  await platform.knowledge.ensureIntent({ projectId, intentId: meta.intentId, title: 'Draft' });
  const scope = { projectId, intentId: meta.intentId };
  const document = `intent-draft-${meta.intentId}`;
  const server = await start();
  const a = await join(server, document, owner, scope);
  const b = await join(server, document, member, scope);
  a.doc.getText('title').insert(0, 'Owner contribution. ');
  b.doc.getText('title').insert(0, 'Member contribution. ');
  await expect.poll(() => a.doc.getText('title').toString()).toContain('Member contribution.');
  await expect.poll(() => b.doc.getText('title').toString()).toContain('Owner contribution.');
  await a.flush();
  let agreed = a.doc.getText('title').toString();
  const readOnly = await join(server, document, viewer, scope);
  expect(readOnly.doc.getText('title').toString()).toBe(agreed);
  readOnly.doc.getText('title').insert(0, 'Forbidden viewer edit. ');
  await readOnly.sync();
  await a.flush();
  expect(a.doc.getText('title').toString()).toBe(agreed);
  const current = await platform.membership.get(projectId, member.userId);
  await platform.membership.change({
    spaceId: projectId,
    userId: member.userId,
    actorId: owner.userId,
    role: null,
    before: current,
    action: 'member-removed',
  });
  b.doc.getText('title').insert(0, 'Forbidden revoked edit. ');
  await expect.poll(() => b.ws.readyState).toBe(3);
  await platform.membership.change({
    spaceId: projectId,
    userId: viewer.userId,
    actorId: owner.userId,
    role: null,
    before: await platform.membership.get(projectId, viewer.userId),
    action: 'member-removed',
  });
  a.doc.getText('title').insert(0, 'Private edit after removal. ');
  await a.flush();
  await expect.poll(() => readOnly.ws.readyState).toBe(3);
  expect(readOnly.doc.getText('title').toString()).not.toContain('Private edit after removal.');
  agreed = a.doc.getText('title').toString();
  a.close();
  b.close();
  readOnly.close();
  await server.close();
  const restarted = await start();
  const recovered = await join(restarted, document, owner, scope);
  expect(recovered.doc.getText('title').toString()).toBe(agreed);
  await recovered.flush();
  await expect(access.issueToken(member, scope)).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    access.issueToken(owner, { ...scope, projectId: randomUUID() }),
  ).rejects.toMatchObject({ statusCode: 403 });
  const record = await pool.query('SELECT data FROM document_leases WHERE document_id=$1', [
    document,
  ]);
  expect(record.rows[0].data.snapshotSequence).toBeGreaterThan(0);
});

it('never authorizes unknown rooms, another principal, stale tokens or started-draft writes', async () => {
  const owner = await user('Scoped owner');
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Scoped tokens',
    settings: { kind: 'v2' },
  });
  await platform.membership.change({
    spaceId: projectId,
    userId: owner.userId,
    actorId: owner.userId,
    role: 'owner',
    action: 'space-created',
  });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Not yet started' },
  });
  const scope = { projectId, intentId: meta.intentId };
  const target = {
    sub: owner.userId,
    scope: `intent:${meta.intentId}`,
    docName: `intent-draft-${meta.intentId}`,
  };
  expect((await access.lookup(target)).write).toBe(true);
  expect(
    (await access.lookup({ ...target, docName: `intent-draft-${meta.intentId}-unknown` })).read,
  ).toBe(false);
  await platform.execution.updateExecution({ executionId: meta.executionId, status: 'RUNNING' });
  expect((await access.lookup(target)).write).toBe(false);
  await expect(access.issueToken({ ...owner, expiresAt: 0 }, scope)).rejects.toMatchObject({
    statusCode: 401,
  });
  const outsider = await user('Other principal');
  const token = await access.issueToken(owner, scope);
  const server = await start();
  await expect(
    connectClient(server, target.docName, {
      user: 'Other principal',
      jwt: outsider.jwt,
      token: token.token,
    }),
  ).rejects.toThrow(/403/);
});

it('collaborates on the real artifact content field, persists its canonical save and fences active or replaced documents', async () => {
  const owner = await user('Artifact owner'),
    member = await user('Artifact collaborator');
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Artifact collaboration',
    settings: { kind: 'v2' },
  });
  await platform.membership.change({
    spaceId: projectId,
    userId: owner.userId,
    actorId: owner.userId,
    role: 'owner',
    action: 'space-created',
  });
  await platform.membership.change({
    spaceId: projectId,
    userId: member.userId,
    actorId: owner.userId,
    role: 'member',
    action: 'member-added',
  });
  await platform.membership.setStageRoleOverride({
    spaceId: projectId,
    actorId: owner.userId,
    override: false,
  });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Artifact edit' },
  });
  const scope = { projectId, intentId: meta.intentId };
  await platform.knowledge.ensureIntent(scope);
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'shared-plan',
    artifactType: 'plan',
    content: '# Initial\n',
    provenance: { stageInstanceId: 'planning' },
  });
  const document = `intent-artifact-${meta.intentId}-${artifact.id}-epoch-${artifact.collaborationEpoch}`;
  const target = { sub: owner.userId, scope: `intent:${meta.intentId}`, docName: document };
  expect((await access.lookup(target)).write).toBe(true);
  const server = await start();
  const a = await join(server, document, owner, scope);
  const b = await join(server, document, member, scope);
  a.doc.getText('content').insert(0, artifact.content);
  await expect.poll(() => b.doc.getText('content').toString()).toBe(artifact.content);
  b.doc.getText('content').insert(b.doc.getText('content').length, 'Collaborator contribution.\n');
  await expect
    .poll(() => a.doc.getText('content').toString())
    .toContain('Collaborator contribution.');
  await a.flush();
  const agreed = a.doc.getText('content').toString();
  await platform.knowledge.editArtifact(scope, {
    artifactId: artifact.logicalKey,
    actor: owner,
    content: agreed,
    ifEditRevision: null,
    collaborationEpoch: artifact.collaborationEpoch,
  });
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: artifact.logicalKey }))
      .content,
  ).toBe(agreed);
  a.close();
  b.close();
  await server.close();
  const restarted = await start();
  const restored = await join(restarted, document, owner, scope);
  expect(restored.doc.getText('content').toString()).toBe(agreed);
  await platform.execution.updateExecution({ executionId: meta.intentId, status: 'RUNNING' });
  expect((await access.lookup(target)).write).toBe(false);
  const observer = await join(restarted, document, member, scope);
  restored.doc.getText('content').insert(0, 'Denied active-run edit. ');
  await restored.sync();
  expect(observer.doc.getText('content').toString()).toBe(agreed);
  const replacement = await platform.knowledge.createArtifact(scope, {
    id: artifact.id,
    artifactType: 'plan',
    content: '# Replaced by worker\n',
    provenance: { stageInstanceId: 'planning' },
  });
  expect(replacement.collaborationEpoch).not.toBe(artifact.collaborationEpoch);
  expect((await access.lookup(target)).read).toBe(false);
});
