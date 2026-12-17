import { createHash } from 'node:crypto';
import path from 'node:path';

export const normalizeWorkspacePath = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const portable = value.trim().replaceAll('\\', '/');
  if (portable.startsWith('/') || /^[a-zA-Z]:\//.test(portable)) return null;
  const normalized = path.posix.normalize(portable).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../'))
    return null;
  return normalized;
};

export const traceabilitySlug = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

export const codeFileIdentity = ({ intentId, repository, commitRef, filePath }) =>
  `codefile:${createHash('sha256')
    .update(JSON.stringify([intentId, repository, commitRef, filePath]))
    .digest('hex')}`;

export const scopedCodeFileIdentity = (identity, unitSlug = '') =>
  JSON.stringify(['code-file', codeFileIdentity(identity), unitSlug]);
