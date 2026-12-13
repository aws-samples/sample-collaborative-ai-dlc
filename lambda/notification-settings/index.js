// lambda/notification-settings — the Notification Settings service: the
// notification settings of the signed-in person and of the platform, on the
// notification settings table (lambda/shared/notification-settings.js). The
// Notifications card in the account settings and the Notifications tab of
// Platform Admin are its clients.
//
// Routes:
//   GET /users/me/notification-settings
//     What is in force for the caller: { types, channels }. `types` holds
//     every registered notification type with `enabled` and the `channels`
//     the caller is reached on; `channels` holds every registered channel
//     with its state.
//   PUT /users/me/notification-settings
//     { types: { <type ID>: { enabled, channels? } } } replaces what the caller
//     has chosen and answers as GET does.
//   GET /admin/notification-settings
//     { retentionDays, retentionLimits, channels }. Platform administrators
//     only.
//   PUT /admin/notification-settings
//     { retentionDays } sets the period a new notification is kept and answers
//     as GET does. Platform administrators only.
//
// The person is the authenticated identity of the request and nothing else:
// no path part, query parameter or body field names a person, so nobody reads
// or writes the settings of somebody else.
//
// Settings choose the channels a notification is delivered on. This function
// sends nothing and writes no notification.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { requirePlatformAdmin } from '../shared/authz.js';
import {
  NOTIFICATION_SETTINGS_VALIDATION_ERROR,
  NOTIFICATION_SETTINGS_VERSION_CONFLICT,
  createNotificationSettings,
} from '../shared/notification-settings.js';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';

const ROUTE = /\/(users\/me|admin)\/notification-settings$/;

const logger = new Logger({ persistentKeys: { component: 'notification-settings' } });

let sharedSettings;
const defaultSettings = () => {
  sharedSettings ??= createNotificationSettings({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  });
  return sharedSettings;
};

const INVALID_BODY = Symbol('invalid body');
const bodyOf = (event) => {
  try {
    return JSON.parse(event.body ?? '');
  } catch {
    return INVALID_BODY;
  }
};

// `settings` is the settings library to use; by default the one on the table
// named by NOTIFICATION_SETTINGS_TABLE, created with the first request. The
// returned function answers one request of `userId`, the authenticated person.
export const createNotificationSettingsService =
  ({ settings, logger: log }) =>
  async (event, response, userId) => {
    const [, level] = ROUTE.exec(event.path || '') ?? [];
    if (!level) return response(404, { error: 'Not found' });
    const write = event.httpMethod === 'PUT';
    if (!write && event.httpMethod !== 'GET') {
      return response(405, { error: 'Method not allowed' });
    }
    const platform = level === 'admin';
    if (platform) {
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
    }
    if (!settings && !process.env.NOTIFICATION_SETTINGS_TABLE) {
      log.error('Notification settings table not configured');
      return response(500, { error: 'Notification settings not configured' });
    }
    const body = write ? bodyOf(event) : undefined;
    if (body === INVALID_BODY) {
      return response(400, {
        error: 'Invalid notification settings',
        field: 'body',
        reason: 'invalid_json',
      });
    }

    try {
      const library = settings ?? defaultSettings();
      if (!platform) {
        return response(
          200,
          write
            ? await library.putUserSettings(userId, body)
            : await library.getUserSettings(userId),
        );
      }
      if (!write) return response(200, await library.getPlatformSettings());
      const saved = await library.putPlatformSettings(body, { actorId: userId });
      log.info('Notification platform settings changed', {
        event: 'NotificationPlatformSettingsChanged',
        actorId: userId,
        retentionDays: saved.retentionDays,
      });
      return response(200, saved);
    } catch (error) {
      if (error?.code === NOTIFICATION_SETTINGS_VALIDATION_ERROR) {
        return response(400, {
          error: 'Invalid notification settings',
          field: error.field,
          reason: error.reason,
        });
      }
      if (error?.code === NOTIFICATION_SETTINGS_VERSION_CONFLICT) {
        return response(409, {
          error: 'These settings were stored by a newer version of the platform',
          code: error.code,
        });
      }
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

const service = createNotificationSettingsService({ logger });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  logSafeEventIfEnabled(logger, event);
  const response = buildResponse(event, { methods: 'GET,PUT,OPTIONS' });
  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  const userId = event.requestContext?.authorizer?.claims?.sub;
  if (!userId) {
    return response(401, { error: 'Unauthorized' });
  }
  return service(event, response, userId);
};
