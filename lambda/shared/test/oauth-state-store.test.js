// The one-use state records against the REAL conditional writes of DynamoDB
// Local, on a table with the keys of git-provider-connections. A callback page
// can send the same state twice at once (a reload, two tabs), and a state can
// be presented by two people; exactly one presentation may get through.
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { consumeOAuthStateNonce, issueOAuthStateNonce } from '../oauth-state-store.js';

const TABLE = `oauth-state-${process.pid}-${Date.now()}`;
const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);
const records = async () => (await ddb.send(new ScanCommand({ TableName: TABLE }))).Items;

beforeAll(async () => {
  if (!process.env.DYNAMODB_LOCAL_ENDPOINT) throw new Error('DynamoDB Local is required');
  vi.stubEnv('GIT_PROVIDER_CONNECTIONS_TABLE', TABLE);
  await client.send(
    new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'userId', KeyType: 'HASH' },
        { AttributeName: 'providerInstance', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'userId', AttributeType: 'S' },
        { AttributeName: 'providerInstance', AttributeType: 'S' },
      ],
    }),
  );
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: TABLE });
});

afterEach(async () => {
  const left = await records();
  await Promise.all(
    left.map(({ userId, providerInstance }) =>
      ddb.send(new DeleteCommand({ TableName: TABLE, Key: { userId, providerInstance } })),
    ),
  );
});

afterAll(async () => {
  await client.send(new DeleteTableCommand({ TableName: TABLE }));
  client.destroy();
  vi.unstubAllEnvs();
});

describe('one-use OAuth state', () => {
  it('lets a nonce through once', async () => {
    const nonce = await issueOAuthStateNonce(ddb);
    expect(await consumeOAuthStateNonce(ddb, nonce)).toBe(true);
    expect(await consumeOAuthStateNonce(ddb, nonce)).toBe(false);
    expect(await records()).toEqual([]);
  });

  it('lets one of several presentations at the same moment through', async () => {
    const nonce = await issueOAuthStateNonce(ddb);
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, () => consumeOAuthStateNonce(ddb, nonce)),
    );
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  it('keeps the nonces of two authorizations apart', async () => {
    const [one, other] = [await issueOAuthStateNonce(ddb), await issueOAuthStateNonce(ddb)];
    expect(one).not.toBe(other);
    expect(await consumeOAuthStateNonce(ddb, one)).toBe(true);
    expect(await consumeOAuthStateNonce(ddb, other)).toBe(true);
  });

  it.each([
    ['a nonce that was never issued', 'a'.repeat(64)],
    ['a state without a nonce', undefined],
    ['an empty nonce', ''],
    ['a nonce that is not text', 12345],
  ])('refuses %s', async (_case, nonce) => {
    expect(await consumeOAuthStateNonce(ddb, nonce)).toBe(false);
  });

  // The table's TTL attribute is `expiresAt`, in seconds: an authorize URL
  // that is never used leaves nothing behind.
  it('stores a record that expires with the state and does not hold the nonce', async () => {
    const now = Date.parse('2026-12-19T10:00:00.000Z');
    const nonce = await issueOAuthStateNonce(ddb, now);
    expect(nonce).toMatch(/^[a-f0-9]{64}$/);
    const stored = await records();
    expect(stored).toEqual([
      {
        userId: `oauth-state#${createHash('sha256').update(nonce).digest('hex')}`,
        providerInstance: 'attempt',
        createdAt: '2026-12-19T10:00:00.000Z',
        expiresAt: now / 1000 + 600,
      },
    ]);
    expect(JSON.stringify(stored)).not.toContain(nonce);
  });
});
