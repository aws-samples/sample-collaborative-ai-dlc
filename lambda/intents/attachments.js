import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  MAX_ATTACHMENT_BYTES,
  attachmentCommittedKey,
  executionAttachments,
} from '../shared/intent-attachment-keys.js';
import { attachmentTypes, validateAttachmentDescriptor } from '../shared/attachment-validation.js';
import { purgeAttachmentObjects } from '../shared/attachment-storage.js';

export { MAX_ATTACHMENT_BYTES, attachmentCommittedKey, validateAttachmentDescriptor };

const logger = new Logger({ persistentKeys: { component: 'intent-attachments' } });

export const MAX_ATTACHMENTS = 50;
export const MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024; // 25MB across all files
export const ATTACHMENT_UPLOAD_TTL_SECONDS = 300;
export const GATE_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;
export const GATE_ATTACHMENTS_UNSUPPORTED = Object.freeze({
  error:
    'This execution has not confirmed support for gate attachments. Answer with text, or restart the execution on the current version to attach files.',
  code: 'gate_attachments_unsupported',
});

// Builds the short-lived upload object's intent-scoped staging key.
export const attachmentStagingKey = (intentId, attachmentId, extension) =>
  `intent-attachments/staging/${intentId}/${attachmentId}${extension}`;

// Returns upload reservations that still count against an intent's attachment limits.
export const activePendingAttachments = (meta, now = Date.now()) =>
  (Array.isArray(meta.pendingAttachmentUploads) ? meta.pendingAttachmentUploads : []).filter(
    (attachment) => Date.parse(attachment.expiresAt ?? '') > now,
  );

export const attachmentCapacityError = (meta, incoming) => {
  const existing = [
    ...executionAttachments(meta),
    ...(meta.pendingGateAttachments ?? []),
    ...activePendingAttachments(meta),
  ];
  if (existing.length + incoming.length > MAX_ATTACHMENTS) {
    return `Maximum ${MAX_ATTACHMENTS} attachments per intent`;
  }
  if (
    [...existing, ...incoming].reduce((sum, file) => sum + Number(file.size || 0), 0) >
    MAX_ATTACHMENT_TOTAL_BYTES
  ) {
    return 'Attachments cannot exceed 25 MB in total';
  }
  return null;
};

// Question positions refer to the gate's immutable question list, just like answers[].
// Omitted/null positions keep existing files scoped to the whole gate.
export const attachmentQuestionIndexError = (gate, questionIndex) => {
  if (questionIndex == null) return null;
  let questions;
  try {
    questions = typeof gate?.questions === 'string' ? JSON.parse(gate.questions) : gate?.questions;
  } catch {
    questions = null;
  }
  return gate?.kind === 'question' &&
    Array.isArray(questions) &&
    Number.isInteger(questionIndex) &&
    questionIndex >= 0 &&
    questionIndex < questions.length
    ? null
    : 'questionIndex must identify a question in this gate';
};

// Only committed files reserved for this gate may become
// inputs. Browser-supplied filenames, object keys and versions are never trusted.
export const resolveGateAttachments = (meta, humanTaskId, ids) => {
  if (ids === undefined) return [];
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_ATTACHMENTS ||
    ids.some((id) => typeof id !== 'string') ||
    new Set(ids).size !== ids.length
  ) {
    throw Object.assign(new Error('Invalid attachment IDs'), { statusCode: 400 });
  }
  return ids.map((id) => {
    const file = (meta.pendingGateAttachments ?? []).find(
      (entry) =>
        entry.attachmentId === id &&
        entry.humanTaskId === humanTaskId &&
        Date.parse(entry.uploadedAt) + GATE_ATTACHMENT_TTL_MS > Date.now() &&
        entry.s3VersionId,
    );
    if (!file) {
      throw Object.assign(new Error('Attachment is unavailable or has not finished uploading'), {
        statusCode: 409,
      });
    }
    return file;
  });
};

export const normalizeImportedAttachment = (raw) => {
  let filename = raw.filename || '';
  const extension = filename.includes('.') ? `.${filename.split('.').pop().toLowerCase()}` : '';
  let mimeType = raw.mimeType;
  if (
    attachmentTypes.has(extension) &&
    ['application/octet-stream', 'binary/octet-stream', 'application/zip'].includes(mimeType)
  ) {
    mimeType = attachmentTypes.get(extension);
  }
  if (!extension) {
    const inferred = [...attachmentTypes].find(([, type]) => type === mimeType)?.[0];
    // An HTML login/error page must not become an attachment when a provider
    // protects an extensionless image URL with a browser session.
    if (inferred && inferred !== '.html') filename += inferred;
  }
  return validateAttachmentDescriptor({ filename, mimeType, size: raw.size });
};

// Returns durable cleanup tombstones that need an object purge retry.
export const pendingAttachmentDeletions = (meta) =>
  Array.isArray(meta.pendingAttachmentDeletions) ? meta.pendingAttachmentDeletions : [];

// Creates S3 cleanup operations with the process store needed to clear durable tombstones.
export const createAttachmentCleanupService = ({ s3, store, bucket }) => {
  const deleteVersion = async (attachment) => {
    if (!attachment.s3Key || !attachment.s3VersionId) {
      throw new Error('Attachment metadata is missing an object version for rollback');
    }
    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: attachment.s3Key,
        VersionId: attachment.s3VersionId,
      }),
    );
  };

  const retryPendingDeletions = async (meta) => {
    const pendingFiles = meta.pendingGateAttachments ?? [];
    const uploads = meta.pendingAttachmentUploads ?? [];
    const gateIds = [
      ...new Set([...pendingFiles, ...uploads].map((file) => file.humanTaskId).filter(Boolean)),
    ];
    const gates = await Promise.all(
      gateIds.map((id) => store.getHumanTask(meta.executionId, id, { consistentRead: true })),
    );
    const superseded = new Set(
      gates.filter((gate) => gate?.status === 'superseded').map((gate) => gate.humanTaskId),
    );
    const discarded = pendingFiles.filter(
      (file) =>
        Date.parse(file.uploadedAt) + GATE_ATTACHMENT_TTL_MS <= Date.now() ||
        superseded.has(file.humanTaskId),
    );
    const currentUploads = uploads.filter((file) => !superseded.has(file.humanTaskId));
    if (discarded.length || currentUploads.length !== uploads.length) {
      try {
        meta = await store.updateExecution({
          executionId: meta.executionId,
          ifAttachmentRevision: Number(meta.attachmentRevision ?? 0),
          pendingGateAttachments: pendingFiles.filter((file) => !discarded.includes(file)),
          pendingAttachmentDeletions: [...pendingAttachmentDeletions(meta), ...discarded],
          ...(currentUploads.length !== uploads.length
            ? { pendingAttachmentUploads: currentUploads }
            : {}),
        });
      } catch (error) {
        logger.error('Discarded gate attachment cleanup update failed', error, {
          executionId: meta.executionId,
        });
      }
    }
    const pending = pendingAttachmentDeletions(meta);
    if (!pending.length) return meta;
    const remaining = [];
    for (const attachment of pending) {
      try {
        await purgeAttachmentObjects({ s3, bucket, prefix: attachment.s3Key, exactKey: true });
      } catch (error) {
        logger.error('Attachment purge retry failed', error, { s3Key: attachment.s3Key });
        remaining.push(attachment);
      }
    }
    if (remaining.length === pending.length) return meta;
    try {
      return await store.updateExecution({
        executionId: meta.executionId,
        ifAttachmentRevision: Number(meta.attachmentRevision ?? 0),
        pendingAttachmentDeletions: remaining,
      });
    } catch (error) {
      logger.error('Attachment cleanup tombstone update failed', error, {
        executionId: meta.executionId,
      });
      return meta;
    }
  };

  return { deleteVersion, retryPendingDeletions };
};
