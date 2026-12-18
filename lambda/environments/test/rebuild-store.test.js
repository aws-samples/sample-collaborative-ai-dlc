// The store writes the shared rebuild path makes (rebuild.js), against the
// REAL store on DynamoDB Local: a stable revision per request, a guard for an
// administrator's draft, and the refresh settings record.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createEnvironmentStore } from '../store.js';

const TABLE = `env-registry-rebuild-${process.pid}-${Date.now()}`;
const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);
const store = createEnvironmentStore({
  ddb,
  tableName: TABLE,
  clock: () => '2026-12-16T03:00:00.000Z',
});

const RECIPE = {
  schemaVersion: 1,
  base: {
    environmentId: 'standard',
    revisionId: 'core-1',
    imageUri: 'core-repository',
    imageDigest: `sha256:${'c'.repeat(64)}`,
  },
  tools: {},
  buildTools: {},
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
};

// An environment with a published revision `r-1`.
const seed = async (environmentId) => {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `ENV#${environmentId}`,
        sk: 'META',
        environmentId,
        status: 'PUBLISHED',
        baseEnvironmentId: 'standard',
        currentRevisionId: 'r-1',
        publishedRevisionId: 'r-1',
      },
    }),
  );
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `ENV#${environmentId}`,
        sk: 'REV#r-1',
        environmentId,
        revisionId: 'r-1',
        status: 'PUBLISHED',
        recipe: RECIPE,
      },
    }),
  );
  return store.getEnvironment(environmentId);
};

beforeAll(async () => {
  await client.send(
    new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'GSI1PK', AttributeType: 'S' },
        { AttributeName: 'GSI1SK', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'GSI1',
          KeySchema: [
            { AttributeName: 'GSI1PK', KeyType: 'HASH' },
            { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: TABLE });
});

afterAll(async () => {
  await client.send(new DeleteTableCommand({ TableName: TABLE }));
});

describe('revisions created for a rebuild request', () => {
  it('keeps the revision id and request a request names', async () => {
    const environment = await seed('named');
    const revision = await store.createRevision({
      environment,
      recipe: RECIPE,
      createdBy: 'platform',
      revisionId: 'r-req-1',
      requestId: 'schedule:2026-12-16T03:00:00Z',
    });

    expect(revision).toMatchObject({
      revisionId: 'r-req-1',
      requestId: 'schedule:2026-12-16T03:00:00Z',
    });
    expect((await store.getEnvironment('named')).currentRevisionId).toBe('r-req-1');
  });

  it('returns the existing revision when the same request creates it again', async () => {
    const environment = await seed('repeated');
    const first = await store.createRevision({
      environment,
      recipe: RECIPE,
      createdBy: 'platform',
      revisionId: 'r-req-2',
      requestId: 'request-2',
    });
    const again = await store.createRevision({
      environment: await store.getEnvironment('repeated'),
      recipe: RECIPE,
      createdBy: 'platform',
      revisionId: 'r-req-2',
      requestId: 'request-2',
    });

    expect(again.revisionId).toBe(first.revisionId);
    expect(again.createdAt).toBe(first.createdAt);
  });

  it('does not replace a draft saved after the caller read the environment', async () => {
    const seen = await seed('guarded');
    const draft = await store.createRevision({
      environment: seen,
      recipe: RECIPE,
      createdBy: 'admin@example.com',
    });

    await expect(
      store.createRevision({
        environment: seen,
        recipe: RECIPE,
        createdBy: 'platform',
        revisionId: 'r-req-3',
        requestId: 'request-3',
        expectedCurrentRevisionId: seen.currentRevisionId,
      }),
    ).rejects.toMatchObject({ code: 'CURRENT_REVISION_CHANGED' });
    expect((await store.getEnvironment('guarded')).currentRevisionId).toBe(draft.revisionId);
    expect(await store.getRevision('guarded', 'r-req-3')).toBeNull();
  });
});

describe('refresh settings', () => {
  it('saves the settings and the last run separately', async () => {
    expect(await store.getRefreshSettings()).toBeNull();
    const settings = {
      enabled: true,
      frequency: 'weekly',
      day: 1,
      time: '03:00',
      timeZone: 'Europe/London',
      patchStandard: true,
    };
    await store.recordRefreshRun({ runId: 'run-1', targets: [] });
    const saved = await store.saveRefreshSettings({ settings, actor: 'admin@example.com' });

    expect(saved).toMatchObject({ ...settings, updatedBy: 'admin@example.com' });
    expect(await store.getRefreshSettings()).toMatchObject({
      ...settings,
      lastRun: { runId: 'run-1', targets: [] },
    });
  });
});
