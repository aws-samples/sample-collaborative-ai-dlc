// lambda/discussions — HTTP handlers. One function per route; each takes
// (event, res), resolves authorization, talks to the data-access layer, fans
// out over WebSocket, and returns a response. The router in index.js dispatches
// to these by method + path.

import { createHash, randomUUID } from 'node:crypto';
import { PutCommand, GetCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { signRealtimeToken } from '../shared/realtime-token.js';
import { fetchMembershipRole } from '../shared/space-membership.js';
import { credentialProviderForCli } from '../shared/agent-credentials.js';
import { createProcessStore } from '../shared/v2-process-store.js';
import { ensureIntentVertex } from '../shared/engine-graph-ops.js';
import { legacyQuestionAnchors } from '../shared/question-discussion.js';
import {
  resolveSelectedAgentCredential,
  executionCredentialBinding,
  prepareAgentInvocation,
} from '../shared/agent-credential-service.js';
import { executionMetaKey, isHumanTaskAnswerStatus } from '../shared/v2-process-keys.js';
import { ddb, ssm, query, cardinality, TextP, __, locksTable } from './clients.js';
import {
  MESSAGE_ID_RE,
  MAX_CONTENT_LENGTH,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  SEARCH_MIN_QUERY,
  SEARCH_MAX_LIMIT,
  REDACTION_PLACEHOLDER,
  MENTION_EXCERPT_LENGTH,
  CREATION_GUARD_SECONDS,
  MESSAGE_GUARD_PENDING_SECONDS,
  MESSAGE_GUARD_COMPLETE_SECONDS,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
} from './constants.js';
import {
  getCaller,
  getVal,
  mapDiscussion,
  mapMessage,
  compareBy,
  canonicalMentions,
  payloadHashOf,
  countUnread,
  parseCursor,
  nowSeconds,
  sleep,
  isConditionalCheckFailed,
} from './mappers.js';
import {
  fetchReadCursors,
  upsertReadCursor,
  fetchProjectIdForSprint,
  fetchProjectIdForIntent,
  findDiscussionByAnchor,
  anchorExistsInScope,
  fetchAnchorTitle,
  ensureQuestionFromGate,
  createDiscussionVertex,
  fetchDiscussionInScope,
  fetchMessageInDiscussion,
  fetchMessageByRequestId,
  createMessageVertex,
  updateAssistMessageVertex,
  fetchProjectMemberIds,
  completeGuard,
} from './data-access.js';
import {
  authorizeScope,
  broadcastToScope,
  broadcastToUser,
  getSecret,
  invokeDiscussionAssist,
} from './services.js';
import { resolveScope } from './scope.js';
import { gatewayGrantIssuerFromEnv } from '../shared/gateway-grant-issuer.js';
import { DISCUSSION_GRANT_TTL_SECONDS } from '../shared/gateway-grant.js';
import {
  attachmentScopeFor,
  attachmentStore,
  cleanupDiscussionAttachments,
  filesForDiscussionAssist,
  resolveMessageAttachments,
  retainMessageFiles,
} from './attachments.js';

let issueGatewayGrant = gatewayGrantIssuerFromEnv();
export const __setGatewayGrantIssuer = (issuer) => {
  issueGatewayGrant = issuer;
};
import { publishNotificationEvent } from '../shared/notification-events.js';
import {
  markPendingNotification,
  markPendingRedaction,
  recordPostedMessageNotifications,
  withdrawRedactedMessageText,
} from './notifications.js';

const logger = new Logger({ persistentKeys: { component: 'discussions' } });

const ASSIST_COMMANDS = new Set(['summarize', 'explain', 'brainstorm', 'ask']);
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,160}$/;
const MAX_ASSIST_INSTRUCTIONS = 2000;
const MAX_SELECTED_MESSAGES = 40;
const processTable = () => process.env.V2_PROCESS_TABLE || '';
const processStore = createProcessStore({ ddb });

// Only enrich the outgoing DTOs. Historical threads keep their original IDs,
// stored titles and messages.
const resolveLegacyQuestionAnchors = async (scope, discussions) => {
  if (scope.kind !== 'intent') return;
  const sets = discussions.filter((d) => d.entityType === 'question' && d.questionIndex == null);
  if (!sets.length) return;
  const anchors = await query((g) =>
    legacyQuestionAnchors(g, processTable() ? processStore : null, scope.rootId, sets),
  );
  for (const d of sets) Object.assign(d, anchors.get(d.id));
};
const pinnedAgentCli = (execution) =>
  execution?.status === 'DRAFT' ? null : (execution?.agentCli ?? null);

const assistMessageIdFor = (requestId) =>
  `dm-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`;

const failedAssistContent = (command) =>
  `Quorum could not ${command} this discussion. Retry when the assistant is available.`;

const pendingAssistContent = (command) => {
  if (command === 'summarize') return 'Quorum is summarizing this discussion...';
  if (command === 'explain') return 'Quorum is preparing an explanation...';
  if (command === 'ask') return 'Quorum is thinking...';
  return 'Quorum is brainstorming options...';
};

export const issueRealtimeToken = async (event, res) => {
  const { sub } = getCaller(event);
  if (!sub) return res(401, { error: 'Unauthorized' });

  const { sprintId, intentId, projectId: pathProjectId } = event.pathParameters || {};

  let projectId = pathProjectId;
  let scopes;
  if (sprintId) {
    projectId = await query((g) => fetchProjectIdForSprint(g, sprintId));
    if (!projectId) return res(404, { error: 'Sprint not found' });
    scopes = [`sprint:${sprintId}`, `project:${projectId}`];
  } else if (intentId) {
    // Intent realtime token: the route is project-scoped; verify the intent
    // belongs to the project when the Intent vertex exists (post-Start).
    projectId = (await query((g) => fetchProjectIdForIntent(g, intentId))) || pathProjectId;
    if (!projectId) return res(404, { error: 'Intent not found' });
    scopes = [`intent:${intentId}`, `project:${projectId}`];
  } else if (pathProjectId) {
    scopes = [`project:${pathProjectId}`];
  } else {
    return res(400, { error: 'Missing sprintId, intentId, or projectId' });
  }

  const role = await query((g) => fetchMembershipRole(g, projectId, sub));
  if (!role) return res(403, { error: 'Not a project member' });

  const secret = await getSecret();
  const { token, exp } = signRealtimeToken({ sub, scopes }, secret);
  return res(200, { token, exp, scopes });
};

export const listDiscussions = async (event, res) => {
  const scope = resolveScope(event.pathParameters);
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;

  const rows = await query((g) =>
    g
      .V()
      .has(scope.rootLabel, 'id', scope.rootId)
      .out('HAS_DISCUSSION')
      .hasLabel('Discussion')
      .project('props', 'messageCount', 'messageKeys')
      .by(__.valueMap())
      // message_count is computed, never stored — racy.
      .by(__.out('HAS_MESSAGE').count())
      // (created_at, id) keys for the per-caller unread computation.
      .by(__.out('HAS_MESSAGE').project('createdAt', 'id').by('created_at').by('id').fold())
      .toList(),
  );

  const cursors = await fetchReadCursors(caller.sub, scope.rootId);

  const discussions = rows
    .map((r) => {
      const d = mapDiscussion(r.get('props'), r.get('messageCount'));
      const keys = (r.get('messageKeys') || []).map((k) => ({
        createdAt: k instanceof Map ? k.get('createdAt') : k.createdAt,
        id: k instanceof Map ? k.get('id') : k.id,
      }));
      d.unreadCount = countUnread(keys, cursors.get(d.id));
      return d;
    })
    .toSorted((a, b) => {
      if (a.lastMessageAt !== b.lastMessageAt) return a.lastMessageAt < b.lastMessageAt ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    });
  await resolveLegacyQuestionAnchors(scope, discussions);
  return res(200, discussions);
};

// The gate row behind a question anchor, read from the process table (the
// handler already reads its META row). Null when the table is unwired or the
// row is gone; the caller decides whether that is a 404.
const fetchGateRow = (executionId, humanTaskId) =>
  processTable()
    ? processStore.getHumanTask(executionId, humanTaskId, { consistentRead: true })
    : null;

// Drop a creation guard; a failed release only costs the early-retry shortcut —
// the guard row's TTL still expires it.
const releaseGuard = (lockId) =>
  ddb.send(new DeleteCommand({ TableName: locksTable(), Key: { lockId } })).catch(() => {});

// Business-only drafts have no graph projection until it is needed. Opening
// their description discussion creates just its anchor, never run configuration.
const ensureDraftIntentAnchor = async (scope) => {
  if (await query((g) => g.V().has('Intent', 'id', scope.rootId).hasNext())) return true;
  const meta = processTable()
    ? await processStore.getExecution(scope.rootId, { consistentRead: true })
    : null;
  if (
    meta?.status !== 'DRAFT' ||
    meta.projectId !== scope.projectId ||
    meta.discussionAttachmentsClosed
  ) {
    return false;
  }
  await query((g) =>
    ensureIntentVertex({
      g,
      projectId: meta.projectId,
      intentId: scope.rootId,
      title: meta.title,
      now: meta.startedAt ?? new Date().toISOString(),
    }),
  );
  return true;
};

// The gate row is authoritative and the Question vertex is a projection of it, so a
// missing vertex is rebuilt from the gate; opening Discuss never answers the gate.
const repairQuestionAnchor = async (scope, entityId) => {
  const gate = await fetchGateRow(scope.rootId, entityId);
  if (gate?.kind !== 'question') return false;
  await query((g) => ensureQuestionFromGate(g, scope.rootId, gate));
  // Earlier answers need copying; later answers see the vertex and sync themselves.
  const freshGate = await fetchGateRow(scope.rootId, entityId);
  if (
    isHumanTaskAnswerStatus(freshGate?.status) &&
    (!isHumanTaskAnswerStatus(gate.status) ||
      freshGate.status !== gate.status ||
      freshGate.answeredAt !== gate.answeredAt)
  ) {
    await query((g) => ensureQuestionFromGate(g, scope.rootId, freshGate));
  }
  return true;
};

// Take the creation guard. Returns false when another creator holds it; any
// other DynamoDB failure propagates.
const acquireGuard = async (guardKey) => {
  try {
    await ddb.send(
      new PutCommand({
        TableName: locksTable(),
        Item: {
          lockId: guardKey,
          kind: 'creation',
          expiresAt: nowSeconds() + CREATION_GUARD_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(lockId) OR expiresAt < :now',
        ExpressionAttributeValues: { ':now': nowSeconds() },
      }),
    );
    return true;
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    return false;
  }
};

const parseDiscussionAnchor = (scope, rawBody) => {
  let body;
  try {
    body = JSON.parse(rawBody || '{}');
  } catch {
    return { error: 'Invalid JSON body' };
  }

  const entityType = body.entityType;
  if (!scope.entityTypes.includes(entityType)) {
    return { error: `Invalid entityType — must be one of ${scope.entityTypes.join(', ')}` };
  }
  // A self-anchored type (sprint/inception, or intent) targets the scope root.
  const entityId = scope.selfTypes.includes(entityType)
    ? scope.rootId
    : String(body.entityId || '');
  if (!entityId) return { error: 'Missing entityId' };

  const questionIndex = body.questionIndex;
  const intentQuestion = scope.kind === 'intent' && entityType === 'question';
  if (
    questionIndex !== undefined &&
    (!intentQuestion || !Number.isSafeInteger(questionIndex) || questionIndex < 0)
  ) {
    return { error: 'questionIndex must be a non-negative integer on an intent question' };
  }
  return { entityType, entityId, questionIndex, intentQuestion, requestedTitle: body.entityTitle };
};

// Return null when the caller owns the guard. While a competing creator holds it,
// return its thread if visible, or ask the client to retry.
const acquireCreationGuardOrRespond = async (guardKey, findThread, res) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await acquireGuard(guardKey)) return null;

    for (let poll = 0; poll < POLL_ATTEMPTS; poll++) {
      await sleep(POLL_INTERVAL_MS);
      const found = await findThread();
      if (found) return res(200, found);
    }

    const guard = await ddb.send(
      new GetCommand({ TableName: locksTable(), Key: { lockId: guardKey } }),
    );
    if (guard.Item && guard.Item.expiresAt >= nowSeconds()) break;
    // A released or expired guard allows one more acquisition attempt.
  }
  return res(409, { reason: 'creation_in_progress', retryAfter: 1 });
};

export const getOrCreateDiscussion = async (event, res) => {
  const scope = resolveScope(event.pathParameters);
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;

  const anchor = parseDiscussionAnchor(scope, event.body);
  if (anchor.error) return res(400, { error: anchor.error });
  const { entityType, entityId, questionIndex, intentQuestion, requestedTitle } = anchor;
  const findThread = () =>
    query((g) => findDiscussionByAnchor(g, scope, entityType, entityId, questionIndex));

  // Fast path: thread already exists — no lock.
  const existing = await findThread();
  if (existing) {
    await resolveLegacyQuestionAnchors(scope, [existing]);
    return res(200, existing);
  }
  if (intentQuestion && questionIndex === undefined) {
    return res(400, { error: 'Choose a questionIndex to start a question discussion' });
  }

  // Validate child anchors before creating anything. Missing question and draft
  // intent projections are rebuilt from their authoritative rows under the guard.
  const anchorOk = await query((g) => anchorExistsInScope(g, scope, entityType, entityId));
  const missingAnchor = { error: `${entityType} "${entityId}" not found in ${scope.kind}` };
  if (!anchorOk && !intentQuestion) return res(404, missingAnchor);

  // Sibling questions share the lock because they can repair the same gate vertex.
  const guardKey = `create:${scope.rootId}:${entityType}:${entityId}`;

  const otherCreatorResponse = await acquireCreationGuardOrRespond(guardKey, findThread, res);
  if (otherCreatorResponse) return otherCreatorResponse;

  // A previous creator may have finished just before we acquired the guard.
  const recheck = await findThread();
  if (recheck) {
    await releaseGuard(guardKey);
    return res(200, recheck);
  }

  if (
    scope.kind === 'intent' &&
    entityType === 'intent' &&
    !(await ensureDraftIntentAnchor(scope))
  ) {
    await releaseGuard(guardKey);
    return res(404, missingAnchor);
  }

  if (!anchorOk && !(await repairQuestionAnchor(scope, entityId))) {
    await releaseGuard(guardKey);
    return res(404, missingAnchor);
  }

  const fetchedTitle =
    entityType === 'review'
      ? ''
      : await query((g) => fetchAnchorTitle(g, scope, entityType, entityId, questionIndex));
  if (fetchedTitle === null) {
    await releaseGuard(guardKey);
    return res(404, { error: 'Question not found in this gate' });
  }

  const id = `disc-${randomUUID()}`;
  const createdAt = new Date().toISOString();
  await query((g) =>
    createDiscussionVertex(g, {
      id,
      scope,
      entityType,
      entityId,
      entityTitle: fetchedTitle || String(requestedTitle || ''),
      questionIndex,
      createdAt,
      sub: caller.sub,
      displayName: caller.displayName,
    }),
  );
  await releaseGuard(guardKey);
  return res(200, await findThread());
};

export const listMessages = async (event, res) => {
  const { discussionId } = event.pathParameters || {};
  const scope = resolveScope(event.pathParameters);
  const auth = await authorizeScope(scope, getCaller(event).sub, res);
  if (auth.res) return auth.res;

  const discussion = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  if (!discussion) return res(404, { error: 'Discussion not found' });

  const params = event.queryStringParameters || {};
  if (params.messageId) {
    if (!MESSAGE_ID_RE.test(params.messageId) || params.before || params.after) {
      return res(400, { error: 'Provide a valid messageId without pagination cursors' });
    }
    const vertex = await query((g) => fetchMessageInDiscussion(g, discussionId, params.messageId));
    if (!vertex) return res(404, { error: 'Message not found' });
    return res(200, { messages: [mapMessage(vertex)], hasMore: false });
  }
  let limit = Number(params.limit ?? DEFAULT_PAGE_SIZE);
  if (!Number.isFinite(limit) || limit < 1) limit = DEFAULT_PAGE_SIZE;
  limit = Math.min(limit, MAX_PAGE_SIZE);

  const before = parseCursor(params.before);
  const after = parseCursor(params.after);
  if (before === undefined || after === undefined) {
    return res(400, { error: 'Malformed cursor — expected "{timestamp},{id}"' });
  }
  if (before && after) {
    return res(400, { error: 'Use either ?before or ?after, not both' });
  }

  const rows = await query((g) =>
    g
      .V()
      .has('Discussion', 'id', discussionId)
      .out('HAS_MESSAGE')
      .hasLabel('DiscussionMessage')
      .valueMap()
      .toList(),
  );
  const all = rows.map(mapMessage);

  let messages;
  let hasMore;
  if (after) {
    // Change delta: keyed on (updatedAt, id) ascending so missed REDACTIONS
    // of older messages arrive too, not just new messages.
    const sorted = all.toSorted(compareBy('updatedAt'));
    const newer = sorted.filter(
      (m) => m.updatedAt > after.ts || (m.updatedAt === after.ts && m.id > after.id),
    );
    messages = newer.slice(0, limit);
    hasMore = newer.length > limit;
  } else if (before) {
    // Older history: display order (createdAt, id), latest `limit` strictly
    // before the cursor, returned ascending.
    const sorted = all.toSorted(compareBy('createdAt'));
    const older = sorted.filter(
      (m) => m.createdAt < before.ts || (m.createdAt === before.ts && m.id < before.id),
    );
    messages = older.slice(-limit);
    hasMore = older.length > limit;
  } else {
    // Seeding: the latest page in display order, returned ascending.
    const sorted = all.toSorted(compareBy('createdAt'));
    messages = sorted.slice(-limit);
    hasMore = sorted.length > limit;
  }

  return res(200, { messages, hasMore });
};

const publishPostedMessage = async (scope, discussion, projectId, message) => {
  const {
    id: messageId,
    discussionId,
    content,
    attachments,
    mentions,
    authorId,
    authorName,
    createdAt,
  } = message;
  // Server-driven fanout with the FULL persisted message — sender
  // included; delivery never depends on the sender's tab surviving.
  await broadcastToScope(scope, {
    action: 'discussion.message',
    sprintId: scope.rootId,
    discussionId,
    message,
  });

  // Per-user mention notifications (online, in-app only; self-mention
  // makes no sense to notify).
  const previewContent = content || attachments.map((attachment) => attachment.filename).join(', ');
  const excerpt =
    previewContent.length > MENTION_EXCERPT_LENGTH
      ? `${previewContent.slice(0, MENTION_EXCERPT_LENGTH)}…`
      : previewContent;
  await Promise.all(
    mentions
      .filter((userId) => userId !== authorId)
      .map((userId) =>
        broadcastToUser(userId, {
          action: 'notification',
          type: 'discussion.mention',
          sprintId: scope.rootId,
          discussionId,
          messageId,
          byName: authorName,
          excerpt,
        }),
      ),
  );

  // Notification event for integrations (best-effort, never throws).
  if (scope.kind === 'intent') {
    await publishNotificationEvent('discussion.message', {
      // The intent's own project, checked by authorizeScope, not the URL's.
      projectId,
      intentId: scope.rootId,
      // Message ids are unique within a thread only.
      eventId: `${discussionId}:${messageId}`,
      discussionId,
      entityType: getVal(discussion, 'entity_type'),
      messageId,
      authorId,
      authorName,
      excerpt: previewContent.slice(0, 1000),
      mentions,
      createdAt,
    });
  }

  // Auto-advance the author's read cursor — your own message is read.
  // Best-effort: a failure only leaves a stale badge.
  await upsertReadCursor(authorId, discussionId, scope.rootId, createdAt, messageId).catch((err) =>
    logger.error('Read-cursor auto-advance failed', err),
  );
};

const persistPostedMessage = async (
  {
    scope,
    discussion,
    projectId,
    caller,
    messageId,
    discussionId,
    content,
    mentions,
    attachments,
    payloadHash,
    guardKey,
    ownerToken,
  },
  res,
) => {
  const storageScope = attachmentScopeFor(scope, discussionId);
  // Winner. Idempotent re-check first: the vertex may already exist after
  // a takeover from a winner that crashed AFTER the Neptune write but
  // before marking complete, or after a complete-row TTL cleanup (≥1 h).
  const existingVertex = await query((g) => fetchMessageInDiscussion(g, discussionId, messageId));
  if (existingVertex) {
    const existing = mapMessage(existingVertex);
    const existingHash = payloadHashOf(existing.content, existing.mentions, existing.attachments);
    if (existing.authorId !== caller.sub || existingHash !== payloadHash) {
      // Different message reusing the id — restore prior guard state
      // (delete ours) and conflict.
      await ddb
        .send(new DeleteCommand({ TableName: locksTable(), Key: { lockId: guardKey } }))
        .catch(() => {});
      return res(409, { reason: 'duplicate_message_id' });
    }
    // Idempotent echo: skip the write, mark complete.
    await completeGuard(guardKey, ownerToken);
    if (attachments.some((attachment) => attachment.kind === 'file')) {
      await attachmentStore.complete(storageScope, messageId);
    }
    return res(200, existing);
  }

  const createdAt = new Date().toISOString();
  const message = {
    id: messageId,
    content,
    authorId: caller.sub,
    authorName: caller.displayName,
    authorType: 'user',
    mentions,
    attachments,
    redacted: false,
    createdAt,
    updatedAt: createdAt, // = created_at on create; bumped on redact
    discussionId,
    // DTO field is `sprintId` for the v1 wire contract; carries the scope
    // root id (sprintId or intentId).
    sprintId: scope.rootId,
  };

  // The marker precedes the message: a message that is saved always has the
  // marker that makes the recovery pass write its notification records.
  const notificationMarker = await markPendingNotification(scope, discussionId, messageId);
  await retainMessageFiles(storageScope, messageId, caller.sub, payloadHash, attachments);
  await query((g) => createMessageVertex(g, { discussionId, scope, message }));
  if (attachments.some((attachment) => attachment.kind === 'file')) {
    await attachmentStore.complete(storageScope, messageId);
  }
  await completeGuard(guardKey, ownerToken);

  await publishPostedMessage(scope, discussion, projectId, message);
  await recordPostedMessageNotifications(notificationMarker, { projectId, discussion });

  return res(201, message);
};

export const postMessage = async (event, res) => {
  const { discussionId } = event.pathParameters || {};
  const scope = resolveScope(event.pathParameters);
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;

  const discussion = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  if (!discussion) return res(404, { error: 'Discussion not found' });

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return res(400, { error: 'Invalid JSON body' });
  }

  const messageId = String(body.id || '');
  if (!MESSAGE_ID_RE.test(messageId)) {
    return res(400, { error: 'Invalid message id — expected dm-{ts}-{rand}' });
  }
  const content = typeof body.content === 'string' ? body.content : '';
  const attachments = await resolveMessageAttachments(scope, discussionId, body.attachments);
  if (!content.trim() && !attachments.length) {
    return res(400, { error: 'Message content or attachments are required' });
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    return res(400, { error: `Message content exceeds ${MAX_CONTENT_LENGTH} characters` });
  }

  // Mentions: server-validated against project members — non-members
  // stripped. Canonical (sorted, deduped) for storage and hashing.
  let mentions = Array.isArray(body.mentions)
    ? body.mentions.filter((m) => typeof m === 'string' && m)
    : [];
  if (mentions.length > 0) {
    const memberIds = await query((g) => fetchProjectMemberIds(g, auth.projectId));
    const memberSet = new Set(memberIds);
    mentions = mentions.filter((m) => memberSet.has(m));
  }
  mentions = canonicalMentions(mentions);

  const payloadHash = payloadHashOf(content, mentions, attachments);
  const guardKey = `msg:${discussionId}:${messageId}`;
  const ownerToken = randomUUID();

  const echo = async () => {
    const vertex = await query((g) => fetchMessageInDiscussion(g, discussionId, messageId));
    return vertex ? mapMessage(vertex) : null;
  };

  // Two iterations max: a crashed-winner takeover re-runs the acquire once
  // (the in-condition expiry clause makes this caller the new winner).
  for (let attempt = 0; attempt < 2; attempt++) {
    let acquired = false;
    try {
      await ddb.send(
        new PutCommand({
          TableName: locksTable(),
          Item: {
            lockId: guardKey,
            kind: 'message',
            ownerToken,
            guardState: 'pending',
            authorId: caller.sub,
            payloadHash,
            // Single field serves the in-flight window (condition checks) AND
            // the TTL cleanup: 120 s while pending, bumped to 1 h on complete.
            // Lazy TTL deletion of a pending row is equivalent to expiry
            // takeover — never trusted, always re-checked in conditions.
            expiresAt: nowSeconds() + MESSAGE_GUARD_PENDING_SECONDS,
          },
          ConditionExpression:
            'attribute_not_exists(lockId) OR (guardState = :pending AND expiresAt < :now)',
          ExpressionAttributeValues: { ':pending': 'pending', ':now': nowSeconds() },
        }),
      );
      acquired = true;
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }

    if (acquired) {
      return persistPostedMessage(
        {
          scope,
          discussion,
          projectId: auth.projectId,
          caller,
          messageId,
          discussionId,
          content,
          mentions,
          attachments,
          payloadHash,
          guardKey,
          ownerToken,
        },
        res,
      );
    }

    // Condition failure → inspect the guard and branch.
    const guard = await ddb.send(
      new GetCommand({ TableName: locksTable(), Key: { lockId: guardKey } }),
    );
    const item = guard.Item;
    if (!item) continue; // guard vanished between PutItem and GetItem — retry

    if (item.authorId !== caller.sub || item.payloadHash !== payloadHash) {
      // Different message reusing the id (content OR mentions mismatch).
      return res(409, { reason: 'duplicate_message_id' });
    }

    if (item.guardState === 'complete') {
      // Idempotent echo: the winner marked complete only after the Neptune
      // write, so the vertex is visible.
      const existing = await echo();
      if (existing) return res(200, existing);
      // Complete but not visible — should be impossible; let the client retry.
      return res(409, { reason: 'message_in_progress', retryAfter: 1 });
    }

    if (item.expiresAt >= nowSeconds()) {
      // Winner still in flight: short poll, then tell the client to retry
      // transparently with the same id.
      for (let poll = 0; poll < POLL_ATTEMPTS; poll++) {
        await sleep(POLL_INTERVAL_MS);
        const existing = await echo();
        if (existing) return res(200, existing);
      }
      return res(409, { reason: 'message_in_progress', retryAfter: 1 });
    }

    // pending + expired — crashed winner; per the takeover-safety invariant
    // the original executor is provably dead. Loop: the takeover clause in
    // the PutItem condition lets this caller become the new winner.
  }
  return res(409, { reason: 'message_in_progress', retryAfter: 1 });
};

const unsupportedFilesMessage =
  'The selected runtime cannot read discussion attachments. Use an updated runtime environment that supports discussion files.';

const assistFailureDetail = (error, requiresFileSupport) => {
  if (
    requiresFileSupport &&
    (/unknown command/i.test(String(error?.message ?? '')) ||
      (error?.name === 'RuntimeClientError' && /\(400\)/.test(String(error?.message ?? ''))))
  ) {
    return unsupportedFilesMessage;
  }
  if (error?.code === 'agent_credential_required' || error?.code === 'agent_cli_disabled') {
    return `Reason: ${error.message}`;
  }
  return '';
};

export const assistDiscussion = async (event, res) => {
  const { discussionId } = event.pathParameters || {};
  const scope = resolveScope(event.pathParameters);
  if (scope?.kind !== 'intent') {
    return res(400, { error: 'Discussion assist is only available for intent discussions' });
  }
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;

  const discussion = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  if (!discussion) return res(404, { error: 'Discussion not found' });

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return res(400, { error: 'Invalid JSON body' });
  }

  const requestId = String(body.requestId || '');
  if (!REQUEST_ID_RE.test(requestId)) {
    return res(400, { error: 'Invalid requestId' });
  }
  const command = String(body.command || '');
  if (!ASSIST_COMMANDS.has(command)) {
    return res(400, { error: 'command must be one of summarize, explain, brainstorm, ask' });
  }
  const instructions =
    typeof body.instructions === 'string'
      ? body.instructions.trim().slice(0, MAX_ASSIST_INSTRUCTIONS)
      : '';
  const selectedMessageIds = Array.isArray(body.selectedMessageIds)
    ? body.selectedMessageIds
        .filter((id) => typeof id === 'string' && MESSAGE_ID_RE.test(id))
        .slice(0, MAX_SELECTED_MESSAGES)
    : [];
  const requestedCli = typeof body.agentCli === 'string' ? body.agentCli.trim() : '';
  const credentialProvider = requestedCli ? credentialProviderForCli(requestedCli) : null;
  if (requestedCli && !credentialProvider) {
    return res(400, {
      error: `Unsupported agent CLI "${requestedCli}"`,
      code: 'unsupported_agent_cli',
    });
  }

  let executionPromise = null;
  const loadExecution = async () => {
    if (!processTable()) return null;
    executionPromise ??= ddb
      .send(
        new GetCommand({
          TableName: processTable(),
          Key: executionMetaKey(scope.rootId),
          ConsistentRead: true,
        }),
      )
      .then(({ Item }) => Item ?? null);
    return executionPromise;
  };

  const resolveCredentialContext = async () => {
    const execution = await loadExecution();
    if (execution) {
      if (execution?.projectId && execution.projectId !== auth.projectId) {
        throw Object.assign(new Error('Intent credential context does not match the project'), {
          code: 'agent_credential_required',
        });
      }
      const pinnedCli = pinnedAgentCli(execution);
      if (pinnedCli) {
        const provider = credentialProviderForCli(pinnedCli);
        if (!provider) {
          throw Object.assign(new Error('The intent has an unsupported pinned agent CLI'), {
            code: 'agent_credential_required',
          });
        }
        return {
          requestedCli: pinnedCli,
          credentialBinding: executionCredentialBinding(
            { ...execution, agentCli: pinnedCli },
            auth.projectId,
          ),
          runtimeCapabilities: execution.environment,
        };
      }
    }
    if (!credentialProvider) {
      return { requestedCli: null, credentialBinding: null };
    }
    const selected = await resolveSelectedAgentCredential(
      {
        projectId: auth.projectId,
        userId: caller.sub,
        agentCli: requestedCli,
        runtimeCapabilities: execution?.environment,
      },
      { ssm },
    );
    if (selected.error)
      throw Object.assign(new Error(selected.error.body.error), { code: selected.error.body.code });
    return {
      requestedCli,
      credentialBinding: selected.credentialBinding,
      runtimeCapabilities: execution?.environment,
    };
  };

  const messageId = assistMessageIdFor(requestId);
  const failMessage = async (detail = '') => {
    const updatedAt = new Date().toISOString();
    const content = detail
      ? `${failedAssistContent(command)}\n\n${detail}`
      : failedAssistContent(command);
    await query((g) =>
      updateAssistMessageVertex(g, {
        discussionId,
        scope,
        messageId,
        content,
        assistStatus: 'failed',
        updatedAt,
      }),
    );
    const vertex = await query((g) => fetchMessageInDiscussion(g, discussionId, messageId));
    const failed = mapMessage(vertex);
    await broadcastToScope(scope, {
      action: 'discussion.message',
      sprintId: scope.rootId,
      discussionId,
      message: failed,
    });
    return failed;
  };

  const invokeAssist = async () => {
    let requiresFileSupport = false;
    try {
      const {
        requestedCli: effectiveRequestedCli,
        credentialBinding,
        runtimeCapabilities,
      } = await resolveCredentialContext();
      const { agentCredentialGrant, agentSandbox } = await prepareAgentInvocation(
        {
          purpose: 'discussion',
          projectId: auth.projectId,
          executionId: scope.rootId,
          credentialBinding,
          runtimeCapabilities,
        },
        { ssm },
      );
      const discussionFileContext = await filesForDiscussionAssist(scope, discussionId);
      requiresFileSupport = Boolean(
        discussionFileContext.files.length ||
        discussionFileContext.omitted.length ||
        discussionFileContext.hasArtifactReferences,
      );
      if (requiresFileSupport && (await loadExecution())?.discussionAttachmentsClosed) {
        return await failMessage(
          'Discussion files are unavailable because this intent is being deleted.',
        );
      }
      const gatewayGrant = issueGatewayGrant
        ? await issueGatewayGrant(
            {
              mode: 'discussion',
              projectId: auth.projectId,
              intentId: scope.rootId,
              executionId: scope.rootId,
            },
            { ttlSeconds: DISCUSSION_GRANT_TTL_SECONDS },
          )
        : null;
      const out = await invokeDiscussionAssist({
        intentId: scope.rootId,
        payload: {
          command: requiresFileSupport
            ? 'discussion-assist-files-start'
            : 'discussion-assist-start',
          projectId: auth.projectId,
          intentId: scope.rootId,
          discussionId,
          messageId,
          requestId,
          assistCommand: command,
          instructions,
          selectedMessageIds,
          discussionFileContext,
          requestedBy: caller.sub,
          requestedByName: caller.displayName,
          dispatchedAt: new Date().toISOString(),
          agentSandbox,
          ...(effectiveRequestedCli
            ? { requestedCli: effectiveRequestedCli, credentialBinding }
            : {}),
          ...(agentCredentialGrant ? { agentCredentialGrant } : {}),
          ...(gatewayGrant ? { gatewayGrant } : {}),
        },
      });
      if (requiresFileSupport && /unknown command/i.test(String(out?.error ?? ''))) {
        return await failMessage(unsupportedFilesMessage);
      }
      if (out?.ok === false || out?.error) {
        return await failMessage(out.reason ? `Reason: ${out.reason}` : '');
      }
    } catch (err) {
      logger.error('discussion assist invoke failed', err);
      return await failMessage(assistFailureDetail(err, requiresFileSupport));
    }
    return null;
  };

  const existing = await query((g) => fetchMessageByRequestId(g, discussionId, requestId));
  if (existing) {
    const existingMessage = mapMessage(existing);
    if (existingMessage.assistStatus !== 'failed') {
      return res(202, { requestId, message: existingMessage });
    }
  }

  if (!requestedCli && !pinnedAgentCli(await loadExecution())) {
    return res(400, {
      error: 'Select an agent CLI before requesting Quorum assist',
      code: 'agent_cli_required',
    });
  }

  if (existing) {
    const updatedAt = new Date().toISOString();
    await markPendingNotification(scope, discussionId, messageId);
    await query((g) =>
      updateAssistMessageVertex(g, {
        discussionId,
        scope,
        messageId,
        content: pendingAssistContent(command),
        assistStatus: 'running',
        updatedAt,
      }),
    );
    const retried = mapMessage(
      await query((g) => fetchMessageInDiscussion(g, discussionId, messageId)),
    );
    await broadcastToScope(scope, {
      action: 'discussion.message',
      sprintId: scope.rootId,
      discussionId,
      message: retried,
    });
    const failed = await invokeAssist();
    return res(202, { requestId, message: failed || retried });
  }

  const guardKey = `assist:${discussionId}:${requestId}`;
  let acquired = false;
  try {
    await ddb.send(
      new PutCommand({
        TableName: locksTable(),
        Item: {
          lockId: guardKey,
          kind: 'assist',
          requestId,
          discussionId,
          expiresAt: nowSeconds() + MESSAGE_GUARD_COMPLETE_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(lockId) OR expiresAt < :now',
        ExpressionAttributeValues: { ':now': nowSeconds() },
      }),
    );
    acquired = true;
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }

  if (!acquired) {
    for (let poll = 0; poll < POLL_ATTEMPTS; poll++) {
      await sleep(POLL_INTERVAL_MS);
      const found = await query((g) => fetchMessageByRequestId(g, discussionId, requestId));
      if (found) return res(202, { requestId, message: mapMessage(found) });
    }
    return res(409, { reason: 'assist_in_progress', retryAfter: 1 });
  }

  const createdAt = new Date().toISOString();
  const message = {
    id: messageId,
    requestId,
    content: pendingAssistContent(command),
    authorId: 'quorum',
    authorName: 'Quorum',
    authorType: 'agent',
    command,
    requestedBy: caller.sub,
    requestedByName: caller.displayName,
    assistStatus: 'running',
    mentions: [],
    redacted: false,
    createdAt,
    updatedAt: createdAt,
    discussionId,
    sprintId: scope.rootId,
  };

  // The answer is completed outside this service. The marker makes the
  // recovery pass write its notification records once it is complete.
  await markPendingNotification(scope, discussionId, messageId);
  await query((g) => createMessageVertex(g, { discussionId, scope, message }));

  await broadcastToScope(scope, {
    action: 'discussion.message',
    sprintId: scope.rootId,
    discussionId,
    message,
  });

  const failed = await invokeAssist();
  if (failed) return res(202, { requestId, message: failed });

  return res(202, { requestId, message });
};

export const updateDiscussion = async (event, res) => {
  const { discussionId } = event.pathParameters || {};
  const scope = resolveScope(event.pathParameters);
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;

  const discussion = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  if (!discussion) return res(404, { error: 'Discussion not found' });

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return res(400, { error: 'Invalid JSON body' });
  }

  const status = body.status;
  if (status !== 'open' && status !== 'resolved') {
    return res(400, { error: 'status must be "open" or "resolved"' });
  }
  const resolutionSummary =
    typeof body.resolutionSummary === 'string' ? body.resolutionSummary.slice(0, 2000) : '';
  const outcomeMessageId = typeof body.outcomeMessageId === 'string' ? body.outcomeMessageId : '';

  if (outcomeMessageId) {
    const outcome = await query((g) => fetchMessageInDiscussion(g, discussionId, outcomeMessageId));
    if (!outcome) return res(400, { error: 'outcomeMessageId is not a message of this thread' });
  }

  const now = new Date().toISOString();
  // Resolve sets the audit fields; reopen clears them — `resolved_by*` is
  // shown in the UI (member-level resolve is audited).
  const resolved = status === 'resolved';
  await query((g) =>
    g
      .V()
      .has('Discussion', 'id', discussionId)
      .has(scope.idProp, scope.rootId)
      .property(cardinality.single, 'status', status)
      .property(cardinality.single, 'resolved_by', resolved ? caller.sub : '')
      .property(cardinality.single, 'resolved_by_name', resolved ? caller.displayName : '')
      .property(cardinality.single, 'resolved_at', resolved ? now : '')
      .property(cardinality.single, 'resolution_summary', resolved ? resolutionSummary : '')
      .property(cardinality.single, 'outcome_message_id', resolved ? outcomeMessageId : '')
      .next(),
  );

  if (resolved && scope.timeline) {
    await query((g) =>
      g
        .V()
        .has('Sprint', 'id', scope.rootId)
        .as('s')
        .addV('TimelineEvent')
        .property('id', randomUUID())
        .property('type', 'discussion_resolved')
        .property('title', `Discussion resolved on ${getVal(discussion, 'entity_type')}`)
        .property('detail', resolutionSummary)
        .property('user_id', caller.sub)
        .property('user_name', caller.displayName)
        .property('timestamp', now)
        .property('sprint_id', scope.rootId)
        .property('question_id', '')
        .as('e')
        .addE('HAS_TIMELINE_EVENT')
        .from_('s')
        .to('e')
        .next(),
    );
  }

  // Notification event for integrations (best-effort, never throws). Only on
  // the transition, so a repeated resolve publishes nothing.
  const wasResolved = getVal(discussion, 'status') === 'resolved';
  if (resolved && !wasResolved && scope.kind === 'intent') {
    await publishNotificationEvent('discussion.resolved', {
      eventId: `${discussionId}:${now}`,
      projectId: auth.projectId,
      intentId: scope.rootId,
      discussionId,
      entityType: getVal(discussion, 'entity_type'),
      resolvedById: caller.sub,
      resolvedByName: caller.displayName,
      resolutionSummary: resolutionSummary.slice(0, 1000),
      resolvedAt: now,
    });
  }

  await broadcastToScope(scope, {
    action: 'discussion.updated',
    sprintId: scope.rootId,
    discussionId,
    status,
    resolutionSummary: resolved ? resolutionSummary : undefined,
    outcomeMessageId: resolved && outcomeMessageId ? outcomeMessageId : undefined,
  });

  const updated = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  const dto = mapDiscussion(updated);
  await resolveLegacyQuestionAnchors(scope, [dto]);
  return res(200, dto);
};

export const redactMessage = async (event, res) => {
  const { discussionId, messageId } = event.pathParameters || {};
  const scope = resolveScope(event.pathParameters);
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;
  if (auth.role !== 'owner') {
    return res(403, { error: 'Only project owners can redact messages' });
  }

  const discussion = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  if (!discussion) return res(404, { error: 'Discussion not found' });

  const vertex = await query((g) => fetchMessageInDiscussion(g, discussionId, messageId));
  if (!vertex) return res(404, { error: 'Message not found' });

  const now = new Date().toISOString();
  const replacement = REDACTION_PLACEHOLDER(caller.displayName);
  const original = mapMessage(vertex);
  const hasFiles = original.attachments.some((attachment) => attachment.kind === 'file');
  const storageScope = attachmentScopeFor(scope, discussionId);
  if (hasFiles) await attachmentStore.beginRedaction(storageScope, messageId);
  // The marker precedes the redaction: a message that is redacted always has
  // the marker that makes the recovery pass take its text out of the
  // notification records.
  const redactionMarker = await markPendingRedaction(scope, discussionId, messageId);

  // The original content is REPLACED (purged from Neptune); the audit trail
  // is preserved. `updated_at` is bumped so the redaction propagates through
  // the (updatedAt, id) change delta to clients that missed the WS event.
  await query((g) =>
    g
      .V()
      .has('Discussion', 'id', discussionId)
      .out('HAS_MESSAGE')
      .has('DiscussionMessage', 'id', messageId)
      .property(cardinality.single, 'content', replacement)
      .property(cardinality.single, 'attachments', '[]')
      .property(cardinality.single, 'redacted', 'true')
      .property(cardinality.single, 'redacted_by', caller.sub)
      .property(cardinality.single, 'redacted_by_name', caller.displayName)
      .property(cardinality.single, 'redacted_at', now)
      .property(cardinality.single, 'updated_at', now)
      .next(),
  );

  if (hasFiles) {
    await attachmentStore.release(storageScope, messageId).catch((error) =>
      logger.error('Redacted discussion file claims await cleanup retry', error, {
        discussionId,
      }),
    );
  }

  if (scope.timeline) {
    await query((g) =>
      g
        .V()
        .has('Sprint', 'id', scope.rootId)
        .as('s')
        .addV('TimelineEvent')
        .property('id', randomUUID())
        .property('type', 'message_redacted')
        .property('title', 'Discussion message redacted')
        .property('detail', '')
        .property('user_id', caller.sub)
        .property('user_name', caller.displayName)
        .property('timestamp', now)
        .property('sprint_id', scope.rootId)
        .property('question_id', '')
        .as('e')
        .addE('HAS_TIMELINE_EVENT')
        .from_('s')
        .to('e')
        .next(),
    );
  }

  await broadcastToScope(scope, {
    action: 'discussion.message.redacted',
    sprintId: scope.rootId,
    discussionId,
    messageId,
    content: replacement,
    redactedBy: caller.displayName,
    updatedAt: now,
  });
  await withdrawRedactedMessageText(redactionMarker, { projectId: auth.projectId, discussion });

  if (hasFiles) {
    await cleanupDiscussionAttachments(storageScope).catch((error) =>
      logger.error('Redacted discussion files await cleanup retry', error, { discussionId }),
    );
  }
  const updated = await query((g) => fetchMessageInDiscussion(g, discussionId, messageId));
  return res(200, mapMessage(updated));
};

export const markRead = async (event, res) => {
  const { discussionId } = event.pathParameters || {};
  const scope = resolveScope(event.pathParameters);
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;

  const discussion = await query((g) => fetchDiscussionInScope(g, scope, discussionId));
  if (!discussion) return res(404, { error: 'Discussion not found' });

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return res(400, { error: 'Invalid JSON body' });
  }
  const lastReadAt = typeof body.lastReadAt === 'string' ? body.lastReadAt : '';
  const lastReadMessageId =
    typeof body.lastReadMessageId === 'string' ? body.lastReadMessageId : '';
  if (!lastReadAt || !lastReadMessageId) {
    return res(400, { error: 'lastReadAt and lastReadMessageId are required' });
  }

  await upsertReadCursor(caller.sub, discussionId, scope.rootId, lastReadAt, lastReadMessageId);
  return res(200, { lastReadAt, lastReadMessageId });
};

export const searchDiscussions = async (event, res) => {
  const scope = resolveScope(event.pathParameters);
  const auth = await authorizeScope(scope, getCaller(event).sub, res);
  if (auth.res) return auth.res;

  const params = event.queryStringParameters || {};
  const q = (params.q || '').trim();
  if (q.length < SEARCH_MIN_QUERY) {
    return res(400, { error: `q must be at least ${SEARCH_MIN_QUERY} characters` });
  }
  let limit = Number(params.limit ?? SEARCH_MAX_LIMIT);
  if (!Number.isFinite(limit) || limit < 1) limit = SEARCH_MAX_LIMIT;
  limit = Math.min(limit, SEARCH_MAX_LIMIT);
  const author = params.author || '';
  const status = params.status || '';
  const entityType = params.entityType || '';
  if (status && status !== 'open' && status !== 'resolved') {
    return res(400, { error: 'status must be "open" or "resolved"' });
  }
  if (entityType && !scope.entityTypes.includes(entityType)) {
    return res(400, { error: 'Invalid entityType filter' });
  }

  const scopedThreads = (g) => {
    let t = g
      .V()
      .has(scope.rootLabel, 'id', scope.rootId)
      .out('HAS_DISCUSSION')
      .hasLabel('Discussion');
    if (status) t = t.has('status', status);
    if (entityType) t = t.has('entity_type', entityType);
    return t;
  };

  // Message-content matches, each with its parent thread.
  const messageRows = await query((g) => {
    let t = scopedThreads(g).as('d').out('HAS_MESSAGE').has('content', TextP.containing(q));
    if (author) t = t.has('author_id', author);
    return t
      .project('message', 'discussion')
      .by(__.valueMap())
      .by(__.select('d').valueMap())
      .limit(limit)
      .toList();
  });

  const threadRows = author
    ? []
    : await query((g) =>
        scopedThreads(g).has('entity_title', TextP.containing(q)).limit(limit).valueMap().toList(),
      );
  // Historical sets have the first question stored as their title. Search both
  // that text and the stage title shown in the UI.
  const setRows =
    !author && scope.kind === 'intent' && (!entityType || entityType === 'question')
      ? await query((g) =>
          scopedThreads(g)
            .has('entity_type', 'question')
            .hasNot('question_index')
            .valueMap()
            .toList(),
        )
      : [];
  const threadHits = threadRows.map((row) => mapDiscussion(row));
  const matchedIds = new Set(threadHits.map((d) => d.id));
  const stageCandidates = setRows
    .map((row) => mapDiscussion(row))
    .filter((d) => !matchedIds.has(d.id));
  const messageHits = messageRows.map((r) => ({
    discussion: mapDiscussion(r.get('discussion')),
    message: mapMessage(r.get('message')),
  }));
  await resolveLegacyQuestionAnchors(scope, [
    ...messageHits.map((r) => r.discussion),
    ...threadHits,
    ...stageCandidates,
  ]);
  const stageHits = stageCandidates.filter((d) =>
    d.entityTitle.toLowerCase().includes(q.toLowerCase()),
  );
  const results = [
    ...messageHits,
    ...[...threadHits, ...stageHits].map((discussion) => ({ discussion })),
  ];

  // Deduplicate thread-only hits whose thread already appears via a message
  // hit, newest activity first, bounded.
  const seenThreadOnly = new Set(results.filter((r) => r.message).map((r) => r.discussion.id));
  const deduped = results.filter((r) => r.message || !seenThreadOnly.has(r.discussion.id));
  deduped.sort((a, b) => {
    const aTs = a.message?.createdAt || a.discussion.lastMessageAt;
    const bTs = b.message?.createdAt || b.discussion.lastMessageAt;
    return aTs < bTs ? 1 : -1;
  });

  return res(200, { results: deduped.slice(0, limit) });
};
