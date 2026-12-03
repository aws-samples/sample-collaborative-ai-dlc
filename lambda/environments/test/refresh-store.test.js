// The writes the scheduled refresh makes, against the REAL store on DynamoDB
// Local. The refresh decides from a read, and an administrator, a rescan or
// another tick can change the record before it writes: each write must carry
// what the decision was made on and fail when that changed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createEnvironmentStore } from '../store.js';

const TABLE = `env-registry-refresh-${process.pid}-${Date.now()}`;
const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);
let clock = '2026-12-03T03:00:00.000Z';
const store = createEnvironmentStore({ ddb, tableName: TABLE, clock: () => clock });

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
const scan = (evaluatedAt, ids) => ({
  status: 'COMPLETE',
  severityCounts: { HIGH: ids.length },
  findings: ids.map((id) => ({ id, packageName: 'openssl', severity: 'HIGH' })),
  findingsTruncated: false,
  evaluatedAt,
});

// An environment with a published revision `r-1` and the given current one.
const seed = async (environmentId, { current = 'r-1', revisions = [] } = {}) => {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `ENV#${environmentId}`,
        sk: 'META',
        environmentId,
        status: 'PUBLISHED',
        baseEnvironmentId: 'standard',
        currentRevisionId: current,
        publishedRevisionId: 'r-1',
      },
    }),
  );
  for (const revision of [{ revisionId: 'r-1', status: 'PUBLISHED' }, ...revisions]) {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          pk: `ENV#${environmentId}`,
          sk: `REV#${revision.revisionId}`,
          environmentId,
          recipe: RECIPE,
          ...revision,
        },
      }),
    );
  }
};

const readEnvironment = async (environmentId) =>
  (
    await ddb.send(
      new GetCommand({ TableName: TABLE, Key: { pk: `ENV#${environmentId}`, sk: 'META' } }),
    )
  ).Item;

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

describe('refresh writes and an administrator saving a draft', () => {
  it('does not create a refresh revision over a draft saved after the check', async () => {
    await seed('team');
    const seen = await store.getEnvironment('team');
    // The administrator saves a draft after the refresh found the environment idle.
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
        reason: 'os-patch',
        expectedCurrentRevisionId: seen.currentRevisionId,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CURRENT_REVISION_CHANGED' });
    expect((await readEnvironment('team')).currentRevisionId).toBe(draft.revisionId);
  });

  it('creates it while the environment is as the refresh read it', async () => {
    await seed('quiet');
    const seen = await store.getEnvironment('quiet');

    const created = await store.createRevision({
      environment: seen,
      recipe: RECIPE,
      createdBy: 'platform',
      expectedCurrentRevisionId: 'r-1',
    });

    expect((await readEnvironment('quiet')).currentRevisionId).toBe(created.revisionId);
  });

  it('does not publish over a draft saved after the check', async () => {
    await seed('ready', { current: 'r-2', revisions: [{ revisionId: 'r-2', status: 'READY' }] });
    const seen = await store.getEnvironment('ready');
    const revision = await store.getRevision('ready', 'r-2');
    const draft = await store.createRevision({
      environment: seen,
      recipe: RECIPE,
      createdBy: 'admin@example.com',
    });

    await expect(
      store.publishRevision({
        environment: seen,
        revision,
        actor: 'platform',
        expectedCurrentRevisionId: 'r-2',
      }),
    ).rejects.toMatchObject({ code: 'PUBLISH_CONFLICT' });
    const after = await readEnvironment('ready');
    expect(after.currentRevisionId).toBe(draft.revisionId);
    expect(after.publishedRevisionId).toBe('r-1');
  });
});

describe('a security decision and the scan it was made on', () => {
  const FIRST = scan('2026-12-03T03:00:00.000Z', ['CVE-A']);
  const RESCAN = scan('2026-12-03T03:01:00.000Z', ['CVE-A', 'CVE-B']);

  it('refuses an acceptance once a rescan changed the scan', async () => {
    await seed('accept', {
      current: 'r-2',
      revisions: [{ revisionId: 'r-2', status: 'SECURITY_REVIEW', scanFindings: FIRST }],
    });
    // The rescan lands between the comparison and the acceptance write.
    await store.updateRevision('accept', 'r-2', { scanFindings: RESCAN });

    await expect(
      store.updateRevision(
        'accept',
        'r-2',
        { securityFindingsAcceptedAt: clock, securityFindingsAcceptedBy: 'platform' },
        { fromStatus: 'SECURITY_REVIEW', scanEvaluatedAt: FIRST.evaluatedAt },
      ),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect((await store.getRevision('accept', 'r-2')).securityFindingsAcceptedAt).toBeUndefined();
  });

  it('accepts while the scan is the one compared', async () => {
    await seed('accept-ok', {
      current: 'r-2',
      revisions: [{ revisionId: 'r-2', status: 'SECURITY_REVIEW', scanFindings: FIRST }],
    });

    const accepted = await store.updateRevision(
      'accept-ok',
      'r-2',
      { securityFindingsAcceptedAt: clock, securityFindingsAcceptedBy: 'platform' },
      { fromStatus: 'SECURITY_REVIEW', scanEvaluatedAt: FIRST.evaluatedAt },
    );

    expect(accepted.securityFindingsAcceptedBy).toBe('platform');
  });

  it('does not publish a revision whose scan changed after the decision', async () => {
    await seed('publish-scan', {
      current: 'r-2',
      revisions: [{ revisionId: 'r-2', status: 'READY', scanFindings: FIRST }],
    });
    const seen = await store.getEnvironment('publish-scan');
    const revision = await store.getRevision('publish-scan', 'r-2');
    await store.updateRevision('publish-scan', 'r-2', { scanFindings: RESCAN });

    await expect(
      store.publishRevision({
        environment: seen,
        revision,
        actor: 'platform',
        expectedCurrentRevisionId: 'r-2',
        expectedScanEvaluatedAt: FIRST.evaluatedAt,
      }),
    ).rejects.toMatchObject({ code: 'PUBLISH_CONFLICT' });
    expect((await readEnvironment('publish-scan')).publishedRevisionId).toBe('r-1');
  });
});

describe('a claimed refresh run', () => {
  it('is kept until its record is written, and can be taken over once its lease ends', async () => {
    await store.saveRefreshSettings({
      settings: {
        schedule: { frequency: 'weekly', day: 1, time: '03:00', timeZone: 'UTC' },
        patchStandard: true,
        rebuildDependents: true,
        publishMode: 'off',
      },
      nextRunAt: '2026-12-03T03:00:00.000Z',
      actor: 'admin@example.com',
    });

    const claimed = await store.claimRefreshRun({
      expectedNextRunAt: '2026-12-03T03:00:00.000Z',
      nextRunAt: '2026-12-10T03:00:00.000Z',
      activeRun: {
        runId: 'run-1',
        trigger: 'schedule',
        requestedBy: 'platform',
        leaseUntil: '2026-12-03T03:05:00.000Z',
      },
    });
    expect(claimed).toEqual({ pendingRun: null });
    // The run is recorded as claimed: the next tick can tell it never finished.
    expect((await store.getRefreshSettings()).activeRun).toMatchObject({ runId: 'run-1' });

    // Only one tick takes it over, and only with the lease it read.
    const takeover = {
      runId: 'run-1',
      expectedLeaseUntil: '2026-12-03T03:05:00.000Z',
      leaseUntil: '2026-12-03T03:11:00.000Z',
    };
    expect(await store.reclaimRefreshRun(takeover)).toMatchObject({
      runId: 'run-1',
      trigger: 'schedule',
      leaseUntil: '2026-12-03T03:11:00.000Z',
    });
    expect(await store.reclaimRefreshRun(takeover)).toBeNull();

    await store.recordRefreshRun({ runId: 'run-1', started: [], skipped: [] });
    const settled = await store.getRefreshSettings();
    expect(settled.activeRun).toBeUndefined();
    expect(settled.lastRun.runId).toBe('run-1');
  });

  it("does not clear another run's claim when an older run records late", async () => {
    await store.claimRefreshRun({
      expectedNextRunAt: '2026-12-10T03:00:00.000Z',
      nextRunAt: '2026-12-17T03:00:00.000Z',
      activeRun: { runId: 'run-2', trigger: 'schedule', leaseUntil: '2026-12-10T03:05:00.000Z' },
    });

    await store.recordRefreshRun({ runId: 'run-1', started: [], skipped: [] });

    expect((await store.getRefreshSettings()).activeRun).toMatchObject({ runId: 'run-2' });
  });
});
