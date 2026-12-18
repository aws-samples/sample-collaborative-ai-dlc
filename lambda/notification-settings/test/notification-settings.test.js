// The Notification Settings service (index.js) against DynamoDB Local: the
// settings library and its table are the real ones, with the registered
// notification types and channels.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { seedMembership } from '../../../test/seed-membership.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import {
  cleanup,
  countingClient,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';
import { createNotificationSettingsService, handler } from '../index.js';

const T0 = 1_800_000_000_123;
const USER = '/users/me/notification-settings';
const ADMIN = '/admin/notification-settings';
const PLATFORM_KEY = { pk: 'platform', sk: 'settings' };
const userKey = (userId) => ({ pk: `user#${userId}`, sk: 'settings' });

// The in-app channel needs no set-up: it is configured where nothing is stored.
const IN_APP = {
  id: 'in-app',
  label: 'In-app',
  description: 'A message that appears in the application while you have it open.',
  state: 'configured',
};

// Browser push needs a key pair of the platform (test/web-push.test.js).
const WEB_PUSH = {
  id: 'web-push',
  label: 'Browser push',
  description:
    'A notification of your browser or device, also while the application is closed, on the devices you turned it on for.',
  state: 'not_configured',
};

const DEFAULT_PLATFORM = {
  retentionDays: 30,
  retentionLimits: { minDays: 7, maxDays: 90, defaultDays: 30 },
  channels: [
    IN_APP,
    WEB_PUSH,
    {
      id: 'slack',
      label: 'Slack',
      description: 'Slack app used for notifications.',
      state: 'not_configured',
    },
    {
      id: 'teams',
      label: 'Microsoft Teams',
      description: 'Microsoft Teams bot used for notifications.',
      state: 'not_configured',
    },
  ],
};

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
});
afterAll(cleanup);
beforeEach(async () => {
  await ddb.send(new DeleteCommand({ TableName: tableName, Key: PLATFORM_KEY }));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const person = () => `sub-${randomUUID()}`;
const rawItem = async (Key) =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key, ConsistentRead: true }))).Item;

const setup = (clientOptions = {}) => {
  const client = countingClient(clientOptions);
  const logger = { error: vi.fn(), info: vi.fn() };
  const settings = createNotificationSettings({ ddb: client, tableName, clock: () => T0 });
  return { client, logger, service: createNotificationSettingsService({ settings, logger }) };
};

const respond = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });

// A request of `userId`, who is a platform administrator when `admin` is set.
const call = async (service, userId, httpMethod, path, { admin = false, body } = {}) => {
  const answer = await service(
    {
      httpMethod,
      path,
      body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
      requestContext: {
        authorizer: { claims: { sub: userId, 'cognito:groups': admin ? '[platform-admin]' : '' } },
      },
    },
    respond,
    userId,
  );
  return { status: answer.statusCode, body: JSON.parse(answer.body) };
};

const enabledOf = ({ body }) =>
  Object.fromEntries(body.types.map(({ id, enabled }) => [id, enabled]));

describe('notification settings service: a person', () => {
  it('lists every registered type, enabled and on the in-app channel, for a person who never saved anything', async () => {
    const { service } = setup();

    const answer = await call(service, person(), 'GET', USER);

    expect(answer.status).toBe(200);
    expect(answer.body.channels).toEqual([
      IN_APP,
      WEB_PUSH,
      expect.objectContaining({ id: 'slack', state: 'not_configured' }),
      expect.objectContaining({ id: 'teams', state: 'not_configured' }),
    ]);
    expect(answer.body.types).toEqual([
      expect.objectContaining({
        id: 'discussion.mention',
        label: 'Mentions',
        enabled: true,
        channels: ['in-app'],
      }),
      expect.objectContaining({
        id: 'discussion.reply',
        label: 'Replies',
        enabled: true,
        channels: ['in-app'],
      }),
      expect.objectContaining({
        id: 'gate.question',
        label: 'Questions',
        enabled: true,
        channels: ['in-app'],
      }),
      expect.objectContaining({
        id: 'gate.approval',
        label: 'Gates',
        enabled: true,
        channels: ['in-app'],
      }),
    ]);
    for (const type of answer.body.types) {
      expect(Object.keys(type).toSorted()).toEqual([
        'channels',
        'description',
        'enabled',
        'id',
        'label',
      ]);
    }
  });

  it('saves a choice, answers with what is in force, and shows it again after a reload', async () => {
    const me = person();
    const { service } = setup();

    const saved = await call(service, me, 'PUT', USER, {
      body: { types: { 'discussion.reply': { enabled: false } } },
    });
    const reloaded = await call(setup().service, me, 'GET', USER);

    expect(saved.status).toBe(200);
    expect(enabledOf(saved)).toEqual({
      'discussion.mention': true,
      'discussion.reply': false,
      'gate.question': true,
      'gate.approval': true,
    });
    expect(reloaded.body).toEqual(saved.body);
  });

  it('lets a person take a type off the in-app channel and keeps the type switched on', async () => {
    const me = person();
    const { service } = setup();

    const saved = await call(service, me, 'PUT', USER, {
      body: { types: { 'discussion.reply': { enabled: true, channels: [] } } },
    });
    const reloaded = await call(setup().service, me, 'GET', USER);

    expect(saved.status).toBe(200);
    expect(
      Object.fromEntries(
        reloaded.body.types.map(({ id, enabled, channels }) => [id, { enabled, channels }]),
      ),
    ).toEqual({
      'discussion.mention': { enabled: true, channels: ['in-app'] },
      'discussion.reply': { enabled: true, channels: [] },
      'gate.question': { enabled: true, channels: ['in-app'] },
      'gate.approval': { enabled: true, channels: ['in-app'] },
    });
  });

  it('takes the person from the identity only: nobody reads or changes the settings of another person', async () => {
    const [me, other] = [person(), person()];
    const { service } = setup();
    await call(service, other, 'PUT', USER, {
      body: { types: { 'discussion.mention': { enabled: false } } },
    });

    const mine = await call(service, me, 'GET', USER);
    const named = await call(service, me, 'PUT', USER, {
      body: { userId: other, types: { 'discussion.mention': { enabled: true } } },
    });

    expect(enabledOf(mine)['discussion.mention']).toBe(true);
    expect(named).toEqual({
      status: 400,
      body: { error: 'Invalid notification settings', field: 'settings', reason: 'unknown_field' },
    });
    expect((await rawItem(userKey(other))).types).toEqual({
      'discussion.mention': { enabled: false },
    });
    expect(await rawItem(userKey(me))).toBeUndefined();
  });

  it.each([
    [
      'a type that does not exist',
      { types: { 'discussion.like': { enabled: true } } },
      'types',
      'unknown_type',
    ],
    [
      'a channel that does not exist',
      { types: { 'discussion.reply': { enabled: true, channels: ['mail'] } } },
      'channels',
      'unknown_channel',
    ],
    ['a body that is not JSON', '{"types":', 'body', 'invalid_json'],
    ['no body', undefined, 'body', 'invalid_json'],
  ])('rejects %s with 400 and stores nothing', async (_case, body, field, reason) => {
    const me = person();
    const { service, logger } = setup();

    const answer = await call(service, me, 'PUT', USER, { body });

    expect(answer).toEqual({
      status: 400,
      body: { error: 'Invalid notification settings', field, reason },
    });
    expect(await rawItem(userKey(me))).toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

it('returns 409 without an error log when a platform update conflicts, then allows a retry', async () => {
  const { client, logger, service } = setup();
  const send = client.send;
  let conflict = true;
  client.send = async (command) => {
    if (command instanceof UpdateCommand && conflict) {
      conflict = false;
      throw Object.assign(new Error('Transaction conflict'), {
        name: 'TransactionConflictException',
      });
    }
    return send(command);
  };
  const admin = person();
  const input = { admin: true, body: { retentionDays: 14 } };
  expect(await call(service, admin, 'PUT', ADMIN, input)).toEqual({
    status: 409,
    body: {
      error: 'Notification settings changed. Try again.',
      code: 'NOTIFICATION_SETTINGS_WRITE_CONFLICT',
    },
  });
  expect(logger.error).not.toHaveBeenCalled();
  expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
  expect((await call(service, admin, 'PUT', ADMIN, input)).status).toBe(200);
  expect((await rawItem(PLATFORM_KEY)).retentionDays).toBe(14);
});

describe('notification settings service: the platform', () => {
  it('shows a platform administrator the retention period, its limits and the channels', async () => {
    const { service } = setup();

    expect(await call(service, person(), 'GET', ADMIN, { admin: true })).toEqual({
      status: 200,
      body: DEFAULT_PLATFORM,
    });
  });

  it('lets a platform administrator set the retention period, and records who did', async () => {
    const admin = person();
    const { service, logger } = setup();

    const saved = await call(service, admin, 'PUT', ADMIN, {
      admin: true,
      body: { retentionDays: 45 },
    });
    const reloaded = await call(setup().service, admin, 'GET', ADMIN, { admin: true });

    expect(saved).toEqual({ status: 200, body: { ...DEFAULT_PLATFORM, retentionDays: 45 } });
    expect(reloaded.body.retentionDays).toBe(45);
    expect(await rawItem(PLATFORM_KEY)).toMatchObject({ retentionDays: 45, updatedBy: admin });
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('Notification platform settings changed', {
      event: 'NotificationPlatformSettingsChanged',
      actorId: admin,
      retentionDays: 45,
    });
  });

  it.each([
    ['GET', undefined],
    ['PUT', { retentionDays: 45 }],
  ])(
    'refuses %s for a person who is not a platform administrator, without a request to the table',
    async (httpMethod, body) => {
      const { service, client } = setup();

      const answer = await call(service, person(), httpMethod, ADMIN, { body });

      expect(answer).toEqual({
        status: 403,
        body: { error: 'Platform administrator access required', code: 'PLATFORM_ADMIN_REQUIRED' },
      });
      expect(client.requests).toEqual([]);
      expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
    },
  );

  it('rejects a retention period outside the limits with 400', async () => {
    const { service } = setup();

    const answer = await call(service, person(), 'PUT', ADMIN, {
      admin: true,
      body: { retentionDays: 365 },
    });

    expect(answer).toEqual({
      status: 400,
      body: {
        error: 'Invalid notification settings',
        field: 'retentionDays',
        reason: 'out_of_range',
      },
    });
    expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
  });

  it('answers 409 and changes nothing when the stored settings are of a newer record version', async () => {
    const future = { ...PLATFORM_KEY, recordVersion: 2, retention: { days: 3 } };
    await ddb.send(new PutCommand({ TableName: tableName, Item: future }));
    const { service } = setup();

    const answer = await call(service, person(), 'PUT', ADMIN, {
      admin: true,
      body: { retentionDays: 45 },
    });

    expect(answer).toEqual({
      status: 409,
      body: {
        error: 'These settings were stored by a newer version of the platform',
        code: 'NOTIFICATION_SETTINGS_VERSION_CONFLICT',
      },
    });
    expect(await rawItem(PLATFORM_KEY)).toEqual(future);
  });
});

describe('notification settings service: refused requests and failures', () => {
  it.each([
    ['POST', USER],
    ['DELETE', USER],
    ['POST', ADMIN],
  ])('answers 405 for %s %s', async (httpMethod, path) => {
    const { service, client } = setup();

    expect(await call(service, person(), httpMethod, path, { admin: true })).toEqual({
      status: 405,
      body: { error: 'Method not allowed' },
    });
    expect(client.requests).toEqual([]);
  });

  it.each([
    `${USER}/discussion.reply`,
    '/users/someone/notification-settings',
    '/notification-settings',
  ])('answers 404 for the path %s, which is no route of the service', async (path) => {
    const { service, client } = setup();

    expect(await call(service, person(), 'GET', path, { admin: true })).toEqual({
      status: 404,
      body: { error: 'Not found' },
    });
    expect(client.requests).toEqual([]);
  });

  it('answers 500 without a detail when the table cannot be reached, and logs the operation only', async () => {
    const me = person();
    const { service, logger } = setup({ failing: ['GetCommand'] });

    const answer = await call(service, me, 'GET', USER);

    expect(answer).toEqual({ status: 500, body: { error: 'Internal server error' } });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Notification settings request failed', {
      operation: 'getUser',
      code: 'NOTIFICATION_SETTINGS_STORAGE_FAILURE',
      cause: 'Error',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(me);
  });
});

describe('notification settings handler', () => {
  const event = (httpMethod, path, sub, body) => ({
    httpMethod,
    path,
    headers: { origin: 'https://app.example.com' },
    pathParameters: null,
    queryStringParameters: null,
    requestContext: { authorizer: sub ? { claims: { sub } } : {} },
    body: body === undefined ? null : JSON.stringify(body),
  });

  it.each([
    ['GET', USER],
    ['PUT', USER],
    ['GET', ADMIN],
    ['PUT', ADMIN],
    ['GET', '/projects/space-id/notification-settings'],
    ['PUT', '/projects/space-id/notification-settings'],
  ])('refuses %s %s without an authenticated identity with 401', async (httpMethod, path) => {
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', tableName);

    const answer = await handler(event(httpMethod, path, undefined, { retentionDays: 45 }));

    expect(answer.statusCode).toBe(401);
    expect(JSON.parse(answer.body)).toEqual({ error: 'Unauthorized' });
    expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
  });

  it('answers 500 when the settings table is not configured', async () => {
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', '');

    const answer = await handler(event('GET', USER, person()));

    expect(answer.statusCode).toBe(500);
    expect(JSON.parse(answer.body)).toEqual({ error: 'Notification settings not configured' });
  });

  it('serves the caller from the configured table, and allows the methods of its routes', async () => {
    const me = person();
    vi.stubEnv('CORS_ALLOWED_ORIGINS', 'https://app.example.com');
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', tableName);
    vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');

    const saved = await handler(
      event('PUT', USER, me, { types: { 'discussion.reply': { enabled: false } } }),
    );
    const read = await handler(event('GET', USER, me));
    const denied = await handler(event('GET', ADMIN, me));
    const preflight = await handler(event('OPTIONS', USER, undefined));

    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(read.body)).toEqual(JSON.parse(saved.body));
    expect((await rawItem(userKey(me))).types).toEqual({ 'discussion.reply': { enabled: false } });
    expect(denied.statusCode).toBe(403);
    expect(preflight.statusCode).toBe(200);
    expect(preflight.headers).toMatchObject({
      'Access-Control-Allow-Origin': 'https://app.example.com',
      'Access-Control-Allow-Methods': 'GET,PUT,POST,DELETE,OPTIONS',
    });
  });

  it('never passes a rejected destination to the event logger', async () => {
    const me = person();
    const spaceId = randomUUID();
    await seedMembership(spaceId, me);
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', tableName);
    const logged = vi.spyOn(Logger.prototype, 'logEventIfEnabled').mockImplementation(() => {});
    try {
      const path = `/projects/${spaceId}/notification-settings`;
      const answer = await handler(
        event('PUT', path, me, {
          types: { 'gate.pending': { enabled: true } },
          channels: { slack: { channelId: 'https://example.test/pasted-webhook-marker' } },
        }),
      );
      expect(answer.statusCode).toBe(400);
      expect(logged).toHaveBeenCalledWith(expect.objectContaining({ path }));
      expect(JSON.stringify(logged.mock.calls)).not.toContain('pasted-webhook-marker');
    } finally {
      logged.mockRestore();
    }
  });
});
