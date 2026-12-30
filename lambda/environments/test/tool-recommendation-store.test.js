// A release check's recommendation against the REAL store on DynamoDB Local:
// it lands only while the family still recommends the version the release
// was drafted from, so an administrator's later choice is never overwritten.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createToolStore } from '../tool-store.js';

const TABLE = `env-registry-tool-recommendation-${process.pid}-${Date.now()}`;
const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const ddb = DynamoDBDocumentClient.from(client);
const store = createToolStore({ ddb, tableName: TABLE });

const put = (Item) => ddb.send(new PutCommand({ TableName: TABLE, Item }));
const putVersion = (versionId) =>
  put({
    pk: 'TOOL#java',
    sk: `VERSION#${versionId}`,
    toolId: 'java',
    versionId,
    status: 'PUBLISHED',
  });

describe('conditional tool recommendation on DynamoDB Local', () => {
  beforeAll(async () => {
    await client.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      }),
    );
    await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: TABLE });
  });

  afterAll(async () => {
    await client.send(new DeleteTableCommand({ TableName: TABLE }));
  });

  beforeEach(async () => {
    // The release was drafted from tv-base; an administrator has since
    // recommended tv-admin for arm64. x86_64 still recommends tv-base.
    await put({
      pk: 'TOOL#java',
      sk: 'META',
      toolId: 'java',
      recommendedVersionId: 'tv-admin',
      recommendedX86_64VersionId: 'tv-base',
    });
    await Promise.all(['tv-base', 'tv-admin', 'tv-release'].map(putVersion));
  });

  it("leaves an administrator's recommendation made after the check read it", async () => {
    await expect(
      store.setRecommendedVersion({
        toolId: 'java',
        versionId: 'tv-release',
        actor: 'platform:releases',
        expectedRecommendedVersionId: 'tv-base',
      }),
    ).rejects.toMatchObject({ name: 'TransactionCanceledException' });
    await expect(store.getTool('java')).resolves.toMatchObject({
      recommendedVersionId: 'tv-admin',
    });
  });

  it('recommends the release while the architecture still recommends its base', async () => {
    await expect(
      store.setRecommendedVersion({
        toolId: 'java',
        versionId: 'tv-release',
        actor: 'platform:releases',
        architecture: 'x86_64',
        expectedRecommendedVersionId: 'tv-base',
      }),
    ).resolves.toMatchObject({
      recommendedVersionId: 'tv-admin',
      recommendedX86_64VersionId: 'tv-release',
    });
  });

  it('keeps an unconditional recommendation for an administrator', async () => {
    await expect(
      store.setRecommendedVersion({ toolId: 'java', versionId: 'tv-release', actor: 'admin' }),
    ).resolves.toMatchObject({ recommendedVersionId: 'tv-release' });
  });
});
