// lambda/notification-settings — the Notification Settings service: the
// notification settings of the signed-in person, spaces and the platform, on the
// notification settings table (lambda/shared/notification-settings.js), the
// devices of the signed-in person for browser push
// (lambda/shared/notification-push-devices.js), and the key pair of the
// platform for browser push (lambda/shared/notification-vapid.js). The
// Notifications and Browser push cards in the account settings and the
// Notifications tabs of Platform Admin and Space Settings are its clients.
//
// Routes of the signed-in person:
//   GET /users/me/notification-settings
//     What is in force for the caller: { types, channels }. `types` holds
//     every registered notification type with `enabled` and the `channels`
//     the caller is reached on; `channels` holds every registered channel
//     with its state.
//   PUT /users/me/notification-settings
//     { types: { <type ID>: { enabled, channels? } } } replaces what the caller
//     has chosen and answers as GET does.
//   GET /users/me/notification-devices
//     { publicKey?, devices }: the public key of the platform a browser
//     subscribes with, absent while the platform has no key pair, and the
//     devices of the caller, each as { deviceId, label, createdAt }.
//   POST /users/me/notification-devices
//     { endpoint, keys: { p256dh, auth }, publicKey, label? } registers the
//     push subscription of a browser for the caller and answers with the
//     device. `publicKey` is the key the browser subscribed with.
//   DELETE /users/me/notification-devices/{deviceId}
//     Removes a device of the caller.
//
// Routes of a platform administrator:
//   GET /admin/notification-settings
//     { retentionDays, retentionLimits, channels }. A channel that has
//     settings shows them as `settings`; browser push shows
//     { publicKey, contact, generatedAt, generatedBy }.
//   PUT /admin/notification-settings
//     { retentionDays } sets the period a new notification is kept and answers
//     as GET does.
//   POST /admin/notification-settings/web-push/keys
//     { contact } generates the key pair of the platform for browser push, in
//     place of the one before it, and answers as GET does. The private key is
//     stored as a secret and is in no answer.
//   PUT /admin/notification-settings/web-push
//     { contact } changes the contact the push services are given and answers
//     as GET does.
//   /admin/notification-settings/slack
//     GET reads connection metadata; DELETE disconnects the workspace.
//     PUT /app saves app credentials. POST /authorize, /callback and /check
//     install or check the Slack app. Every route requires a Platform Admin.
//   /admin/notification-settings/teams
//     GET reads the bot set-up; DELETE disconnects it and keeps the
//     credentials. PUT /app saves the bot credentials once Microsoft accepted
//     them; POST /check checks them again. Every route requires a Platform
//     Admin.
//   /users/me/notification-settings/slack
//     GET reads the caller's linked account; DELETE unlinks it.
//     POST /authorize and /callback verify the caller's Slack identity.
//   /users/me/notification-settings/teams
//     GET reads the caller's linked Microsoft account; DELETE unlinks it.
//     POST /authorize and /callback verify it with a Microsoft sign-in.
//   GET /projects/{projectId}/notification-settings
//     { types, channels }, with all shared kinds off by default and only
//     admin-configured providers in channels. Members only.
//   PUT /projects/{projectId}/notification-settings
//     { types?: { <type ID>: { enabled, channels? } }, channels?: { <provider>: { channelId } } }.
//     Replaces types when supplied, updates only named provider destinations,
//     and returns { saved: true }. Space Owners only; providers must be configured.
//
// The person is the authenticated identity of the request and nothing else:
// no path part, query parameter or body field names a person, so nobody reads
// or writes the settings or the devices of somebody else.
//
// Settings choose the channels a notification is delivered on. This function
// sends nothing and writes no notification. No log line holds a key, an
// endpoint or a Slack credential: the body and the query of a request are kept
// out of the event log.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { requirePlatformAdmin } from '../shared/authz.js';
import {
  createNotificationPushDevices,
  notificationDeviceView,
} from '../shared/notification-push-devices.js';
import { NOTIFICATION_CHANNEL_STATES, WEB_PUSH_CHANNEL } from '../shared/notification-registry.js';
import {
  NOTIFICATION_SETTINGS_VALIDATION_ERROR,
  NOTIFICATION_SETTINGS_VERSION_CONFLICT,
  NOTIFICATION_SETTINGS_WRITE_CONFLICT,
  NOTIFICATION_SETTINGS_FORBIDDEN,
  createNotificationSettings,
  notificationSettingsInvalid,
} from '../shared/notification-settings.js';
import {
  createVapidPrivateKeyStore,
  generateVapidKeyPair,
  validVapidContact,
} from '../shared/notification-vapid.js';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import { createSlackClient, SlackSettingsError } from '../shared/slack/client.js';
import { createSlackStore } from '../shared/slack/store.js';
import { createSlackSettings } from './slack.js';
import { createSlackAccountStore } from './slack-account-store.js';
import { createSlackAccountSettings } from './slack-account.js';
import { createTeamsClient, TeamsSettingsError } from '../shared/teams/client.js';
import { createTeamsStore } from '../shared/teams/store.js';
import { createTeamsSettings } from './teams.js';
import { createTeamsAccountStore } from './teams-account-store.js';
import { createTeamsAccountSettings } from './teams-account.js';
import { membershipStore } from '../shared/space-membership.js';

export const NOTIFICATION_PUSH_NOT_CONFIGURED = 'NOTIFICATION_PUSH_NOT_CONFIGURED';
const SLACK_ACCOUNT_ROUTE = /\/users\/me\/notification-settings\/slack(?:\/(authorize|callback))?$/;

const logger = new Logger({ persistentKeys: { component: 'notification-settings' } });

const notConfigured = [
  409,
  {
    error: 'Browser push is not set up on this platform',
    code: NOTIFICATION_PUSH_NOT_CONFIGURED,
  },
];

// The contact of a request that holds a contact and nothing else.
const contactOf = (body) => {
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
  if (fields.some((field) => field !== 'contact')) {
    throw notificationSettingsInvalid('body', 'unknown_field');
  }
  return validVapidContact(body?.contact);
};

// What each route does. A handler gets the authenticated person, the body of
// a write and the parts of the path, and answers with a status and a body.
// `devices` and `privateKeys` give their library when a route asks for it.
const getMine = async ({ settings, userId }) => [200, await settings.getUserSettings(userId)];

const putMine = async ({ settings, userId, body }) => [
  200,
  await settings.putUserSettings(userId, body),
];

const getSpace = async ({ settings, params }) => [200, await settings.getSpaceSettings(params[0])];

const putSpace = async ({ settings, params, body, userId }) => [
  200,
  await settings.putSpaceSettings(params[0], body, { actorId: userId }),
];

const getPlatform = async ({ settings }) => [200, await settings.getPlatformSettings()];

const putPlatform = async ({ settings, userId, body, log }) => {
  const saved = await settings.putPlatformSettings(body, { actorId: userId });
  log.info('Notification platform settings changed', {
    event: 'NotificationPlatformSettingsChanged',
    actorId: userId,
    retentionDays: saved.retentionDays,
  });
  return [200, saved];
};

// The private key is stored before the public key is: a browser is never
// given a public key whose private key was not kept. A device that subscribed
// with the pair before this one is of no use from here on
// (lambda/shared/notification-push-devices.js).
const generatePushKeys = async ({ settings, privateKeys, userId, body, log, clock }) => {
  const contact = contactOf(body);
  const before = await settings.getChannelSettings(WEB_PUSH_CHANNEL);
  const pair = generateVapidKeyPair();
  await privateKeys().put(pair.privateKey);
  const saved = await settings.putChannelSettings(
    WEB_PUSH_CHANNEL,
    {
      state: NOTIFICATION_CHANNEL_STATES.CONFIGURED,
      publicKey: pair.publicKey,
      contact,
      generatedAt: clock(),
      generatedBy: userId,
    },
    { actorId: userId },
  );
  log.info('Notification push key pair generated', {
    event: 'NotificationPushKeysGenerated',
    actorId: userId,
    replaced: Boolean(before.publicKey),
  });
  return [200, saved];
};

const putPushContact = async ({ settings, userId, body, log }) => {
  const contact = contactOf(body);
  const saved = await settings.updateChannelSettings(
    WEB_PUSH_CHANNEL,
    { contact },
    { actorId: userId },
  );
  if (!saved) return notConfigured;
  log.info('Notification push contact changed', {
    event: 'NotificationPushContactChanged',
    actorId: userId,
  });
  return [200, saved];
};

// A device that still holds the key of an earlier pair is not listed: it
// receives nothing, and it is removed with the next registration or
// notification of the person.
const listDevices = async ({ settings, devices, userId }) => {
  const [{ publicKey }, registered] = await Promise.all([
    settings.getChannelSettings(WEB_PUSH_CHANNEL),
    devices().listDevices(userId),
  ]);
  return [
    200,
    {
      ...(publicKey ? { publicKey } : {}),
      devices: registered
        .filter((device) => device.publicKey === publicKey)
        .map(notificationDeviceView),
    },
  ];
};

const registerDevice = async ({ settings, devices, userId, body }) => {
  const { publicKey } = await settings.getChannelSettings(WEB_PUSH_CHANNEL);
  if (!publicKey) return notConfigured;
  return [200, notificationDeviceView(await devices().registerDevice(userId, body, { publicKey }))];
};

const removeDevice = async ({ devices, userId, params }) => {
  await devices().removeDevice(userId, params[0]);
  return [200, { removed: true }];
};

// The end of the path decides the route: the API serves it below a stage.
const ROUTES = [
  {
    path: /\/projects\/([^/]+)\/notification-settings$/,
    space: true,
    GET: getSpace,
    PUT: putSpace,
  },
  { path: /\/users\/me\/notification-settings$/, GET: getMine, PUT: putMine },
  { path: /\/users\/me\/notification-devices$/, GET: listDevices, POST: registerDevice },
  { path: /\/users\/me\/notification-devices\/([^/]+)$/, DELETE: removeDevice },
  { path: /\/admin\/notification-settings$/, admin: true, GET: getPlatform, PUT: putPlatform },
  { path: /\/admin\/notification-settings\/web-push$/, admin: true, PUT: putPushContact },
  { path: /\/admin\/notification-settings\/web-push\/keys$/, admin: true, POST: generatePushKeys },
];

let shared;
const defaults = () => {
  if (!shared) {
    const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    shared = {
      settings: createNotificationSettings({ ddb }),
      devices: createNotificationPushDevices({ ddb }),
    };
  }
  return shared;
};
let sharedPrivateKeys;
const defaultPrivateKeys = () => {
  sharedPrivateKeys ??= createVapidPrivateKeyStore({ ssm: new SSMClient({}) });
  return sharedPrivateKeys;
};

// Slack: the set-up of the Slack app of the platform (./slack.js). Its routes
// answer in their own shape, so they are served ahead of the routes above.
const SLACK_ROUTE = /\/admin\/notification-settings\/slack(?:\/(app|authorize|callback|check))?$/;
let sharedSlack;
let sharedSlackAccount;
const defaultSlackAccount = () => {
  sharedSlackAccount ??= createSlackAccountSettings({
    store: createSlackAccountStore({
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    }),
    platformStore: createSlackStore({
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      secrets: new SecretsManagerClient({}),
      tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
      appSecretId: process.env.SLACK_APP_SECRET_ARN,
      tokenSecretId: process.env.SLACK_TOKEN_SECRET_ARN,
    }),
    client: createSlackClient(),
    redirectUri: process.env.SLACK_ACCOUNT_REDIRECT_URI,
  });
  return sharedSlackAccount;
};
const defaultSlack = () => {
  if (!process.env.SLACK_APP_SECRET_ARN || !process.env.SLACK_TOKEN_SECRET_ARN) {
    throw new SlackSettingsError(
      503,
      'SLACK_NOT_PROVISIONED',
      'Slack setup is not available in this deployment yet.',
    );
  }
  sharedSlack ??= createSlackSettings({
    store: createSlackStore({
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      secrets: new SecretsManagerClient({}),
      tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
      appSecretId: process.env.SLACK_APP_SECRET_ARN,
      tokenSecretId: process.env.SLACK_TOKEN_SECRET_ARN,
    }),
    client: createSlackClient(),
    redirectUri: process.env.SLACK_REDIRECT_URI,
  });
  return sharedSlack;
};
const SLACK_METHODS = {
  'GET ': 'get',
  'PUT app': 'saveApp',
  'POST authorize': 'authorize',
  'POST callback': 'callback',
  'POST check': 'check',
  'DELETE ': 'disconnect',
};

// Microsoft Teams: the set-up of the bot of the platform (./teams.js), served
// like the Slack routes, ahead of the generic ones.
const TEAMS_ROUTE = /\/admin\/notification-settings\/teams(?:\/(app|check))?$/;
const TEAMS_ACCOUNT_ROUTE = /\/users\/me\/notification-settings\/teams(?:\/(authorize|callback))?$/;
const requireTeamsSecret = () => {
  if (!process.env.TEAMS_APP_SECRET_ARN) {
    throw new TeamsSettingsError(
      503,
      'TEAMS_NOT_PROVISIONED',
      'Microsoft Teams setup is not available in this deployment yet.',
    );
  }
};
const defaultTeamsStore = () =>
  createTeamsStore({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    secrets: new SecretsManagerClient({}),
    tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    appSecretId: process.env.TEAMS_APP_SECRET_ARN,
  });
let sharedTeams;
const defaultTeams = () => {
  requireTeamsSecret();
  sharedTeams ??= createTeamsSettings({
    store: defaultTeamsStore(),
    client: createTeamsClient(),
    accountRedirectUri: process.env.TEAMS_ACCOUNT_REDIRECT_URI,
  });
  return sharedTeams;
};
let sharedTeamsAccount;
const defaultTeamsAccount = () => {
  requireTeamsSecret();
  sharedTeamsAccount ??= createTeamsAccountSettings({
    store: createTeamsAccountStore({
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    }),
    platformStore: defaultTeamsStore(),
    client: createTeamsClient(),
    redirectUri: process.env.TEAMS_ACCOUNT_REDIRECT_URI,
  });
  return sharedTeamsAccount;
};
// What a change left, for the log. For the bot, the state and the issue
// code tell an egress outage from wrong credentials (codes from a fixed
// list); for a person, whether their link counts. Never an identity.
const teamsOutcomeOf = (scope, saved) =>
  scope === 'personal'
    ? { connected: saved.connected, available: saved.available }
    : { state: saved.state, issueCode: saved.issue?.code };
const TEAMS_METHODS = {
  'GET ': 'get',
  'PUT app': 'saveApp',
  'POST check': 'check',
  'DELETE ': 'disconnect',
};
const TEAMS_ACCOUNT_METHODS = {
  'GET ': 'get',
  'POST authorize': 'authorize',
  'POST callback': 'callback',
  'DELETE ': 'disconnect',
};

const INVALID_BODY = Symbol('invalid body');
const bodyOf = (event) => {
  try {
    return JSON.parse(event.body ?? '');
  } catch {
    return INVALID_BODY;
  }
};

const settingsErrorResponse = (error, response, log) => {
  switch (error?.code) {
    case NOTIFICATION_SETTINGS_FORBIDDEN:
      return response(403, { error: 'Only Space Owners can change notification settings' });
    case NOTIFICATION_SETTINGS_VALIDATION_ERROR:
      return response(400, {
        error: 'Invalid notification settings',
        field: error.field,
        reason: error.reason,
      });
    case NOTIFICATION_SETTINGS_VERSION_CONFLICT:
      return response(409, {
        error: 'These settings were stored by a newer version of the platform',
        code: error.code,
      });
    case NOTIFICATION_SETTINGS_WRITE_CONFLICT:
      return response(409, {
        error: 'Notification settings changed. Try again.',
        code: error.code,
      });
    default:
      // The library names the operation; the cause may hold values of the
      // request, so only its error name is logged.
      log.error('Notification settings request failed', {
        operation: error?.operation,
        code: error?.code,
        cause: error?.cause?.name,
      });
      return response(500, { error: 'Internal server error' });
  }
};

// Settings and devices default to the notification settings table. Private keys
// default to the browser-push parameter. Slack libraries use the platform secrets.
// The returned function answers one request of the authenticated user.
export const createNotificationSettingsService = ({
  settings,
  devices,
  privateKeys,
  clock = () => Date.now(),
  slack,
  slackAccount,
  teams,
  teamsAccount,
  logger: log,
  memberships = membershipStore,
}) => {
  const handleSlackRequest = async ({ event, response, userId, scope, action }) => {
    if (scope === 'platform') {
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
    }
    const operation = SLACK_METHODS[`${event.httpMethod} ${action ?? ''}`];
    if (!operation) return response(405, { error: 'Method not allowed' });
    try {
      const body = operation === 'get' ? undefined : bodyOf(event);
      if (body === INVALID_BODY) return response(400, { error: 'Invalid JSON body' });
      const library =
        scope === 'personal' ? (slackAccount ?? defaultSlackAccount()) : (slack ?? defaultSlack());
      const saved = await library[operation](body, userId);
      if (!['get', 'authorize'].includes(operation))
        log.info('Slack settings changed', { operation, actorId: userId, scope });
      return response(200, saved);
    } catch (error) {
      if (error instanceof SlackSettingsError)
        return response(error.status, { error: error.message, code: error.code });
      log.error('Slack settings request failed', { operation, cause: error?.name });
      return response(500, { error: 'Could not update Slack settings. Try again.' });
    }
  };

  // The platform scope is the bot, for a Platform Admin; the personal scope
  // is the Microsoft account of the caller.
  const handleTeamsRequest = async ({ event, response, userId, action, scope }) => {
    const isPersonal = scope === 'personal';
    if (!isPersonal) {
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
    }
    const methods = isPersonal ? TEAMS_ACCOUNT_METHODS : TEAMS_METHODS;
    const operation = methods[`${event.httpMethod} ${action ?? ''}`];
    if (!operation) return response(405, { error: 'Method not allowed' });
    try {
      const body = operation === 'get' ? undefined : bodyOf(event);
      if (body === INVALID_BODY) return response(400, { error: 'Invalid JSON body' });
      const library = isPersonal
        ? (teamsAccount ?? defaultTeamsAccount())
        : (teams ?? defaultTeams());
      const saved = await library[operation](body, userId);
      if (!['get', 'authorize'].includes(operation)) {
        log.info('Teams settings changed', {
          operation,
          actorId: userId,
          scope,
          ...teamsOutcomeOf(scope, saved),
        });
      }
      return response(200, saved);
    } catch (error) {
      if (error instanceof TeamsSettingsError) {
        log.warn('Teams settings refused', {
          operation,
          actorId: userId,
          scope,
          code: error.code,
          ...(error.providerCode && { providerCode: error.providerCode }),
        });
        return response(error.status, { error: error.message, code: error.code });
      }
      log.error('Teams settings request failed', { operation, scope, cause: error?.name });
      return response(500, { error: 'Could not update Microsoft Teams settings. Try again.' });
    }
  };

  const spaceAccessError = async ({ spaceId, userId, write }) => {
    if (!spaceId) return;
    const membership = await memberships.get(spaceId, userId);
    if (!membership || (write && membership.membershipRole !== 'owner')) {
      return write
        ? 'Only Space Owners can change notification settings'
        : 'Space membership required';
    }
  };

  const handleSettingsRequest = async ({ event, response, userId, route, params }) => {
    const handle = route[event.httpMethod];
    if (typeof handle !== 'function') return response(405, { error: 'Method not allowed' });
    if (route.admin) {
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
    }
    if (!settings && !process.env.NOTIFICATION_SETTINGS_TABLE) {
      log.error('Notification settings table not configured');
      return response(500, { error: 'Notification settings not configured' });
    }
    const write = event.httpMethod === 'PUT' || event.httpMethod === 'POST';
    const body = write ? bodyOf(event) : undefined;
    if (body === INVALID_BODY) {
      return response(400, {
        error: 'Invalid notification settings',
        field: 'body',
        reason: 'invalid_json',
      });
    }

    try {
      const denied = await spaceAccessError({
        spaceId: route.space ? params[0] : undefined,
        userId,
        write,
      });
      if (denied) return response(403, { error: denied });
      const [status, answer] = await handle({
        settings: settings ?? defaults().settings,
        devices: () => devices ?? defaults().devices,
        privateKeys: () => privateKeys ?? defaultPrivateKeys(),
        userId,
        body,
        params,
        log,
        clock,
      });
      return response(status, answer);
    } catch (error) {
      return settingsErrorResponse(error, response, log);
    }
  };

  return async function handleRequest(event, response, userId) {
    if (!userId) return response(401, { error: 'Unauthorized' });
    const path = event.path || '';
    const personalSlackRoute = SLACK_ACCOUNT_ROUTE.exec(path);
    const slackRoute = personalSlackRoute ?? SLACK_ROUTE.exec(path);
    if (slackRoute) {
      return handleSlackRequest({
        event,
        response,
        userId,
        scope: personalSlackRoute ? 'personal' : 'platform',
        action: slackRoute[1],
      });
    }
    const personalTeamsRoute = TEAMS_ACCOUNT_ROUTE.exec(path);
    const teamsRoute = personalTeamsRoute ?? TEAMS_ROUTE.exec(path);
    if (teamsRoute) {
      return handleTeamsRequest({
        event,
        response,
        userId,
        action: teamsRoute[1],
        scope: personalTeamsRoute ? 'personal' : 'platform',
      });
    }
    let params;
    const route = ROUTES.find(({ path: pattern }) => {
      const match = pattern.exec(path);
      if (match) params = match.slice(1);
      return match;
    });
    if (!route) return response(404, { error: 'Not found' });
    return handleSettingsRequest({ event, response, userId, route, params });
  };
};

const service = createNotificationSettingsService({ logger });

// The body and the query of a request stay out of the event log: the
// subscription of a browser is what a message to it is addressed to and
// encrypted with, the Slack routes carry app credentials and the code of an
// authorization, and the Teams routes carry the client secret of the bot and
// the code of a Microsoft sign-in.
export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  logSafeEventIfEnabled(logger, {
    ...event,
    body: undefined,
    queryStringParameters: undefined,
    multiValueQueryStringParameters: undefined,
    rawQueryString: undefined,
  });
  const response = buildResponse(event, { methods: 'GET,PUT,POST,DELETE,OPTIONS' });
  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  const userId = event.requestContext?.authorizer?.claims?.sub;
  if (!userId) {
    return response(401, { error: 'Unauthorized' });
  }
  return service(event, response, userId);
};
