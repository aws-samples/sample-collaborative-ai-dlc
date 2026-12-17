import { parseStageDocument } from '../shared/realtime-token.js';

const STAGE_PERMISSION_TTL_MS = 30_000;

export const createConnectionPermissionCheck = (
  lookup,
  target,
  permissions,
  checkedAt,
  cacheMs = STAGE_PERMISSION_TTL_MS,
) => {
  if (!Number.isSafeInteger(cacheMs) || cacheMs < 0)
    throw new Error('Stage permission cache duration must be a non-negative integer');
  if (!cacheMs || !parseStageDocument(target.docName)) return () => lookup(target);
  let expiresAt = checkedAt + cacheMs;
  return async () => {
    const now = Date.now();
    if (!permissions || now >= expiresAt) {
      permissions = await lookup(target);
      expiresAt = now + cacheMs;
    }
    return permissions;
  };
};
