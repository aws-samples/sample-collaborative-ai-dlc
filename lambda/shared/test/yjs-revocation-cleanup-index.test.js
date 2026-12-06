import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { reconcileYjsDeletion, revokeYjsScope } from '../yjs-revocation.js';

const id = 'b6326738-6b97-4819-829a-565ee8903e38';
const otherId = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const documentId = `scope#intent:${id}`;
const deletedAt = 1_800_000_000_000;
const hour = 3600_000;

let table;
let client;
let ddb;

const createDocumentsTable = () =>
  client.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'documentId', KeyType: 'HASH' }],
      AttributeDefinitions: [
        { AttributeName: 'documentId', AttributeType: 'S' },
        { AttributeName: 'cleanupPartition', AttributeType: 'S' },
        { AttributeName: 'cleanupAfter', AttributeType: 'N' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'cleanup',
          KeySchema: [
            { AttributeName: 'cleanupPartition', KeyType: 'HASH' },
            { AttributeName: 'cleanupAfter', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );

const putFencedTombstone = (extra = {}) =>
  ddb.send(
    new PutCommand({
      TableName: table,
      Item: {
        documentId,
        deletedAt,
        cleanupPartition: 'DELETED',
        cleanupAfter: deletedAt + 60_000,
        cleanupState: 'fenced',
        ...extra,
      },
    }),
  );

const readTombstone = async () =>
  (await ddb.send(new GetCommand({ TableName: table, Key: { documentId }, ConsistentRead: true })))
    .Item;

const emptyBucket = () => ({ send: vi.fn(async () => ({})) });

const reconcile = (s3, now) =>
  reconcileYjsDeletion({ ddb, table, bucket: 'snapshots', s3, now, clock: () => now });

beforeEach(async () => {
  table = `yjs-documents-${randomUUID()}`;
  client = new DynamoDBClient({ endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT });
  ddb = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  await createDocumentsTable();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.send(new DeleteTableCommand({ TableName: table }));
  client?.destroy();
});

describe('Yjs deletion cleanup index', () => {
  it('purges a new tombstone twice, an hour apart, and then skips it', async () => {
    await putFencedTombstone();
    const s3 = emptyBucket();

    await reconcile(s3, deletedAt + 60_000);
    const afterFirstPass = await readTombstone();
    await reconcile(s3, deletedAt + 60_000 + hour);
    const later = await reconcile(s3, deletedAt + 48 * hour);

    expect(afterFirstPass).toMatchObject({ cleanupAfter: deletedAt + 60_000 + hour });
    expect(later).toEqual({ cleaned: 0, failed: 0 });
    expect(s3.send).toHaveBeenCalledTimes(2);
    expect(await readTombstone()).not.toHaveProperty('cleanupAfter');
  });

  it('fences a backfilled tombstone and keeps it due for one more pass', async () => {
    await putFencedTombstone({ cleanupState: 'pending', cleanupAfter: deletedAt });

    await expect(reconcile(emptyBucket(), deletedAt + 60_000)).resolves.toEqual({
      cleaned: 1,
      failed: 0,
    });

    expect(await readTombstone()).toMatchObject({
      cleanupState: 'fenced',
      cleanupAfter: deletedAt + 60_000 + hour,
    });
  });

  it('keeps a tombstone due when its pass runs out of time', async () => {
    await putFencedTombstone({ lastCleanupAt: deletedAt, cleanupAfter: deletedAt + hour });
    const now = deletedAt + hour;
    const clock = vi
      .fn()
      .mockReturnValueOnce(now)
      .mockReturnValue(now + 1);

    const result = await reconcileYjsDeletion({
      ddb,
      table,
      bucket: 'snapshots',
      s3: emptyBucket(),
      now,
      clock,
      deadline: now + 1,
    });

    expect(result).toEqual({ cleaned: 0, failed: 0, pending: 1 });
    expect(await readTombstone()).toMatchObject({
      cleanupAfter: deletedAt + hour,
      lastCleanupAt: deletedAt,
    });
  });

  it('does not put a retired tombstone back in the index when the delete is retried', async () => {
    await putFencedTombstone({ lastCleanupAt: deletedAt, cleanupAfter: undefined });
    const s3 = emptyBucket();

    await revokeYjsScope({ ddb, table, bucket: 'snapshots', type: 'intent', id, s3 });

    expect(s3.send).toHaveBeenCalledTimes(1);
    expect(await readTombstone()).not.toHaveProperty('cleanupAfter');
  });

  it('takes a tombstone with an earlier clean pass out of the index', async () => {
    await putFencedTombstone({ lastCleanupAt: deletedAt, cleanupAfter: deletedAt + hour });
    const s3 = emptyBucket();

    await reconcile(s3, deletedAt + hour);
    const later = await reconcile(s3, deletedAt + 48 * hour);

    expect(later).toEqual({ cleaned: 0, failed: 0 });
    expect(s3.send).toHaveBeenCalledTimes(1);
    const tombstone = await readTombstone();
    expect(tombstone).toMatchObject({ deletedAt, cleanupPartition: 'DELETED' });
    expect(tombstone).not.toHaveProperty('cleanupAfter');
  });

  it('warns when a pass reads a full page of due tombstones', async () => {
    await putFencedTombstone();
    await putFencedTombstone({ documentId: `scope#project:${otherId}` });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = deletedAt + 60_000;

    await reconcileYjsDeletion({
      ddb,
      table,
      bucket: 'snapshots',
      s3: emptyBucket(),
      now,
      limit: 2,
    });

    expect(warn).toHaveBeenCalledWith('Yjs deletion reconciliation is at capacity:', {
      limit: 2,
      cleaned: 2,
      failed: 0,
      pending: 0,
    });
  });

  it('warns at capacity before reporting failed passes', async () => {
    await putFencedTombstone();
    await putFencedTombstone({ documentId: `scope#project:${otherId}` });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s3 = { send: vi.fn().mockRejectedValue(new Error('S3 unavailable')) };

    await expect(
      reconcileYjsDeletion({
        ddb,
        table,
        bucket: 'snapshots',
        s3,
        now: deletedAt + 60_000,
        limit: 2,
      }),
    ).rejects.toThrow('2 failed');

    expect(warn).toHaveBeenCalledWith('Yjs deletion reconciliation is at capacity:', {
      limit: 2,
      cleaned: 0,
      failed: 2,
      pending: 0,
    });
  });

  it('does not warn when the due tombstones fit in one pass', async () => {
    await putFencedTombstone();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await reconcileYjsDeletion({
      ddb,
      table,
      bucket: 'snapshots',
      s3: emptyBucket(),
      now: deletedAt + 60_000,
      limit: 2,
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a tombstone in the index when its second purge fails', async () => {
    await putFencedTombstone({ lastCleanupAt: deletedAt, cleanupAfter: deletedAt + hour });
    const s3 = {
      send: vi.fn(async (command) =>
        command.constructor.name === 'ListObjectVersionsCommand'
          ? { Versions: [{ Key: `yjs-documents/intent/${id}/late.bin`, VersionId: 'late' }] }
          : { Errors: [{ Code: 'AccessDenied' }] },
      ),
    };

    await expect(reconcile(s3, deletedAt + hour)).rejects.toThrow('1 failed');

    expect(await readTombstone()).toMatchObject({ cleanupAfter: deletedAt + hour });
  });
});
