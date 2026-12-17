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
export const discussionAttachmentDraftId = (id) =>
  typeof id === 'string' ? draftAttachmentId.exec(id)?.[1] : undefined;
export class DiscussionAttachmentError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'DiscussionAttachmentError';
    this.status = status;
  }
}
export const checkDiscussionQuota = (files, label = 'A discussion') => {
  if (
    files.length > MAX_DISCUSSION_ATTACHMENTS ||
    files.reduce((sum, file) => sum + file.size, 0) > MAX_DISCUSSION_ATTACHMENT_BYTES
  )
    throw new DiscussionAttachmentError(
      400,
      `${label} can hold at most 20 files and 10 MiB combined`,
    );
};
export const fileReference = (file) => ({
  kind: 'file',
  attachmentId: file.attachmentId,
  versionId: file.versionId ?? file.s3VersionId,
  filename: file.filename,
  mimeType: file.mimeType,
  size: file.size,
  uploadedAt: file.uploadedAt,
  uploadedBy: file.uploadedBy,
  ...(file.previewSupported !== undefined ? { previewSupported: file.previewSupported } : {}),
});
