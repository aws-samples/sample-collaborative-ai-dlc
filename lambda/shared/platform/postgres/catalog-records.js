import { sha256 } from '../../blocks.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { PlatformError, requirePlatformAdminIdentity } from '../contracts.js';

export const CATALOG_JSON_LIMIT = 20 * 1024 * 1024;
export const catalogVersion = (version) => {
  if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647)
    throw new PlatformError(
      'INVALID_CATALOG_VERSION',
      'Catalog versions must be positive integers',
    );
  return version;
};
export const catalogDigest = (data) => {
  const text = canonicalJson(data);
  if (typeof text !== 'string' || Buffer.byteLength(text) > CATALOG_JSON_LIMIT)
    throw new PlatformError('CATALOG_SIZE_LIMIT', 'Catalog records exceed the JSON limit', 413);
  return sha256(text);
};
export const checkedCatalogRecord = (row) => {
  if (!row) return null;
  if (catalogDigest(row.data) !== row.digest)
    throw new PlatformError('CATALOG_INTEGRITY_FAILED', 'Published catalog record changed', 502);
  return row.data;
};
export const catalogRows = ({ rows }) => {
  if (
    rows.length &&
    (Number(rows[0].record_count) > 5000 || Number(rows[0].byte_count) > CATALOG_JSON_LIMIT)
  )
    throw new PlatformError(
      'CATALOG_SIZE_LIMIT',
      'Catalog read exceeds 5000 records or 20 MiB',
      413,
    );
  return rows.map(checkedCatalogRecord);
};
export const requireCatalogAuthor = async (db, actor) => {
  const userId = requirePlatformAdminIdentity(actor);
  const user = await db.query(
    'SELECT 1 FROM platform_users WHERE user_id=$1 AND deletion IS NULL FOR SHARE',
    [userId],
  );
  if (!user.rowCount)
    throw new PlatformError('USER_DELETING', 'Application authoring access has been removed', 403);
  return userId;
};
export const lockCatalogAuthor = async (db, actor) => {
  const userId = await requireCatalogAuthor(db, actor);
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('aidlc.catalog.default',0))");
  return userId;
};
