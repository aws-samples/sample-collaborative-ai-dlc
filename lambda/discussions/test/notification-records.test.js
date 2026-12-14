import { seedMembership, removeMembership } from '../../../test/seed-membership.js';
// Notification records of intent discussions (notifications.js): a mention
// record per mentioned member and one reply record per member and thread.
// Runs the real handler against the gremlin server and DynamoDB Local, with a
// real notification store table and a locks table that has the index of the
// pending markers. A store failure is injected with a test double on the
// handler's DynamoDB client; the recovery pass is started the way the schedule
// starts it, through the handler.

import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { mockClient } from 'aws-sdk-client-mock';
import { CreateTableCommand, DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SSMClient } from '@aws-sdk/client-ssm';
import { Logger } from '@aws-lambda-powertools/logger';
import { createEngineGraphOps } from '../../shared/engine-graph-ops.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import { createNotificationStore } from '../../shared/notification-store.js';
import {
  NOTIFICATION_DISPLAY_MAX_BYTES,
  NOTIFICATION_RETENTION_DEFAULT_DAYS,
  NOTIFICATION_TARGET_MAX_BYTES,
  deriveNotificationId,
  personalRecipientKey,
} from '../../shared/notification-store-record.js';
import {
  cleanup as cleanupNotificationTables,
  createNotificationSettingsTable,
  createNotificationTable,
  ddb as tableDdb,
  getRawItem,
} from '../../shared/test/helpers/notification-table.js';
import { createV2Table, makeDdb } from '../../agentcore/test/helpers/v2-table.js';
import {
  NOTIFICATION_ASSIST_WAIT_SECONDS,
  NOTIFICATION_AUTHOR_NAME_LENGTH,
  NOTIFICATION_MARKER_DELAY_SECONDS,
  NOTIFICATION_RETRY_BASE_SECONDS,
  NOTIFICATION_WRITE_CONCURRENCY,
  PENDING_NOTIFICATIONS_INDEX,
  PENDING_NOTIFICATION_ATTRIBUTE,
  PENDING_NOTIFICATION_DUE_ATTRIBUTE,
} from '../constants.js';

const PARTITION = 'discussions-notification-records';
const LOCKS_TABLE = 'discussion-locks-notification-records';
const READ_STATE_TABLE = 'discussion-read-state-notification-records';
const CONNECTIONS_TABLE = 'connections-notification-records';
const PROCESS_TABLE = 'v2-process-notification-records';
const DAY_MS = 24 * 60 * 60 * 1000;

const apiMock = mockClient(ApiGatewayManagementApiClient);
const agentcoreMock = mockClient(BedrockAgentCoreClient);
const lambdaMock = mockClient(LambdaClient);
const ssmMock = mockClient(SSMClient);
const eventsMock = mockClient(EventBridgeClient);

let handler;
let handlerDdb;
let close;
let query;
let createMessageVertex;
let notifications;
let scopes;
let conn;
let g;
let db;
let store;
let NOTIFICATION_TABLE;
let SETTINGS_TABLE;
let errorLog;
let warnLog;
let infoLog;
let run = 0;

// The test double on the handler's DynamoDB client. `failStoreWrite` decides
// for each write to the notification store table whether it fails; `n` counts
// those writes from 1 within a test. `failStoreUpdate` fails every update of
// a record, which is how a redaction changes it. `failLocksQuery` fails the
// marker query, `failSettingsRead` every read of a notification settings table.
let failStoreWrite = () => false;
let failStoreUpdate = false;
let failLocksQuery = false;
let failSettingsRead = false;
let storeWrites = 0;

const injectedFailure = () =>
  Object.assign(new Error('injected storage failure'), { name: 'InjectedStorageFailure' });

beforeAll(async () => {
  vi.stubEnv('GREMLIN_PARTITION', PARTITION);
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv('LOCKS_TABLE', LOCKS_TABLE);
  vi.stubEnv('READ_STATE_TABLE', READ_STATE_TABLE);
  NOTIFICATION_TABLE = await createNotificationTable();
  vi.stubEnv('NOTIFICATION_STORE_TABLE', NOTIFICATION_TABLE);
  SETTINGS_TABLE = await createNotificationSettingsTable();
  vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', SETTINGS_TABLE);
  // Quorum assist (the runtime itself is a test double).
  vi.stubEnv('V2_PROCESS_TABLE', PROCESS_TABLE);
  vi.stubEnv('AGENTCORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/test');
  vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/app/dev');
  vi.stubEnv('AGENT_CREDENTIAL_METADATA_FUNCTION', 'credential-metadata-test');
  vi.stubEnv('AGENT_CREDENTIAL_GRANT_SECRET', 'g'.repeat(48));

  ({ handler, close } = await import('../index.js'));
  ({ ddb: handlerDdb, query } = await import('../clients.js'));
  ({ createMessageVertex } = await import('../data-access.js'));
  notifications = await import('../notifications.js');
  scopes = await import('../scope.js');

  const realSend = handlerDdb.send.bind(handlerDdb);
  vi.spyOn(handlerDdb, 'send').mockImplementation((command, ...rest) => {
    const name = command.constructor.name;
    const table = command.input?.TableName;
    if (table === NOTIFICATION_TABLE && name === 'PutCommand') {
      storeWrites += 1;
      if (failStoreWrite(storeWrites, command)) return Promise.reject(injectedFailure());
    }
    if (table === NOTIFICATION_TABLE && name === 'UpdateCommand' && failStoreUpdate) {
      return Promise.reject(injectedFailure());
    }
    if (table === LOCKS_TABLE && name === 'QueryCommand' && failLocksQuery) {
      return Promise.reject(injectedFailure());
    }
    if (command.input?.Key?.pk === 'platform' && name === 'GetCommand' && failSettingsRead) {
      return Promise.reject(injectedFailure());
    }
    return realSend(command, ...rest);
  });

  errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  warnLog = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  infoLog = vi.spyOn(Logger.prototype, 'info').mockImplementation(() => {});

  conn = new gremlin.driver.DriverRemoteConnection(
    `ws://${process.env.NEPTUNE_ENDPOINT}:${process.env.GREMLIN_PORT}/gremlin`,
  );
  g = gremlin.process.AnonymousTraversalSource.traversal()
    .withRemote(conn)
    .withStrategies(
      new PartitionStrategy({
        partitionKey: '_partition',
        writePartition: PARTITION,
        readPartitions: [PARTITION],
      }),
    );
  await g.V().drop().next();

  db = makeDdb();
  await createV2Table(db.client, PROCESS_TABLE);
  // The locks table with the index of the deployed table
  // (aws_dynamodb_table.discussion_locks).
  await db.client.send(
    new CreateTableCommand({
      TableName: LOCKS_TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'lockId', AttributeType: 'S' },
        { AttributeName: PENDING_NOTIFICATION_ATTRIBUTE, AttributeType: 'S' },
        { AttributeName: PENDING_NOTIFICATION_DUE_ATTRIBUTE, AttributeType: 'N' },
      ],
      KeySchema: [{ AttributeName: 'lockId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: PENDING_NOTIFICATIONS_INDEX,
          KeySchema: [
            { AttributeName: PENDING_NOTIFICATION_ATTRIBUTE, KeyType: 'HASH' },
            { AttributeName: PENDING_NOTIFICATION_DUE_ATTRIBUTE, KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );
  await db.client.send(
    new CreateTableCommand({
      TableName: READ_STATE_TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'userId', AttributeType: 'S' },
        { AttributeName: 'discussionId', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'userId', KeyType: 'HASH' },
        { AttributeName: 'discussionId', KeyType: 'RANGE' },
      ],
    }),
  );
  const connectionIndex = (IndexName, AttributeName) => ({
    IndexName,
    KeySchema: [{ AttributeName, KeyType: 'HASH' }],
    Projection: { ProjectionType: 'ALL' },
  });
  await db.client.send(
    new CreateTableCommand({
      TableName: CONNECTIONS_TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'connectionId', AttributeType: 'S' },
        { AttributeName: 'documentId', AttributeType: 'S' },
        { AttributeName: 'userId', AttributeType: 'S' },
      ],
      KeySchema: [{ AttributeName: 'connectionId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        connectionIndex('DocumentIdIndex', 'documentId'),
        connectionIndex('UserIdIndex', 'userId'),
      ],
    }),
  );
  store = createNotificationStore({ ddb: tableDdb, tableName: NOTIFICATION_TABLE });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await g?.V().drop().next();
  await close?.();
  await conn?.close();
  if (db) {
    for (const TableName of [LOCKS_TABLE, READ_STATE_TABLE, CONNECTIONS_TABLE, PROCESS_TABLE]) {
      await db.client.send(new DeleteTableCommand({ TableName }));
    }
    db.client.destroy();
  }
  await cleanupNotificationTables();
  vi.unstubAllEnvs();
});

const scanAll = async (TableName) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await db.doc.send(
      new ScanCommand({ TableName, ConsistentRead: true, ExclusiveStartKey }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const markers = async () =>
  (await scanAll(LOCKS_TABLE)).filter((item) => item.kind === 'notification');

const changeMarker = (marker, attribute, value) =>
  db.doc.send(
    new UpdateCommand({
      TableName: LOCKS_TABLE,
      Key: { lockId: marker.lockId },
      UpdateExpression: 'SET #attribute = :value',
      ExpressionAttributeNames: { '#attribute': attribute },
      ExpressionAttributeValues: { ':value': value },
    }),
  );

// Makes every marker due now, as it is once its delay has passed.
const makeMarkersDue = async () => {
  for (const marker of await markers()) {
    await changeMarker(marker, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
  }
};

beforeEach(async () => {
  for (const marker of await markers()) {
    await db.doc.send(
      new DeleteCommand({ TableName: LOCKS_TABLE, Key: { lockId: marker.lockId } }),
    );
  }
  failStoreWrite = () => false;
  failStoreUpdate = false;
  failLocksQuery = false;
  failSettingsRead = false;
  storeWrites = 0;
  errorLog.mockClear();
  warnLog.mockClear();
  infoLog.mockClear();
  apiMock.reset();
  apiMock.on(PostToConnectionCommand).resolves({});
  agentcoreMock.reset();
  agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
    response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
  });
  lambdaMock.reset();
  lambdaMock.on(InvokeCommand).callsFake(() => ({
    StatusCode: 200,
    Payload: Buffer.from(
      JSON.stringify({
        ok: true,
        bindings: {
          bedrock: { provider: 'bedrock', source: 'platform' },
          kiro: { provider: 'kiro', source: 'platform' },
        },
      }),
    ),
  }));
  ssmMock.reset();
  eventsMock.reset();
  eventsMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
});

afterEach(() => {
  vi.stubEnv('NOTIFICATION_STORE_TABLE', NOTIFICATION_TABLE);
  vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', SETTINGS_TABLE);
  vi.stubEnv('CONNECTIONS_TABLE', undefined);
  vi.stubEnv('WEBSOCKET_ENDPOINT', undefined);
  vi.stubEnv('NOTIFICATION_EVENT_BUS', undefined);
});

// ─── Fixtures ───

const path = (suffix) => `/api/projects/{projectId}/intents/{intentId}${suffix}`;
const json = (response) => JSON.parse(response.body);

const call = (method, resource, { pathParameters, body, sub, name } = {}) =>
  handler({
    httpMethod: method,
    resource,
    pathParameters,
    body: body === undefined ? undefined : JSON.stringify(body),
    requestContext: {
      authorizer: {
        claims: {
          sub,
          email: `${sub}@example.com`,
          ...(name ? { 'custom:display_name': name } : {}),
        },
      },
    },
  });

// A space with an intent. `roles` maps a short name to a role; `users` maps
// the short name to the user ID of that member.
const DEFAULT_ROLES = { author: 'member', owner: 'owner', member: 'member', viewer: 'viewer' };
const seedIntent = async (projectId) => {
  run += 1;
  const intentId = `nr-intent-${run}`;
  await g.addV('Intent').property('id', intentId).property('project_id', projectId).next();
  // The execution record a Quorum request reads for its runtime settings.
  await db.doc.send(
    new PutCommand({
      TableName: PROCESS_TABLE,
      Item: { pk: `EXEC#${intentId}`, sk: 'META', projectId, status: 'RUNNING' },
    }),
  );
  return intentId;
};

const seedSpace = async (roles = DEFAULT_ROLES) => {
  run += 1;
  const projectId = `nr-space-${run}`;
  await g.addV('Project').property('id', projectId).next();
  const intentId = await seedIntent(projectId);
  const users = {};
  for (const [short, role] of Object.entries(roles)) {
    users[short] = `${projectId}-${short}`;
    await seedMembership(projectId, users[short], role);
  }
  return { projectId, intentId, users };
};

const addIntent = async (space) => ({ ...space, intentId: await seedIntent(space.projectId) });

const openThread = async (space, sub = space.users.author) => {
  const response = await call('POST', path('/discussions'), {
    pathParameters: { projectId: space.projectId, intentId: space.intentId },
    body: { entityType: 'intent' },
    sub,
  });
  expect([200, 201]).toContain(response.statusCode);
  return json(response).id;
};

const post = (space, discussionId, body, { sub = space.users.author, name } = {}) =>
  call('POST', path('/discussions/{discussionId}/messages'), {
    pathParameters: { projectId: space.projectId, intentId: space.intentId, discussionId },
    body,
    sub,
    name,
  });

const threadMessages = async (space, discussionId) =>
  json(
    await call('GET', path('/discussions/{discussionId}/messages'), {
      pathParameters: { projectId: space.projectId, intentId: space.intentId, discussionId },
      sub: space.users.author,
    }),
  ).messages;

const redact = (space, discussionId, messageId) =>
  call('POST', path('/discussions/{discussionId}/messages/{messageId}/redact'), {
    pathParameters: {
      projectId: space.projectId,
      intentId: space.intentId,
      discussionId,
      messageId,
    },
    sub: space.users.owner,
    name: 'Olive Owner',
  });

const ask = (space, discussionId, requestId, { sub = space.users.author } = {}) =>
  call('POST', path('/discussions/{discussionId}/assist'), {
    pathParameters: { projectId: space.projectId, intentId: space.intentId, discussionId },
    body: { requestId, command: 'ask', agentCli: 'kiro' },
    sub,
    name: 'Ada Author',
  });

// Completes a Quorum answer the way the agent runtime does.
const completeAnswer = (space, discussionId, placeholder, content, status = 'completed') =>
  createEngineGraphOps({
    g,
    scope: { projectId: space.projectId, intentId: space.intentId, executionId: space.intentId },
  }).completeDiscussionAssist({
    discussionId,
    messageId: placeholder.id,
    requestId: placeholder.requestId,
    content,
    status,
  });

// The stored items of a recipient, as they are in the table.
const recordsOf = async (userId) =>
  (
    await tableDdb.send(
      new QueryCommand({
        TableName: NOTIFICATION_TABLE,
        KeyConditionExpression: 'recipientKey = :recipientKey',
        ExpressionAttributeValues: { ':recipientKey': personalRecipientKey(userId) },
        ConsistentRead: true,
      }),
    )
  ).Items;

const mentionsOf = async (userId) =>
  (await recordsOf(userId)).filter((record) => record.eventType === 'discussion.mention');
const repliesOf = async (userId) =>
  (await recordsOf(userId)).filter((record) => record.eventType === 'discussion.reply');
const replyOf = async (userId) => {
  const replies = await repliesOf(userId);
  expect(replies).toHaveLength(1);
  return replies[0];
};

const markRead = (record) =>
  store.markNotificationRead({
    recipientKey: record.recipientKey,
    notificationId: record.notificationId,
  });

const recover = () => handler({ source: 'discussion-notification-recovery' });

// Points the handler at a settings table of its own, so that it reads the
// settings anew: it keeps the platform settings it read last for some minutes.
// Resolves to the settings library on that table.
const useOwnSettingsTable = async () => {
  const tableName = await createNotificationSettingsTable();
  vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', tableName);
  return createNotificationSettings({ ddb: tableDdb, tableName });
};

const logged = (log, event) =>
  log.mock.calls.filter(([, extra]) => extra?.event === event).map(([, extra]) => extra);
const everyLogLine = () =>
  JSON.stringify([...errorLog.mock.calls, ...warnLog.mock.calls, ...infoLog.mock.calls]);

const lastRecoverySummary = () => logged(infoLog, 'DiscussionNotificationRecoveryCompleted').at(-1);

// ─── A posted message ───

describe('records of a posted message', () => {
  it('stores a mention record for the mentioned member and the reply record for every other member, with nobody connected', async () => {
    const space = await seedSpace();
    const { author, owner, member, viewer } = space.users;
    const discussionId = await openThread(space);

    const response = await post(
      space,
      discussionId,
      { id: 'dm-first-message', content: 'Hello @member, the plan is ready', mentions: [member] },
      { name: 'Ada Author' },
    );
    expect(response.statusCode).toBe(201);

    // The mentioned member: one unread mention record of this message, and no
    // reply record for it.
    const [mention, ...otherRecords] = await recordsOf(member);
    expect(otherRecords).toEqual([]);
    expect(mention).toMatchObject({
      eventType: 'discussion.mention',
      sourceEventId: `discussion.mention:${discussionId}:dm-first-message`,
      projectId: space.projectId,
      intentId: space.intentId,
      target: {
        discussionId,
        messageId: 'dm-first-message',
        entityType: 'intent',
        entityId: space.intentId,
      },
      display: { authorName: 'Ada Author', excerpt: 'Hello @member, the plan is ready' },
      delivery: {},
    });
    expect(mention.readAt).toBeUndefined();
    expect(mention.expiresAt - mention.createdAt).toBe(
      NOTIFICATION_RETENTION_DEFAULT_DAYS * DAY_MS,
    );

    // Every other member, in any role: the reply record of the thread.
    for (const userId of [owner, viewer]) {
      const reply = await replyOf(userId);
      expect(await mentionsOf(userId)).toEqual([]);
      expect(reply).toMatchObject({
        eventType: 'discussion.reply',
        sourceEventId: `discussion.reply:${discussionId}`,
        projectId: space.projectId,
        intentId: space.intentId,
        target: {
          discussionId,
          messageId: 'dm-first-message',
          entityType: 'intent',
          entityId: space.intentId,
        },
        display: { authorName: 'Ada Author', excerpt: 'Hello @member, the plan is ready' },
        occurrenceId: 'dm-first-message',
        createdAt: Date.parse(json(response).createdAt),
        delivery: {},
      });
      expect(reply.readAt).toBeUndefined();
      expect(reply.expiresAt - reply.createdAt).toBe(NOTIFICATION_RETENTION_DEFAULT_DAYS * DAY_MS);
      // A mention record and a reply record never share an identity.
      expect(reply.notificationId).not.toBe(
        deriveNotificationId({
          recipientKey: reply.recipientKey,
          sourceEventId: mention.sourceEventId,
        }),
      );
    }
    expect(await recordsOf(author)).toEqual([]);

    // Nothing is left for the recovery pass, and nothing was logged as failed.
    expect(await markers()).toEqual([]);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('gives the first message of a thread without mentions to the owner, the member and the viewer, and not to the author', async () => {
    const space = await seedSpace();
    const { author, owner, member, viewer } = space.users;
    const discussionId = await openThread(space);

    expect(
      (await post(space, discussionId, { id: 'dm-no-mentions', content: 'First' })).statusCode,
    ).toBe(201);

    for (const userId of [owner, member, viewer]) {
      expect(await replyOf(userId)).toMatchObject({ target: { messageId: 'dm-no-mentions' } });
    }
    expect(await recordsOf(author)).toEqual([]);
  });

  it('creates no record for a self-mention, for an ID that is not a member, or for a second mention of the same member', async () => {
    const space = await seedSpace();
    const { author, member } = space.users;
    const discussionId = await openThread(space);

    const response = await post(space, discussionId, {
      id: 'dm-odd-mentions',
      content: 'Mentions',
      mentions: [author, 'not-a-member', member, member],
    });
    expect(response.statusCode).toBe(201);
    expect(json(response).mentions).toEqual([author, member].toSorted());

    expect(await mentionsOf(member)).toHaveLength(1);
    expect(await recordsOf(member)).toHaveLength(1);
    expect(await recordsOf(author)).toEqual([]);
    expect(await recordsOf('not-a-member')).toEqual([]);
  });

  it('stores no record for a member of another space', async () => {
    const space = await seedSpace();
    const other = await seedSpace({ outsider: 'owner' });
    const discussionId = await openThread(space);

    const response = await post(space, discussionId, {
      id: 'dm-other-space',
      content: 'Hello',
      mentions: [other.users.outsider],
    });
    expect(response.statusCode).toBe(201);

    expect(await recordsOf(other.users.outsider)).toEqual([]);
  });

  it('refuses the post of a person who is not a member, and stores no marker and no record', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);

    const response = await post(
      space,
      discussionId,
      { id: 'dm-not-allowed', content: 'Hello' },
      { sub: 'nr-stranger' },
    );

    expect(response.statusCode).toBe(403);
    expect(await markers()).toEqual([]);
    expect(await recordsOf(space.users.owner)).toEqual([]);
  });

  it('gives two mention records for the same message ID in two discussions', async () => {
    const space = await seedSpace();
    const second = await addIntent(space);
    const { member } = space.users;
    const firstThread = await openThread(space);
    const secondThread = await openThread(second);
    expect(secondThread).not.toBe(firstThread);

    for (const [where, discussionId] of [
      [space, firstThread],
      [second, secondThread],
    ]) {
      const response = await post(where, discussionId, {
        id: 'dm-same-message-id',
        content: 'Same ID',
        mentions: [member],
      });
      expect(response.statusCode).toBe(201);
    }

    const mentions = await mentionsOf(member);
    expect(mentions.map((record) => record.target.discussionId).toSorted()).toEqual(
      [firstThread, secondThread].toSorted(),
    );
    expect(new Set(mentions.map((record) => record.notificationId)).size).toBe(2);
  });

  it('keeps a mention record as it is and one reply record per thread when later messages are saved', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    await post(space, discussionId, { id: 'dm-thread-one', content: 'One', mentions: [member] });
    const [mention] = await mentionsOf(member);
    const firstReply = await replyOf(viewer);

    for (const [id, content] of [
      ['dm-thread-two', 'Two'],
      ['dm-thread-three', 'Three'],
      ['dm-thread-four', 'Four'],
    ]) {
      expect((await post(space, discussionId, { id, content }, { sub: owner })).statusCode).toBe(
        201,
      );
    }

    expect(await mentionsOf(member)).toEqual([mention]);
    // The member was mentioned in the first message only: the later ones are
    // replies, and all of them share one record.
    for (const userId of [member, viewer]) {
      const reply = await replyOf(userId);
      expect(reply.target.messageId).toBe('dm-thread-four');
      expect(reply.display.excerpt).toBe('Four');
    }
    const latest = await replyOf(viewer);
    expect(latest.notificationId).toBe(firstReply.notificationId);
    expect(latest.createdAt).toBeGreaterThan(firstReply.createdAt);
  });

  it('makes a read reply record unread again when a newer reply is saved', async () => {
    const space = await seedSpace();
    const { owner, viewer } = space.users;
    const discussionId = await openThread(space);
    await post(space, discussionId, { id: 'dm-read-then-new', content: 'One' });
    await markRead(await replyOf(viewer));
    expect((await replyOf(viewer)).readAt).toEqual(expect.any(Number));

    await post(space, discussionId, { id: 'dm-newer-reply', content: 'Two' }, { sub: owner });

    const reply = await replyOf(viewer);
    expect(reply.target.messageId).toBe('dm-newer-reply');
    expect(reply.readAt).toBeUndefined();
  });

  it('leaves the reply record of a member untouched by a message that mentions that member', async () => {
    const space = await seedSpace();
    const { member } = space.users;
    const discussionId = await openThread(space);
    await post(space, discussionId, { id: 'dm-reply-shown', content: 'One' });
    await markRead(await replyOf(member));
    const readReply = await replyOf(member);

    const response = await post(space, discussionId, {
      id: 'dm-mentions-reader',
      content: 'Two, for @member',
      mentions: [member],
    });
    expect(response.statusCode).toBe(201);

    expect(await mentionsOf(member)).toMatchObject([
      { target: { messageId: 'dm-mentions-reader' } },
    ]);
    expect(await replyOf(member)).toEqual(readReply);
    expect(readReply.target.messageId).toBe('dm-reply-shown');
    expect(readReply.readAt).toEqual(expect.any(Number));
  });
});

// ─── Record content ───

describe('record content', () => {
  const excerptFor = async (content) => {
    const space = await seedSpace({ author: 'owner', reader: 'member' });
    const discussionId = await openThread(space);
    const response = await post(space, discussionId, { id: 'dm-excerpt-case', content });
    expect(response.statusCode).toBe(201);
    return (await replyOf(space.users.reader)).display.excerpt;
  };

  it('stores a text of 140 characters whole', async () => {
    const text = 'a'.repeat(140);
    expect(await excerptFor(text)).toBe(text);
  });

  it('stores the first 140 characters and an ellipsis of a text of 141 characters', async () => {
    expect(await excerptFor(`${'a'.repeat(140)}b`)).toBe(`${'a'.repeat(140)}…`);
  });

  it('does not cut an emoji in half', async () => {
    // Units 140 and 141 are the two halves of one emoji.
    const excerpt = await excerptFor(`${'a'.repeat(139)}😀 and more text`);
    expect(excerpt).toBe(`${'a'.repeat(139)}…`);
    expect(excerpt.isWellFormed()).toBe(true);

    // The emoji ends at unit 140: it is kept.
    expect(await excerptFor(`${'a'.repeat(138)}😀 and more text`)).toBe(`${'a'.repeat(138)}😀…`);
  });

  it('stores the records of a message whose text is not well-formed Unicode', async () => {
    const excerpt = await excerptFor('half \ud83d of a pair');
    expect(excerpt.isWellFormed()).toBe(true);
    expect(excerpt).toMatch(/^half .+ of a pair$/);
  });

  it('builds the excerpt from the file names when the message has no text', () => {
    const attachments = [{ filename: 'plan.pdf' }, { filename: 'notes.txt' }];
    expect(notifications.notificationExcerpt({ content: '', attachments })).toBe(
      'plan.pdf, notes.txt',
    );
    const long = [{ filename: `${'n'.repeat(100)}.pdf` }, { filename: `${'m'.repeat(100)}.pdf` }];
    expect(notifications.notificationExcerpt({ content: '', attachments: long })).toBe(
      `${'n'.repeat(100)}.pdf, ${'m'.repeat(34)}…`,
    );
    expect(notifications.notificationExcerpt({ content: 'text', attachments })).toBe('text');
    expect(
      notifications.notificationExcerpt({
        content: '',
        attachments: [{ filename: 'a\ud83d.txt' }],
      }),
    ).toBe('a�.txt');
  });

  it('stays within the limits of the store for the largest message and a very long author name', async () => {
    const space = await seedSpace({ author: 'owner', reader: 'member', other: 'member' });
    const { reader, other } = space.users;
    const discussionId = await openThread(space);

    const response = await post(
      space,
      discussionId,
      { id: 'dm-largest-message', content: '€'.repeat(10_000), mentions: [other] },
      { name: '€'.repeat(2_000) },
    );
    expect(response.statusCode).toBe(201);

    for (const record of [await replyOf(reader), (await mentionsOf(other))[0]]) {
      expect(record.display.excerpt).toBe(`${'€'.repeat(140)}…`);
      expect(record.display.authorName).toBe('€'.repeat(NOTIFICATION_AUTHOR_NAME_LENGTH));
      const bytes = (map) =>
        Object.entries(map).reduce(
          (sum, [name, value]) => sum + Buffer.byteLength(name) + Buffer.byteLength(value),
          0,
        );
      expect(bytes(record.display)).toBeLessThanOrEqual(NOTIFICATION_DISPLAY_MAX_BYTES);
      expect(bytes(record.target)).toBeLessThanOrEqual(NOTIFICATION_TARGET_MAX_BYTES);
    }
    expect(errorLog).not.toHaveBeenCalled();
  });
});

// ─── A failure of the notification writes, and the recovery pass ───

describe('a failure of the notification writes', () => {
  it('answers the post as always, keeps one message, and logs the failure without text or names', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    failStoreWrite = () => true;

    const response = await post(
      space,
      discussionId,
      { id: 'dm-store-is-down', content: 'A text nobody may log', mentions: [member] },
      { name: 'Ada Unloggable' },
    );

    expect(response.statusCode).toBe(201);
    expect(json(response)).toMatchObject({
      id: 'dm-store-is-down',
      content: 'A text nobody may log',
      authorId: space.users.author,
      authorName: 'Ada Unloggable',
      mentions: [member],
      discussionId,
    });
    expect(await threadMessages(space, discussionId)).toHaveLength(1);
    for (const userId of [owner, member, viewer]) expect(await recordsOf(userId)).toEqual([]);

    // One entry per kind, with what is needed to find the message.
    const failures = logged(errorLog, 'DiscussionNotificationWriteFailed');
    expect(failures.toSorted((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      {
        event: 'DiscussionNotificationWriteFailed',
        projectId: space.projectId,
        intentId: space.intentId,
        discussionId,
        messageId: 'dm-store-is-down',
        kind: 'mention',
        operation: 'create',
        failed: 1,
        rejected: 0,
        errorName: expect.any(String),
        errorCode: 'NOTIFICATION_STORE_STORAGE_FAILURE',
        causeName: 'InjectedStorageFailure',
      },
      {
        event: 'DiscussionNotificationWriteFailed',
        projectId: space.projectId,
        intentId: space.intentId,
        discussionId,
        messageId: 'dm-store-is-down',
        kind: 'reply',
        operation: 'putLatest',
        failed: 2,
        rejected: 0,
        errorName: expect.any(String),
        errorCode: 'NOTIFICATION_STORE_STORAGE_FAILURE',
        causeName: 'InjectedStorageFailure',
      },
    ]);
    const lines = everyLogLine();
    expect(lines).not.toContain('A text nobody may log');
    expect(lines).not.toContain('nobody may log');
    expect(lines).not.toContain('Ada Unloggable');

    // The marker stays for the recovery pass, due after its delay.
    const [marker, ...rest] = await markers();
    expect(rest).toEqual([]);
    expect(marker).toMatchObject({
      lockId: `notify:${discussionId}:dm-store-is-down`,
      intentId: space.intentId,
      discussionId,
      messageId: 'dm-store-is-down',
      attempts: 0,
    });
    expect(marker[PENDING_NOTIFICATION_DUE_ATTRIBUTE] - marker.markedAt).toBe(
      NOTIFICATION_MARKER_DELAY_SECONDS,
    );
    expect(marker.expiresAt).toBeUndefined();
  });

  it('fills every missing record by the recovery pass, with nothing more from the author, and gives the same records when the pass runs twice', async () => {
    const space = await seedSpace();
    const { author, owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    failStoreWrite = () => true;
    await post(
      space,
      discussionId,
      { id: 'dm-recovered-all', content: 'Recovered', mentions: [member] },
      { name: 'Ada Author' },
    );
    failStoreWrite = () => false;

    // The marker is not due yet: the pass leaves it alone.
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 0, cleared: 0, rearmed: 0 });
    expect(await recordsOf(owner)).toEqual([]);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });

    expect(await mentionsOf(member)).toMatchObject([
      {
        target: { discussionId, messageId: 'dm-recovered-all' },
        display: { authorName: 'Ada Author', excerpt: 'Recovered' },
      },
    ]);
    expect(await repliesOf(member)).toEqual([]);
    for (const userId of [owner, viewer]) {
      expect(await replyOf(userId)).toMatchObject({
        target: { discussionId, messageId: 'dm-recovered-all' },
        display: { authorName: 'Ada Author', excerpt: 'Recovered' },
      });
    }
    expect(await recordsOf(author)).toEqual([]);
    expect(await markers()).toEqual([]);

    // A second run for the same message: put the marker back as a failed
    // clean-up would have left it, and run the pass again.
    const before = await scanAll(NOTIFICATION_TABLE);
    const marker = await notifications.markPendingNotification(
      scopes.intentScope(space.intentId, space.projectId),
      discussionId,
      'dm-recovered-all',
    );
    await changeMarker(marker, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1 });
    const byKey = (a, b) =>
      `${a.recipientKey}${a.notificationId}`.localeCompare(`${b.recipientKey}${b.notificationId}`);
    expect((await scanAll(NOTIFICATION_TABLE)).toSorted(byKey)).toEqual(before.toSorted(byKey));
    expect(await markers()).toEqual([]);
  });

  it('fills only the missing records after a failure part-way, and keeps a read record read', async () => {
    const space = await seedSpace({
      author: 'member',
      owner: 'owner',
      mentioned: 'member',
      second: 'member',
      third: 'member',
      viewer: 'viewer',
    });
    const recipients = Object.entries(space.users)
      .filter(([short]) => short !== 'author')
      .map(([, userId]) => userId);
    const discussionId = await openThread(space);
    // The first two writes are stored, every later one fails.
    failStoreWrite = (n) => n > 2;
    const response = await post(space, discussionId, {
      id: 'dm-half-written',
      content: 'Half',
      mentions: [space.users.mentioned],
    });
    expect(response.statusCode).toBe(201);
    failStoreWrite = () => false;

    const written = (await Promise.all(recipients.map(recordsOf))).flat();
    expect(written).toHaveLength(2);
    await markRead(written[0]);
    const read = await getRawItem(NOTIFICATION_TABLE, written[0]);
    expect(read.readAt).toEqual(expect.any(Number));
    expect(await markers()).toHaveLength(1);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    // Every recipient has exactly one record of this message.
    for (const userId of recipients) {
      const records = await recordsOf(userId);
      expect(records).toHaveLength(1);
      expect(records[0].eventType).toBe(
        userId === space.users.mentioned ? 'discussion.mention' : 'discussion.reply',
      );
      expect(records[0].target.messageId).toBe('dm-half-written');
    }
    // The two records that were stored before the failure are as they were.
    const after = (await Promise.all(recipients.map(recordsOf))).flat();
    expect(after).toContainEqual(read);
    expect(after).toContainEqual(written[1]);
    expect(await markers()).toEqual([]);
  });

  it('writes no record for a member who left the space before the recovery pass', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    failStoreWrite = () => true;
    await post(space, discussionId, {
      id: 'dm-member-leaves',
      content: 'Hello',
      mentions: [member],
    });
    failStoreWrite = () => false;
    await removeMembership(space.projectId, member);
    await removeMembership(space.projectId, viewer);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(await recordsOf(member)).toEqual([]);
    expect(await recordsOf(viewer)).toEqual([]);
    expect(await replyOf(owner)).toMatchObject({ target: { messageId: 'dm-member-leaves' } });
    expect(await markers()).toEqual([]);
  });

  it('writes records without message text for a message that was redacted before the recovery pass, whatever a repeated request carries', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = {
      id: 'dm-redacted-later',
      content: 'The secret original text',
      mentions: [member],
    };
    failStoreWrite = () => true;
    expect((await post(space, discussionId, body, { name: 'Ada Author' })).statusCode).toBe(201);
    failStoreWrite = () => false;

    expect((await redact(space, discussionId, 'dm-redacted-later')).statusCode).toBe(200);
    // The author's browser sends the request again, with the original text.
    const repeated = await post(space, discussionId, body, { name: 'Ada Author' });
    expect(repeated.statusCode).toBeLessThan(500);
    expect(await threadMessages(space, discussionId)).toHaveLength(1);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    const records = [(await mentionsOf(member))[0], await replyOf(viewer)];
    for (const record of records) {
      expect(record.display).toEqual({ authorName: 'Ada Author' });
      expect(record.target).toMatchObject({ discussionId, messageId: 'dm-redacted-later' });
      expect(record).toMatchObject({ projectId: space.projectId, intentId: space.intentId });
    }
    // The owner redacted the message, and is still a recipient of it.
    expect((await replyOf(owner)).display).toEqual({ authorName: 'Ada Author' });
    expect(JSON.stringify(await scanAll(NOTIFICATION_TABLE))).not.toContain('secret original');
  });

  it('writes no record for a message that no longer exists, and clears its marker', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    failStoreWrite = () => true;
    await post(space, discussionId, { id: 'dm-gone-message', content: 'Gone' });
    failStoreWrite = () => false;
    await g.V().has('DiscussionMessage', 'id', 'dm-gone-message').drop().next();

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
    expect(await recordsOf(space.users.owner)).toEqual([]);
    expect(await markers()).toEqual([]);
  });

  it('writes the records of a message whose request ended right after the message was saved', async () => {
    const space = await seedSpace();
    const { author, owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    const scope = scopes.intentScope(space.intentId, space.projectId);
    // What the request leaves behind when it ends after the message write: the
    // marker and the message, and no record. The message has files and no text.
    const createdAt = new Date().toISOString();
    await notifications.markPendingNotification(scope, discussionId, 'dm-crashed-post');
    await query((graph) =>
      createMessageVertex(graph, {
        discussionId,
        scope,
        message: {
          id: 'dm-crashed-post',
          content: '',
          authorId: author,
          authorName: 'Ada Author',
          authorType: 'user',
          mentions: [member],
          attachments: [
            { kind: 'file', filename: 'plan.pdf' },
            { kind: 'file', filename: 'notes.txt' },
          ],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    );

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    const display = { authorName: 'Ada Author', excerpt: 'plan.pdf, notes.txt' };
    expect(await mentionsOf(member)).toMatchObject([{ display }]);
    for (const userId of [owner, viewer]) {
      expect(await replyOf(userId)).toMatchObject({ display, createdAt: Date.parse(createdAt) });
    }
    expect(await recordsOf(author)).toEqual([]);
    expect(await markers()).toEqual([]);
  });

  it('keeps the marker and tries again later while the store keeps failing', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    failStoreWrite = () => true;
    await post(space, discussionId, { id: 'dm-still-failing', content: 'Again' });
    await makeMarkersDue();

    const before = Math.floor(Date.now() / 1000);
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 0, rearmed: 1 });
    const [marker] = await markers();
    expect(marker.attempts).toBe(1);
    expect(marker[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBeGreaterThanOrEqual(
      before + NOTIFICATION_RETRY_BASE_SECONDS,
    );
    expect(marker[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBeLessThanOrEqual(
      before + NOTIFICATION_RETRY_BASE_SECONDS + 5,
    );

    // The second failure waits twice as long; then the store is back.
    await makeMarkersDue();
    await recover();
    const [again] = await markers();
    expect(again.attempts).toBe(2);
    expect(again[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBeGreaterThanOrEqual(
      before + 2 * NOTIFICATION_RETRY_BASE_SECONDS,
    );
    failStoreWrite = () => false;
    await makeMarkersDue();
    await recover();
    expect(await replyOf(space.users.owner)).toMatchObject({
      target: { messageId: 'dm-still-failing' },
    });
    expect(await markers()).toEqual([]);
  });

  it('leaves the writes its time budget does not cover to the recovery pass', async () => {
    const extra = 5;
    const roles = { author: 'owner' };
    for (let i = 0; i < NOTIFICATION_WRITE_CONCURRENCY + extra; i += 1) roles[`m${i}`] = 'member';
    const space = await seedSpace(roles);
    const recipients = Object.values(space.users).filter((id) => id !== space.users.author);
    const discussionId = await openThread(space);

    // The clock of the request jumps past the budget at the first write: the
    // writes that are under way finish, and no further one is started.
    const realNow = Date.now.bind(Date);
    let jump = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + jump);
    failStoreWrite = () => {
      jump = 60_000;
      return false;
    };
    let response;
    try {
      response = await post(space, discussionId, { id: 'dm-out-of-time', content: 'Budget' });
    } finally {
      clock.mockRestore();
    }
    failStoreWrite = () => false;

    expect(response.statusCode).toBe(201);
    const stored = async () => (await Promise.all(recipients.map(recordsOf))).flat();
    expect(await stored()).toHaveLength(NOTIFICATION_WRITE_CONCURRENCY);
    expect(logged(warnLog, 'DiscussionNotificationWritesDeferred')).toEqual([
      {
        event: 'DiscussionNotificationWritesDeferred',
        projectId: space.projectId,
        intentId: space.intentId,
        discussionId,
        messageId: 'dm-out-of-time',
        remaining: extra,
      },
    ]);
    expect(await markers()).toHaveLength(1);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(await stored()).toHaveLength(recipients.length);
    expect(await markers()).toEqual([]);
  }, 60_000);

  it('reports a pass that cannot read the markers, without failing the invocation', async () => {
    failLocksQuery = true;

    expect(await recover()).toEqual({ ok: false });

    expect(logged(errorLog, 'DiscussionNotificationRecoveryFailed')).toEqual([
      { event: 'DiscussionNotificationRecoveryFailed', errorName: 'InjectedStorageFailure' },
    ]);
    expect(logged(infoLog, 'DiscussionNotificationRecoveryCompleted')).toEqual([]);
  });
});

// ─── Redaction ───

describe('records of a message that is redacted', () => {
  const SECRET = 'The secret original text';

  it('takes the message text out of the mention record and the reply records, and keeps the rest of each record', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = { id: 'dm-redacted', content: `${SECRET} @member`, mentions: [member] };
    expect((await post(space, discussionId, body, { name: 'Ada Author' })).statusCode).toBe(201);
    await markRead((await mentionsOf(member))[0]);
    const before = { mention: (await mentionsOf(member))[0], reply: await replyOf(viewer) };
    expect(before.mention.display.excerpt).toContain(SECRET);
    expect(before.mention.readAt).toBeTypeOf('number');
    // The mentioned member is no longer in the space and still has the mention
    // record, as a deleted user has.
    await removeMembership(space.projectId, member);

    expect((await redact(space, discussionId, 'dm-redacted')).statusCode).toBe(200);

    const display = { authorName: 'Ada Author' };
    const displayReplacedAt = expect.any(Number);
    expect(await mentionsOf(member)).toEqual([{ ...before.mention, display, displayReplacedAt }]);
    const reply = await replyOf(viewer);
    expect(reply).toEqual({ ...before.reply, display, displayReplacedAt });
    expect((await replyOf(owner)).display).toEqual(display);
    expect(JSON.stringify(await scanAll(NOTIFICATION_TABLE))).not.toContain(SECRET);
    expect(errorLog).not.toHaveBeenCalled();

    // The marker of the redaction stays for the recovery pass, which takes the
    // text out once more and clears it.
    expect(await markers()).toMatchObject([
      { lockId: `notify-redaction:${discussionId}:dm-redacted`, redaction: true },
    ]);
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(await markers()).toEqual([]);
    expect(await replyOf(viewer)).toEqual(reply);
  });

  it('leaves the reply record of a thread that shows a later reply as it is', async () => {
    const space = await seedSpace();
    const { viewer } = space.users;
    const discussionId = await openThread(space);
    await post(space, discussionId, { id: 'dm-earlier-reply', content: SECRET });
    await post(space, discussionId, { id: 'dm-later-reply', content: 'A later reply' });
    const later = await replyOf(viewer);
    expect(later.occurrenceId).toBe('dm-later-reply');

    expect((await redact(space, discussionId, 'dm-earlier-reply')).statusCode).toBe(200);
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(await replyOf(viewer)).toEqual(later);
  });

  it('answers the redaction when the records cannot be changed, and takes the text out by the recovery pass', async () => {
    const space = await seedSpace();
    const { member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = { id: 'dm-redacted-failing', content: SECRET, mentions: [member] };
    expect((await post(space, discussionId, body, { name: 'Ada Author' })).statusCode).toBe(201);

    failStoreUpdate = true;
    const response = await redact(space, discussionId, 'dm-redacted-failing');
    expect(response.statusCode).toBe(200);
    expect(json(response).redacted).toBe(true);
    expect((await replyOf(viewer)).display.excerpt).toBe(SECRET);
    expect(logged(errorLog, 'DiscussionNotificationWriteFailed')).toMatchObject([
      { kind: 'mention', operation: 'replaceDisplay', failed: 1 },
      { kind: 'reply', operation: 'replaceDisplay', failed: 2 },
    ]);
    expect(everyLogLine()).not.toContain(SECRET);

    // The store still fails at the first pass: the marker is kept.
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 0, rearmed: 1 });

    failStoreUpdate = false;
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(await markers()).toEqual([]);
    expect(JSON.stringify(await scanAll(NOTIFICATION_TABLE))).not.toContain(SECRET);
  });
});

// ─── Quorum answers ───

describe('records of a Quorum answer', () => {
  const startAnswer = async (space, discussionId, requestId) => {
    const response = await ask(space, discussionId, requestId);
    expect(response.statusCode).toBe(202);
    const placeholder = json(response).message;
    expect(placeholder).toMatchObject({ authorType: 'agent', assistStatus: 'running' });
    return placeholder;
  };

  it('creates no record for the placeholder of a running answer, and keeps waiting for the answer', async () => {
    const space = await seedSpace();
    const { author, owner, viewer } = space.users;
    const discussionId = await openThread(space);
    await post(space, discussionId, { id: 'dm-before-answer', content: 'A question' });
    const shown = await replyOf(viewer);

    const placeholder = await startAnswer(space, discussionId, 'assist-request-running');

    expect(await replyOf(viewer)).toEqual(shown);
    expect(await recordsOf(author)).toEqual([]);
    expect(await markers()).toMatchObject([
      { lockId: `notify:${discussionId}:${placeholder.id}`, attempts: 0 },
    ]);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 0, rearmed: 1 });
    expect(await replyOf(viewer)).toEqual(shown);
    expect(await replyOf(owner)).toMatchObject({ target: { messageId: 'dm-before-answer' } });
    expect(await recordsOf(author)).toEqual([]);
    expect(await markers()).toMatchObject([{ attempts: 1 }]);
  });

  it('gives every member, the one who asked included, the reply record of a completed answer', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    const placeholder = await startAnswer(space, discussionId, 'assist-request-complete');
    const completed = await completeAnswer(space, discussionId, placeholder, 'The answer is 42.');

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
    for (const userId of Object.values(space.users)) {
      expect(await replyOf(userId)).toMatchObject({
        eventType: 'discussion.reply',
        projectId: space.projectId,
        intentId: space.intentId,
        target: { discussionId, messageId: placeholder.id },
        display: { authorName: 'Quorum', excerpt: 'The answer is 42.' },
        // The answer counts from the time it was completed.
        createdAt: Date.parse(completed.updatedAt),
      });
      expect(await mentionsOf(userId)).toEqual([]);
    }
    expect(await markers()).toEqual([]);
  });

  it('fills the records of a completed answer after a failed pass', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    const placeholder = await startAnswer(space, discussionId, 'assist-request-recovered');
    await completeAnswer(space, discussionId, placeholder, 'Recovered answer');
    failStoreWrite = () => true;
    await makeMarkersDue();
    await recover();
    for (const userId of Object.values(space.users)) expect(await recordsOf(userId)).toEqual([]);
    expect(await markers()).toMatchObject([{ attempts: 1 }]);

    failStoreWrite = () => false;
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    for (const userId of Object.values(space.users)) {
      expect(await replyOf(userId)).toMatchObject({
        display: { authorName: 'Quorum', excerpt: 'Recovered answer' },
      });
    }
    expect(await markers()).toEqual([]);
  });

  // A runtime from before the completion time was stored leaves the answer
  // with its last update only.
  const dropCompletionTime = (discussionId, placeholder) =>
    g
      .V()
      .has('Discussion', 'id', discussionId)
      .out('HAS_MESSAGE')
      .has('DiscussionMessage', 'id', placeholder.id)
      .properties('assist_completed_at')
      .drop()
      .next();

  it.each([
    ['that stores the completion time', 'assist-request-redacted', undefined],
    [
      'from before the completion time was stored',
      'assist-request-redacted-old',
      dropCompletionTime,
    ],
  ])(
    'keeps a newer reply and a read answer when an answer of a runtime %s is redacted before all of its records are written',
    async (_, requestId, afterCompletion) => {
      const space = await seedSpace();
      const { author, owner, member, viewer } = space.users;
      const discussionId = await openThread(space);
      const placeholder = await startAnswer(space, discussionId, requestId);
      const completed = await completeAnswer(
        space,
        discussionId,
        placeholder,
        'An answer to redact',
      );
      await afterCompletion?.(discussionId, placeholder);
      // The first pass cannot write the record of one member: the marker stays.
      failStoreWrite = (n, command) =>
        command.input.Item.recipientKey === personalRecipientKey(viewer);
      await makeMarkersDue();
      await recover();
      expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 0, rearmed: 1 });
      failStoreWrite = () => false;

      // A member reads the answer and replies; the owner reads that reply.
      await markRead(await replyOf(member));
      const reply = { id: 'dm-after-answer', content: 'A newer reply' };
      expect((await post(space, discussionId, reply, { sub: member })).statusCode).toBe(201);
      await markRead(await replyOf(owner));
      const answer = await replyOf(member);
      expect(answer).toMatchObject({
        occurrenceId: placeholder.id,
        createdAt: Date.parse(completed.updatedAt),
        readAt: expect.any(Number),
      });
      const newer = {
        author: await replyOf(author),
        owner: await replyOf(owner),
        viewer: await replyOf(viewer),
      };
      expect(newer.owner).toMatchObject({
        occurrenceId: 'dm-after-answer',
        readAt: expect.any(Number),
      });

      // A redaction changes the last update of the answer, not the time it was
      // completed: the pass that fills its records must not take it for newer.
      expect((await redact(space, discussionId, placeholder.id)).statusCode).toBe(200);
      await makeMarkersDue();
      expect(await recover()).toEqual({ ok: true });

      expect(await markers()).toEqual([]);
      for (const [short, record] of Object.entries(newer)) {
        expect(await replyOf(space.users[short])).toEqual(record);
      }
      expect(await replyOf(member)).toEqual({
        ...answer,
        display: { authorName: 'Quorum' },
        displayReplacedAt: expect.any(Number),
      });
    },
  );

  it('creates no record for a failed answer and changes none', async () => {
    const space = await seedSpace();
    const { author, viewer } = space.users;
    const discussionId = await openThread(space);
    await post(space, discussionId, { id: 'dm-before-failure', content: 'A question' });
    const shown = await replyOf(viewer);
    const placeholder = await startAnswer(space, discussionId, 'assist-request-failing');
    await completeAnswer(space, discussionId, placeholder, 'Quorum could not answer.', 'failed');

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
    expect(await replyOf(viewer)).toEqual(shown);
    expect(await recordsOf(author)).toEqual([]);
    expect(await markers()).toEqual([]);
  });

  it('creates no record when the runtime refuses the request', async () => {
    agentcoreMock.reset();
    agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime unavailable'));
    const space = await seedSpace();
    const discussionId = await openThread(space);

    const response = await ask(space, discussionId, 'assist-request-refused');
    expect(response.statusCode).toBe(202);
    expect(json(response).message.assistStatus).toBe('failed');

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    for (const userId of Object.values(space.users)) expect(await recordsOf(userId)).toEqual([]);
    expect(await markers()).toEqual([]);
  });

  it('shows an answer that was completed after a member message, in whatever order the records are written', async () => {
    // Order 1: the records of the member message first, then those of the answer.
    const first = await seedSpace();
    const firstThread = await openThread(first);
    const firstAnswer = await startAnswer(first, firstThread, 'assist-request-order-one');
    await post(first, firstThread, { id: 'dm-during-answer', content: 'Meanwhile' });
    expect(await replyOf(first.users.viewer)).toMatchObject({
      target: { messageId: 'dm-during-answer' },
    });
    await completeAnswer(first, firstThread, firstAnswer, 'Answer after the message');
    await makeMarkersDue();
    await recover();
    expect(await replyOf(first.users.viewer)).toMatchObject({
      target: { messageId: firstAnswer.id },
      display: { authorName: 'Quorum', excerpt: 'Answer after the message' },
    });

    // Order 2: the records of the answer first, then those of the member
    // message, whose own writes had failed.
    const second = await seedSpace();
    const secondThread = await openThread(second);
    const secondAnswer = await startAnswer(second, secondThread, 'assist-request-order-two');
    failStoreWrite = () => true;
    await post(second, secondThread, { id: 'dm-written-late', content: 'Meanwhile' });
    failStoreWrite = () => false;
    await completeAnswer(second, secondThread, secondAnswer, 'Answer after the message');
    const [answerMarker, messageMarker] = (await markers()).toSorted(
      (a, b) => a.markedAt - b.markedAt || (a.messageId === secondAnswer.id ? -1 : 1),
    );
    expect(answerMarker.messageId).toBe(secondAnswer.id);
    await changeMarker(answerMarker, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
    await recover();
    expect(await replyOf(second.users.viewer)).toMatchObject({
      target: { messageId: secondAnswer.id },
    });
    await changeMarker(messageMarker, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
    await recover();
    expect(await replyOf(second.users.viewer)).toMatchObject({
      target: { messageId: secondAnswer.id },
      display: { authorName: 'Quorum', excerpt: 'Answer after the message' },
    });
    // The author of the member message is a recipient of the answer.
    expect(await replyOf(second.users.author)).toMatchObject({
      target: { messageId: secondAnswer.id },
    });
    expect(await markers()).toEqual([]);
  });

  it('clears the marker of an answer that never completes', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    const placeholder = await startAnswer(space, discussionId, 'assist-request-abandoned');
    const [marker] = await markers();
    await changeMarker(marker, 'markedAt', marker.markedAt - NOTIFICATION_ASSIST_WAIT_SECONDS - 1);

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
    expect(logged(warnLog, 'DiscussionNotificationAnswerAbandoned')).toEqual([
      {
        event: 'DiscussionNotificationAnswerAbandoned',
        intentId: space.intentId,
        discussionId,
        messageId: placeholder.id,
      },
    ]);
    expect(await markers()).toEqual([]);
    for (const userId of Object.values(space.users)) expect(await recordsOf(userId)).toEqual([]);
  });
});

// ─── Posting is as it was ───

describe('posting with notification records', () => {
  const connect = (connectionId, attributes) =>
    db.doc.send(
      new PutCommand({ TableName: CONNECTIONS_TABLE, Item: { connectionId, ...attributes } }),
    );
  const framesTo = (connectionId) =>
    apiMock
      .commandCalls(PostToConnectionCommand)
      .filter((sent) => sent.args[0].input.ConnectionId === connectionId)
      .map((sent) => JSON.parse(sent.args[0].input.Data));

  it('creates one message and one record per recipient for concurrent requests, and a repeated request keeps a read record read', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = { id: 'dm-sent-twice', content: 'Twice', mentions: [member] };

    const responses = await Promise.all([
      post(space, discussionId, body),
      post(space, discussionId, body),
    ]);

    const statuses = responses.map((response) => response.statusCode);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    for (const status of statuses) expect([200, 201, 409]).toContain(status);
    expect(await threadMessages(space, discussionId)).toHaveLength(1);
    expect(await recordsOf(member)).toHaveLength(1);
    expect(await mentionsOf(member)).toHaveLength(1);
    for (const userId of [owner, viewer]) expect(await recordsOf(userId)).toHaveLength(1);

    await markRead((await mentionsOf(member))[0]);
    await markRead(await replyOf(viewer));
    const readMention = (await mentionsOf(member))[0];
    const readReply = await replyOf(viewer);

    const repeated = await post(space, discussionId, body);
    expect(repeated.statusCode).toBe(200);
    // Even a recovery run for the message changes nothing.
    const marker = await notifications.markPendingNotification(
      scopes.intentScope(space.intentId, space.projectId),
      discussionId,
      'dm-sent-twice',
    );
    await changeMarker(marker, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
    expect(await recover()).toEqual({ ok: true });

    expect(await threadMessages(space, discussionId)).toHaveLength(1);
    expect(await recordsOf(member)).toEqual([readMention]);
    expect(await recordsOf(viewer)).toEqual([readReply]);
    expect(readMention.readAt).toEqual(expect.any(Number));
    expect(readReply.readAt).toEqual(expect.any(Number));
  });

  it('stores the records and keeps one message when the WebSocket delivery fails', async () => {
    vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    await connect(`conn-${member}`, { userId: member, documentId: `intent:${space.intentId}` });
    apiMock.reset();
    apiMock.on(PostToConnectionCommand).rejects(new Error('connection is gone'));

    const response = await post(space, discussionId, {
      id: 'dm-socket-fails',
      content: 'Socket down',
      mentions: [member],
    });

    expect(response.statusCode).toBe(201);
    expect(apiMock.commandCalls(PostToConnectionCommand).length).toBeGreaterThan(0);
    expect(await threadMessages(space, discussionId)).toHaveLength(1);
    expect(await mentionsOf(member)).toHaveLength(1);
    for (const userId of [owner, viewer]) expect(await repliesOf(userId)).toHaveLength(1);
    expect(await markers()).toEqual([]);

    // The connection lookup itself fails: the same holds.
    vi.stubEnv('CONNECTIONS_TABLE', 'connections-table-that-does-not-exist');
    const second = await post(space, discussionId, {
      id: 'dm-lookup-fails',
      content: 'Lookup down',
      mentions: [member],
    });
    expect(second.statusCode).toBe(201);
    expect(await threadMessages(space, discussionId)).toHaveLength(2);
    expect(await mentionsOf(member)).toHaveLength(2);
    expect(await replyOf(viewer)).toMatchObject({ target: { messageId: 'dm-lookup-fails' } });
  });

  it('sends the toast, the thread broadcast and the integration event as before', async () => {
    vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
    vi.stubEnv('NOTIFICATION_EVENT_BUS', 'bus-test');
    const space = await seedSpace();
    const { author, member } = space.users;
    const discussionId = await openThread(space);
    eventsMock.resetHistory();
    await connect(`conn-toast-${member}`, { userId: member });
    await connect(`conn-thread-${space.intentId}`, { documentId: `intent:${space.intentId}` });
    const text = `${'x'.repeat(139)}😀 tail`;

    const response = await post(
      space,
      discussionId,
      { id: 'dm-toast-as-before', content: text, mentions: [member] },
      { name: 'Ada Author' },
    );
    expect(response.statusCode).toBe(201);

    // The toast keeps its own excerpt rule: 140 units, cut where they end.
    expect(framesTo(`conn-toast-${member}`)).toEqual([
      {
        action: 'notification',
        type: 'discussion.mention',
        sprintId: space.intentId,
        discussionId,
        messageId: 'dm-toast-as-before',
        byName: 'Ada Author',
        excerpt: `${text.slice(0, 140)}…`,
      },
    ]);
    expect(framesTo(`conn-thread-${space.intentId}`)).toEqual([
      {
        action: 'discussion.message',
        sprintId: space.intentId,
        discussionId,
        message: json(response),
      },
    ]);
    const events = eventsMock
      .commandCalls(PutEventsCommand)
      .map((sent) => sent.args[0].input.Entries[0]);
    expect(events.map((entry) => entry.DetailType)).toEqual(['discussion.message']);
    expect(JSON.parse(events[0].Detail)).toMatchObject({
      projectId: space.projectId,
      intentId: space.intentId,
      discussionId,
      messageId: 'dm-toast-as-before',
      authorId: author,
      mentions: [member],
    });
    // The record is stored besides the toast, with a well-formed excerpt.
    expect((await mentionsOf(member))[0].display.excerpt).toBe(`${'x'.repeat(139)}…`);
  });

  it('writes a record for each of the other 199 members of a space of 200', async () => {
    const roles = { author: 'owner' };
    for (let i = 1; i < 200; i += 1) roles[`m${i}`] = i % 2 ? 'member' : 'viewer';
    const space = await seedSpace(roles);
    const recipients = Object.values(space.users).filter((id) => id !== space.users.author);
    expect(recipients).toHaveLength(199);
    const discussionId = await openThread(space);

    const response = await post(space, discussionId, { id: 'dm-large-space', content: 'To all' });

    expect(response.statusCode).toBe(201);
    expect(json(response)).toMatchObject({ id: 'dm-large-space', content: 'To all' });
    const records = (await scanAll(NOTIFICATION_TABLE)).filter(
      (record) => record.projectId === space.projectId,
    );
    expect(records).toHaveLength(199);
    expect(new Set(records.map((record) => record.recipientKey))).toEqual(
      new Set(recipients.map(personalRecipientKey)),
    );
    expect(records.every((record) => record.eventType === 'discussion.reply')).toBe(true);
    expect(await recordsOf(space.users.author)).toEqual([]);
    expect(await markers()).toEqual([]);
    expect(errorLog).not.toHaveBeenCalled();
  }, 120_000);

  it('stores no marker and no record when no notification store table is configured', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    vi.stubEnv('NOTIFICATION_STORE_TABLE', undefined);

    const response = await post(space, discussionId, {
      id: 'dm-no-store-table',
      content: 'Hello',
      mentions: [space.users.member],
    });

    expect(response.statusCode).toBe(201);
    expect(await markers()).toEqual([]);
    expect(await recordsOf(space.users.member)).toEqual([]);
    expect(await recover()).toEqual({ ok: false });
    expect(logged(errorLog, 'DiscussionNotificationRecoveryFailed')).toHaveLength(1);
  });

  it('reports a pass without a notification settings table', async () => {
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', undefined);

    expect(await recover()).toEqual({ ok: false });
    expect(logged(errorLog, 'DiscussionNotificationRecoveryFailed')).toHaveLength(1);
  });

  it('stores no marker for a discussion of a v1 sprint', async () => {
    const marker = await notifications.markPendingNotification(
      scopes.sprintScope('nr-sprint-1'),
      'nr-sprint-discussion',
      'dm-sprint-message',
    );

    expect(marker).toBeNull();
    expect(await markers()).toEqual([]);
  });
});

// ─── Notification settings ───

describe('records and the notification settings', () => {
  it('keeps a new record for the retention period the platform has set', async () => {
    const settings = await useOwnSettingsTable();
    await settings.putPlatformSettings({ retentionDays: 14 }, { actorId: 'admin-1' });
    const space = await seedSpace();
    const { owner, member } = space.users;
    const discussionId = await openThread(space);

    await post(space, discussionId, { id: 'dm-kept-14-days', content: 'Hi', mentions: [member] });

    const [mention] = await mentionsOf(member);
    const reply = await replyOf(owner);
    expect(mention.expiresAt - mention.createdAt).toBe(14 * DAY_MS);
    expect(reply.expiresAt - reply.createdAt).toBe(14 * DAY_MS);
    expect(await markers()).toEqual([]);
  });

  it('writes the record of a person who disabled the type: the settings choose channels only', async () => {
    const settings = await useOwnSettingsTable();
    const space = await seedSpace();
    const { owner, member } = space.users;
    await settings.putUserSettings(member, { types: { 'discussion.mention': { enabled: false } } });
    await settings.putUserSettings(owner, { types: { 'discussion.reply': { enabled: false } } });
    const discussionId = await openThread(space);

    await post(space, discussionId, { id: 'dm-disabled-types', content: 'Hi', mentions: [member] });

    expect(await mentionsOf(member)).toHaveLength(1);
    expect(await repliesOf(owner)).toHaveLength(1);
  });

  it('leaves the records to the recovery pass while the retention period cannot be read', async () => {
    await useOwnSettingsTable();
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    failSettingsRead = true;

    const response = await post(space, discussionId, {
      id: 'dm-no-retention-period',
      content: 'Hi',
      mentions: [member],
    });

    expect(response.statusCode).toBe(201);
    for (const userId of [owner, member, viewer]) expect(await recordsOf(userId)).toEqual([]);
    expect(
      logged(errorLog, 'DiscussionNotificationWriteFailed').map(({ kind, operation }) => [
        kind,
        operation,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['mention', 'readRetention'],
        ['reply', 'readRetention'],
      ]),
    );
    expect(await markers()).toHaveLength(1);

    failSettingsRead = false;
    await makeMarkersDue();
    await recover();

    expect(await mentionsOf(member)).toHaveLength(1);
    expect(await repliesOf(owner)).toHaveLength(1);
    expect(await repliesOf(viewer)).toHaveLength(1);
    expect(await markers()).toEqual([]);
  });
});
