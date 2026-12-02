import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { executionMetaKey, executionPk } from './v2-process-keys.js';

export const MAX_DISCUSSION_ATTACHMENTS = 20;
export const MAX_DISCUSSION_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DISCUSSION_UPLOAD_SECONDS = 300;
export const DISCUSSION_ABANDONED_MS = 24 * 60 * 60 * 1000;
export const DISCUSSION_ATTACHMENT_CLEANUP = 'DISCUSSION_ATTACHMENTS';
export const attachmentRecordKey = (intentId, discussionId) => ({
  pk: executionPk(intentId),
  sk: `DISCUSSION_ATTACHMENTS#${discussionId}`,
});
const messageKey = (intentId, discussionId, messageId) => ({
  pk: executionPk(intentId),
  sk: `DISCUSSION_FILES#${discussionId}#${messageId}`,
});
export const discussionAttachmentKey = (area, intentId, discussionId, attachmentId, extension) =>
  `discussion-attachments/${area}/${intentId}/${discussionId}/${attachmentId}${extension}`;

export class DiscussionAttachmentError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'DiscussionAttachmentError';
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new DiscussionAttachmentError(status, message);
};
const conditionalFailure = (error) =>
  error.name === 'ConditionalCheckFailedException' || error.name === 'TransactionCanceledException';
const dueIndex = (row, due) =>
  Number.isFinite(due)
    ? {
        GSI3PK: DISCUSSION_ATTACHMENT_CLEANUP,
        GSI3SK: `${new Date(due).toISOString()}#${row.pk}#${row.sk}`,
      }
    : {};
export const fileReference = (file) => ({
  kind: 'file',
  attachmentId: file.attachmentId,
  versionId: file.s3VersionId,
  filename: file.filename,
  mimeType: file.mimeType,
  size: file.size,
  uploadedAt: file.uploadedAt,
  uploadedBy: file.uploadedBy,
});
export const canonicalAttachmentReferences = (attachments = []) =>
  attachments
    .map((attachment) =>
      attachment.kind === 'artifact'
        ? {
            kind: 'artifact',
            artifactId: attachment.artifactId,
            versionId: attachment.versionId,
            ...(attachment.logicalKey !== undefined ? { logicalKey: attachment.logicalKey } : {}),
          }
        : {
            kind: 'file',
            attachmentId: attachment.attachmentId,
            versionId: attachment.versionId,
          },
    )
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// Files belong to a discussion. Separate message claims make reference counting
// atomic and keep a failed Neptune append recoverable without an unbounded list
// of message ids on each file.
export const createDiscussionAttachmentStore = ({
  ddb,
  tableName = () => process.env.V2_PROCESS_TABLE,
  clock = Date.now,
}) => {
  const table = () => (typeof tableName === 'function' ? tableName() : tableName);
  const get = async (key) =>
    (await ddb.send(new GetCommand({ TableName: table(), Key: key, ConsistentRead: true }))).Item ??
    null;
  const read = (intentId, discussionId) => get(attachmentRecordKey(intentId, discussionId));
  const put = (row, previous) => ({
    Put: {
      TableName: table(),
      Item: row,
      ConditionExpression: previous ? 'revision = :revision' : 'attribute_not_exists(pk)',
      ...(previous ? { ExpressionAttributeValues: { ':revision': previous.revision } } : {}),
    },
  });
  const mutate = async (scope, change, messageId) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const previous = await read(scope.intentId, scope.discussionId);
      const priorMessage = messageId
        ? await get(messageKey(scope.intentId, scope.discussionId, messageId))
        : null;
      const state = structuredClone(
        previous ?? {
          ...attachmentRecordKey(scope.intentId, scope.discussionId),
          intentId: scope.intentId,
          discussionId: scope.discussionId,
          projectId: scope.projectId,
          files: [],
          revision: 0,
        },
      );
      const result = change(state, priorMessage);
      if (result.unchanged) return result.value;
      const due = Math.min(
        ...state.files
          .filter((file) => file.status === 'removed' || !file.references)
          .map((file) => (file.status === 'removed' ? clock() : file.abandonedAt)),
      );
      delete state.GSI3PK;
      delete state.GSI3SK;
      Object.assign(state, dueIndex(state, Math.max(due, state.cleanupRetryAt ?? 0)));
      state.revision++;
      const writes = [
        {
          ConditionCheck: {
            TableName: table(),
            Key: executionMetaKey(scope.intentId),
            ConditionExpression:
              'attribute_exists(pk) AND projectId = :project AND attribute_not_exists(discussionAttachmentsClosed)',
            ExpressionAttributeValues: { ':project': scope.projectId },
          },
        },
        put(state, previous),
      ];
      if (result.message) {
        const message = {
          ...messageKey(scope.intentId, scope.discussionId, messageId),
          intentId: scope.intentId,
          discussionId: scope.discussionId,
          projectId: scope.projectId,
          ...result.message,
          revision: (priorMessage?.revision ?? 0) + 1,
        };
        if (message.state === 'pending' || message.state === 'redacting') {
          Object.assign(message, dueIndex(message, message.abandonedAt));
        } else {
          delete message.GSI3PK;
          delete message.GSI3SK;
        }
        writes.push(put(message, priorMessage));
      }
      try {
        await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
        return result.value;
      } catch (error) {
        if (!conditionalFailure(error)) throw error;
        const meta = await get(executionMetaKey(scope.intentId));
        if (!meta || meta.projectId !== scope.projectId || meta.discussionAttachmentsClosed) {
          fail(404, 'Intent not found');
        }
        if (attempt === 4) fail(409, 'Discussion attachments changed; retry this request');
      }
    }
  };
  const fileAt = (state, attachmentId) =>
    state.files.find((file) => file.attachmentId === attachmentId);
  const requireReady = (state, reference) => {
    const file = fileAt(state, reference.attachmentId);
    if (file?.status !== 'ready' || file.s3VersionId !== reference.versionId) {
      fail(409, 'Attachment is unavailable or has not finished uploading');
    }
    return file;
  };
  return {
    read,
    getMessage: (scope, messageId) =>
      get(messageKey(scope.intentId, scope.discussionId, messageId)),
    reserve: (scope, file) =>
      mutate(scope, (state) => {
        const existing = fileAt(state, file.attachmentId);
        if (existing) {
          if (!existing.references && existing.abandonedAt <= clock()) {
            fail(410, 'Upload reservation expired; remove the file and select it again');
          }
          if (
            existing.uploadedBy !== file.uploadedBy ||
            existing.filename !== file.filename ||
            existing.mimeType !== file.mimeType ||
            existing.size !== file.size ||
            existing.status === 'removed'
          ) {
            fail(409, 'Attachment id already belongs to another upload');
          }
          return { unchanged: true, value: existing };
        }
        const active = state.files;
        if (
          active.length >= MAX_DISCUSSION_ATTACHMENTS ||
          active.reduce((sum, entry) => sum + entry.size, file.size) >
            MAX_DISCUSSION_ATTACHMENT_BYTES
        ) {
          fail(400, 'A discussion can hold at most 20 files and 10 MiB combined');
        }
        state.files.push(file);
        return { value: file };
      }),
    commit: (scope, attachmentId, version) =>
      mutate(scope, (state) => {
        const file = fileAt(state, attachmentId);
        if (!file || file.status === 'removed' || file.abandonedAt <= clock()) {
          fail(410, 'Upload reservation expired or was removed');
        }
        if (file.status === 'ready') return { unchanged: true, value: file };
        Object.assign(file, version, { status: 'ready' });
        return { value: file };
      }),
    claim: (scope, { messageId, authorId, payloadHash, attachments }) =>
      mutate(
        scope,
        (state, existing) => {
          if (existing) {
            if (
              existing.authorId !== authorId ||
              existing.payloadHash !== payloadHash ||
              existing.state === 'removed'
            ) {
              fail(409, 'Message attachment claim conflicts with an existing message');
            }
            return { unchanged: true };
          }
          for (const reference of attachments) {
            const file = requireReady(state, reference);
            if (
              (!file.published && file.uploadedBy !== authorId) ||
              (!file.references && file.abandonedAt <= clock())
            ) {
              fail(403, 'Attachment is not available to this author');
            }
            file.references = (file.references ?? 0) + 1;
          }
          return {
            message: {
              authorId,
              payloadHash,
              attachments,
              state: 'pending',
              abandonedAt: clock() + DISCUSSION_ABANDONED_MS,
            },
          };
        },
        messageId,
      ),
    complete: (scope, messageId, expectedRevision) =>
      mutate(
        scope,
        (state, message) => {
          if (
            !message ||
            (expectedRevision !== undefined && message.revision !== expectedRevision) ||
            (message.state !== 'pending' &&
              !(message.state === 'redacting' && expectedRevision !== undefined))
          )
            return { unchanged: true };
          for (const reference of message.attachments) {
            requireReady(state, reference).published = true;
          }
          return {
            message: { ...message, state: 'complete', GSI3PK: undefined, GSI3SK: undefined },
          };
        },
        messageId,
      ),
    beginRedaction: (scope, messageId) =>
      mutate(
        scope,
        (state, message) => {
          if (!message || message.state === 'removed') return { unchanged: true };
          // Keep the files readable until Neptune records the redaction. If the
          // request stops between stores, the cleanup worker reconciles the claim.
          return {
            message: {
              ...message,
              state: 'redacting',
              abandonedAt: clock() + DISCUSSION_ABANDONED_MS,
            },
          };
        },
        messageId,
      ),
    release: (scope, messageId, expectedRevision) =>
      mutate(
        scope,
        (state, message) => {
          if (
            !message ||
            message.state === 'removed' ||
            (expectedRevision !== undefined && message.revision !== expectedRevision)
          )
            return { unchanged: true };
          for (const reference of message.attachments) {
            const file = requireReady(state, reference);
            file.references--;
            if (!file.references) file.status = 'removed';
          }
          return {
            message: {
              ...message,
              attachments: [],
              state: 'removed',
              GSI3PK: undefined,
              GSI3SK: undefined,
            },
          };
        },
        messageId,
      ),
    remove: (scope, attachmentId, authorId) =>
      mutate(scope, (state) => {
        const file = fileAt(state, attachmentId);
        if (!file) return { unchanged: true };
        if (file.uploadedBy !== authorId) fail(403, 'Only the uploader can remove an unsent file');
        if (file.references) fail(409, 'File is already attached to a message');
        file.status = 'removed';
        return {};
      }),
    expire: (scope, attachmentId) =>
      mutate(scope, (state) => {
        const file = fileAt(state, attachmentId);
        if (!file || file.references || file.abandonedAt > clock()) return { unchanged: true };
        file.status = 'removed';
        return {};
      }),
    forget: (scope, attachmentId) =>
      mutate(scope, (state) => {
        const file = fileAt(state, attachmentId);
        if (!file || file.status !== 'removed') return { unchanged: true };
        state.files = state.files.filter((entry) => entry !== file);
        return {};
      }),
    retryCleanupLater: (scope, messageId) =>
      mutate(
        scope,
        (state, message) => {
          state.cleanupRetryAt = clock() + 15 * 60 * 1000;
          return message?.state === 'pending' || message?.state === 'redacting'
            ? { message: { ...message, abandonedAt: state.cleanupRetryAt } }
            : {};
        },
        messageId,
      ),
    due: async () =>
      (
        await ddb.send(
          new QueryCommand({
            TableName: table(),
            IndexName: 'GSI3',
            KeyConditionExpression: 'GSI3PK = :pk AND GSI3SK <= :before',
            ExpressionAttributeValues: {
              ':pk': DISCUSSION_ATTACHMENT_CLEANUP,
              ':before': `${new Date(clock()).toISOString()}#\uffff`,
            },
            Limit: 10,
          }),
        )
      ).Items ?? [],
  };
};
