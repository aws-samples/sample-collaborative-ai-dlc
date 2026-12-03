import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { executionMetaKey, executionPk } from './v2-process-keys.js';

export const MAX_DISCUSSION_ATTACHMENTS = 20;
export const MAX_DISCUSSION_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DISCUSSION_UPLOAD_SECONDS = 300;
export const DISCUSSION_ABANDONED_MS = 24 * 60 * 60 * 1000;
export const DISCUSSION_ATTACHMENT_CLEANUP = 'DISCUSSION_ATTACHMENTS';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const draftAttachmentId = new RegExp(`^(${uuid})\\.(${uuid})$`, 'i');
const attachmentIdPattern = new RegExp(`^(?:${uuid}\\.)?${uuid}$`, 'i');
export const isDiscussionAttachmentId = (id) =>
  typeof id === 'string' && attachmentIdPattern.test(id);
// New file IDs carry the draft ID so commit, remove and message retries can
// find the same upload. Plain UUIDs still identify files from older clients.
export const discussionAttachmentDraftId = (id) =>
  typeof id === 'string' ? draftAttachmentId.exec(id)?.[1] : undefined;
export const attachmentRecordKey = (intentId, discussionId, draftId) => ({
  pk: executionPk(intentId),
  sk: draftId
    ? `DISCUSSION_DRAFT#${discussionId}#${draftId}`
    : `DISCUSSION_ATTACHMENTS#${discussionId}`,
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
const checkQuota = (files, label = 'A discussion') => {
  if (
    files.length > MAX_DISCUSSION_ATTACHMENTS ||
    files.reduce((sum, file) => sum + file.size, 0) > MAX_DISCUSSION_ATTACHMENT_BYTES
  ) {
    fail(400, `${label} can hold at most 20 files and 10 MiB combined`);
  }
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
  const read = (intentId, discussionId, draftId) =>
    get(attachmentRecordKey(intentId, discussionId, draftId));
  const put = (row, previous) => ({
    Put: {
      TableName: table(),
      Item: row,
      ConditionExpression: previous ? 'revision = :revision' : 'attribute_not_exists(pk)',
      ...(previous ? { ExpressionAttributeValues: { ':revision': previous.revision } } : {}),
    },
  });
  const newRecord = (scope, draftId) => ({
    ...attachmentRecordKey(scope.intentId, scope.discussionId, draftId),
    intentId: scope.intentId,
    discussionId: scope.discussionId,
    projectId: scope.projectId,
    ...(draftId ? { draftId } : {}),
    files: [],
    revision: 0,
  });
  const prepare = (state) => {
    const due = Math.min(
      ...state.files
        .filter((file) => file.status === 'removed' || !file.references)
        .map((file) => (file.status === 'removed' ? clock() : file.abandonedAt)),
    );
    delete state.GSI3PK;
    delete state.GSI3SK;
    delete state.agentAuthTtl;
    Object.assign(state, dueIndex(state, Math.max(due, state.cleanupRetryAt ?? 0)));
    // Only empty draft records can expire directly. Nonempty ones must pass
    // through cleanup first so their S3 objects are not left behind.
    if (state.draftId && !state.files.length) {
      state.agentAuthTtl = Math.floor((clock() + DISCUSSION_ABANDONED_MS) / 1000);
    }
    state.revision++;
    return state;
  };
  const mutate = async (scope, change, messageId, attachmentIds = []) => {
    const draftIds = [...new Set(attachmentIds.map(discussionAttachmentDraftId).filter(Boolean))];
    for (let attempt = 0; attempt < 5; attempt++) {
      // Files move from draft to discussion when sent. Read in that order so
      // promotion during these reads cannot make an existing file disappear.
      const previousDrafts = await Promise.all(
        draftIds.map((id) => read(scope.intentId, scope.discussionId, id)),
      );
      const previous = await read(scope.intentId, scope.discussionId);
      const priorMessage = messageId
        ? await get(messageKey(scope.intentId, scope.discussionId, messageId))
        : null;
      const drafts = new Map(
        draftIds.map((id, index) => [
          id,
          structuredClone(previousDrafts[index] ?? newRecord(scope, id)),
        ]),
      );
      const state = structuredClone(previous ?? newRecord(scope));
      const result = change(state, priorMessage, drafts);
      if (result.unchanged) return result.value;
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
        put(prepare(state), previous),
        ...draftIds.map((id, index) => put(prepare(drafts.get(id)), previousDrafts[index])),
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
  const fileRecord = (state, drafts, attachmentId) =>
    fileAt(state, attachmentId)
      ? state
      : (drafts.get(discussionAttachmentDraftId(attachmentId)) ?? state);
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
      mutate(
        scope,
        (state, _message, drafts) => {
          const record = fileRecord(state, drafts, file.attachmentId);
          if (record.draftId) {
            if (record.uploadedBy && record.uploadedBy !== file.uploadedBy) {
              fail(403, 'Only the uploader can add files to this draft');
            }
            record.uploadedBy = file.uploadedBy;
          }
          const existing = fileAt(record, file.attachmentId);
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
          const active = record.files.filter(
            (entry) =>
              entry.status !== 'removed' &&
              (record.draftId || entry.references > 0 || entry.uploadedBy === file.uploadedBy),
          );
          checkQuota([...active, file], record.draftId ? 'A message' : 'A discussion');
          record.files.push(file);
          return { value: file };
        },
        undefined,
        [file.attachmentId],
      ),
    commit: (scope, attachmentId, version) =>
      mutate(
        scope,
        (state, _message, drafts) => {
          const file = fileAt(fileRecord(state, drafts, attachmentId), attachmentId);
          if (
            !file ||
            file.status === 'removed' ||
            (!file.references && file.abandonedAt <= clock())
          ) {
            fail(410, 'Upload reservation expired or was removed');
          }
          if (file.status === 'ready') return { unchanged: true, value: file };
          Object.assign(file, version, { status: 'ready' });
          return { value: file };
        },
        undefined,
        [attachmentId],
      ),
    claim: (scope, { messageId, authorId, payloadHash, attachments }) =>
      mutate(
        scope,
        (state, existing, drafts) => {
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
            const record = fileRecord(state, drafts, reference.attachmentId);
            const file = requireReady(record, reference);
            if (
              (!file.published && file.uploadedBy !== authorId) ||
              (!file.references && file.abandonedAt <= clock())
            ) {
              fail(403, 'Attachment is not available to this author');
            }
            if (record !== state) {
              record.files = record.files.filter((entry) => entry !== file);
              state.files.push(file);
            }
            file.references = (file.references ?? 0) + 1;
          }
          // Other authors can upload independently; enforce the shared limit
          // when their files are added to messages, in the same transaction.
          checkQuota(state.files.filter((file) => file.references > 0));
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
        attachments.map((reference) => reference.attachmentId),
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
      mutate(
        scope,
        (state, _message, drafts) => {
          const file = fileAt(fileRecord(state, drafts, attachmentId), attachmentId);
          if (!file) return { unchanged: true };
          if (file.uploadedBy !== authorId)
            fail(403, 'Only the uploader can remove an unsent file');
          if (file.references) fail(409, 'File is already attached to a message');
          file.status = 'removed';
          return {};
        },
        undefined,
        [attachmentId],
      ),
    expire: (scope, attachmentId) =>
      mutate(
        scope,
        (state, _message, drafts) => {
          const file = fileAt(fileRecord(state, drafts, attachmentId), attachmentId);
          if (!file || file.status === 'removed' || file.references || file.abandonedAt > clock())
            return { unchanged: true };
          file.status = 'removed';
          return {};
        },
        undefined,
        [attachmentId],
      ),
    forget: (scope, attachmentId) =>
      mutate(
        scope,
        (state, _message, drafts) => {
          const record = fileRecord(state, drafts, attachmentId);
          const file = fileAt(record, attachmentId);
          if (!file || file.status !== 'removed') return { unchanged: true };
          record.files = record.files.filter((entry) => entry !== file);
          return {};
        },
        undefined,
        [attachmentId],
      ),
    // Cleanup must also advance after intent deletion closes normal file writes.
    // Change only its schedule; a conditional write cannot recreate a deleted row.
    scheduleCleanup: async (record, retryAt = null) => {
      const previous = await get({ pk: record.pk, sk: record.sk });
      if (!previous?.GSI3SK) return;
      // Expiring a file changes this row during the sweep. Retry work still due,
      // but leave a newer future schedule or a completed row alone.
      if (
        previous.revision !== record.revision &&
        (retryAt === null || previous.GSI3SK > `${new Date(clock()).toISOString()}#\uffff`)
      )
        return;
      const next = { ...previous, revision: previous.revision + 1 };
      delete next.GSI3PK;
      delete next.GSI3SK;
      if (retryAt !== null) Object.assign(next, dueIndex(next, retryAt));
      try {
        await ddb.send(new TransactWriteCommand({ TransactItems: [put(next, previous)] }));
      } catch (error) {
        if (!conditionalFailure(error)) throw error;
        // A concurrent send, redaction or deletion now owns this row's schedule.
      }
    },
    due: async ({ cursor, before = clock() } = {}) => {
      const result = await ddb.send(
        new QueryCommand({
          TableName: table(),
          IndexName: 'GSI3',
          KeyConditionExpression: 'GSI3PK = :pk AND GSI3SK <= :before',
          ExpressionAttributeValues: {
            ':pk': DISCUSSION_ATTACHMENT_CLEANUP,
            ':before': `${new Date(before).toISOString()}#\uffff`,
          },
          Limit: 10,
          ...(cursor ? { ExclusiveStartKey: cursor } : {}),
        }),
      );
      return { records: result.Items ?? [], cursor: result.LastEvaluatedKey };
    },
  };
};
