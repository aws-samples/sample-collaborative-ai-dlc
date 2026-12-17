import { createHash, randomUUID } from 'node:crypto';
import {
  checkDiscussionQuota,
  DiscussionAttachmentError,
  discussionAttachmentDraftId,
  isDiscussionAttachmentId,
  fileReference,
  DISCUSSION_ABANDONED_MS,
  DISCUSSION_UPLOAD_SECONDS,
} from '../../discussion-attachment-contract.js';
import { validateAttachmentDescriptor } from '../../attachment-validation.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';
import { transaction } from './database.js';
import { requireIntentAccess } from './access.js';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fileId = (id) => {
  if (!isDiscussionAttachmentId(id))
    throw new PlatformError(
      'INVALID_ATTACHMENT_ID',
      'Attachment IDs must be UUIDs or draft.UUID pairs',
    );
  return id;
};
const quota = (files, label) => {
  try {
    checkDiscussionQuota(files, label);
  } catch (error) {
    if (error instanceof DiscussionAttachmentError)
      throw new PlatformError('ATTACHMENT_QUOTA', error.message, error.status);
    throw error;
  }
};
const keys = (scope, attachmentId) => [
  requireIdentifier(scope.projectId, 'projectId'),
  requireIdentifier(scope.intentId, 'intentId'),
  requireIdentifier(scope.discussionId, 'discussionId'),
  fileId(attachmentId),
];

export function createPostgresDiscussionFiles(
  pool,
  { blobs, clock = Date.now, ids = randomUUID, log = console },
) {
  const now = () => {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0)
      throw new PlatformError('INVALID_CLOCK', 'File storage requires a valid clock', 503);
    return value;
  };
  const authorize = async (db, scope, actor, action = 'write') => {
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
      throw new PlatformError('DISCUSSION_FILES_CLOSED', 'Discussion file access is closed', 409);
    await requireIntentAccess(db, scope, actor.userId, action);
    const result = await db.query(
      `SELECT 1 FROM discussions WHERE project_id=$1 AND intent_id=$2 AND discussion_id=$3 ${action === 'read' ? '' : 'FOR UPDATE'}`,
      [scope.projectId, scope.intentId, scope.discussionId],
    );
    if (!result.rowCount)
      throw new PlatformError('DISCUSSION_NOT_FOUND', 'Discussion not found', 404);
  };
  const read = async (db, scope, attachmentId, lock = false) =>
    (
      await db.query(
        `SELECT data FROM discussion_files WHERE project_id=$1 AND intent_id=$2 AND discussion_id=$3 AND attachment_id=$4 ${lock ? 'FOR UPDATE' : ''}`,
        keys(scope, attachmentId),
      )
    ).rows[0]?.data ?? null;
  const save = (
    db,
    scope,
    file,
    cleanupAfter = file.published ? null : new Date(file.abandonedAt),
  ) =>
    db.query(
      'UPDATE discussion_files SET data=$5,cleanup_after=$6 WHERE project_id=$1 AND intent_id=$2 AND discussion_id=$3 AND attachment_id=$4',
      [...keys(scope, file.attachmentId), file, cleanupAfter],
    );
  const requireOwner = (file, actor) => {
    if (!file || file.status === 'removed' || (!file.published && file.abandonedAt <= now()))
      throw new PlatformError('ATTACHMENT_EXPIRED', 'Upload expired or was removed', 410);
    if (file.uploadedBy !== actor.userId)
      throw new PlatformError(
        'ATTACHMENT_OWNER_REQUIRED',
        'Only the uploader can change an unsent file',
        403,
      );
  };
  const scopeFiles = async (db, scope, { draftId = null, uploader = null } = {}) =>
    (
      await db.query(
        `SELECT data FROM discussion_files WHERE project_id=$1 AND intent_id=$2 AND discussion_id=$3
       AND data->>'status'<>'removed'
       AND (data->>'published'='true' OR (data->>'abandonedAt')::bigint>$6)
       AND (($4::text IS NOT NULL AND data->>'draftId'=$4) OR
            ($4::text IS NULL AND (data->>'published'='true' OR uploaded_by=$5)))
       ORDER BY attachment_id LIMIT 21`,
        [scope.projectId, scope.intentId, scope.discussionId, draftId, uploader, now()],
      )
    ).rows.map((row) => row.data);
  const owned = (scope, actor, id, run) =>
    transaction(pool, async (db) => {
      await authorize(db, scope, actor);
      const file = await read(db, scope, id, true);
      requireOwner(file, actor);
      return run(db, file);
    });
  const readForMessage = (scope, actor, id, messageId) =>
    transaction(pool, async (db) => {
      await authorize(db, scope, actor, 'read');
      const { rows } = await db.query(
        `SELECT f.data FROM discussion_file_links l
       JOIN discussion_messages m USING(discussion_id,message_id)
       JOIN discussion_files f ON f.discussion_id=l.discussion_id AND f.attachment_id=l.attachment_id AND f.version_id=l.version_id
       WHERE f.project_id=$1 AND f.intent_id=$2 AND f.discussion_id=$3 AND f.attachment_id=$4
         AND l.message_id=$5 AND COALESCE(m.data->>'redacted','false')<>'true'
         AND f.data->>'status'='ready'`,
        [...keys(scope, id), requireIdentifier(messageId, 'messageId')],
      );
      if (!rows.length)
        throw new PlatformError(
          'ATTACHMENT_UNAVAILABLE',
          'File is not attached to this visible message',
          404,
        );
      return rows[0].data;
    });

  const repository = Object.freeze({
    async reserve(scope, actor, input) {
      requireFields(input, ['attachmentId', 'filename', 'mimeType', 'size']);
      fileId(input.attachmentId);
      const descriptor = validateAttachmentDescriptor(input);
      if (descriptor.error) throw new PlatformError('INVALID_ATTACHMENT', descriptor.error);
      return transaction(pool, async (db) => {
        await authorize(db, scope, actor);
        const existing = await read(db, scope, input.attachmentId, true);
        if (existing) {
          requireOwner(existing, actor);
          if (
            ['filename', 'mimeType', 'size'].some((key) => existing[key] !== descriptor.value[key])
          )
            throw conditionalFailure('Attachment ID belongs to another upload');
          if (!existing.blobRef)
            await save(db, scope, {
              ...existing,
              uploadExpiresAt: Math.min(
                existing.abandonedAt,
                now() + DISCUSSION_UPLOAD_SECONDS * 1000,
              ),
            });
          return {
            contentType: existing.mimeType,
            ...(existing.status === 'ready' ? { attachment: fileReference(existing) } : {}),
          };
        }
        const draftId = discussionAttachmentDraftId(input.attachmentId) ?? null;
        const files = await scopeFiles(db, scope, { draftId, uploader: actor.userId });
        const draftOwners = draftId
          ? (
              await db.query(
                "SELECT uploaded_by FROM discussion_files WHERE discussion_id=$1 AND data->>'draftId'=$2 AND uploaded_by<>$3 LIMIT 1",
                [scope.discussionId, draftId, actor.userId],
              )
            ).rowCount
          : 0;
        if (draftOwners)
          throw new PlatformError(
            'ATTACHMENT_OWNER_REQUIRED',
            'Only the uploader can add files to this draft',
            403,
          );
        const active = files.filter(
          (file) =>
            file.status !== 'removed' &&
            (file.published || file.abandonedAt > now()) &&
            (draftId
              ? file.draftId === draftId
              : file.published || file.uploadedBy === actor.userId),
        );
        quota([...active, descriptor.value], draftId ? 'A message' : 'A discussion');
        const timestamp = now();
        const file = {
          ...descriptor.value,
          ...scope,
          attachmentId: input.attachmentId,
          draftId,
          versionId: ids(),
          storageObjectId: ids(),
          uploadedBy: actor.userId,
          createdAt: new Date(timestamp).toISOString(),
          abandonedAt: timestamp + DISCUSSION_ABANDONED_MS,
          uploadExpiresAt: timestamp + DISCUSSION_UPLOAD_SECONDS * 1000,
          status: 'reserved',
          published: false,
          previewSupported: descriptor.value.mimeType !== 'image/svg+xml',
        };
        await db.query(
          'INSERT INTO discussion_files(project_id,intent_id,discussion_id,attachment_id,version_id,uploaded_by,cleanup_after,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            ...keys(scope, file.attachmentId),
            file.versionId,
            actor.userId,
            new Date(file.abandonedAt),
            file,
          ],
        );
        return { contentType: file.mimeType };
      });
    },
    uploadInfo: (scope, actor, id) =>
      owned(scope, actor, id, (_db, file) => ({ size: file.size, mimeType: file.mimeType })),
    async upload(scope, actor, id, bytes) {
      const prepared = await owned(scope, actor, id, async (db, file) => {
        if (!(bytes instanceof Uint8Array) || bytes.length !== file.size)
          throw new PlatformError(
            'ATTACHMENT_SIZE_MISMATCH',
            'Uploaded bytes must match the reserved size',
          );
        const checksum = hash(bytes);
        if (file.expectedHash && file.expectedHash !== checksum)
          throw conditionalFailure('This upload reservation already contains different bytes');
        if (file.blobRef) return file;
        if (file.uploadExpiresAt <= now())
          throw new PlatformError(
            'ATTACHMENT_EXPIRED',
            'Upload authorization expired; select the file again',
            410,
          );
        const updated = { ...file, status: 'uploading', expectedHash: checksum };
        await save(db, scope, updated);
        return updated;
      });
      if (prepared.blobRef) return;
      const stored = await blobs.put(scope, bytes, {
        contentType: prepared.mimeType,
        objectId: prepared.storageObjectId,
      });
      await owned(scope, actor, id, async (db, current) => {
        if (
          current.storageObjectId !== prepared.storageObjectId ||
          current.expectedHash !== stored.sha256
        )
          throw conditionalFailure('Upload ownership changed');
        if (current.blobRef) return;
        await save(db, scope, {
          ...current,
          blobRef: stored.ref,
          status: 'uploaded',
          uploadedAt: new Date(now()).toISOString(),
        });
      });
    },
    async commit(scope, actor, id) {
      const file = await owned(scope, actor, id, (_db, current) => current);
      if (file.status === 'ready') return fileReference(file);
      if (!file.expectedHash)
        throw new PlatformError(
          'ATTACHMENT_NOT_UPLOADED',
          'Upload the reserved file before committing',
          409,
        );
      const stored = file.blobRef
        ? { ref: file.blobRef }
        : await blobs.describe(scope, {
            objectId: file.storageObjectId,
            sha256: file.expectedHash,
            bytes: file.size,
          });
      if (!stored)
        throw new PlatformError('ATTACHMENT_NOT_UPLOADED', 'Upload has not completed', 409);
      await blobs.get(scope, stored.ref, { maxBytes: file.size });
      return owned(scope, actor, id, async (db, current) => {
        if (
          current.storageObjectId !== file.storageObjectId ||
          current.expectedHash !== file.expectedHash
        )
          throw conditionalFailure('Upload ownership changed');
        const ready = {
          ...current,
          blobRef: stored.ref,
          status: 'ready',
          uploadedAt: current.uploadedAt ?? new Date(now()).toISOString(),
        };
        await save(db, scope, ready);
        return fileReference(ready);
      });
    },
    async remove(scope, actor, id) {
      return transaction(pool, async (db) => {
        await authorize(db, scope, actor);
        const file = await read(db, scope, id, true);
        if (!file) return;
        if (file.uploadedBy !== actor.userId)
          throw new PlatformError(
            'ATTACHMENT_OWNER_REQUIRED',
            'Only the uploader can remove an unsent file',
            403,
          );
        if (file.status === 'removed') return;
        if (
          (
            await db.query(
              'SELECT 1 FROM discussion_file_links WHERE discussion_id=$1 AND attachment_id=$2 LIMIT 1',
              [scope.discussionId, id],
            )
          ).rowCount
        )
          throw conditionalFailure('File is already attached to a message');
        await save(db, scope, { ...file, status: 'removed' }, new Date(now()));
      });
    },
    async download(scope, actor, id, messageId) {
      const file = await readForMessage(scope, actor, id, messageId);
      const bytes = await blobs.get(scope, file.blobRef, { maxBytes: file.size });
      await readForMessage(scope, actor, id, messageId);
      return { bytes, mimeType: file.mimeType, filename: file.filename };
    },
    async authorizeDownload(scope, actor, id, messageId) {
      const file = await readForMessage(scope, actor, id, messageId);
      return { mimeType: file.mimeType, previewSupported: file.previewSupported };
    },
    async cleanup({ limit = 50 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new PlatformError('INVALID_LIMIT', 'Cleanup batch size must be 1-100');
      const candidates = (
        await pool.query(
          'SELECT project_id,intent_id,discussion_id,attachment_id FROM discussion_files WHERE cleanup_after<=$1 ORDER BY cleanup_after,discussion_id,attachment_id LIMIT $2',
          [new Date(now()), limit],
        )
      ).rows;
      let cleaned = 0,
        failed = 0;
      for (const candidate of candidates) {
        const scope = {
          projectId: candidate.project_id,
          intentId: candidate.intent_id,
          discussionId: candidate.discussion_id,
        };
        try {
          const retired = await transaction(pool, async (db) => {
            const file = await read(db, scope, candidate.attachment_id, true);
            if (!file) return null;
            const linked = (
              await db.query(
                'SELECT 1 FROM discussion_file_links WHERE discussion_id=$1 AND attachment_id=$2 LIMIT 1',
                [scope.discussionId, file.attachmentId],
              )
            ).rowCount;
            if (linked || (file.status !== 'removed' && file.abandonedAt > now())) return null;
            const removed = { ...file, status: 'removed' };
            await save(db, scope, removed, new Date(now()));
            return removed;
          });
          if (!retired) continue;
          await blobs.retireReservation(scope, {
            objectId: retired.storageObjectId,
            sha256: retired.expectedHash,
            bytes: retired.size,
          });
          await transaction(pool, async (db) => {
            const current = await read(db, scope, retired.attachmentId, true);
            if (
              current?.status !== 'removed' ||
              current.storageObjectId !== retired.storageObjectId
            )
              throw conditionalFailure('Cleanup ownership changed');
            await save(
              db,
              scope,
              { ...current, blobRef: null, cleanedAt: new Date(now()).toISOString() },
              null,
            );
          });
          cleaned++;
        } catch (error) {
          failed++;
          log.error('Discussion file cleanup remains pending', {
            attachmentId: candidate.attachment_id,
            code: error.code ?? error.name,
          });
        }
      }
      if (failed)
        throw new PlatformError(
          'FILE_CLEANUP_PENDING',
          `${failed} file reservations await cleanup`,
          503,
        );
      return { cleaned };
    },
  });

  // Only the PostgreSQL discussion adapter receives these transaction-scoped
  // operations. Message, reference and quota changes commit together.
  const messageFiles = Object.freeze({
    async resolve(db, scope, actor, references) {
      const files = [];
      for (const ref of references) {
        const file = await read(db, scope, ref.attachmentId, true);
        if (
          !file ||
          file.status !== 'ready' ||
          file.versionId !== ref.versionId ||
          (!file.published && (file.uploadedBy !== actor.userId || file.abandonedAt <= now()))
        )
          throw new PlatformError(
            'ATTACHMENT_UNAVAILABLE',
            'Attachment is not available to this author',
            403,
          );
        files.push(file);
      }
      const published = (await scopeFiles(db, scope)).filter(
        (file) => file.published && file.status === 'ready',
      );
      quota([
        ...new Map([...published, ...files].map((file) => [file.attachmentId, file])).values(),
      ]);
      return files.map(fileReference);
    },
    async retain(db, scope, messageId, references) {
      for (const ref of references) {
        await db.query(
          'INSERT INTO discussion_file_links(discussion_id,message_id,attachment_id,version_id) VALUES($1,$2,$3,$4)',
          [scope.discussionId, messageId, ref.attachmentId, ref.versionId],
        );
        const file = await read(db, scope, ref.attachmentId, true);
        await save(db, scope, { ...file, published: true }, null);
      }
    },
    async release(db, scope, messageId) {
      const { rows } = await db.query(
        'DELETE FROM discussion_file_links WHERE discussion_id=$1 AND message_id=$2 RETURNING attachment_id',
        [scope.discussionId, messageId],
      );
      for (const row of rows.toSorted((a, b) => a.attachment_id.localeCompare(b.attachment_id))) {
        const file = await read(db, scope, row.attachment_id, true);
        if (
          (
            await db.query(
              'SELECT 1 FROM discussion_file_links WHERE discussion_id=$1 AND attachment_id=$2 LIMIT 1',
              [scope.discussionId, row.attachment_id],
            )
          ).rowCount
        )
          continue;
        await save(db, scope, { ...file, status: 'removed' }, new Date(now()));
      }
    },
  });
  return { repository, messageFiles };
}
