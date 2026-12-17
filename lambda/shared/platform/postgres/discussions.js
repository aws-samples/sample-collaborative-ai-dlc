import { randomUUID, createHash } from 'node:crypto';
import {
  MESSAGE_ID_RE,
  MAX_CONTENT_LENGTH,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  UNREAD_CAP,
  SEARCH_MIN_QUERY,
  SEARCH_MAX_LIMIT,
  REDACTION_PLACEHOLDER,
  canonicalMentions,
  payloadHashOf,
  parseCursor,
  parseJsonArray,
} from '../../discussion-contract.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';
import { transaction } from './database.js';
import { requireIntentAccess } from './access.js';
import {
  resolveArtifactGroup,
  selectCanonicalArtifact,
  artifactSnapshotHash,
  artifactLogicalKeyFromRow,
} from '../../artifact-identity.js';
import { artifactRow } from './artifacts.js';
import { isDiscussionAttachmentId } from '../../discussion-attachment-contract.js';
import {
  DISCUSSION_MAX_RECENT_MESSAGES,
  DISCUSSION_MAX_SELECTED_MESSAGES,
} from '../../engine-data/discussion-context.js';

export function createPostgresDiscussionRepository(
  pool,
  { clock = () => new Date().toISOString(), ids = randomUUID, messageFiles } = {},
) {
  const withIntent = (scope, actor, action, run) =>
    transaction(pool, async (db) => {
      if (action !== 'read') {
        const meta = (
          await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR SHARE', [
            scope.intentId,
          ])
        ).rows[0]?.data;
        if (
          !meta ||
          meta.projectId !== scope.projectId ||
          Object.hasOwn(meta, 'discussionAttachmentsClosed')
        )
          throw new PlatformError('DISCUSSION_CLOSED', 'Intent discussion writes are closed', 409);
      }
      const access = await requireIntentAccess(db, scope, actor.userId, action);
      return run(db, access);
    });
  const thread = async (db, scope, discussionId, lock = false) => {
    const { rows } = await db.query(
      `SELECT data FROM discussions WHERE project_id=$1 AND intent_id=$2 AND discussion_id=$3 ${lock ? 'FOR UPDATE' : ''}`,
      [scope.projectId, scope.intentId, requireIdentifier(discussionId, 'discussionId')],
    );
    if (!rows.length) throw new PlatformError('DISCUSSION_NOT_FOUND', 'Discussion not found', 404);
    return rows[0].data;
  };
  const emit = async (db, scope, payload) => {
    const id = ids();
    await db.query(
      'INSERT INTO application_events(id,project_id,intent_id,payload) VALUES($1,$2,$3,$4)',
      [id, scope.projectId, scope.intentId, { ...payload, eventId: id, sprintId: scope.intentId }],
    );
  };
  const readCursor = async (db, discussionId, userId, timestamp, messageId) => {
    const { rows } = await db.query(
      `INSERT INTO discussion_reads(discussion_id,user_id,last_read_at,last_message_id) VALUES($1,$2,$3,$4)
       ON CONFLICT(discussion_id,user_id) DO UPDATE SET
         last_read_at=EXCLUDED.last_read_at,last_message_id=EXCLUDED.last_message_id
       WHERE (discussion_reads.last_read_at,discussion_reads.last_message_id)<(EXCLUDED.last_read_at,EXCLUDED.last_message_id)
       RETURNING last_read_at,last_message_id`,
      [discussionId, userId, timestamp, messageId],
    );
    const row =
      rows[0] ??
      (
        await db.query(
          'SELECT last_read_at,last_message_id FROM discussion_reads WHERE discussion_id=$1 AND user_id=$2',
          [discussionId, userId],
        )
      ).rows[0];
    return { lastReadAt: row.last_read_at, lastReadMessageId: row.last_message_id };
  };
  const messageHint = (discussionId, messageId) => ({
    action: 'discussion.message',
    discussionId,
    messageId,
    refresh: true,
  });
  return Object.freeze({
    // Internal engine read: the graph gateway verifies a discussion-scoped grant first.
    async readEngineContext(scope, { discussionId, messageId, selectedMessageIds = [] }) {
      requireIdentifier(scope.projectId, 'projectId');
      requireIdentifier(scope.intentId, 'intentId');
      requireIdentifier(messageId, 'messageId');
      if (
        !Array.isArray(selectedMessageIds) ||
        selectedMessageIds.length > DISCUSSION_MAX_SELECTED_MESSAGES
      )
        throw new PlatformError('INVALID_MESSAGE_SELECTION', 'Select at most 100 messages');
      selectedMessageIds.forEach((id) => requireIdentifier(id, 'messageId'));
      return transaction(pool, async (db) => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const discussion = await thread(db, scope, discussionId);
        if (discussion.id !== discussionId || discussion.sprintId !== scope.intentId)
          throw new PlatformError(
            'DISCUSSION_CONTEXT_INVALID',
            'Discussion scope metadata is inconsistent',
            502,
          );
        const wanted = [...new Set([messageId, ...selectedMessageIds])];
        const messages = (
          await db.query(
            `WITH chosen AS (
               SELECT data,message_id FROM discussion_messages WHERE discussion_id=$1 AND message_id=ANY($2::text[])
               UNION ALL
               (SELECT data,message_id FROM discussion_messages WHERE discussion_id=$1
                AND NOT message_id=ANY($2::text[])
                ORDER BY created_at DESC,message_id COLLATE "C" DESC LIMIT $3)
             ), bounded AS (
               SELECT *,sum(octet_length(data::text)) OVER() AS bytes FROM chosen
             ) SELECT CASE WHEN bytes<=$4 THEN data END AS data,message_id,bytes FROM bounded`,
            [discussionId, wanted, DISCUSSION_MAX_RECENT_MESSAGES, 16 * 1024 * 1024],
          )
        ).rows;
        if (messages.some((row) => Number(row.bytes) > 16 * 1024 * 1024))
          throw new PlatformError(
            'DISCUSSION_CONTEXT_LIMIT',
            'Selected discussion context exceeds 16 MiB',
            413,
          );
        if (
          messages.some(
            ({ data, message_id }) =>
              !data ||
              data.id !== message_id ||
              data.discussionId !== discussionId ||
              data.sprintId !== scope.intentId,
          )
        )
          throw new PlatformError(
            'DISCUSSION_CONTEXT_INVALID',
            'Message scope metadata is inconsistent',
            502,
          );
        const questions = (
          await db.query(
            `WITH recent AS (
               SELECT p.data,p.record_key FROM process_records p JOIN executions e USING(execution_id)
               WHERE e.project_id=$1 AND p.execution_id=$2 AND p.record_key LIKE 'HUMAN#%'
                 AND p.data->>'kind'='question'
               ORDER BY p.data->>'createdAt' DESC,p.record_key DESC LIMIT 15
             ), bounded AS (
               SELECT *,sum(octet_length(data::text)) OVER() AS bytes FROM recent
             ) SELECT CASE WHEN bytes<=$3 THEN jsonb_build_object(
               'id',data->'humanTaskId','title',data->'summary','status',data->'status',
               'answer',data->'answer','state',data->'state') END AS data,bytes
             FROM bounded ORDER BY bounded.data->>'createdAt',record_key`,
            [scope.projectId, scope.intentId, 4 * 1024 * 1024],
          )
        ).rows;
        if (questions.some((row) => Number(row.bytes) > 4 * 1024 * 1024))
          throw new PlatformError(
            'DISCUSSION_CONTEXT_LIMIT',
            'Recent question context exceeds 4 MiB',
            413,
          );
        return {
          discussion,
          thread: messages.map((row) => row.data),
          questions: questions.map(({ data }) => {
            requireIdentifier(data.id, 'questionId');
            return Object.fromEntries(
              Object.entries(data)
                .filter(([, value]) => value !== null)
                .map(([key, value]) => [
                  key,
                  key === 'answer' && typeof value !== 'string' ? JSON.stringify(value) : value,
                ]),
            );
          }),
        };
      });
    },
    get: (scope, actor, discussionId) =>
      withIntent(scope, actor, 'read', (db) => thread(db, scope, discussionId)),
    async list(scope, actor) {
      return withIntent(scope, actor, 'read', async (db) => {
        const { rows } = await db.query(
          `SELECT d.data,count(m.message_id)::integer AS message_count,
           LEAST($4,count(m.message_id) FILTER (WHERE r.last_read_at IS NULL OR
             (m.created_at,m.message_id)>(r.last_read_at,r.last_message_id)))::integer AS unread_count
           FROM discussions d LEFT JOIN discussion_messages m USING(discussion_id)
           LEFT JOIN discussion_reads r ON r.discussion_id=d.discussion_id AND r.user_id=$3
           WHERE d.project_id=$1 AND d.intent_id=$2 GROUP BY d.discussion_id
           ORDER BY d.data->>'lastMessageAt' DESC,d.discussion_id DESC LIMIT 5001`,
          [scope.projectId, scope.intentId, actor.userId, UNREAD_CAP],
        );
        if (rows.length > 5000)
          throw new PlatformError(
            'DISCUSSION_RESULT_LIMIT',
            'Discussion list exceeds the supported result size',
            413,
          );
        return rows.map((row) => ({
          ...row.data,
          messageCount: row.message_count,
          unreadCount: row.unread_count,
        }));
      });
    },
    async getOrCreate(scope, actor, input) {
      requireFields(input, ['entityType', 'entityId', 'entityTitle', 'questionIndex']);
      const { entityType, questionIndex } = input;
      if (!['intent', 'artifact', 'review', 'question'].includes(entityType))
        throw new PlatformError(
          'DISCUSSION_ANCHOR_UNAVAILABLE',
          'This discussion anchor has not been ported',
          501,
        );
      if (
        questionIndex !== undefined &&
        (entityType !== 'question' || !Number.isSafeInteger(questionIndex) || questionIndex < 0)
      )
        throw new PlatformError(
          'INVALID_QUESTION_INDEX',
          'questionIndex must identify a question in this gate',
        );
      const entityId =
        entityType === 'intent' ? scope.intentId : requireIdentifier(input.entityId, 'entityId');
      return withIntent(scope, actor, 'write', async (db, { intent }) => {
        const key = [scope.projectId, scope.intentId, entityType, entityId, questionIndex ?? -1];
        const existing = await db.query(
          'SELECT data FROM discussions WHERE project_id=$1 AND intent_id=$2 AND entity_type=$3 AND entity_id=$4 AND question_index=$5',
          key,
        );
        if (existing.rowCount) return existing.rows[0].data;
        let entityTitle = intent.title ?? '';
        if (entityType === 'artifact') {
          const rows = (
            await db.query(
              `SELECT artifact_id,data-'content' AS data FROM artifact_heads
               WHERE project_id=$1 AND intent_id=$2 AND
               (data->>'logicalKey'=$3 OR data->>'id'=$3 OR data->'aliases' ? $3 OR NOT data ? 'logicalKey')
               LIMIT 10001 FOR SHARE`,
              [scope.projectId, scope.intentId, entityId],
            )
          ).rows;
          if (rows.length > 10000)
            throw new PlatformError(
              'ARTIFACT_RESULT_LIMIT',
              'Artifact anchor exceeds the bounded read limit',
              413,
            );
          let selected;
          try {
            selected = selectCanonicalArtifact(
              resolveArtifactGroup(
                rows.map((row) => artifactRow(scope, row.data, row.artifact_id)),
                scope.intentId,
                entityId,
              ),
            );
          } catch (error) {
            if (error.code === 'ambiguous_artifact')
              throw new PlatformError(error.code, error.message, 409);
            throw error;
          }
          if (!selected || selected.superseded_at)
            throw new PlatformError('ANCHOR_NOT_FOUND', 'Artifact not found in this intent', 404);
          entityTitle = selected.title;
        }
        if (entityType === 'review' || entityType === 'question') {
          const row = (
            await db.query(
              `SELECT p.data FROM process_records p JOIN executions e USING(execution_id)
             WHERE e.project_id=$1 AND p.execution_id=$2 AND p.record_key=$3 FOR SHARE OF e,p`,
              [scope.projectId, scope.intentId, `HUMAN#${entityId}`],
            )
          ).rows[0];
          if (!row)
            throw new PlatformError('ANCHOR_NOT_FOUND', 'Gate not found in this intent', 404);
          if (entityType === 'question') {
            if (questionIndex === undefined)
              throw new PlatformError(
                'QUESTION_NOT_FOUND',
                'Choose a questionIndex in this gate',
                400,
              );
            const questions = Array.isArray(row.data.questions)
              ? row.data.questions
              : parseJsonArray(row.data.questions);
            const question = questions[questionIndex];
            const title = question?.text ?? question?.question;
            if (typeof title !== 'string' || !title.trim())
              throw new PlatformError('QUESTION_NOT_FOUND', 'Question not found in this gate', 404);
            entityTitle = title;
          } else entityTitle = row.data.summary ?? '';
        }
        const now = clock();
        const data = {
          id: `disc-${ids()}`,
          title: null,
          entityType,
          entityId,
          ...(questionIndex !== undefined ? { questionIndex } : {}),
          entityTitle: entityTitle || String(input.entityTitle ?? '').slice(0, 1000),
          sprintId: scope.intentId,
          status: 'open',
          createdAt: now,
          lastMessageAt: now,
          createdBy: actor.userId,
          createdByName: actor.displayName ?? '',
        };
        const result = await db.query(
          `INSERT INTO discussions(project_id,intent_id,entity_type,entity_id,question_index,discussion_id,data)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(project_id,intent_id,entity_type,entity_id,question_index)
           DO UPDATE SET discussion_id=discussions.discussion_id RETURNING data`,
          [...key, data.id, data],
        );
        if (result.rows[0].data.id === data.id)
          await emit(db, scope, {
            action: 'discussion.updated',
            discussionId: data.id,
            projectId: scope.projectId,
            intentId: scope.intentId,
            refresh: true,
          });
        return result.rows[0].data;
      });
    },
    async messages(scope, actor, discussionId, input = {}) {
      requireFields(input, ['before', 'after', 'limit', 'messageId']);
      const before = parseCursor(input.before),
        after = parseCursor(input.after);
      if (before === undefined || after === undefined || (before && after))
        throw new PlatformError('INVALID_CURSOR', 'Use one cursor in timestamp,id form');
      if (input.messageId && (!MESSAGE_ID_RE.test(input.messageId) || before || after))
        throw new PlatformError(
          'INVALID_MESSAGE_ID',
          'Provide a valid messageId without pagination cursors',
        );
      const requested = Number(input.limit ?? DEFAULT_PAGE_SIZE);
      const limit = Math.min(
        Number.isFinite(requested) && requested >= 1 ? Math.trunc(requested) : DEFAULT_PAGE_SIZE,
        MAX_PAGE_SIZE,
      );
      return withIntent(scope, actor, 'read', async (db) => {
        await thread(db, scope, discussionId);
        if (input.messageId) {
          const { rows } = await db.query(
            'SELECT data FROM discussion_messages WHERE discussion_id=$1 AND message_id=$2',
            [discussionId, input.messageId],
          );
          if (!rows.length) throw new PlatformError('MESSAGE_NOT_FOUND', 'Message not found', 404);
          return { messages: [rows[0].data], hasMore: false };
        }
        const point = after ?? before;
        const timestamp = after ? 'updated_at' : 'created_at';
        const { rows } = await db.query(
          `SELECT data FROM discussion_messages WHERE discussion_id=$1
           ${point ? `AND (${timestamp},message_id) ${after ? '>' : '<'} ($3,$4)` : ''}
           ORDER BY ${timestamp} ${after ? 'ASC' : 'DESC'},message_id ${after ? 'ASC' : 'DESC'} LIMIT $2`,
          [discussionId, limit + 1, ...(point ? [point.ts, point.id] : [])],
        );
        const messages = rows.slice(0, limit).map((row) => row.data);
        return { messages: after ? messages : messages.toReversed(), hasMore: rows.length > limit };
      });
    },
    async post(scope, actor, discussionId, input) {
      requireFields(input, ['id', 'content', 'mentions', 'attachments']);
      if (!MESSAGE_ID_RE.test(input.id ?? ''))
        throw new PlatformError(
          'INVALID_MESSAGE_ID',
          'Invalid message id: expected dm-{ts}-{rand}',
        );
      const references = input.attachments ?? [];
      if (!Array.isArray(references) || references.length > 20)
        throw new PlatformError('INVALID_ATTACHMENTS', 'Provide at most 20 attachment references');
      const seen = new Set();
      for (const ref of references) {
        if (
          !ref ||
          !['file', 'artifact'].includes(ref.kind) ||
          typeof ref.versionId !== 'string' ||
          !ref.versionId ||
          ref.versionId === 'current' ||
          ref.versionId.length > 2048 ||
          (ref.kind === 'file'
            ? !isDiscussionAttachmentId(ref.attachmentId)
            : typeof ref.artifactId !== 'string' || !ref.artifactId) ||
          (ref.logicalKey !== undefined && typeof ref.logicalKey !== 'string')
        )
          throw new PlatformError(
            'INVALID_ATTACHMENTS',
            'Attachment references must name an immutable file or artifact version',
          );
        const key = JSON.stringify([
          ref.kind,
          ref.attachmentId ?? ref.artifactId,
          ref.logicalKey,
          ref.versionId,
        ]);
        if (seen.has(key))
          throw new PlatformError('INVALID_ATTACHMENTS', 'Duplicate attachment reference');
        seen.add(key);
      }
      const content = typeof input.content === 'string' ? input.content : '';
      if ((!content.trim() && !references.length) || content.length > MAX_CONTENT_LENGTH)
        throw new PlatformError(
          'INVALID_MESSAGE',
          `Message content must contain 1-${MAX_CONTENT_LENGTH} characters`,
        );
      return withIntent(scope, actor, 'write', async (db) => {
        const discussion = await thread(db, scope, discussionId, true);
        const requested = Array.isArray(input.mentions)
          ? input.mentions.filter((id) => typeof id === 'string')
          : [];
        const members = requested.length
          ? (
              await db.query(
                'SELECT m.user_id FROM memberships m JOIN platform_users u USING(user_id) WHERE m.space_id=$1 AND m.user_id=ANY($2::text[]) AND u.deletion IS NULL',
                [scope.projectId, requested],
              )
            ).rows.map((row) => row.user_id)
          : [];
        const mentions = canonicalMentions(members);
        const requestHash = payloadHashOf(content, canonicalMentions(requested), references);
        const old = (
          await db.query(
            'SELECT data,payload_hash,request_hash FROM discussion_messages WHERE discussion_id=$1 AND message_id=$2',
            [discussionId, input.id],
          )
        ).rows[0];
        if (old) {
          const expected = old.request_hash ?? old.payload_hash;
          const actual = old.request_hash
            ? requestHash
            : payloadHashOf(content, mentions, references);
          if (expected !== actual || old.data.authorId !== actor.userId)
            throw conditionalFailure('Message id was already used for another author or payload');
          return old.data;
        }
        const fileRefs = references.filter((ref) => ref.kind === 'file');
        if (fileRefs.length && !messageFiles)
          throw new PlatformError(
            'DISCUSSION_FILES_UNAVAILABLE',
            'File storage is not configured',
            501,
          );
        const attachments = fileRefs.length
          ? await messageFiles.resolve(db, { ...scope, discussionId }, actor, fileRefs)
          : [];
        const artifactClaims = [];
        for (const ref of references.filter((item) => item.kind === 'artifact')) {
          const { rows } = await db.query(
            `SELECT artifact_id,data,snapshot_hash FROM artifact_checkpoints
             WHERE project_id=$1 AND intent_id=$2 AND version_id=$3
             AND (data->>'id'=$4 OR data->'aliases' ? $4)
             AND ($5::text IS NULL OR data->>'logicalKey'=$5 OR data->>'logicalKey' IS NULL)
             LIMIT 2 FOR SHARE`,
            [
              scope.projectId,
              scope.intentId,
              ref.versionId,
              ref.artifactId,
              ref.logicalKey ?? null,
            ],
          );
          const matching = rows.filter(
            (row) =>
              !ref.logicalKey ||
              artifactLogicalKeyFromRow(artifactRow(scope, row.data)) === ref.logicalKey,
          );
          if (matching.length !== 1)
            throw new PlatformError(
              'ARTIFACT_REFERENCE_UNAVAILABLE',
              'Pin one unambiguous artifact version before sharing it',
              404,
            );
          const saved = matching[0],
            pin = saved.data;
          if (
            typeof pin.content !== 'string' ||
            artifactSnapshotHash(artifactRow(scope, pin)) !== saved.snapshot_hash
          )
            throw new PlatformError(
              'ARTIFACT_INTEGRITY_FAILED',
              'Artifact reference integrity failed',
              502,
            );
          artifactClaims.push({ artifactId: saved.artifact_id, versionId: ref.versionId });
          attachments.push({
            kind: 'artifact',
            artifactId: pin.id,
            logicalKey: artifactLogicalKeyFromRow(artifactRow(scope, pin)),
            versionId: ref.versionId,
            title: pin.title || pin.id,
            filename: `${pin.title || 'artifact'}.md`,
            mimeType: 'text/markdown',
            size: Buffer.byteLength(pin.content),
            generation: pin.generation ?? 1,
            contentHash: createHash('sha256').update(pin.content).digest('hex'),
          });
        }
        const hash = payloadHashOf(content, mentions, attachments);
        const now = clock();
        const message = {
          id: input.id,
          content,
          authorId: actor.userId,
          authorName: actor.displayName ?? '',
          authorType: 'user',
          mentions,
          attachments,
          redacted: false,
          createdAt: now,
          updatedAt: now,
          discussionId,
          sprintId: scope.intentId,
        };
        await db.query(
          'INSERT INTO discussion_messages(discussion_id,message_id,created_at,updated_at,payload_hash,data,request_hash) VALUES($1,$2,$3,$3,$4,$5,$6)',
          [discussionId, input.id, now, hash, message, requestHash],
        );
        if (fileRefs.length)
          await messageFiles.retain(
            db,
            { ...scope, discussionId },
            input.id,
            attachments.filter((ref) => ref.kind === 'file'),
          );
        for (const ref of artifactClaims)
          await db.query(
            'INSERT INTO discussion_artifact_links(discussion_id,message_id,project_id,intent_id,artifact_id,version_id) VALUES($1,$2,$3,$4,$5,$6)',
            [
              discussionId,
              input.id,
              scope.projectId,
              scope.intentId,
              ref.artifactId,
              ref.versionId,
            ],
          );
        await db.query('UPDATE discussions SET data=$2 WHERE discussion_id=$1', [
          discussionId,
          {
            ...discussion,
            lastMessageAt: discussion.lastMessageAt > now ? discussion.lastMessageAt : now,
          },
        ]);
        await readCursor(db, discussionId, actor.userId, now, input.id);
        await emit(db, scope, messageHint(discussionId, input.id));
        return message;
      });
    },
    async update(scope, actor, discussionId, input) {
      requireFields(input, ['status', 'resolutionSummary', 'outcomeMessageId']);
      if (!['open', 'resolved'].includes(input.status))
        throw new PlatformError('INVALID_DISCUSSION_STATUS', 'status must be open or resolved');
      return withIntent(scope, actor, 'write', async (db) => {
        const old = await thread(db, scope, discussionId, true);
        const outcome = typeof input.outcomeMessageId === 'string' ? input.outcomeMessageId : '';
        if (
          outcome &&
          !(
            await db.query(
              'SELECT 1 FROM discussion_messages WHERE discussion_id=$1 AND message_id=$2',
              [discussionId, outcome],
            )
          ).rowCount
        )
          throw new PlatformError(
            'INVALID_OUTCOME',
            'outcomeMessageId is not a message of this thread',
          );
        const {
          resolvedBy: _by,
          resolvedByName: _name,
          resolvedAt: _at,
          resolutionSummary: _summary,
          outcomeMessageId: _outcome,
          ...base
        } = old;
        const data = {
          ...base,
          status: input.status,
          ...(input.status === 'resolved'
            ? {
                resolvedBy: actor.userId,
                resolvedByName: actor.displayName ?? '',
                resolvedAt: clock(),
                resolutionSummary:
                  typeof input.resolutionSummary === 'string'
                    ? input.resolutionSummary.slice(0, 2000)
                    : '',
                ...(outcome ? { outcomeMessageId: outcome } : {}),
              }
            : {}),
        };
        await db.query('UPDATE discussions SET data=$2 WHERE discussion_id=$1', [
          discussionId,
          data,
        ]);
        await emit(db, scope, { action: 'discussion.updated', discussionId, refresh: true });
        return data;
      });
    },
    async redact(scope, actor, discussionId, messageId) {
      return withIntent(scope, actor, 'manage', async (db) => {
        await thread(db, scope, discussionId, true);
        const old = (
          await db.query(
            'SELECT data FROM discussion_messages WHERE discussion_id=$1 AND message_id=$2',
            [discussionId, messageId],
          )
        ).rows[0]?.data;
        if (!old) throw new PlatformError('MESSAGE_NOT_FOUND', 'Message not found', 404);
        if (old.redacted) return old;
        const now = new Date(
          Math.max(Date.parse(clock()), Date.parse(old.updatedAt) + 1),
        ).toISOString();
        const data = {
          ...old,
          content: REDACTION_PLACEHOLDER(actor.displayName ?? ''),
          attachments: [],
          redacted: true,
          redactedBy: actor.userId,
          redactedByName: actor.displayName ?? '',
          redactedAt: now,
          updatedAt: now,
        };
        await db.query(
          'UPDATE discussion_messages SET data=$3,updated_at=$4 WHERE discussion_id=$1 AND message_id=$2',
          [discussionId, messageId, data, now],
        );
        if (messageFiles) await messageFiles.release(db, { ...scope, discussionId }, messageId);
        await db.query(
          'DELETE FROM discussion_artifact_links WHERE discussion_id=$1 AND message_id=$2',
          [discussionId, messageId],
        );
        await emit(db, scope, {
          action: 'discussion.message.redacted',
          discussionId,
          messageId,
          content: data.content,
          redactedBy: data.redactedByName,
          updatedAt: now,
        });
        return data;
      });
    },
    async markRead(scope, actor, discussionId, input) {
      requireFields(input, ['lastReadAt', 'lastReadMessageId']);
      return withIntent(scope, actor, 'read', async (db) => {
        await thread(db, scope, discussionId);
        if (
          !(
            await db.query(
              'SELECT 1 FROM discussion_messages WHERE discussion_id=$1 AND message_id=$2 AND created_at=$3',
              [discussionId, input.lastReadMessageId, input.lastReadAt],
            )
          ).rowCount
        )
          throw new PlatformError(
            'INVALID_READ_CURSOR',
            'Read cursor must identify a message of this thread',
          );
        return readCursor(
          db,
          discussionId,
          actor.userId,
          input.lastReadAt,
          input.lastReadMessageId,
        );
      });
    },
    async search(scope, actor, input) {
      requireFields(input, ['q', 'limit', 'author', 'status', 'entityType']);
      const { q, limit = SEARCH_MAX_LIMIT, author = '', status = '', entityType = '' } = input;
      if (status && !['open', 'resolved'].includes(status))
        throw new PlatformError('INVALID_SEARCH', 'status must be open or resolved');
      if (entityType && !['intent', 'artifact', 'review', 'question', 'item'].includes(entityType))
        throw new PlatformError('INVALID_SEARCH', 'Invalid entityType filter');
      if (
        typeof q !== 'string' ||
        q.trim().length < SEARCH_MIN_QUERY ||
        q.length > MAX_CONTENT_LENGTH
      )
        throw new PlatformError(
          'INVALID_SEARCH',
          `Search requires at least ${SEARCH_MIN_QUERY} characters`,
        );
      const size = Math.min(
        Number.isSafeInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : SEARCH_MAX_LIMIT,
        SEARCH_MAX_LIMIT,
      );
      return withIntent(scope, actor, 'read', async (db) => {
        const { rows } = await db.query(
          `SELECT d.data AS discussion,m.data AS message FROM discussions d
           LEFT JOIN discussion_messages m ON m.discussion_id=d.discussion_id
             AND strpos(m.data->>'content',$3)>0
             AND ($5='' OR m.data->>'authorId'=$5)
           WHERE d.project_id=$1 AND d.intent_id=$2 AND
             ($6='' OR d.data->>'status'=$6) AND ($7='' OR d.entity_type=$7) AND
             (m.message_id IS NOT NULL OR ($5='' AND strpos(d.data->>'entityTitle',$3)>0))
           ORDER BY COALESCE(m.created_at,d.data->>'lastMessageAt') DESC,d.discussion_id,m.message_id DESC LIMIT $4`,
          [scope.projectId, scope.intentId, q.trim(), size, author, status, entityType],
        );
        return {
          results: rows.map((row) => ({
            discussion: row.discussion,
            ...(row.message ? { message: row.message } : {}),
          })),
        };
      });
    },
  });
}
