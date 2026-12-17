import {
  combineMemberRoles,
  computeSsoBusinessRoles,
  normalizeRoleMappings,
} from '../../business-roles.js';
import { PlatformError, requireIdentifier } from '../contracts.js';
import { transaction } from './database.js';

export function createPostgresRoleResolver(pool, { issuer, mappings }) {
  requireIdentifier(issuer, 'business-role issuer');
  const roleMappings = normalizeRoleMappings(mappings);
  const inherited = (row) => {
    if (Object.keys(roleMappings).length && row.issuer !== issuer)
      throw new PlatformError(
        'ROLE_CLAIMS_UNAVAILABLE',
        'Members must sign in under the configured role mapping before stage authorization',
        503,
      );
    return computeSsoBusinessRoles(row.roles ?? [], roleMappings);
  };
  return Object.freeze({
    async recordClaims({ userId, issuer: sourceIssuer, issuedAt, roles }) {
      if (
        sourceIssuer !== issuer ||
        !Number.isSafeInteger(issuedAt) ||
        issuedAt < 1 ||
        !Array.isArray(roles) ||
        roles.length > 256 ||
        roles.some((role) => typeof role !== 'string' || !role || role.length > 512)
      )
        throw new PlatformError('INVALID_ROLE_CLAIMS', 'Invalid application role claims', 401);
      await transaction(pool, async (db) => {
        const current = await db.query(
          'SELECT 1 FROM platform_users WHERE user_id=$1 AND issuer=$2 AND deletion IS NULL FOR SHARE',
          [userId, issuer],
        );
        if (!current.rowCount)
          throw new PlatformError('USER_DELETING', 'Application identity is unavailable', 403);
        await db.query(
          `INSERT INTO platform_role_claims(user_id,issuer,issued_at,roles) VALUES($1,$2,$3,$4)
           ON CONFLICT(user_id) DO UPDATE SET issuer=EXCLUDED.issuer,issued_at=EXCLUDED.issued_at,roles=EXCLUDED.roles
           WHERE platform_role_claims.issued_at<EXCLUDED.issued_at`,
          [userId, issuer, issuedAt, JSON.stringify([...new Set(roles)].toSorted())],
        );
      });
    },
    async forMembers(userIds) {
      if (!Array.isArray(userIds) || userIds.length > 100)
        throw new PlatformError(
          'MEMBER_ROLE_LIMIT',
          'Request at most 100 member role profiles',
          413,
        );
      userIds.forEach((id) => requireIdentifier(id, 'userId'));
      const { rows } = await pool.query(
        `SELECT u.user_id,c.issuer,c.roles FROM platform_users u LEFT JOIN platform_role_claims c USING(user_id)
         WHERE u.user_id=ANY($1::text[]) AND u.deletion IS NULL`,
        [userIds],
      );
      return new Map(rows.map((row) => [row.user_id, inherited(row)]));
    },
    async members(spaceId, { db = pool, lock = false } = {}) {
      const { rows } = await db.query(
        `SELECT m.data,c.issuer,c.roles FROM memberships m JOIN platform_users u USING(user_id)
         LEFT JOIN platform_role_claims c USING(user_id)
         WHERE m.space_id=$1 AND u.deletion IS NULL ORDER BY m.user_id LIMIT 5001
         ${lock ? 'FOR SHARE OF m,u' : ''}`,
        [requireIdentifier(spaceId, 'spaceId')],
      );
      if (rows.length > 5000)
        throw new PlatformError(
          'MEMBER_ROLE_LIMIT',
          'Space role evaluation exceeds the supported member limit',
          413,
        );
      if (lock) {
        const claims = await db.query(
          'SELECT user_id,issuer,roles FROM platform_role_claims WHERE user_id=ANY($1::text[]) ORDER BY user_id FOR SHARE',
          [rows.map((row) => row.data.userId)],
        );
        const byUser = new Map(claims.rows.map((row) => [row.user_id, row]));
        for (const row of rows) {
          const claim = byUser.get(row.data.userId);
          row.issuer = claim?.issuer;
          row.roles = claim?.roles;
        }
      }
      return rows.map((row) => {
        const ssoRoles = inherited(row);
        return {
          ...row.data,
          ssoRoles,
          effectiveRoles: combineMemberRoles({
            ssoRoles,
            localRoles: row.data.localRoles ?? [],
            excludedRoles: row.data.excludedRoles ?? [],
          }),
        };
      });
    },
  });
}
