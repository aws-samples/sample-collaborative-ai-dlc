import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { BlobServiceClient } from '@azure/storage-blob';
import { HttpRequest, HttpResponse } from '@azure/functions';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createEntraIdentity } from '../azure/identity.js';
import { createAzureApi } from '../../../azure-api/http.js';

let pool, platform, container, handle, privateKey;
let timestamp = Date.now();
const tenantId = '11111111-2222-3333-4444-555555555555';
const audience = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const call = async (path, token, method = 'GET', body, mimeType) => {
  const response = new HttpResponse(
    await handle(
      new HttpRequest({
        url: `https://api.example.invalid/api${path}`,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': mimeType ?? 'application/json' } : {}),
        },
        ...(body !== undefined
          ? {
              body: body instanceof Uint8Array ? { bytes: body } : { string: JSON.stringify(body) },
            }
          : {}),
      }),
    ),
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: response.headers,
    body: !bytes.length
      ? null
      : response.headers.get('content-type')?.startsWith('application/json')
        ? JSON.parse(bytes.toString('utf8'))
        : bytes,
  };
};
const identity = async (name) => {
  const token = await new SignJWT({ tid: tenantId, ver: '2.0', scp: 'access_as_user', name })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(randomUUID())
    .setIssuedAt()
    .setExpirationTime('1h')
    .setProtectedHeader({ alg: 'RS256', kid: 'files-test' })
    .sign(privateKey);
  return { token, user: (await call('/auth/me', token)).body };
};
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`discussion-files-${randomUUID()}`);
  await container.create();
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    clock: () => new Date(timestamp).toISOString(),
    blobs: createAzureBlobStore({ service, containerName: container.containerName }),
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const auth = createEntraIdentity({
    tenantId,
    audience,
    requiredScope: 'access_as_user',
    adminRole: 'Platform.Admin',
    identities: platform.identities,
    keySet: createLocalJWKSet({
      keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'files-test' }],
    }),
  });
  handle = createAzureApi({
    platform: { ...platform, identity: auth },
    origin: 'https://app.example.invalid',
  });
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});
const setup = async () => {
  const owner = await identity('Owner'),
    member = await identity('Member'),
    viewer = await identity('Viewer');
  const project = (await call('/projects', owner.token, 'POST', { name: 'File contract' })).body;
  for (const [who, role] of [
    [member, 'member'],
    [viewer, 'viewer'],
  ])
    await platform.membership.change({
      spaceId: project.id,
      actorId: owner.user.userId,
      userId: who.user.userId,
      role,
      action: 'member-added',
    });
  const intent = (
    await call(`/projects/${project.id}/intents`, owner.token, 'POST', {
      draftOnly: true,
      title: 'File proof',
    })
  ).body;
  const prefix = `/projects/${project.id}/intents/${intent.id}`;
  const discussion = (
    await call(`${prefix}/discussions`, owner.token, 'POST', { entityType: 'intent' })
  ).body;
  return {
    owner,
    member,
    viewer,
    scope: { projectId: project.id, intentId: intent.id, discussionId: discussion.id },
    base: `${prefix}/discussions/${discussion.id}`,
  };
};
const reserve = (fixture, id, size, options = {}) =>
  call(`${fixture.base}/attachments`, fixture.owner.token, 'POST', {
    attachmentId: id,
    filename: 'notes.txt',
    mimeType: 'text/plain',
    size,
    ...options,
  });

it('transfers a full 5 MiB file, enforces author claims, and revokes access before physical cleanup', async () => {
  const f = await setup();
  const id = `${randomUUID()}.${randomUUID()}`;
  const bytes = Buffer.alloc(5 * 1024 * 1024, 97);
  expect(
    (
      await call(`${f.base}/attachments`, f.viewer.token, 'POST', {
        attachmentId: randomUUID(),
        filename: 'denied.txt',
        mimeType: 'text/plain',
        size: 1,
      })
    ).status,
  ).toBe(403);
  const upload = await reserve(f, id, bytes.length);
  expect(upload.status).toBe(200);
  expect(upload.body).toMatchObject({
    transport: 'application',
    contentType: 'text/plain',
    fields: {},
  });
  expect(upload.body.url).toMatch(/^\/projects\//);
  expect(
    (await call(upload.body.url, f.owner.token, 'PUT', bytes, 'application/octet-stream')).status,
  ).toBe(415);
  expect(
    (await call(upload.body.url, f.owner.token, 'PUT', Buffer.from('short'), 'text/plain')).status,
  ).toBe(400);
  expect(
    (
      await call(
        upload.body.url,
        f.owner.token,
        'PUT',
        Buffer.alloc(bytes.length + 1),
        'text/plain',
      )
    ).status,
  ).toBe(413);
  expect((await call(upload.body.url, f.owner.token, 'PUT', bytes, 'text/plain')).status).toBe(204);
  expect((await call(upload.body.url, f.owner.token, 'PUT', bytes, 'text/plain')).status).toBe(204);
  const committed = await call(`${f.base}/attachments/${id}/commit`, f.owner.token, 'POST', {});
  expect(committed.status).toBe(200);
  const ref = committed.body;
  const firstInput = { id: `dm-${randomUUID()}`, content: '', attachments: [ref] };
  expect(
    (
      await call(`${f.base}/messages`, f.member.token, 'POST', {
        ...firstInput,
        id: `dm-${randomUUID()}`,
      })
    ).status,
  ).toBe(403);
  expect((await call(`${f.base}/messages`, f.owner.token, 'POST', firstInput)).status).toBe(201);
  const secondId = `dm-${randomUUID()}`;
  expect(
    (
      await call(`${f.base}/messages`, f.member.token, 'POST', {
        id: secondId,
        content: 'Shared again',
        attachments: [ref],
      })
    ).status,
  ).toBe(201);
  const download = await call(
    `${f.base}/attachments/${id}/download?messageId=${firstInput.id}`,
    f.viewer.token,
  );
  expect(download.status).toBe(200);
  expect(download.body.transport).toBe('application');
  expect(download.body.url).not.toMatch(/token=|sig=|blob\.core/);
  const downloaded = await call(download.body.url, f.viewer.token);
  expect(downloaded.status).toBe(200);
  expect(downloaded.body.equals(bytes)).toBe(true);
  expect(downloaded.headers.get('content-disposition')).toContain('attachment;');
  expect(downloaded.headers.get('content-security-policy')).toContain('sandbox');
  expect(
    (await call(`${f.base}/messages/${firstInput.id}/redact`, f.owner.token, 'POST', {})).status,
  ).toBe(200);
  expect((await call(download.body.url, f.viewer.token)).status).toBe(404);
  expect(
    (await call(`${f.base}/attachments/${id}/content?messageId=${secondId}`, f.viewer.token))
      .status,
  ).toBe(200);
  expect(
    (await call(`${f.base}/messages/${secondId}/redact`, f.owner.token, 'POST', {})).status,
  ).toBe(200);
  expect((await call(`${f.base}/messages`, f.owner.token, 'POST', firstInput)).body.redacted).toBe(
    true,
  );
  await platform.files.cleanup();
  const row = (
    await pool.query(
      'SELECT data FROM discussion_files WHERE discussion_id=$1 AND attachment_id=$2',
      [f.scope.discussionId, id],
    )
  ).rows[0].data;
  expect(row.blobRef).toBeNull();
  await expect(
    platform.blobs.put(f.scope, bytes, { objectId: row.storageObjectId }),
  ).rejects.toMatchObject({ code: 'BLOB_CONFLICT' });
});

it('enforces exact draft/file byte quotas and expires abandoned reservations without enabling stale uploads', async () => {
  const f = await setup();
  const draft = randomUUID();
  const reserved = [];
  for (let index = 0; index < 20; index++) {
    const id = `${draft}.${randomUUID()}`;
    expect((await reserve(f, id, 1)).status).toBe(200);
    reserved.push(id);
  }
  expect((await reserve(f, `${draft}.${randomUUID()}`, 1)).body.code).toBe('ATTACHMENT_QUOTA');
  const otherDraft = randomUUID();
  expect((await reserve(f, `${otherDraft}.${randomUUID()}`, 5 * 1024 * 1024)).status).toBe(200);
  expect((await reserve(f, `${otherDraft}.${randomUUID()}`, 5 * 1024 * 1024)).status).toBe(200);
  expect((await reserve(f, `${otherDraft}.${randomUUID()}`, 1)).body.code).toBe('ATTACHMENT_QUOTA');
  timestamp += 24 * 60 * 60 * 1000 + 1;
  await platform.files.cleanup({ limit: 100 });
  expect(
    (
      await call(
        `${f.base}/attachments/${reserved[0]}/content`,
        f.owner.token,
        'PUT',
        Buffer.from('x'),
        'text/plain',
      )
    ).status,
  ).toBe(410);
  expect((await call(`${f.base}/attachments/${reserved[0]}`, f.owner.token, 'DELETE')).status).toBe(
    204,
  );
  expect((await reserve(f, `${draft}.${randomUUID()}`, 1)).status).toBe(200);
});

it('pins and shares historical artifact versions without changing the selected content or granting viewer writes', async () => {
  const f = await setup();
  const before = await platform.knowledge.createArtifact(f.scope, {
    id: 'plan',
    title: 'Plan',
    artifactType: 'plan',
    content: '# First\n',
    provenance: { stageInstanceId: 'plan' },
  });
  await platform.knowledge.updateArtifact(f.scope, {
    artifactId: 'plan',
    expectedRevision: 1,
    expectedHash: before.contentHash,
    content: '# Second\n',
    editedBy: f.owner.user.userId,
  });
  const query = new URLSearchParams({ artifactId: 'plan', logicalKey: before.logicalKey });
  const versions = await call(`${f.base}/artifact-references?${query}`, f.viewer.token);
  const historical = versions.body.find((version) => version.versionId !== 'current');
  const input = {
    artifactId: 'plan',
    logicalKey: before.logicalKey,
    versionId: historical.versionId,
  };
  expect((await call(`${f.base}/artifact-references`, f.viewer.token, 'POST', input)).status).toBe(
    403,
  );
  const pin = await call(`${f.base}/artifact-references`, f.owner.token, 'POST', input);
  expect(pin.status).toBe(200);
  expect(
    (
      await call(`${f.base}/messages`, f.member.token, 'POST', {
        id: `dm-${randomUUID()}`,
        content: '',
        attachments: [pin.body],
      })
    ).status,
  ).toBe(201);
  const read = await call(
    `${f.base}/artifact-references?${new URLSearchParams(input)}`,
    f.viewer.token,
  );
  expect(read.body).toMatchObject({ available: true, hasNewerVersion: true, content: '# First\n' });
});

it('reconciles an uploaded object after its control-plane acknowledgment was lost', async () => {
  const f = await setup();
  const id = randomUUID();
  const bytes = Buffer.from('reconciled upload');
  await reserve(f, id, bytes.length);
  const originalPut = platform.blobs.put;
  const { createPostgresDiscussionFiles } = await import('../postgres/discussion-files.js');
  const failed = createPostgresDiscussionFiles(pool, {
    clock: () => timestamp,
    blobs: {
      ...platform.blobs,
      put: async (...args) => {
        await originalPut(...args);
        throw new Error('Lost control-plane acknowledgment');
      },
    },
  }).repository;
  await expect(failed.upload(f.scope, { userId: f.owner.user.userId }, id, bytes)).rejects.toThrow(
    /Lost control-plane/,
  );
  const committed = await call(`${f.base}/attachments/${id}/commit`, f.owner.token, 'POST', {});
  expect(committed.status).toBe(200);
  expect(committed.body.size).toBe(bytes.length);
  const metadata = (
    await pool.query(
      'SELECT data FROM discussion_files WHERE discussion_id=$1 AND attachment_id=$2',
      [f.scope.discussionId, id],
    )
  ).rows[0].data;
  expect(metadata.status).toBe('ready');
  expect(await platform.blobs.get(f.scope, metadata.blobRef)).toEqual(bytes);
});
