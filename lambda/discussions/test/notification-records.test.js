import { seedMembership, removeMembership } from '../../../test/seed-membership.js';
// Notifications of intent discussions (notifications.js): a mention record
// per mentioned member and one reply record per member and thread. Runs the
// real handler against the gremlin server and DynamoDB Local, with a locks
// table that has the index of the pending markers. The handler publishes to
// the event bus of the platform; the bus of these tests hands each message it
// takes to the real writer of the notification store
// (lambda/shared/notification-ingest.js) on real tables, so a test reads the
// records a post leads to. A bus failure is injected on that bus; the
// recovery pass is started the way the schedule starts it, through the
// handler.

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
import {
  NOTIFICATION_MESSAGE_FRESH_SECONDS,
  createNotificationIngest,
} from '../../shared/notification-ingest.js';
import {
  NOTIFICATION_REQUEST_DETAIL_TYPE,
  NOTIFICATION_REQUEST_SOURCE,
} from '../../shared/notification-publisher.js';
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
  NOTIFICATION_REDACTION_REPEAT_SECONDS,
  NOTIFICATION_RETRY_BASE_SECONDS,
  PENDING_NOTIFICATIONS_INDEX,
  PENDING_NOTIFICATION_ATTRIBUTE,
  PENDING_NOTIFICATION_DUE_ATTRIBUTE,
} from '../constants.js';

const PARTITION = 'discussions-notification-records';
const LOCKS_TABLE = 'discussion-locks-notification-records';
const READ_STATE_TABLE = 'discussion-read-state-notification-records';
const CONNECTIONS_TABLE = 'connections-notification-records';
const PROCESS_TABLE = 'v2-process-notification-records';
const BUS_NAME = 'platform-test-events';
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
let writer;
let NOTIFICATION_TABLE;
let SETTINGS_TABLE;
let errorLog;
let warnLog;
let infoLog;
let run = 0;

// The event bus of the tests. `busDown` fails every send of notification
// requests, and with `busSilent` such a send is never answered; `busRefuses`
// decides for each message whether the bus reports it as not taken. A message
// the bus takes is handed to the writer at once, as the rule of the bus does,
// with the time the bus took it. `busMessages` holds the messages the bus
// took within a test, and `writerFailures` what the writer rejected; no test
// expects one. The integration events of the service go to the same client
// with another source; the bus takes them and hands them to nobody.
let busDown = false;
let busSilent = false;
let busRefuses = () => false;
let busMessages = [];
let writerFailures = [];
// Fails the marker query of the handler.
let failLocksQuery = false;

const injectedFailure = (name = 'InjectedStorageFailure') =>
  Object.assign(new Error('injected failure'), { name });

const isRequest = ({ Source }) => Source === NOTIFICATION_REQUEST_SOURCE;

const takeOnBus = async ({ Entries }) => {
  if (!Entries.every(isRequest)) return { FailedEntryCount: 0 };
  if (busDown) throw injectedFailure('InjectedBusFailure');
  if (busSilent) return new Promise(() => {});
  const taken = [];
  for (const { EventBusName, DetailType, Detail } of Entries) {
    expect(EventBusName).toBe(BUS_NAME);
    expect(DetailType).toBe(NOTIFICATION_REQUEST_DETAIL_TYPE);
    const message = JSON.parse(Detail);
    if (busRefuses(message)) {
      taken.push({ ErrorCode: 'InternalFailure' });
      continue;
    }
    taken.push({ EventId: `event-${busMessages.length}` });
    busMessages.push(message);
    try {
      await writer.ingest(message, { publishedAt: Date.now() });
    } catch (error) {
      writerFailures.push(error);
    }
  }
  return { FailedEntryCount: taken.filter((entry) => entry.ErrorCode).length, Entries: taken };
};

// The sends of notification requests within a test: what was sent, and the
// options the client got with it.
const requestSendCalls = () =>
  eventsMock
    .commandCalls(PutEventsCommand)
    .map((sent) => ({ input: sent.args[0].input, options: sent.args[1] }))
    .filter(({ input }) => input.Entries.every(isRequest));
const requestSends = () => requestSendCalls().map(({ input }) => input);

beforeAll(async () => {
  vi.stubEnv('GREMLIN_PARTITION', PARTITION);
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
  vi.stubEnv('LOCKS_TABLE', LOCKS_TABLE);
  vi.stubEnv('READ_STATE_TABLE', READ_STATE_TABLE);
  vi.stubEnv('NOTIFICATION_REQUEST_BUS', BUS_NAME);
  NOTIFICATION_TABLE = await createNotificationTable();
  SETTINGS_TABLE = await createNotificationSettingsTable();
  writer = createNotificationIngest({
    ddb: tableDdb,
    storeTableName: NOTIFICATION_TABLE,
    settingsTableName: SETTINGS_TABLE,
  });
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
    if (table === LOCKS_TABLE && name === 'QueryCommand' && failLocksQuery) {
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

// Makes the marker of a redaction as old as it is when its requests are
// published for the last time, and due.
const makeRedactionRepeatDue = async () => {
  for (const marker of await markers()) {
    await changeMarker(marker, 'markedAt', marker.markedAt - NOTIFICATION_REDACTION_REPEAT_SECONDS);
    await changeMarker(marker, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
  }
};

beforeEach(async () => {
  for (const marker of await markers()) {
    await db.doc.send(
      new DeleteCommand({ TableName: LOCKS_TABLE, Key: { lockId: marker.lockId } }),
    );
  }
  busDown = false;
  busSilent = false;
  busRefuses = () => false;
  busMessages = [];
  writerFailures = [];
  failLocksQuery = false;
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
  eventsMock.on(PutEventsCommand).callsFake(takeOnBus);
});

afterEach(() => {
  expect(writerFailures).toEqual([]);
  vi.stubEnv('NOTIFICATION_REQUEST_BUS', BUS_NAME);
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

// What a post leaves behind when its request ends right after the message was
// saved (a crash, the timeout of the function): the marker and the message,
// and nothing on the bus. Resolves to the time the message was created.
const leavePostUnpublished = async (space, discussionId, message) => {
  const scope = scopes.intentScope(space.intentId, space.projectId);
  const createdAt = new Date().toISOString();
  await notifications.markPendingNotification(scope, discussionId, message.id);
  await query((graph) =>
    createMessageVertex(graph, {
      discussionId,
      scope,
      message: {
        content: '',
        authorId: space.users.author,
        authorName: 'Ada Author',
        authorType: 'user',
        mentions: [],
        createdAt,
        updatedAt: createdAt,
        ...message,
      },
    }),
  );
  return createdAt;
};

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

// Removes the records of these people: as if the writer had not written them.
const forgetRecordsOf = async (...userIds) => {
  for (const userId of userIds) {
    for (const { recipientKey, notificationId } of await recordsOf(userId)) {
      await tableDdb.send(
        new DeleteCommand({ TableName: NOTIFICATION_TABLE, Key: { recipientKey, notificationId } }),
      );
    }
  }
};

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

// ─── A bus that does not take the notifications, and the recovery pass ───

describe('a bus that does not take the notifications', () => {
  it('answers the post as always, keeps one message, gives the notifications up, and logs that without text or names', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    busDown = true;

    const response = await post(
      space,
      discussionId,
      { id: 'dm-bus-is-down', content: 'A text nobody may log', mentions: [member] },
      { name: 'Ada Unloggable' },
    );

    expect(response.statusCode).toBe(201);
    expect(json(response)).toMatchObject({
      id: 'dm-bus-is-down',
      content: 'A text nobody may log',
      authorId: space.users.author,
      authorName: 'Ada Unloggable',
      mentions: [member],
      discussionId,
    });
    expect(await threadMessages(space, discussionId)).toHaveLength(1);
    for (const userId of [owner, member, viewer]) expect(await recordsOf(userId)).toEqual([]);

    // One entry, with what is needed to find the message: the mention and
    // the reply are two messages the bus did not take.
    expect(logged(errorLog, 'DiscussionNotificationPublishFailed')).toEqual([
      {
        event: 'DiscussionNotificationPublishFailed',
        projectId: space.projectId,
        intentId: space.intentId,
        discussionId,
        messageId: 'dm-bus-is-down',
        operation: 'publish',
        rejected: false,
        dropped: true,
        errorName: 'NotificationPublishError',
        errorCode: 'NOTIFICATION_PUBLISH_FAILURE',
        failed: 2,
        causeName: 'InjectedBusFailure',
      },
    ]);
    const lines = everyLogLine();
    expect(lines).not.toContain('A text nobody may log');
    expect(lines).not.toContain('nobody may log');
    expect(lines).not.toContain('Ada Unloggable');

    // No marker is left: nothing publishes the notifications later.
    expect(await markers()).toEqual([]);
    busDown = false;
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 0 });
    for (const userId of [owner, member, viewer]) expect(await recordsOf(userId)).toEqual([]);
  });

  // The bus takes the request and never answers it. Without a deadline that
  // ends the publish, the post would wait until the function times out and
  // the author would see a failure for a message that is saved.
  it('answers the post at the deadline of the publish when the bus never answers, and leaves no marker', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    busSilent = true;

    const response = await post(space, discussionId, {
      id: 'dm-bus-is-silent',
      content: 'Hello',
      mentions: [member],
    });

    expect(response.statusCode).toBe(201);
    expect(json(response)).toMatchObject({ id: 'dm-bus-is-silent', content: 'Hello' });
    expect(await threadMessages(space, discussionId)).toHaveLength(1);
    // The one send got the signal of the deadline, which ended it.
    const sends = requestSendCalls();
    expect(sends).toHaveLength(1);
    expect(sends[0].options.abortSignal.aborted).toBe(true);
    expect(logged(errorLog, 'DiscussionNotificationPublishFailed')).toMatchObject([
      {
        operation: 'publish',
        messageId: 'dm-bus-is-silent',
        dropped: true,
        failed: 2,
        causeName: 'TimeoutError',
      },
    ]);
    expect(await markers()).toEqual([]);
    for (const userId of [owner, member, viewer]) expect(await recordsOf(userId)).toEqual([]);
  });

  // A pass that runs out of time leaves the due markers to the next one, so
  // they wait longer than their delay: the completion line says so, for the
  // alarm of a pass that keeps falling behind.
  it('says when the recovery pass stops with due markers left, and leaves them to the next pass', async () => {
    const space = await seedSpace();
    const { member } = space.users;
    const discussionId = await openThread(space);
    for (const id of ['dm-behind-1', 'dm-behind-2']) {
      await leavePostUnpublished(space, discussionId, { id, content: 'Later', mentions: [member] });
    }

    // 10 seconds left in the function is no time at all for the pass. With
    // no marker due, nothing is left behind.
    const outOfTime = { getRemainingTimeInMillis: () => 10_000 };
    expect(await handler({ source: 'discussion-notification-recovery' }, outOfTime)).toEqual({
      ok: true,
    });
    expect(lastRecoverySummary()).toMatchObject({ due: 0, behind: false });
    expect(await markers()).toHaveLength(2);

    await makeMarkersDue();
    expect(await handler({ source: 'discussion-notification-recovery' }, outOfTime)).toEqual({
      ok: true,
    });
    expect(lastRecoverySummary()).toEqual({
      event: 'DiscussionNotificationRecoveryCompleted',
      due: 0,
      cleared: 0,
      rearmed: 0,
      behind: true,
    });
    expect(await markers()).toHaveLength(2);
    expect(await mentionsOf(member)).toEqual([]);

    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 2, cleared: 2, rearmed: 0, behind: false });
    expect(await markers()).toEqual([]);
    expect(await mentionsOf(member)).toHaveLength(2);
  });

  // The case of a bus that does not answer: each publish waits for its
  // deadline, and the pass stops after the markers it had time for.
  it('says the pass is behind when a bus that does not answer stops it after one marker', async () => {
    const space = await seedSpace();
    const { member } = space.users;
    const discussionId = await openThread(space);
    for (const id of ['dm-slow-1', 'dm-slow-2']) {
      await leavePostUnpublished(space, discussionId, { id, content: 'Later', mentions: [member] });
    }
    await makeMarkersDue();
    busSilent = true;

    // 1 second of budget: the first publish waits 3 seconds for its deadline.
    const oneSecond = { getRemainingTimeInMillis: () => 11_000 };
    expect(await handler({ source: 'discussion-notification-recovery' }, oneSecond)).toEqual({
      ok: true,
    });
    // The publish of a new notification that the bus did not answer is given
    // up, so its marker is cleared; the other marker is left to the next pass.
    expect(lastRecoverySummary()).toEqual({
      event: 'DiscussionNotificationRecoveryCompleted',
      due: 1,
      cleared: 1,
      rearmed: 0,
      behind: true,
    });
    expect(await markers()).toHaveLength(1);
  });

  it('fills every record of a message whose request ended before it published, by the recovery pass, and gives the same records when the pass runs twice', async () => {
    const space = await seedSpace();
    const { author, owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    await leavePostUnpublished(space, discussionId, {
      id: 'dm-recovered-all',
      content: 'Recovered',
      mentions: [member],
    });

    // The marker of the post is due after its delay, and does not expire.
    const [marker, ...rest] = await markers();
    expect(rest).toEqual([]);
    expect(marker).toMatchObject({
      lockId: `notify:${discussionId}:dm-recovered-all`,
      intentId: space.intentId,
      discussionId,
      messageId: 'dm-recovered-all',
      attempts: 0,
    });
    expect(marker[PENDING_NOTIFICATION_DUE_ATTRIBUTE] - marker.markedAt).toBe(
      NOTIFICATION_MARKER_DELAY_SECONDS,
    );
    expect(marker.expiresAt).toBeUndefined();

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
    const again = await notifications.markPendingNotification(
      scopes.intentScope(space.intentId, space.projectId),
      discussionId,
      'dm-recovered-all',
    );
    await changeMarker(again, PENDING_NOTIFICATION_DUE_ATTRIBUTE, 0);
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1 });
    const byKey = (a, b) =>
      `${a.recipientKey}${a.notificationId}`.localeCompare(`${b.recipientKey}${b.notificationId}`);
    expect((await scanAll(NOTIFICATION_TABLE)).toSorted(byKey)).toEqual(before.toSorted(byKey));
    expect(await markers()).toEqual([]);
  });

  it('gives up the part the bus did not take, and publishes everything again for a marker that is left, keeping a read record read', async () => {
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
    // The bus takes the mention and not the replies.
    busRefuses = (message) => message.eventType === 'discussion.reply';
    const response = await post(space, discussionId, {
      id: 'dm-half-written',
      content: 'Half',
      mentions: [space.users.mentioned],
    });
    expect(response.statusCode).toBe(201);
    busRefuses = () => false;

    // The mention is stored, the replies are given up, and no marker is left.
    const written = (await Promise.all(recipients.map(recordsOf))).flat();
    expect(written).toHaveLength(1);
    await markRead(written[0]);
    const read = await getRawItem(NOTIFICATION_TABLE, written[0]);
    expect(read.readAt).toEqual(expect.any(Number));
    expect(logged(errorLog, 'DiscussionNotificationPublishFailed')).toMatchObject([
      { operation: 'publish', dropped: true, failed: 1 },
    ]);
    expect(await markers()).toEqual([]);

    // A request that ends between two sends leaves the same records and its
    // marker: the pass publishes everything again.
    await notifications.markPendingNotification(
      scopes.intentScope(space.intentId, space.projectId),
      discussionId,
      'dm-half-written',
    );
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
    // The record that was stored before the failure is as it was.
    const after = (await Promise.all(recipients.map(recordsOf))).flat();
    expect(after).toContainEqual(read);
    expect(await markers()).toEqual([]);
  });

  it('writes no record for a member who left the space before the recovery pass', async () => {
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    await leavePostUnpublished(space, discussionId, {
      id: 'dm-member-leaves',
      content: 'Hello',
      mentions: [member],
    });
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
    await leavePostUnpublished(space, discussionId, body);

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
    await leavePostUnpublished(space, discussionId, { id: 'dm-gone-message', content: 'Gone' });
    await g.V().has('DiscussionMessage', 'id', 'dm-gone-message').drop().next();

    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
    expect(await recordsOf(space.users.owner)).toEqual([]);
    expect(await markers()).toEqual([]);
  });

  it('writes the records of a message with files and no text, with the time the message was created', async () => {
    const space = await seedSpace();
    const { author, owner, member, viewer } = space.users;
    const discussionId = await openThread(space);
    const createdAt = await leavePostUnpublished(space, discussionId, {
      id: 'dm-crashed-post',
      mentions: [member],
      attachments: [
        { kind: 'file', filename: 'plan.pdf' },
        { kind: 'file', filename: 'notes.txt' },
      ],
    });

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
  const replacements = () => busMessages.filter((message) => message.action === 'replace-display');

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
    // The requests of the redaction hold the source event, the display content
    // without the text and, for the reply, the message the record must show.
    expect(replacements()).toEqual([
      {
        version: 1,
        action: 'replace-display',
        eventType: 'discussion.mention',
        sourceEventId: `discussion.mention:${discussionId}:dm-redacted`,
        display,
        recipients: [member],
      },
      {
        version: 1,
        action: 'replace-display',
        eventType: 'discussion.reply',
        sourceEventId: `discussion.reply:${discussionId}`,
        occurrenceId: 'dm-redacted',
        display,
        recipients: expect.arrayContaining([owner, viewer]),
      },
    ]);

    // The marker of the redaction stays until its requests are published once
    // more, after the time a request from before the redaction can take.
    const [marker] = await markers();
    expect(marker).toMatchObject({
      lockId: `notify-redaction:${discussionId}:dm-redacted`,
      redaction: true,
      attempts: 0,
    });
    expect(marker[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBe(
      marker.markedAt + NOTIFICATION_REDACTION_REPEAT_SECONDS,
    );
    await makeRedactionRepeatDue();
    expect(await recover()).toEqual({ ok: true });
    expect(await markers()).toEqual([]);
    expect(replacements()).toHaveLength(4);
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
    await makeRedactionRepeatDue();
    expect(await recover()).toEqual({ ok: true });

    expect(await replyOf(viewer)).toEqual(later);
    expect(await markers()).toEqual([]);
  });

  it('takes the text out again when a request from before the redaction is written after it', async () => {
    const space = await seedSpace();
    const { member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = { id: 'dm-late-request', content: SECRET, mentions: [member] };
    expect((await post(space, discussionId, body, { name: 'Ada Author' })).statusCode).toBe(201);
    // The bus took the requests of the post, and the writer has not written
    // the records of these two people when the message is redacted.
    const early = [...busMessages];
    await forgetRecordsOf(member, viewer);

    expect((await redact(space, discussionId, 'dm-late-request')).statusCode).toBe(200);
    for (const message of early) await writer.ingest(message, { publishedAt: Date.now() });
    expect((await mentionsOf(member))[0].display.excerpt).toBe(SECRET);
    expect((await replyOf(viewer)).display.excerpt).toBe(SECRET);

    // A pass before the repeat time keeps the marker, whatever makes it run.
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 0, rearmed: 1 });
    const [marker] = await markers();
    expect(marker[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBe(
      marker.markedAt + NOTIFICATION_REDACTION_REPEAT_SECONDS,
    );
    expect(marker.attempts).toBe(0);

    await makeRedactionRepeatDue();
    expect(await recover()).toEqual({ ok: true });

    const display = { authorName: 'Ada Author' };
    expect((await mentionsOf(member))[0].display).toEqual(display);
    expect((await replyOf(viewer)).display).toEqual(display);
    expect(JSON.stringify(await scanAll(NOTIFICATION_TABLE))).not.toContain(SECRET);
    expect(await markers()).toEqual([]);
  });

  it('does not bring the text back when a request from before the redaction was given up and is handled after the last replacement', async () => {
    const space = await seedSpace();
    const { member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = { id: 'dm-dead-letter', content: SECRET, mentions: [member] };
    expect((await post(space, discussionId, body, { name: 'Ada Author' })).statusCode).toBe(201);
    // The writer gave the requests of the post up: they are in the
    // dead-letter queue, and these two people have no record.
    const givenUp = [...busMessages];
    await forgetRecordsOf(member, viewer);

    expect((await redact(space, discussionId, 'dm-dead-letter')).statusCode).toBe(200);
    await makeRedactionRepeatDue();
    expect(await recover()).toEqual({ ok: true });
    expect(await markers()).toEqual([]);

    // The function is invoked with the events of the queue, which are older
    // by then than the writer stores a request with its excerpt.
    const publishedAt = Date.now() - (NOTIFICATION_MESSAGE_FRESH_SECONDS + 1) * 1000;
    for (const message of givenUp) await writer.ingest(message, { publishedAt });

    const display = { authorName: 'Ada Author' };
    expect((await mentionsOf(member))[0].display).toEqual(display);
    expect((await replyOf(viewer)).display).toEqual(display);
    expect(JSON.stringify(await scanAll(NOTIFICATION_TABLE))).not.toContain(SECRET);
  });

  it('answers the redaction when the bus does not take the requests, keeps trying while the bus fails, and takes the text out by the recovery pass', async () => {
    const space = await seedSpace();
    const { member, viewer } = space.users;
    const discussionId = await openThread(space);
    const body = { id: 'dm-redacted-failing', content: SECRET, mentions: [member] };
    expect((await post(space, discussionId, body, { name: 'Ada Author' })).statusCode).toBe(201);

    busDown = true;
    const response = await redact(space, discussionId, 'dm-redacted-failing');
    expect(response.statusCode).toBe(200);
    expect(json(response).redacted).toBe(true);
    expect((await replyOf(viewer)).display.excerpt).toBe(SECRET);
    // The requests of a redaction are not given up.
    expect(logged(errorLog, 'DiscussionNotificationPublishFailed')).toMatchObject([
      { operation: 'publish', rejected: false, dropped: false, messageId: 'dm-redacted-failing' },
    ]);
    expect(everyLogLine()).not.toContain(SECRET);
    // The marker is due as the marker of a post is: the pass does not wait
    // for the repeat time to publish for the first time.
    const [first] = await markers();
    expect(first[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBe(
      first.markedAt + NOTIFICATION_MARKER_DELAY_SECONDS,
    );

    // The bus still fails at the first pass: the marker is kept, and is due
    // again after the first delay.
    await makeMarkersDue();
    const before = Math.floor(Date.now() / 1000);
    expect(await recover()).toEqual({ ok: true });
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 0, rearmed: 1 });
    const [failed] = await markers();
    expect(failed.attempts).toBe(1);
    expect(failed[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBeGreaterThanOrEqual(
      before + NOTIFICATION_RETRY_BASE_SECONDS,
    );
    expect(failed[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBeLessThanOrEqual(
      before + NOTIFICATION_RETRY_BASE_SECONDS + 5,
    );

    // The second failure waits twice as long; then the bus is back.
    await makeMarkersDue();
    await recover();
    const [again] = await markers();
    expect(again.attempts).toBe(2);
    expect(again[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBeGreaterThanOrEqual(
      before + 2 * NOTIFICATION_RETRY_BASE_SECONDS,
    );

    busDown = false;
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });
    expect(JSON.stringify(await scanAll(NOTIFICATION_TABLE))).not.toContain(SECRET);
    // That was before the repeat time: the marker stays for the last publish.
    const [kept] = await markers();
    expect(kept[PENDING_NOTIFICATION_DUE_ATTRIBUTE]).toBe(
      kept.markedAt + NOTIFICATION_REDACTION_REPEAT_SECONDS,
    );
    await makeRedactionRepeatDue();
    expect(await recover()).toEqual({ ok: true });
    expect(await markers()).toEqual([]);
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

  it('gives up the records of a completed answer when the bus does not take them in the recovery pass', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    const placeholder = await startAnswer(space, discussionId, 'assist-request-given-up');
    await completeAnswer(space, discussionId, placeholder, 'An answer nobody is told about');
    busDown = true;
    await makeMarkersDue();
    expect(await recover()).toEqual({ ok: true });

    // The pass publishes once as well: the marker is cleared, not made due again.
    expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
    expect(logged(errorLog, 'DiscussionNotificationPublishFailed')).toMatchObject([
      { operation: 'publish', messageId: placeholder.id, dropped: true },
    ]);
    expect(await markers()).toEqual([]);

    busDown = false;
    expect(await recover()).toEqual({ ok: true });
    for (const userId of Object.values(space.users)) expect(await recordsOf(userId)).toEqual([]);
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
    'keeps a newer reply and a read answer when an answer of a runtime %s is redacted before its requests are published for the last time',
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
      // The first pass publishes the requests and ends before it clears the
      // marker: the records are written and the marker stays.
      await makeMarkersDue();
      await recover();
      expect(lastRecoverySummary()).toMatchObject({ due: 1, cleared: 1, rearmed: 0 });
      await notifications.markPendingNotification(
        scopes.intentScope(space.intentId, space.projectId),
        discussionId,
        placeholder.id,
      );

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
      // completed: the pass that publishes its requests again must not give a
      // newer time for it.
      expect((await redact(space, discussionId, placeholder.id)).statusCode).toBe(200);
      await makeRedactionRepeatDue();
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
    // message, whose request ended before it published.
    const second = await seedSpace();
    const secondThread = await openThread(second);
    const secondAnswer = await startAnswer(second, secondThread, 'assist-request-order-two');
    await leavePostUnpublished(second, secondThread, {
      id: 'dm-written-late',
      content: 'Meanwhile',
    });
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

  it('sends the thread broadcast and the integration event as before, and no event of its own to the mentioned member', async () => {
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

    // A mention reaches the open application of the member as a notification
    // on the in-app channel (lambda/notification-delivery), from the record.
    expect(framesTo(`conn-toast-${member}`)).toEqual([]);
    expect(framesTo(`conn-thread-${space.intentId}`)).toEqual([
      {
        action: 'discussion.message',
        sprintId: space.intentId,
        discussionId,
        message: json(response),
      },
    ]);
    // The integration event is one event of its own, besides the requests.
    const events = eventsMock
      .commandCalls(PutEventsCommand)
      .flatMap((sent) => sent.args[0].input.Entries)
      .filter((entry) => !isRequest(entry));
    expect(events.map((entry) => entry.DetailType)).toEqual(['discussion.message']);
    expect(events[0].EventBusName).toBe('bus-test');
    expect(JSON.parse(events[0].Detail)).toMatchObject({
      projectId: space.projectId,
      intentId: space.intentId,
      discussionId,
      messageId: 'dm-toast-as-before',
      authorId: author,
      mentions: [member],
    });
    // The record is stored with a well-formed excerpt.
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
    // One send to the bus: two messages of at most 100 people.
    expect(requestSends()).toHaveLength(1);
    expect(busMessages.map(({ recipients: people }) => people.length)).toEqual([100, 99]);
    expect(await markers()).toEqual([]);
    expect(errorLog).not.toHaveBeenCalled();
  }, 120_000);

  it('stores no marker and publishes nothing when no bus is configured', async () => {
    const space = await seedSpace();
    const discussionId = await openThread(space);
    vi.stubEnv('NOTIFICATION_REQUEST_BUS', undefined);

    const response = await post(space, discussionId, {
      id: 'dm-no-bus-configured',
      content: 'Hello',
      mentions: [space.users.member],
    });

    expect(response.statusCode).toBe(201);
    expect(await markers()).toEqual([]);
    expect(requestSends()).toEqual([]);
    expect(await recordsOf(space.users.member)).toEqual([]);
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

describe('notifications and the notification settings', () => {
  it('gives no record to a member who switched the type off, and from the next message on when it is switched on again', async () => {
    const settings = createNotificationSettings({ ddb: tableDdb, tableName: SETTINGS_TABLE });
    const space = await seedSpace();
    const { owner, member, viewer } = space.users;
    await settings.putUserSettings(member, { types: { 'discussion.mention': { enabled: false } } });
    await settings.putUserSettings(owner, { types: { 'discussion.reply': { enabled: false } } });
    const discussionId = await openThread(space);

    const response = await post(space, discussionId, {
      id: 'dm-switched-off',
      content: 'Hi',
      mentions: [member],
    });

    expect(response.statusCode).toBe(201);
    // The handler publishes for every member; the writer leaves two of them out.
    expect(busMessages.map(({ eventType, recipients: people }) => [eventType, people])).toEqual([
      ['discussion.mention', [member]],
      ['discussion.reply', expect.arrayContaining([owner, viewer])],
    ]);
    expect(await recordsOf(member)).toEqual([]);
    expect(await recordsOf(owner)).toEqual([]);
    expect(await replyOf(viewer)).toMatchObject({ target: { messageId: 'dm-switched-off' } });
    expect(await markers()).toEqual([]);

    await settings.putUserSettings(owner, { types: { 'discussion.reply': { enabled: true } } });
    await post(space, discussionId, { id: 'dm-switched-on', content: 'Again' });

    expect(await replyOf(owner)).toMatchObject({ target: { messageId: 'dm-switched-on' } });
    // A mention that was switched off is not written later: the member has the
    // reply of the second message only.
    expect(await mentionsOf(member)).toEqual([]);
    expect(await replyOf(member)).toMatchObject({ target: { messageId: 'dm-switched-on' } });
  });
});
