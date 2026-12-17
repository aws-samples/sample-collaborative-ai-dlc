import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { createAzureBlobStore } from '../azure/blob.js';
import { createDatabase } from '../postgres/database.js';
import { PostgresStore } from '../../../yjs-server/postgres-store.js';

let service, container, pool, blobs;
beforeAll(async () => {
  service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`platform-test-${randomUUID()}`);
  await container.create();
  blobs = createAzureBlobStore({
    service,
    containerName: container.containerName,
    maxBytes: 1024 * 1024,
  });
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});

it('round-trips immutable scoped blobs and refuses tampered, oversized and cross-intent references', async () => {
  const scope = { projectId: 'space', intentId: randomUUID() };
  const bytes = Buffer.from('Canonical artifact content');
  const saved = await blobs.put(scope, bytes);
  expect(await blobs.get(scope, saved.ref)).toEqual(bytes);
  await expect(blobs.get({ ...scope, intentId: 'another' }, saved.ref)).rejects.toMatchObject({
    code: 'INVALID_BLOB_REFERENCE',
  });
  const descriptor = JSON.parse(Buffer.from(saved.ref, 'base64url').toString());
  descriptor.sha256 = '0'.repeat(64);
  await expect(
    blobs.get(scope, Buffer.from(JSON.stringify(descriptor)).toString('base64url')),
  ).rejects.toMatchObject({ code: 'BLOB_INTEGRITY_FAILED' });
  await expect(blobs.put(scope, new Uint8Array(1024 * 1024 + 1))).rejects.toMatchObject({
    statusCode: 413,
  });
  const independent = await blobs.put(scope, bytes);
  expect(independent.ref).not.toBe(saved.ref);
  await blobs.remove(scope, saved.ref);
  await expect(blobs.get(scope, saved.ref)).rejects.toMatchObject({ statusCode: 404 });
  expect(await blobs.get(scope, independent.ref)).toEqual(bytes);
  for (const ref of [Buffer.from('null').toString('base64url'), 'x'.repeat(4097)])
    await expect(blobs.get(scope, ref)).rejects.toMatchObject({ code: 'INVALID_BLOB_REFERENCE' });
});

it('reconciles a lost upload acknowledgment without retrying the mutation', async () => {
  let writes = 0;
  const uncertain = createAzureBlobStore({
    containerName: container.containerName,
    service: {
      getContainerClient: () => ({
        getBlockBlobClient: (name) => {
          const actual = container.getBlockBlobClient(name);
          return {
            uploadData: async (...args) => {
              writes++;
              await actual.uploadData(...args);
              throw new Error('Lost acknowledgment');
            },
            getProperties: () => actual.getProperties(),
            download: (...args) => actual.download(...args),
          };
        },
      }),
    },
  });
  const scope = { projectId: 'uncertain-write', intentId: randomUUID() };
  const reference = await uncertain.put(scope, Buffer.from('written exactly once'));
  expect(writes).toBe(1);
  expect((await blobs.get(scope, reference.ref)).toString()).toBe('written exactly once');
});

it('restores a collaboration checkpoint through a new store and fences expired owners and deleted scopes', async () => {
  const now = Date.now();
  const documentId = `intent-review-${randomUUID()}-stage-1`;
  const first = new PostgresStore({ pool, blobs });
  const second = new PostgresStore({ pool, blobs });
  const lease = await first.claim(
    {
      documentId,
      ownerId: 'worker-a',
      ownerAddress: 'ws://127.0.0.1:5000',
      leaseToken: 'lease-a',
      leaseUntil: now + 60_000,
    },
    now,
  );
  await expect(
    second.claim({ ...lease, ownerId: 'worker-b', leaseToken: 'lease-b' }, now),
  ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
  const snapshot = Buffer.from('document checkpoint bytes');
  const saved = await first.save(lease, snapshot, now);
  await first.release(lease);
  const restored = await second.claim(
    { ...lease, ownerId: 'worker-b', leaseToken: 'lease-b' },
    now,
  );
  expect(restored.snapshotSequence).toBe(saved.snapshotSequence);
  expect(await second.load(restored)).toEqual(snapshot);
  await expect(first.save(lease, Buffer.from('late bytes'), now)).rejects.toMatchObject({
    name: 'ConditionalCheckFailedException',
  });
  await second.deleteScope(documentId);
  await expect(second.renew(restored, now + 90_000, now)).rejects.toMatchObject({
    name: 'ConditionalCheckFailedException',
  });
  await expect(second.save(restored, Buffer.from('deleted bytes'), now)).rejects.toMatchObject({
    name: 'ConditionalCheckFailedException',
  });
  await expect(
    second.claim({ ...lease, leaseUntil: now + 180_000 }, now + 120_000),
  ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
});

it('commits at most one concurrent checkpoint per sequence without losing the winner', async () => {
  const now = Date.now();
  let uploaded = 0;
  let release;
  const bothUploaded = new Promise((resolve) => {
    release = resolve;
  });
  const store = new PostgresStore({
    pool,
    blobs: {
      ...blobs,
      put: async (...args) => {
        const reference = await blobs.put(...args);
        if (++uploaded === 2) release();
        await bothUploaded;
        return reference;
      },
    },
  });
  const lease = await store.claim(
    {
      documentId: `intent-review-${randomUUID()}-s1`,
      ownerId: 'w',
      ownerAddress: 'ws://127.0.0.1:5000',
      leaseToken: 'token',
      leaseUntil: now + 60_000,
    },
    now,
  );
  const results = await Promise.allSettled([
    store.save(lease, Buffer.from('first candidate'), now),
    store.save(lease, Buffer.from('second candidate'), now),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const current = await store.get(lease.documentId);
  expect(['first candidate', 'second candidate']).toContain((await store.load(current)).toString());
  expect(current.snapshotSequence).toBe(1);
});

it('refuses a checkpoint when the lease expires during Blob upload', async () => {
  let time = Date.now();
  const store = new PostgresStore({
    pool,
    clock: () => time,
    blobs: {
      ...blobs,
      put: async (...args) => {
        const reference = await blobs.put(...args);
        time += 61_000;
        return reference;
      },
    },
  });
  const lease = await store.claim(
    {
      documentId: `intent-review-${randomUUID()}-s1`,
      ownerId: 'w',
      ownerAddress: 'ws://127.0.0.1:5000',
      leaseToken: 'token',
      leaseUntil: time + 60_000,
    },
    time,
  );
  await expect(store.save(lease, Buffer.from('late checkpoint'), time)).rejects.toMatchObject({
    name: 'ConditionalCheckFailedException',
  });
  expect((await store.get(lease.documentId)).snapshotKey).toBeUndefined();
});
