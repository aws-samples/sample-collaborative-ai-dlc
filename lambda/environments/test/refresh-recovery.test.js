// Recovery of a scheduled refresh through the REAL control Lambda handler and
// the REAL store on DynamoDB Local. S3, ECR and Scheduler are stand-ins;
// CodeBuild is a stand-in that keeps its documented idempotency-token window
// (a repeated StartBuild with the same token returns the same build for five
// minutes, then starts another). A completed build and scan is represented by
// walking the revision to READY.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createHandler } from '../index.js';
import { createEnvironmentStore } from '../store.js';
import { requestRevisionId } from '../rebuild.js';
import { applyComputeBase } from '../compute-model.js';

const CORE_DIGEST = `sha256:${'a'.repeat(64)}`;
const AMD64_IMAGE = {
  imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/core-amd64',
  imageDigest: `sha256:${'d'.repeat(64)}`,
};
const TOKEN_WINDOW_MS = 5 * 60 * 1000;
const T0 = new Date('2026-12-16T03:00:00.000Z').getTime();
const minutes = (count) => count * 60 * 1000;

const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);

let tableName;
let store;

const admin = {
  requestContext: {
    authorizer: {
      claims: { sub: 'user-1', email: 'admin@example.com', 'cognito:groups': 'platform-admin' },
    },
  },
};

const createCodeBuild = () => {
  const builds = [];
  const tokens = new Map();
  return {
    builds,
    failNext: false,
    async send(command) {
      if (this.failNext) {
        this.failNext = false;
        throw Object.assign(new Error('Service unavailable'), { name: 'ServiceUnavailable' });
      }
      const { idempotencyToken } = command.input;
      const prior = tokens.get(idempotencyToken);
      if (prior && Date.now() - prior.at < TOKEN_WINDOW_MS) return { build: prior.build };
      const build = {
        id: `environment-build:${builds.length + 1}`,
        arn: `arn:aws:codebuild:eu-west-1:111111111111:build/environment-build:${builds.length + 1}`,
        logs: { deepLink: 'https://logs.example.com' },
      };
      builds.push({ token: idempotencyToken, build });
      tokens.set(idempotencyToken, { build, at: Date.now() });
      return { build };
    },
  };
};

const clients = () => ({
  s3Client: { failNext: false, send: vi.fn() },
  codebuildClient: createCodeBuild(),
  ecrClient: { send: async () => ({}) },
  schedulerClient: { send: async () => ({}) },
});

const handlerFor = (deps, handlerStore = store) => {
  deps.s3Client.send.mockImplementation(async () => {
    if (deps.s3Client.failNext) {
      deps.s3Client.failNext = false;
      throw new Error('S3 unavailable');
    }
    return {};
  });
  return createHandler({ store: handlerStore, ...deps });
};

const occurrence = (handler, scheduledAt) => handler({ action: 'refresh', scheduledAt });
const requestRevision = (scheduledAt) => requestRevisionId('standard', `schedule:${scheduledAt}`);

// What a completed build, scan and verification leave: a READY revision.
const complete = async (environmentId, revisionId) => {
  for (const status of ['SCANNING', 'VERIFYING', 'READY']) {
    await store.updateRevision(environmentId, revisionId, { status });
  }
  return store.getRevision(environmentId, revisionId);
};
const publish = async (environmentId, revisionId) =>
  store.publishRevision({
    environment: await store.getEnvironment(environmentId),
    revision: await complete(environmentId, revisionId),
    actor: 'admin@example.com',
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.stubEnv('CORE_IMAGE_URI', '111111111111.dkr.ecr.eu-west-1.amazonaws.com/core');
  vi.stubEnv('CORE_IMAGE_DIGEST', CORE_DIGEST);
  vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
  vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
  vi.stubEnv('ENVIRONMENT_CODEBUILD_PROJECT', 'environment-build');
  vi.stubEnv('ENVIRONMENT_ECR_REPOSITORY_URI', '111111111111.dkr.ecr.eu-west-1.amazonaws.com/e');
  vi.stubEnv('ENVIRONMENT_ECR_REPOSITORY_NAME', 'e');
  tableName = `env-refresh-recovery-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await client.send(
    new CreateTableCommand({
      TableName: tableName,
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
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: tableName });
  store = createEnvironmentStore({ ddb, tableName });
  await store.saveRefreshSettings({
    settings: {
      enabled: true,
      frequency: 'daily',
      day: 1,
      time: '03:00',
      timeZone: 'Europe/London',
      patchStandard: true,
    },
    actor: 'admin@example.com',
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await client.send(new DeleteTableCommand({ TableName: tableName }));
});

describe('a refresh whose build was started but not recorded', () => {
  const OCCURRENCE = '2026-12-16T03:00:00Z';

  // The DynamoDB write after CodeBuild accepted the build fails once.
  const losingBuildWrite = () => {
    let lose = true;
    return {
      ...store,
      updateRevision: async (environmentId, revisionId, patch, options) => {
        if (lose && patch.status === 'BUILDING') {
          lose = false;
          throw Object.assign(new Error('Throughput exceeded'), {
            name: 'ProvisionedThroughputExceededException',
          });
        }
        return store.updateRevision(environmentId, revisionId, patch, options);
      },
    };
  };

  it('returns the same build when recovered within the token window', async () => {
    const deps = clients();
    const handler = handlerFor(deps, losingBuildWrite());

    const first = await occurrence(handler, OCCURRENCE);
    expect(first.targets[0]).toMatchObject({ environmentId: 'standard', outcome: 'failed' });
    vi.setSystemTime(T0 + minutes(2));
    const again = await occurrence(handler, OCCURRENCE);

    expect(deps.codebuildClient.builds).toHaveLength(1);
    expect(again.targets[0]).toMatchObject({
      outcome: 'started',
      status: 'BUILDING',
      buildId: deps.codebuildClient.builds[0].build.id,
    });
  });

  it('does not submit another build once the token window has passed', async () => {
    const deps = clients();
    const handler = handlerFor(deps, losingBuildWrite());

    await occurrence(handler, OCCURRENCE);
    vi.setSystemTime(T0 + minutes(6));
    const again = await occurrence(handler, OCCURRENCE);

    expect(deps.codebuildClient.builds).toHaveLength(1);
    expect(again.targets[0]).toMatchObject({
      environmentId: 'standard',
      outcome: 'failed',
      code: 'IMAGE_BUILD_SUBMISSION_UNCONFIRMED',
    });
    const revisionId = requestRevision(OCCURRENCE);
    const revision = await store.getRevision('standard', revisionId);
    expect(revision).toMatchObject({
      status: 'FAILED',
      failure: { reason: 'image_build_submission_unconfirmed' },
    });
    // Actionable: names the build to look for.
    expect(revision.failure.detail).toContain(`REVISION_ID=${revisionId}`);

    // A later redelivery reports the failure and still submits nothing.
    vi.setSystemTime(T0 + minutes(30));
    const later = await occurrence(handler, OCCURRENCE);
    expect(later.targets[0]).toMatchObject({ revisionId, status: 'FAILED' });
    expect(deps.codebuildClient.builds).toHaveLength(1);
  });
});

describe('an occurrence that resumed an earlier request', () => {
  const YESTERDAY = '2026-12-16T03:00:00Z';
  const TODAY = '2026-12-17T03:00:00Z';

  it('finds the revision it resumed after that revision is published', async () => {
    const deps = clients();
    let loseRunRecord = false;
    const handler = handlerFor(deps, {
      ...store,
      recordRefreshRun: async (run) => {
        if (loseRunRecord) {
          loseRunRecord = false;
          throw new Error('Run record lost');
        }
        return store.recordRefreshRun(run);
      },
    });

    // Yesterday's request stops at DRAFT: its build context never uploads.
    deps.s3Client.failNext = true;
    const yesterday = await occurrence(handler, YESTERDAY);
    expect(yesterday.targets[0]).toMatchObject({ outcome: 'failed' });
    const resumedId = requestRevision(YESTERDAY);
    expect((await store.getRevision('standard', resumedId)).status).toBe('DRAFT');

    // Today's occurrence resumes it, then fails to record its run.
    vi.setSystemTime(T0 + minutes(24 * 60));
    loseRunRecord = true;
    await expect(occurrence(handler, TODAY)).rejects.toThrow('Run record lost');
    expect(deps.codebuildClient.builds).toHaveLength(1);

    // The administrator publishes the resumed revision before redelivery.
    await publish('standard', resumedId);
    const redelivered = await occurrence(handler, TODAY);

    expect(redelivered.targets[0]).toMatchObject({ outcome: 'reused', revisionId: resumedId });
    expect(deps.codebuildClient.builds).toHaveLength(1);
    expect(await store.getRevision('standard', requestRevision(TODAY))).toBeNull();
  });
});

describe('a patched Standard revision on an x86_64 deployment', () => {
  const OCCURRENCE = '2026-12-16T03:00:00Z';

  it('gains the x86_64 core image when x86_64 support is enabled after publication', async () => {
    const deps = clients();
    await occurrence(handlerFor(deps), OCCURRENCE);
    const patchId = requestRevision(OCCURRENCE);
    await publish('standard', patchId);
    const before = await store.getRevision('standard', patchId);
    expect(before.amd64Image).toBeUndefined();

    // A later deployment configures the x86_64 image of the same core.
    vi.stubEnv('CORE_IMAGE_URI_AMD64', AMD64_IMAGE.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST_AMD64', AMD64_IMAGE.imageDigest);
    await handlerFor(clients())({ httpMethod: 'GET', path: '/environments', ...admin });

    const after = await store.getRevision('standard', patchId);
    expect(after.amd64Image).toEqual(AMD64_IMAGE);
    // The patch keeps its own image and scan.
    expect(after.imageDigest).toBe(before.imageDigest);
    expect(after.scanFindings).toEqual(before.scanFindings);
  });

  it('keeps the core image and x86_64 variant through a Retry', async () => {
    vi.stubEnv('CORE_IMAGE_URI_AMD64', AMD64_IMAGE.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST_AMD64', AMD64_IMAGE.imageDigest);
    const deps = clients();
    const handler = handlerFor(deps);
    deps.codebuildClient.failNext = true;
    await occurrence(handler, OCCURRENCE);
    const failedId = requestRevision(OCCURRENCE);
    expect((await store.getRevision('standard', failedId)).status).toBe('FAILED');

    const response = await handler({
      httpMethod: 'POST',
      path: `/environments/standard/revisions/${failedId}/retry`,
      body: '{}',
      ...admin,
    });
    expect(response.statusCode).toBe(202);
    const { revision: replacement } = JSON.parse(response.body);
    expect(replacement).toMatchObject({ coreImageDigest: CORE_DIGEST, amd64Image: AMD64_IMAGE });

    await publish('standard', replacement.revisionId);
    const published = await store.getRevision('standard', replacement.revisionId);
    const resolved = applyComputeBase({
      recipe: { base: { environmentId: 'standard' }, tools: [] },
      compute: { type: 'instances', architecture: 'x86_64' },
      baseRevision: published,
    });
    expect(resolved.base).toMatchObject(AMD64_IMAGE);
  });
});
