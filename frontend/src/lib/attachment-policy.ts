import { uiI18n } from '@/lib/i18n';
export const ATTACHMENT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};
export const attachmentType = (file: File) =>
  ATTACHMENT_TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''];

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 50;
export const MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_ACCEPT = Object.keys(ATTACHMENT_TYPES)
  .map((ext) => `.${ext}`)
  .join(',');
export const formatAttachmentBytes = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

export function validateAttachmentFile(file: File) {
  if (!attachmentType(file)) throw new Error(uiI18n.t('attachment-policy.unsupportedFileFormat'));
  if (!file.size || file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(uiI18n.t('attachment-policy.eachFileMustBeBetween1Byte'));
  }
}
