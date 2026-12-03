import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectTaggingCommand,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  createDiscussionAttachmentStore,
  discussionAttachmentKey,
  DiscussionAttachmentError,
  DISCUSSION_ABANDONED_MS,
  DISCUSSION_UPLOAD_SECONDS,
  fileReference,
  discussionAttachmentDraftId,
  isDiscussionAttachmentId,
} from '../shared/discussion-attachments.js';
import { validateAttachmentDescriptor } from '../shared/attachment-validation.js';
import { purgeAttachmentObjects } from '../shared/attachment-storage.js';
import {
  listDiscussionArtifacts,
  pinDiscussionArtifact,
  readDiscussionArtifact,
} from '../shared/discussion-artifacts.js';
import { executionMetaKey } from '../shared/v2-process-keys.js';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, s3, query } from './clients.js';
import {
  fetchDiscussionAttachmentMessages,
  fetchDiscussionInScope,
  fetchMessageInDiscussion,
} from './data-access.js';
import { getCaller, mapMessage } from './mappers.js';
import { authorizeScope } from './services.js';
import { resolveScope } from './scope.js';
import { Logger } from '@aws-lambda-powertools/logger';
import { authorizedDiscussionFile } from '../shared/discussion-attachment-access.js';

export const attachmentStore = createDiscussionAttachmentStore({ ddb });
const logger = new Logger({ persistentKeys: { component: 'discussion-attachments' } });
const bucket = () => process.env.ARTIFACTS_BUCKET;
const fail = (status, message) => {
  throw new DiscussionAttachmentError(status, message);
};
const jsonBody = (event) => {
  try {
    return JSON.parse(event.body || '{}');
  } catch {
    return fail(400, 'Invalid JSON body');
  }
};
export const attachmentScopeFor = (scope, discussionId) => ({
  projectId: scope.projectId,
  intentId: scope.rootId,
  discussionId,
});
const readFile = async (scope, attachmentId) => {
  const draftId = discussionAttachmentDraftId(attachmentId);
  if (draftId) {
    const draft = await attachmentStore.read(scope.intentId, scope.discussionId, draftId);
    const file = draft?.files.find((entry) => entry.attachmentId === attachmentId);
    if (file) return file;
  }
  // Read the discussion after the draft: sending moves the file between them
  // atomically, and a concurrent read must not miss both copies.
  return (await attachmentStore.read(scope.intentId, scope.discussionId))?.files.find(
    (entry) => entry.attachmentId === attachmentId,
  );
};

export const cleanupDiscussionAttachments = async (scope) => {
  const record = await attachmentStore.read(scope.intentId, scope.discussionId, scope.draftId);
  for (const file of record?.files ?? []) {
    if (!file.references && file.abandonedAt <= Date.now()) {
      await attachmentStore.expire(scope, file.attachmentId);
    }
    const current = await readFile(scope, file.attachmentId);
    if (current?.status !== 'removed') continue;
    for (const area of ['staging', 'committed']) {
      await purgeAttachmentObjects({
        s3,
        bucket: bucket(),
        prefix: discussionAttachmentKey(
          area,
          scope.intentId,
          scope.discussionId,
          file.attachmentId,
          file.extension,
        ),
        exactKey: true,
      });
    }
    await attachmentStore.forget(scope, file.attachmentId);
  }
};

const cleanupAttachmentRecord = async (record) => {
  const scope = {
    intentId: record.intentId,
    projectId: record.projectId,
    discussionId: record.discussionId,
    ...(record.draftId ? { draftId: record.draftId } : {}),
  };
  const messageId = record.sk.startsWith('DISCUSSION_FILES#')
    ? record.sk.slice(`DISCUSSION_FILES#${record.discussionId}#`.length)
    : undefined;
  const meta = (
    await ddb.send(
      new GetCommand({
        TableName: process.env.V2_PROCESS_TABLE,
        Key: executionMetaKey(scope.intentId),
        ConsistentRead: true,
      }),
    )
  ).Item;
  if (!meta || meta.discussionAttachmentsClosed) {
    for (const area of ['staging', 'committed']) {
      await purgeAttachmentObjects({
        s3,
        bucket: bucket(),
        prefix: `discussion-attachments/${area}/${scope.intentId}/${scope.discussionId}/`,
      });
    }
    await attachmentStore.scheduleCleanup(record);
    return;
  }
  if (messageId) {
    const vertex = await query((g) => fetchMessageInDiscussion(g, record.discussionId, messageId));
    if (vertex && !mapMessage(vertex).redacted) {
      await attachmentStore.complete(scope, messageId, record.revision);
    } else {
      await attachmentStore.release(scope, messageId, record.revision);
    }
  }
  await cleanupDiscussionAttachments(scope);
};

export const cleanupAbandonedDiscussionAttachments = async ({ timeBudgetMs = 20_000 } = {}) => {
  const before = Date.now();
  const deadline = before + timeBudgetMs;
  let cursor;
  let failures = 0;
  do {
    const page = await attachmentStore.due({ cursor, before });
    for (const record of page.records) {
      if (Date.now() >= deadline) break;
      try {
        await cleanupAttachmentRecord(record);
      } catch (error) {
        failures++;
        logger.error('Discussion attachment cleanup failed', error, {
          intentId: record.intentId,
          discussionId: record.discussionId,
        });
        await attachmentStore
          .scheduleCleanup(record, Date.now() + 15 * 60 * 1000)
          .catch((retryError) => logger.error('Could not schedule file cleanup retry', retryError));
      }
    }
    cursor = page.cursor;
  } while (cursor && Date.now() < deadline);
  if (failures) throw new Error(`Discussion attachment cleanup failed for ${failures} records`);
};

const validateArtifactLogicalKey = (reference) => {
  if (
    reference.logicalKey !== undefined &&
    (typeof reference.logicalKey !== 'string' ||
      !reference.logicalKey ||
      reference.logicalKey.length > 4096)
  ) {
    fail(400, 'Invalid artifact logical key');
  }
};

const attachmentReferenceId = (reference) => {
  if (
    !reference ||
    !['file', 'artifact'].includes(reference.kind) ||
    typeof reference.versionId !== 'string' ||
    !reference.versionId ||
    reference.versionId.length > 1024 ||
    reference.versionId === 'current'
  ) {
    fail(400, 'Attachment references must identify a committed version');
  }
  const id = reference.kind === 'file' ? reference.attachmentId : reference.artifactId;
  if (typeof id !== 'string' || !id || id.length > 512) fail(400, 'Invalid attachment identity');
  if (reference.kind === 'artifact') validateArtifactLogicalKey(reference);
  return id;
};

export const resolveMessageAttachments = async (scope, discussionId, raw) => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 20) fail(400, 'Provide at most 20 attachment references');
  if (!raw.length) return [];
  const draftIds = [
    ...new Set(
      raw
        .filter((reference) => reference?.kind === 'file')
        .map((reference) => discussionAttachmentDraftId(reference.attachmentId))
        .filter(Boolean),
    ),
  ];
  const drafts = await Promise.all(
    draftIds.map((draftId) => attachmentStore.read(scope.rootId, discussionId, draftId)),
  );
  const state = raw.some((reference) => reference?.kind === 'file')
    ? await attachmentStore.read(scope.rootId, discussionId)
    : null;
  const seen = new Set();
  const result = [];
  for (const reference of raw) {
    const id = attachmentReferenceId(reference);
    const identity = JSON.stringify([
      reference.kind,
      id,
      reference.versionId,
      reference.kind === 'artifact' ? (reference.logicalKey ?? null) : null,
    ]);
    if (seen.has(identity)) fail(400, 'Duplicate attachment reference');
    seen.add(identity);
    if (reference.kind === 'file') {
      const file =
        state?.files.find((entry) => entry.attachmentId === id) ??
        drafts.flatMap((draft) => draft?.files ?? []).find((entry) => entry.attachmentId === id);
      if (file?.status !== 'ready' || file.s3VersionId !== reference.versionId) {
        fail(409, 'Attachment is unavailable or has not finished uploading');
      }
      result.push(fileReference(file));
    } else {
      const pinned = await query((g) => pinDiscussionArtifact(g, scope.rootId, reference));
      // Old messages were hashed without a logical key. Retrying their original
      // payload must retain that identity even when the lineage now supplies it.
      if (reference.logicalKey === undefined) delete pinned.logicalKey;
      result.push(pinned);
    }
  }
  return result;
};

export const retainMessageFiles = async (scope, messageId, authorId, payloadHash, attachments) => {
  const files = attachments.filter((attachment) => attachment.kind === 'file');
  if (!files.length) return;
  await attachmentStore.claim(scope, { messageId, authorId, payloadHash, attachments: files });
  const state = await attachmentStore.read(scope.intentId, scope.discussionId);
  for (const reference of files) {
    const file = state.files.find((entry) => entry.attachmentId === reference.attachmentId);
    await s3.send(
      new PutObjectTaggingCommand({
        Bucket: bucket(),
        Key: file.s3Key,
        VersionId: file.s3VersionId,
        Tagging: { TagSet: [{ Key: 'retention', Value: 'retained' }] },
      }),
    );
  }
};

// Quorum can read files shared in saved messages that have not been redacted.
export const filesForDiscussionAssist = async (scope, discussionId) => {
  const messages = await query(async (g) =>
    (await fetchDiscussionAttachmentMessages(g, scope.rootId, discussionId)).map(mapMessage),
  );
  const hasArtifactReferences = messages.some(
    (message) =>
      !message.redacted && message.attachments.some((reference) => reference?.kind === 'artifact'),
  );
  if (
    !messages.some(
      (message) =>
        !message.redacted && message.attachments.some((reference) => reference?.kind === 'file'),
    )
  ) {
    return { files: [], omitted: [], hasArtifactReferences };
  }
  const state = await attachmentStore.read(scope.rootId, discussionId);
  const files = new Map();
  const omitted = new Set();
  for (const message of messages.filter((entry) => !entry.redacted)) {
    for (const reference of message.attachments ?? []) {
      if (reference.kind === 'file') {
        const file = state?.files.find(
          (entry) =>
            entry.attachmentId === reference.attachmentId &&
            entry.s3VersionId === reference.versionId &&
            entry.status === 'ready' &&
            entry.references > 0,
        );
        if (file) {
          const previous = files.get(file.attachmentId);
          if (previous) previous.messageIds.push(message.id);
          else
            files.set(file.attachmentId, {
              ...file,
              messageId: message.id,
              messageIds: [message.id],
            });
        } else omitted.add(reference.filename || reference.attachmentId);
      }
    }
  }
  return { files: [...files.values()], omitted: [...omitted], hasArtifactReferences };
};

const handleArtifactReferences = async (event, scope, res) => {
  const params = event.queryStringParameters ?? {};
  if (event.httpMethod === 'POST') {
    const input = jsonBody(event);
    if (typeof input.artifactId !== 'string' || typeof input.versionId !== 'string') {
      fail(400, 'An artifact and version are required');
    }
    validateArtifactLogicalKey(input);
    return res(200, await query((g) => pinDiscussionArtifact(g, scope.rootId, input)));
  }
  validateArtifactLogicalKey(params);
  const result = await query((g) =>
    params.versionId
      ? readDiscussionArtifact(g, scope.rootId, params)
      : listDiscussionArtifacts(g, scope.rootId, params.artifactId, {
          logicalKey: params.logicalKey,
        }),
  );
  return res(
    200,
    params.versionId && params.metadataOnly === 'true' ? { ...result, content: undefined } : result,
  );
};

const reserveAttachment = async (event, scope, caller, res) => {
  const { discussionId } = scope;
  const input = jsonBody(event);
  if (!isDiscussionAttachmentId(input.attachmentId)) {
    fail(400, 'Invalid attachment id');
  }
  const descriptor = validateAttachmentDescriptor(input);
  if (descriptor.error) fail(400, descriptor.error);
  const file = await attachmentStore.reserve(scope, {
    ...descriptor.value,
    attachmentId: input.attachmentId,
    uploadedBy: caller.sub,
    uploadedAt: new Date().toISOString(),
    abandonedAt: Date.now() + DISCUSSION_ABANDONED_MS,
    references: 0,
    status: 'uploading',
  });
  if (file.status === 'ready') return res(200, { attachment: fileReference(file) });
  const post = await createPresignedPost(s3, {
    Bucket: bucket(),
    Key: discussionAttachmentKey(
      'staging',
      scope.intentId,
      discussionId,
      file.attachmentId,
      file.extension,
    ),
    Expires: DISCUSSION_UPLOAD_SECONDS,
    Fields: { 'Content-Type': file.mimeType },
    Conditions: [
      ['eq', '$Content-Type', file.mimeType],
      ['content-length-range', file.size, file.size],
    ],
  });
  return res(200, { ...post, expiresIn: DISCUSSION_UPLOAD_SECONDS });
};

const commitAttachment = async (scope, file, caller, res) => {
  const { discussionId } = scope;
  const { attachmentId } = file;
  if (file.uploadedBy !== caller.sub) fail(403, 'Only the uploader can commit a file');
  if (!file.references && file.abandonedAt <= Date.now()) fail(410, 'Upload reservation expired');
  if (file.status === 'ready') return res(200, fileReference(file));
  const stagingKey = discussionAttachmentKey(
    'staging',
    scope.intentId,
    discussionId,
    attachmentId,
    file.extension,
  );
  const source = await s3.send(new HeadObjectCommand({ Bucket: bucket(), Key: stagingKey }));
  if (
    source.ContentLength !== file.size ||
    source.ContentType?.toLowerCase().split(';')[0] !== file.mimeType ||
    !source.VersionId
  ) {
    fail(400, 'Uploaded file does not match its reserved size and type');
  }
  const s3Key = discussionAttachmentKey(
    'committed',
    scope.intentId,
    discussionId,
    attachmentId,
    file.extension,
  );
  const copy = await s3.send(
    new CopyObjectCommand({
      Bucket: bucket(),
      Key: s3Key,
      CopySource: `${bucket()}/${stagingKey}?versionId=${encodeURIComponent(source.VersionId)}`,
      TaggingDirective: 'REPLACE',
      Tagging: 'retention=temporary',
    }),
  );
  if (!copy.VersionId) fail(500, 'Committed file has no immutable object version');
  let committed;
  try {
    committed = await attachmentStore.commit(scope, attachmentId, {
      s3Key,
      s3VersionId: copy.VersionId,
      uploadedAt: new Date().toISOString(),
    });
  } catch (error) {
    // An ambiguous transaction failure may already have committed this copy.
    committed = await readFile(scope, attachmentId);
    if (committed?.s3VersionId !== copy.VersionId) throw error;
  }
  if (committed.s3VersionId !== copy.VersionId) {
    await s3.send(
      new DeleteObjectCommand({ Bucket: bucket(), Key: s3Key, VersionId: copy.VersionId }),
    );
  }
  return res(200, fileReference(committed));
};

const downloadAttachment = async (event, scope, attachmentId, res) => {
  const { discussionId } = scope;
  const params = event.queryStringParameters ?? {};
  if (typeof params.messageId !== 'string' || !params.messageId) {
    fail(400, 'A message id is required');
  }
  const readable = await query((g) =>
    authorizedDiscussionFile({
      g,
      store: attachmentStore,
      intentId: scope.intentId,
      discussionId,
      messageId: params.messageId,
      attachmentId,
    }),
  );
  if (!readable) fail(404, 'Message attachment not found');
  const preview =
    params.preview === 'true' &&
    ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(readable.mimeType);
  // SVG is inert in an <img>, but direct navigation must download the document.
  const inline = preview && readable.mimeType !== 'image/svg+xml';
  const filename = encodeURIComponent(readable.filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16)}`,
  );
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket(),
      Key: readable.s3Key,
      VersionId: readable.s3VersionId,
      ResponseContentType: preview ? readable.mimeType : 'application/octet-stream',
      ResponseContentDisposition: `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`,
      ResponseCacheControl: 'private, no-store',
    }),
    { expiresIn: DISCUSSION_UPLOAD_SECONDS },
  );
  return res(200, { url, expiresIn: DISCUSSION_UPLOAD_SECONDS });
};

const handleFileAttachments = async (event, scope, caller, res) => {
  if (!bucket()) fail(503, 'Discussion attachment storage is not configured');
  const { attachmentId } = event.pathParameters;
  const path = event.resource || event.path || '';
  if (event.httpMethod === 'POST' && !attachmentId) {
    return reserveAttachment(event, scope, caller, res);
  }
  if (event.httpMethod === 'DELETE') {
    await attachmentStore.remove(scope, attachmentId, caller.sub);
    await cleanupDiscussionAttachments({
      ...scope,
      draftId: discussionAttachmentDraftId(attachmentId),
    }).catch((error) => logger.error('Removed discussion file awaits cleanup retry', error, scope));
    return res(200, {});
  }
  const file = await readFile(scope, attachmentId);
  if (!file || file.status === 'removed') fail(404, 'Attachment not found');
  if (path.endsWith('/commit') && event.httpMethod === 'POST') {
    return commitAttachment(scope, file, caller, res);
  }
  if (path.endsWith('/download') && event.httpMethod === 'GET') {
    return downloadAttachment(event, scope, attachmentId, res);
  }
  return res(404, { error: 'Not found' });
};

export const handleDiscussionAttachments = async (event, res) => {
  const scope = resolveScope(event.pathParameters);
  if (scope?.kind !== 'intent') fail(404, 'Not found');
  const caller = getCaller(event);
  const auth = await authorizeScope(scope, caller.sub, res);
  if (auth.res) return auth.res;
  if (auth.projectId !== scope.projectId) fail(404, 'Intent not found');
  const { discussionId } = event.pathParameters;
  const meta = (
    await ddb.send(
      new GetCommand({
        TableName: process.env.V2_PROCESS_TABLE,
        Key: executionMetaKey(scope.rootId),
        ConsistentRead: true,
      }),
    )
  ).Item;
  if (!meta || meta.projectId !== scope.projectId || meta.discussionAttachmentsClosed) {
    fail(404, 'Intent not found');
  }
  if (!(await query((g) => fetchDiscussionInScope(g, scope, discussionId)))) {
    fail(404, 'Discussion not found');
  }
  const path = event.resource || event.path || '';
  if (path.endsWith('/artifact-references')) {
    return handleArtifactReferences(event, scope, res);
  }
  return handleFileAttachments(event, attachmentScopeFor(scope, discussionId), caller, res);
};
