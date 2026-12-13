// lambda/notifications — the notification service of a signed-in person:
// their notifications, their unread count and the read state, on the
// notification store (lambda/shared/notification-store.js). The bell, the
// panel and the Notifications page of the application are its clients.
//
// Routes:
//   GET  /users/me/notifications?pageSize=&cursor=
//     The caller's notifications that have not expired, newest first:
//     { notifications, cursor? }. `pageSize` is 1 to 100 and 20 when it is not
//     given; `cursor` is the cursor of the page before.
//   GET  /users/me/notifications/unread-count
//     { unreadCount }
//   POST /users/me/notifications/{notificationId}/read
//     Marks one notification read and answers it. 404 when the caller has no
//     such notification.
//   POST /users/me/notifications/read-all
//     Marks every notification read that is unread at the time of the call:
//     { marked }.
//
// The person is the authenticated identity of the request and nothing else:
// no path part, query parameter or body field names a person, and the body of
// a request is never read. A notification of another person is therefore
// answered like one that does not exist.
//
// The function reads the store and records the read state. It does not create
// notifications (their producers do) and does not deliver them.
//
// No log line of this function holds the text of a notification, an excerpt or
// a name: a failure is logged with its operation and its error code only.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { createNotificationStore } from '../shared/notification-store.js';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  isNotificationId,
  notificationValidationError,
  personalRecipientKey,
} from '../shared/notification-store-record.js';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';

export const NOTIFICATION_DEFAULT_PAGE_SIZE = 20;

const ROUTE = /\/users\/me\/notifications(?:\/(unread-count|read-all)|\/([^/]+)\/read)?$/;

const logger = new Logger({ persistentKeys: { component: 'notifications' } });

let sharedStore;
const defaultStore = () => {
  sharedStore ??= createNotificationStore({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  });
  return sharedStore;
};

// What a client receives of a stored record: what the screen shows and the IDs
// of what the notification is about. The recipient key, the delivery outcomes,
// the record version and the expiry stay in the store.
const toEntry = ({
  notificationId,
  eventType,
  projectId,
  intentId,
  target,
  display,
  createdAt,
  readAt,
}) => ({ notificationId, eventType, projectId, intentId, target, display, createdAt, readAt });

// A query parameter is text. Only digits are a whole number: the store checks
// the range.
const pageSizeOf = (value) => {
  if (value === undefined || value === null) return NOTIFICATION_DEFAULT_PAGE_SIZE;
  if (!/^-?\d+$/.test(value)) throw notificationValidationError('pageSize', 'not_integer');
  return Number(value);
};

const list = async (store, recipientKey, event) => {
  const { pageSize, cursor } = event.queryStringParameters ?? {};
  const page = await store.listNotifications({
    recipientKey,
    pageSize: pageSizeOf(pageSize),
    cursor,
  });
  return [200, { notifications: page.notifications.map(toEntry), cursor: page.cursor }];
};

const markRead = async (store, recipientKey, notificationId) => {
  if (!isNotificationId(notificationId)) {
    throw notificationValidationError('notificationId', 'invalid');
  }
  const notification = await store.markNotificationRead({ recipientKey, notificationId });
  return notification ? [200, toEntry(notification)] : [404, { error: 'Notification not found' }];
};

// The operation of a request as [method, call], or `undefined` for a path that
// is not a route of this service.
const operationOf = (path) => {
  const [matched, collection, notificationId] = ROUTE.exec(path || '') ?? [];
  if (matched === undefined) return undefined;
  if (collection === 'unread-count') {
    return [
      'GET',
      async (store, recipientKey) => [
        200,
        { unreadCount: await store.countUnreadNotifications({ recipientKey }) },
      ],
    ];
  }
  if (collection === 'read-all') {
    return [
      'POST',
      async (store, recipientKey) => [
        200,
        { marked: await store.markAllNotificationsRead({ recipientKey }) },
      ],
    ];
  }
  if (notificationId !== undefined) {
    return ['POST', (store, recipientKey) => markRead(store, recipientKey, notificationId)];
  }
  return ['GET', list];
};

// `store` is the notification store to use; by default the store on the table
// named by NOTIFICATION_STORE_TABLE, created with the first request. The
// returned function answers one request of `userId`, the authenticated person.
export const createNotificationService =
  ({ store, logger: log }) =>
  async (event, response, userId) => {
    const [method, call] = operationOf(event.path) ?? [];
    if (!call) return response(404, { error: 'Not found' });
    if (event.httpMethod !== method) return response(405, { error: 'Method not allowed' });
    if (!store && !process.env.NOTIFICATION_STORE_TABLE) {
      log.error('Notification store not configured');
      return response(500, { error: 'Notification store not configured' });
    }

    try {
      const [statusCode, body] = await call(
        store ?? defaultStore(),
        personalRecipientKey(userId),
        event,
      );
      return response(statusCode, body);
    } catch (error) {
      if (error?.code === NOTIFICATION_STORE_VALIDATION_ERROR) {
        return response(400, {
          error: 'Invalid notification request',
          field: error.field,
          reason: error.reason,
        });
      }
      // The store names the operation; the cause may hold values of the
      // request, so only its error name is logged.
      log.error('Notification request failed', {
        operation: error?.operation,
        code: error?.code,
        cause: error?.cause?.name,
      });
      return response(500, { error: 'Internal server error' });
    }
  };

const service = createNotificationService({ logger });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  logSafeEventIfEnabled(logger, event);
  const response = buildResponse(event, { methods: 'GET,POST,OPTIONS' });
  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  const userId = event.requestContext?.authorizer?.claims?.sub;
  if (!userId) {
    return response(401, { error: 'Unauthorized' });
  }
  return service(event, response, userId);
};
