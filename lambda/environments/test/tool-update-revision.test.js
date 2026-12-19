// The path the tool-update notice asks an administrator to take, through the
// REAL handler and the REAL store on DynamoDB Local: a recommendation flags a
// published environment, the administrator saves a new revision that selects
// the recommended version, and that revision is built.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { createHandler } from '../index.js';
import { createEnvironmentStore } from '../store.js';

const TABLE = `env-registry-tool-update-revision-${process.pid}-${Date.now()}`;
const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);
const store = createEnvironmentStore({ ddb, tableName: TABLE });

const digest = (character) => `sha256:${character.repeat(64)}`;
const CORE_IMAGE_URI = '111111111111.dkr.ecr.eu-west-1.amazonaws.com/core';

const javaVersion = (versionId, number) => ({
  toolId: 'java',
  versionId,
  status: 'PUBLISHED',
  imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/tools',
  imageDigest: digest('b'),
  imageSizeBytes: 100 * 1024 * 1024,
  source: {
    requestedUrl: 'https://example.test/java.tar.gz',
    resolvedUrl: 'https://example.test/java.tar.gz',
    sha256: 'd'.repeat(64),
    sizeBytes: 10,
    trustLevel: 'PLATFORM_PINNED',
  },
  definition: {
    schemaVersion: 1,
    version: number,
    source: { type: 'https', url: 'https://example.test/java.tar.gz' },
    installer: { mode: 'generated', stripComponents: 1 },
    executables: [{ name: 'java', path: 'bin/java' }],
    dependencies: [],
    aptPackages: [],
    environmentVariables: {},
    verification: {
      preset: 'generic',
      versionCommand: { argv: ['java', '--version'], expected: number },
      script: '',
      files: [],
    },
  },
});

const JAVA_OLD = javaVersion('tv-java-21-0-8', '21.0.8');
const JAVA_NEW = javaVersion('tv-java-21-0-9', '21.0.9');
const toolStore = {
  listTools: async () => [
    {
      toolId: 'java',
      name: 'Java JDK',
      category: 'language-sdk',
      publisher: 'Eclipse Adoptium',
      recommendedVersionId: JAVA_NEW.versionId,
    },
  ],
  listAllVersions: async () => [JAVA_OLD, JAVA_NEW],
};

const admin = {
  requestContext: {
    authorizer: {
      claims: {
        sub: 'admin-1',
        email: 'admin@example.com',
        'cognito:groups': 'platform-admin',
      },
    },
  },
};

const codebuildClient = { send: vi.fn() };
const handler = createHandler({
  store,
  toolStore,
  s3Client: { send: async () => ({}) },
  codebuildClient,
  // No scan for the seeded Standard revision; the handler must not reach AWS.
  ecrClient: { send: async () => ({}) },
});

const request = async (httpMethod, path, body) => {
  const response = await handler({
    httpMethod,
    path,
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...admin,
  });
  return { statusCode: response.statusCode, body: JSON.parse(response.body) };
};

const recipe = (versionId) => ({
  toolVersionIds: [versionId],
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
});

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
  await client.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => {});
});

beforeEach(async () => {
  vi.stubEnv('CORE_IMAGE_URI', CORE_IMAGE_URI);
  vi.stubEnv('CORE_IMAGE_DIGEST', digest('a'));
  vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
  vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
  vi.stubEnv('ENVIRONMENT_CODEBUILD_PROJECT', 'environment-build');
  vi.stubEnv(
    'ENVIRONMENT_ECR_REPOSITORY_URI',
    '111111111111.dkr.ecr.eu-west-1.amazonaws.com/environments',
  );
  vi.stubEnv('ENVIRONMENT_ECR_REPOSITORY_NAME', 'environments');
  codebuildClient.send.mockReset();
  codebuildClient.send.mockResolvedValue({ build: { id: 'build-1', arn: 'arn:build-1' } });
  const { Items = [] } = await ddb.send(new ScanCommand({ TableName: TABLE }));
  for (const item of Items) {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: item.pk, sk: item.sk } }));
  }
});

describe('a new revision after a tool-update notice (real handler and store)', () => {
  it('builds the revision an administrator saves to select the recommended version', async () => {
    const created = await request('POST', '/environments', {
      name: 'JVM',
      environmentId: 'jvm',
      recipe: recipe(JAVA_OLD.versionId),
    });
    expect(created.statusCode).toBe(201);
    await store.updateEnvironment('jvm', {
      status: 'PUBLISHED',
      publishedRevisionId: created.body.revision.revisionId,
    });

    await store.markToolUpdatesAvailable({
      toolId: 'java',
      replacedVersionId: JAVA_OLD.versionId,
      recommendedVersionId: JAVA_NEW.versionId,
    });
    expect(await store.getEnvironment('jvm')).toMatchObject({
      status: 'UPDATE_AVAILABLE',
      updateAvailable: true,
    });

    const saved = await request('PUT', '/environments/jvm', { recipe: recipe(JAVA_NEW.versionId) });
    expect(saved.statusCode).toBe(200);
    expect(saved.body.revision.flattenedRecipe.resolvedTools).toEqual([
      expect.objectContaining({ toolId: 'java', versionId: JAVA_NEW.versionId }),
    ]);
    // The UI offers Build only while this marker is off; the notice itself
    // stays until the new revision is published.
    expect(saved.body.environment).toMatchObject({
      status: 'DRAFT',
      updateAvailable: false,
      toolUpdates: [expect.objectContaining({ recommendedVersionId: JAVA_NEW.versionId })],
    });

    const built = await request(
      'POST',
      `/environments/jvm/revisions/${saved.body.revision.revisionId}/build`,
      {},
    );
    expect(built).toMatchObject({ statusCode: 202 });
    expect(codebuildClient.send).toHaveBeenCalledTimes(1);
  });
});
