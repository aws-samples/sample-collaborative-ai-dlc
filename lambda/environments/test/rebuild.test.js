// The shared rebuild path (rebuild.js), used by manual and scheduled
// rebuilds, against the REAL store on DynamoDB Local. The build steps are
// stand-ins that make the same revision transitions as index.js startBuild:
// DRAFT -> QUEUED (context prepared), then QUEUED -> BUILDING (build started).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createEnvironmentStore } from '../store.js';
import { createRebuilder, requestRevisionId } from '../rebuild.js';

const TABLE = `env-registry-rebuilder-${process.pid}-${Date.now()}`;
const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);
const store = createEnvironmentStore({ ddb, tableName: TABLE });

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

let submitted;
const submitBuild = async ({ environment, revision }) => {
  submitted.push(revision.revisionId);
  return {
    environment,
    revision: await store.updateRevision(
      environment.environmentId,
      revision.revisionId,
      { status: 'BUILDING', buildId: `build-${revision.revisionId}` },
      { fromStatus: 'QUEUED' },
    ),
  };
};
const startBuild = async ({ environment, revision, actor }) => {
  const queued = await store.updateRevision(
    environment.environmentId,
    revision.revisionId,
    { status: 'QUEUED', contextPrefix: `contexts/${revision.revisionId}` },
    { fromStatus: 'DRAFT' },
  );
  return submitBuild({ environment, revision: queued, actor });
};
const rebuilder = createRebuilder({ store, startBuild, submitBuild });

const createRevision =
  (environment) =>
  ({ revisionId, requestId, expectedCurrentRevisionId }) =>
    store.createRevision({
      environment,
      recipe: RECIPE,
      createdBy: 'platform',
      reason: 'os-refresh',
      revisionId,
      requestId,
      expectedCurrentRevisionId,
    });

// An environment with a published revision `r-1`.
const seed = async (environmentId) => {
  for (const Item of [
    {
      pk: `ENV#${environmentId}`,
      sk: 'META',
      environmentId,
      status: 'PUBLISHED',
      baseEnvironmentId: 'standard',
      currentRevisionId: 'r-1',
      publishedRevisionId: 'r-1',
    },
    {
      pk: `ENV#${environmentId}`,
      sk: 'REV#r-1',
      environmentId,
      revisionId: 'r-1',
      status: 'PUBLISHED',
      recipe: RECIPE,
    },
  ]) {
    await ddb.send(new PutCommand({ TableName: TABLE, Item }));
  }
  return store.getEnvironment(environmentId);
};

const request = async (environmentId, requestId, { protectCurrent = false } = {}) => {
  const environment = await store.getEnvironment(environmentId);
  return rebuilder.request({
    environment,
    requestId,
    actor: 'platform',
    protectCurrent,
    createRevision: createRevision(environment),
  });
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

beforeEach(() => {
  submitted = [];
});

describe('a rebuild request', () => {
  it('builds one revision per environment and request, and reuses it on a retry', async () => {
    await seed('stable');

    const first = await request('stable', 'schedule:2026-12-16T03:00:00Z');
    const retry = await request('stable', 'schedule:2026-12-16T03:00:00Z');

    expect(first).toMatchObject({
      outcome: 'started',
      revision: {
        revisionId: requestRevisionId('stable', 'schedule:2026-12-16T03:00:00Z'),
        status: 'BUILDING',
      },
    });
    expect(retry).toMatchObject({
      outcome: 'reused',
      revision: { revisionId: first.revision.revisionId, status: 'BUILDING' },
    });
    expect(submitted).toEqual([first.revision.revisionId]);
  });

  it('gives each environment its own revision for the same request', () => {
    expect(requestRevisionId('a', 'request')).not.toBe(requestRevisionId('b', 'request'));
    expect(requestRevisionId('a', 'request')).toMatch(/^r-req-[0-9a-f]{24}$/);
  });

  it('starts the build of a revision an interrupted attempt created', async () => {
    const environment = await seed('drafted');
    // The first attempt stopped after creating its revision.
    await createRevision(environment)({
      revisionId: requestRevisionId('drafted', 'request-1'),
      requestId: 'request-1',
    });

    const retry = await request('drafted', 'request-1');

    expect(retry).toMatchObject({ outcome: 'started', revision: { status: 'BUILDING' } });
    expect(submitted).toEqual([retry.revision.revisionId]);
  });

  it('submits a revision an interrupted attempt queued but never submitted', async () => {
    const environment = await seed('queued');
    const revision = await createRevision(environment)({
      revisionId: requestRevisionId('queued', 'request-2'),
      requestId: 'request-2',
    });
    await store.updateRevision('queued', revision.revisionId, { status: 'QUEUED' });

    const retry = await request('queued', 'request-2');

    expect(retry).toMatchObject({ outcome: 'started', revision: { status: 'BUILDING' } });
    expect(submitted).toEqual([revision.revisionId]);
  });
});

describe('a background rebuild request', () => {
  it("leaves an administrator's draft current", async () => {
    const environment = await seed('drafting');
    const draft = await store.createRevision({
      environment,
      recipe: RECIPE,
      createdBy: 'admin@example.com',
    });

    const result = await request('drafting', 'request-3', { protectCurrent: true });

    expect(result).toMatchObject({ outcome: 'busy', revision: { revisionId: draft.revisionId } });
    expect((await store.getEnvironment('drafting')).currentRevisionId).toBe(draft.revisionId);
    expect(submitted).toEqual([]);
  });

  it('is busy when a draft is saved between its check and its write', async () => {
    const seen = await seed('racing');
    const result = await rebuilder.request({
      environment: seen,
      requestId: 'request-4',
      actor: 'platform',
      protectCurrent: true,
      createRevision: async (options) => {
        // The administrator saves a draft after the check.
        await store.createRevision({
          environment: seen,
          recipe: RECIPE,
          createdBy: 'admin@example.com',
        });
        return createRevision(seen)(options);
      },
    });

    expect(result.outcome).toBe('busy');
    expect(submitted).toEqual([]);
  });

  it('replaces a failed revision of an earlier request', async () => {
    const environment = await seed('failed');
    const earlier = await createRevision(environment)({
      revisionId: requestRevisionId('failed', 'request-5'),
      requestId: 'request-5',
    });
    await store.updateRevision('failed', earlier.revisionId, { status: 'QUEUED' });
    await store.updateRevision('failed', earlier.revisionId, { status: 'FAILED' });

    const result = await request('failed', 'request-6', { protectCurrent: true });

    expect(result).toMatchObject({
      outcome: 'started',
      revision: { revisionId: requestRevisionId('failed', 'request-6') },
    });
  });

  it('resumes an earlier request whose submission was interrupted', async () => {
    const environment = await seed('resumed');
    const earlier = await createRevision(environment)({
      revisionId: requestRevisionId('resumed', 'request-7'),
      requestId: 'request-7',
    });

    const result = await request('resumed', 'request-8', { protectCurrent: true });

    expect(result).toMatchObject({
      outcome: 'resumed',
      revision: { revisionId: earlier.revisionId, status: 'BUILDING' },
    });
    expect(await store.getRevision('resumed', requestRevisionId('resumed', 'request-8'))).toBe(
      null,
    );
  });

  it('is busy while an earlier request is building', async () => {
    await seed('building');
    const earlier = await request('building', 'request-9', { protectCurrent: true });

    const result = await request('building', 'request-10', { protectCurrent: true });

    expect(result).toMatchObject({
      outcome: 'busy',
      revision: { revisionId: earlier.revision.revisionId },
    });
  });
});
