import { MAX_ATTACHMENT_BYTES } from './intent-attachment-keys.js';

export const attachmentTypes = new Map([
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.csv', 'text/csv'],
  ['.html', 'text/html'],
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
]);

const containsControlCharacter = (value) =>
  [...value].some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
  });

export const validateAttachmentDescriptor = (raw) => {
  const rawFilename = typeof raw?.filename === 'string' ? raw.filename : '';
  const filename = rawFilename.trim();
  const mimeType = typeof raw?.mimeType === 'string' ? raw.mimeType.toLowerCase().trim() : '';
  const size = Number(raw?.size);
  const dot = filename.lastIndexOf('.');
  const extension = dot > 0 ? filename.slice(dot).toLowerCase() : '';
  const expectedType = attachmentTypes.get(extension);
  if (
    !filename ||
    filename !== rawFilename ||
    filename !== filename.split('/').pop() ||
    filename.includes('\\') ||
    containsControlCharacter(filename) ||
    Buffer.byteLength(filename, 'utf8') > 255
  ) {
    return {
      error:
        'Attachment filename must be at most 255 bytes and contain no control characters or path separators',
    };
  }
  if (!expectedType) return { error: `Unsupported attachment type for "${filename}"` };
  if (mimeType !== expectedType) {
    return { error: `Attachment "${filename}" must use MIME type ${expectedType}` };
  }
  if (!Number.isInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES) {
    return { error: `Attachment "${filename}" must be between 1 byte and 5 MB` };
  }
  return { value: { filename, mimeType, size, extension } };
};
