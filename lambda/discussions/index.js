import { spacePermissions, VIEWER_DENIED } from '../shared/space-permissions.js';
import { authorizeScope } from './services.js';
import { resolveScope } from './scope.js';
// lambda/discussions — scoped discussion threads (router).
//
// Threads live under a SCOPE root — a v1 Sprint (`/sprints/{sprintId}/…`) or a
// v2 Intent (`/projects/{projectId}/intents/{intentId}/…`). The handlers resolve
// the scope from the path parameters (see scope.js); routing here keys off the
// path SUFFIX, so it is scope-agnostic. The discussion REST API:
//   GET  …/discussions                          list + messageCount + unreadCount
//   POST …/discussions                          atomic get-or-create (creation guard)
//   GET  …/discussions/{discussionId}/messages  pagination, change delta or messageId
//   POST …/discussions/{discussionId}/messages  append via stateful message guard
//   PUT  …/discussions/{discussionId}           resolve / reopen + summary + outcome
//   POST …/messages/{messageId}/redact          admin/owner moderation
//   PUT  …/discussions/{discussionId}/read      composite read cursor
//   GET  …/discussions/search                   bounded scope search
//   …/discussions/{discussionId}/attachments   reserve, commit, cancel and read files
//   …/discussions/{discussionId}/artifact-references  pin and read artifact versions
//   + per-user mention notifications and author read-cursor auto-advance on append
//   + notifications for intent discussions (notifications.js): a mention
//     for each mentioned member and a reply for every other member, published
//     to the event bus of the platform after the append, best effort, and by
//     the scheduled recovery pass when the request ended before it published
//     (event source `discussion-notification-recovery`)
//
// Durability model (server-first): REST persists to Neptune (source of truth),
// then THIS lambda fans out the payload over the app WebSocket. Messages above
// the frame limit carry a scoped REST refresh hint. Yjs is a live-sync optimization.
//
// Concurrency model: Neptune does not unique-constrain the `id` property,
// so thread creation and message append are serialized through DynamoDB
// conditional writes in the `discussion-locks` table. Lazy DynamoDB TTL is
// never trusted — every condition that cares about expiry checks
// `expiresAt < :now` explicitly.
//
// The implementation is split across sibling modules for readability:
//   constants.js    — literals + the load-time takeover-safety invariant
//   clients.js      — shared Neptune (query/close) + AWS SDK clients
//   mappers.js      — pure helpers and Neptune→DTO mappers
//   data-access.js  — Neptune graph + DynamoDB reads/writes
//   services.js     — authorization, WebSocket fan-out, secret resolution
//   handlers.js     — one HTTP handler per route
//   notifications.js — notification requests, their markers and the recovery pass
//   slack-reply.js  — a reply a member wrote in Slack, as their post request
// This file is just the dispatcher.

import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from '../shared/response.js';
import { DiscussionAttachmentError } from '../shared/discussion-attachments.js';
import {
  handleDiscussionAttachments,
  cleanupAbandonedDiscussionAttachments,
} from './attachments.js';
// Importing clients.js constructs the shared Neptune connection; importing
// constants.js asserts the takeover-safety invariant at module load.
import './constants.js';
import { close } from './clients.js';
import {
  issueRealtimeToken,
  listDiscussions,
  getOrCreateDiscussion,
  listMessages,
  postMessage,
  assistDiscussion,
  updateDiscussion,
  redactMessage,
  markRead,
  searchDiscussions,
} from './handlers.js';
import { recoverPendingNotifications } from './notifications.js';
import { SLACK_REPLY_SOURCE, requestOfSlackReply } from './slack-reply.js';

// Exported for test teardown only — production reuses the connection.
export { close };

const logger = new Logger({ persistentKeys: { component: 'discussions' } });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  if (event.source === SLACK_REPLY_SOURCE) {
    return handler(await requestOfSlackReply(event), context);
  }
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  if (event.source === 'discussion-attachment-cleanup') {
    await cleanupAbandonedDiscussionAttachments({
      timeBudgetMs: context?.getRemainingTimeInMillis
        ? Math.max(0, context.getRemainingTimeInMillis() - 10_000)
        : 20_000,
    });
    logger.info('Discussion file cleanup completed', {
      event: 'DiscussionAttachmentCleanupCompleted',
    });
    return { ok: true };
  }
  if (event.source === 'discussion-notification-recovery') {
    // A failed pass is logged, not thrown: the next pass runs a minute later,
    // and the alarm on the missing completion event reports a pass that keeps
    // failing. The Lambda error alarm belongs to the file cleanup.
    try {
      const summary = await recoverPendingNotifications({
        timeBudgetMs: context?.getRemainingTimeInMillis
          ? Math.max(0, context.getRemainingTimeInMillis() - 10_000)
          : 20_000,
      });
      logger.info('Discussion notification recovery completed', {
        event: 'DiscussionNotificationRecoveryCompleted',
        ...summary,
      });
      return { ok: true };
    } catch (err) {
      logger.error('Discussion notification recovery failed', {
        event: 'DiscussionNotificationRecoveryFailed',
        errorName: err?.name,
      });
      return { ok: false };
    }
  }
  try {
    const path = event.resource || event.path || '';
    const method = event.httpMethod;
    // Read cursors are personal state; opening a Viewer session must not create
    // a thread or allow discussion/agent mutations.
    if (method !== 'GET' && !path.endsWith('/realtime-token') && !path.endsWith('/read')) {
      const auth = await authorizeScope(
        resolveScope(event.pathParameters),
        event.requestContext?.authorizer?.claims?.sub,
        res,
      );
      if (auth.res) return auth.res;
      if (!spacePermissions(auth.role).write) return res(403, VIEWER_DENIED);
    }
    if (/\/(attachments|artifact-references)(\/|$)/.test(path)) {
      return await handleDiscussionAttachments(event, res);
    }

    if (method === 'POST' && path.endsWith('/realtime-token')) {
      return await issueRealtimeToken(event, res);
    }
    if (method === 'GET' && path.endsWith('/discussions/search')) {
      return await searchDiscussions(event, res);
    }
    if (path.endsWith('/discussions')) {
      if (method === 'GET') return await listDiscussions(event, res);
      if (method === 'POST') return await getOrCreateDiscussion(event, res);
    }
    if (path.endsWith('/messages')) {
      if (method === 'GET') return await listMessages(event, res);
      if (method === 'POST') return await postMessage(event, res);
    }
    if (method === 'POST' && path.endsWith('/assist')) {
      return await assistDiscussion(event, res);
    }
    if (method === 'PUT' && path.endsWith('/read')) {
      return await markRead(event, res);
    }
    if (method === 'POST' && path.endsWith('/redact')) {
      return await redactMessage(event, res);
    }
    if (method === 'PUT' && path.endsWith('/{discussionId}')) {
      return await updateDiscussion(event, res);
    }

    return res(404, { error: 'Not found' });
  } catch (err) {
    if (err instanceof DiscussionAttachmentError) return res(err.status, { error: err.message });
    logger.error('discussions handler error', err);
    return res(500, { error: 'Internal server error' });
  }
};
