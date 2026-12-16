// The connections of a methodology against DynamoDB itself (DynamoDB Local),
// with a table of the deployed schema and the client the Lambda builds. The
// other tests of this module keep their rows in memory, where nothing is
// marshalled and no transaction, index or consistent read is DynamoDB's own.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  METHODOLOGY,
  getBinding,
  invalidateBindingsByCredentialRef,
  invalidateProjectBindingsByDelegator,
  listProjectBindings,
  replaceProjectBindings,
} from '../../shared/source-control-bindings.js';
import {
  connectMethodologyRepositories,
  pruneMethodologyConnections,
} from '../methodology-connections.js';

const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
// As lambda/source-control/index.js builds it: no marshalling options, so a
// value that is undefined is refused, as it is in the Lambda.
const ddb = DynamoDBDocumentClient.from(client);
const TableName = `source-control-bindings-${randomUUID()}`;

// What verifyBindingCredential returns for a read connection, by way
// (shared/source-control-credentials.js). The table is one for the file, so
// each test has an installation of its own: a credential is found across
// spaces.
let installation;
const VERIFIED = {
  'github-oauth': ({ userId, actorName }) => ({
    authType: 'github-oauth',
    credentialRef: `oauth#github#${userId}`,
    connectionUserId: userId,
    connectionDisplayName: actorName,
    actorLogin: 'octo',
    actorName: 'Octo Cat',
    actorEmail: '1+octo@users.noreply.github.com',
    capabilities: {
      metadata: 'read',
      contents: 'read',
      pullRequests: 'read',
      issues: 'read',
      workflows: 'none',
      repositoryWrite: false,
    },
  }),
  'github-app': () => ({
    authType: 'github-app',
    credentialRef: `github-app#${installation}`,
    installationId: installation,
    installationAccount: 'acme',
    actorLogin: 'aidlc[bot]',
    actorName: 'aidlc[bot]',
    actorEmail: '9+aidlc[bot]@users.noreply.github.com',
    capabilities: {
      metadata: 'read',
      contents: 'read',
      pullRequests: 'read',
      issues: 'read',
      workflows: 'none',
      repositoryWrite: false,
    },
  }),
};
const verify = vi.fn(async (request) => VERIFIED[request.authType](request));
const clients = { ddb, ssm: null, secrets: null, sts: null, verify };

const keysOf = async (projectId, purpose) =>
  (await listProjectBindings(ddb, projectId, { purpose, consistent: true }))
    .map((binding) => binding.bindingKey)
    .sort();

describe('the connections of a methodology, against DynamoDB', () => {
  let space;

  beforeAll(async () => {
    if (!process.env.DYNAMODB_LOCAL_ENDPOINT) throw new Error('DynamoDB Local is required');
    // The schema of terraform/modules/git/main.tf.
    await client.send(
      new CreateTableCommand({
        TableName,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'projectId', KeyType: 'HASH' },
          { AttributeName: 'bindingKey', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'projectId', AttributeType: 'S' },
          { AttributeName: 'bindingKey', AttributeType: 'S' },
          { AttributeName: 'credentialRef', AttributeType: 'S' },
          { AttributeName: 'credentialBindingKey', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'CredentialRefIndex',
            KeySchema: [
              { AttributeName: 'credentialRef', KeyType: 'HASH' },
              { AttributeName: 'credentialBindingKey', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      }),
    );
  });

  afterAll(async () => {
    await client.send(new DeleteTableCommand({ TableName }));
    client.destroy();
  });

  beforeEach(() => {
    vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', TableName);
    verify.mockClear();
    space = `space-${randomUUID()}`;
    installation = randomUUID();
  });

  const connect = (repositories, fields = {}) =>
    connectMethodologyRepositories(
      {
        projectId: space,
        userId: 'owner-a',
        actorName: 'Owner A',
        confirmDelegation: true,
        repositories,
        ...fields,
      },
      clients,
    );

  it('stores a connection made with an identity and one made through the App', async () => {
    const result = await connect([
      { provider: 'github', repository: 'Acme/Fork', authType: 'github-oauth' },
      { provider: 'github', repository: 'acme/plugin', authType: 'github-app' },
    ]);

    expect(result).toEqual({ ok: true, connected: 2 });
    expect(await keysOf(space, METHODOLOGY)).toEqual([
      'methodology#github#acme/fork',
      'methodology#github#acme/plugin',
    ]);
    expect(
      await getBinding(ddb, space, 'github', 'acme/fork', { purpose: METHODOLOGY }),
    ).toMatchObject({
      purpose: 'methodology',
      authType: 'github-oauth',
      status: 'active',
      invalidReason: null,
      connectionUserId: 'owner-a',
      createdBy: 'owner-a',
      capabilities: { contents: 'read', repositoryWrite: false },
    });
    // Nothing of it is a binding of a repository of the space.
    expect(await keysOf(space, null)).toEqual([]);
  });

  it('stores a connection for a member whose name the request does not carry', async () => {
    // The projects service sends no name when the token has none.
    const result = await connect(
      [{ provider: 'github', repository: 'acme/fork', authType: 'github-oauth' }],
      { actorName: undefined },
    );

    expect(result).toEqual({ ok: true, connected: 1 });
    expect(
      await getBinding(ddb, space, 'github', 'acme/fork', { purpose: METHODOLOGY }),
    ).toMatchObject({ connectionDisplayName: null });
  });

  it('keeps a connection on a second save, and reads the one of a moment ago', async () => {
    await connect([{ provider: 'github', repository: 'acme/fork', authType: 'github-oauth' }]);
    const first = await getBinding(ddb, space, 'github', 'acme/fork', { purpose: METHODOLOGY });
    verify.mockClear();

    const result = await connect(
      [{ provider: 'github', repository: 'acme/fork', authType: 'github-oauth' }],
      { userId: 'owner-b', actorName: 'Owner B' },
    );

    expect(result).toEqual({ ok: true, connected: 0 });
    expect(verify).not.toHaveBeenCalled();
    expect(await getBinding(ddb, space, 'github', 'acme/fork', { purpose: METHODOLOGY })).toEqual(
      first,
    );
  });

  it('writes the connections of a save in one transaction beside the bindings of the space', async () => {
    await replaceProjectBindings(ddb, space, [
      { ...VERIFIED['github-app'](), provider: 'github', repo: 'acme/fork' },
    ]);

    await connect([{ provider: 'github', repository: 'acme/fork', authType: 'github-oauth' }]);

    expect(await keysOf(space, null)).toEqual(['github#acme/fork']);
    expect(await keysOf(space, METHODOLOGY)).toEqual(['methodology#github#acme/fork']);
    // A bind of the space's repositories leaves the connection where it is.
    await replaceProjectBindings(ddb, space, []);
    expect(await keysOf(space, METHODOLOGY)).toEqual(['methodology#github#acme/fork']);
  });

  it('removes the connections the setting no longer names', async () => {
    await connect([
      { provider: 'github', repository: 'acme/fork', authType: 'github-oauth' },
      { provider: 'github', repository: 'acme/plugin', authType: 'github-app' },
    ]);

    const result = await pruneMethodologyConnections(
      { projectId: space, repositories: [{ provider: 'github', repository: 'Acme/Plugin' }] },
      clients,
    );

    expect(result).toEqual({ ok: true, removed: 1 });
    expect(await keysOf(space, METHODOLOGY)).toEqual(['methodology#github#acme/plugin']);
  });

  it('finds a connection by its credential and by its member when they are invalidated', async () => {
    await connect([
      { provider: 'github', repository: 'acme/fork', authType: 'github-oauth' },
      { provider: 'github', repository: 'acme/plugin', authType: 'github-app' },
    ]);

    // Through the index of the credential, which is read eventually.
    await vi.waitFor(async () => {
      expect(
        await invalidateBindingsByCredentialRef(
          ddb,
          `github-app#${installation}`,
          'app_installation_removed',
        ),
      ).toBe(1);
    });
    expect(await invalidateProjectBindingsByDelegator(ddb, space, 'owner-a')).toBe(1);

    expect(
      await getBinding(ddb, space, 'github', 'acme/plugin', { purpose: METHODOLOGY }),
    ).toMatchObject({ status: 'invalid', invalidReason: 'app_installation_removed' });
    expect(
      await getBinding(ddb, space, 'github', 'acme/fork', { purpose: METHODOLOGY }),
    ).toMatchObject({ status: 'invalid', invalidReason: 'delegator_removed' });
  });
});
