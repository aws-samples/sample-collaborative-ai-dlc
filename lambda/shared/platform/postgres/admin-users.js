import { randomUUID } from 'node:crypto';
import { transaction } from './database.js';
import { requireCatalogAuthor as requireAdmin } from './catalog-records.js';
import {
  PlatformError,
  requireIdentifier,
  normalizeIdentityProfile,
  conditionalFailure,
} from '../contracts.js';

/** Application access only: the workforce directory remains owned by Entra. */
export function createPostgresAdminUsers(
  pool,
  { clock = () => new Date().toISOString(), ids = randomUUID } = {},
) {
  const target = async (db, { actor, username, userId, lock = false }) => {
    requireIdentifier(username, 'username');
    requireIdentifier(userId, 'userId');
    if (username !== userId)
      throw new PlatformError(
        'USER_IDENTITY_CHANGED',
        'Reload the user list before changing this account',
        409,
      );
    const { rows } = await db.query(
      `SELECT user_id,profile,deletion FROM platform_users WHERE user_id=$1 AND issuer=$2 ${lock ? 'FOR UPDATE' : ''}`,
      [userId, requireIdentifier(actor.issuer, 'issuer')],
    );
    if (!rows.length) throw new PlatformError('USER_NOT_FOUND', 'Application user not found', 404);
    return rows[0];
  };
  return Object.freeze({
    async list({ actor, adminRole }) {
      await requireAdmin(pool, actor);
      requireIdentifier(adminRole, 'adminRole');
      const { rows } = await pool.query(
        `SELECT u.user_id,u.profile,u.deletion,c.roles,c.issued_at
         FROM platform_users u LEFT JOIN platform_role_claims c
           ON c.user_id=u.user_id AND c.issuer=u.issuer
         WHERE u.issuer=$1 AND COALESCE(u.deletion->>'state','')<>'deleted'
         ORDER BY u.user_id LIMIT 5001`,
        [requireIdentifier(actor.issuer, 'issuer')],
      );
      if (rows.length > 5000)
        throw new PlatformError(
          'DIRECTORY_RESULT_LIMIT',
          'Application directory exceeds 5000 users',
          413,
        );
      return rows.map((row) => {
        const platformAdmin = Array.isArray(row.roles) && row.roles.includes(adminRole);
        return {
          userId: row.user_id,
          username: row.user_id,
          ...normalizeIdentityProfile(row.profile),
          enabled: !row.deletion,
          status: row.deletion ? 'REMOVAL_PENDING' : 'SIGNED_IN',
          identitySource: 'sso',
          identityProvider: 'Microsoft Entra ID',
          roleManagedExternally: true,
          platformAdmin,
          platformRoleObserved: row.issued_at !== null,
          mappedRoles: platformAdmin ? ['platform-admin'] : [],
          accessGranted: !row.deletion,
          deletionMode: 'application-access',
          retirementPending: Boolean(row.deletion),
        };
      });
    },
    async getTarget(input) {
      await requireAdmin(pool, input.actor);
      return target(pool, input);
    },
    async listSpaces(input) {
      await requireAdmin(pool, input.actor);
      await target(pool, input);
      const { rows } = await pool.query(
        `SELECT m.space_id AS id,COALESCE(p.data->>'name',m.space_id) AS name
         FROM memberships m LEFT JOIN knowledge_projects p ON p.project_id=m.space_id
         WHERE m.user_id=$1 ORDER BY m.space_id LIMIT 5001`,
        [input.userId],
      );
      if (rows.length > 5000)
        throw new PlatformError('MEMBER_RESULT_LIMIT', 'User has more than 5000 spaces', 413);
      return rows.toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
    async completeRetirement(input) {
      requireIdentifier(input.operationId, 'operationId');
      return transaction(pool, async (db) => {
        const actorId = await requireAdmin(db, input.actor);
        const user = await target(db, { ...input, lock: true });
        const marker = user.deletion;
        if (marker?.operationId !== input.operationId)
          throw conditionalFailure('User retirement changed');
        if (marker.state === 'deleted') return marker;
        if (marker.state !== 'removing')
          throw conditionalFailure('User retirement has not been activated');
        if (
          (await db.query('SELECT 1 FROM memberships WHERE user_id=$1 LIMIT 1', [input.userId]))
            .rowCount
        )
          throw conditionalFailure('Space access removal is still pending');
        const requests = await db.query('DELETE FROM space_access_requests WHERE requester_id=$1', [
          input.userId,
        ]);
        await db.query(
          `UPDATE copilot_user_connections SET revision=revision+1,
           data=(data-'secretReference') || jsonb_build_object(
             'revision',revision+1,'status','revoked',
             'bindingRevision',COALESCE((data->>'bindingRevision')::integer,revision)+1)
           WHERE user_id=$1 AND (data->>'status'<>'revoked' OR data ? 'secretReference')`,
          [input.userId],
        );
        await db.query('DELETE FROM copilot_oauth_requests WHERE user_id=$1', [input.userId]);
        await db.query('DELETE FROM platform_role_claims WHERE user_id=$1', [input.userId]);
        const removed = await db.query(
          `SELECT count(*) AS count FROM membership_audits
           WHERE data ? 'userDeletionOperationId' AND data->>'userDeletionOperationId'=$1`,
          [input.operationId],
        );
        const timestamp = clock();
        const completed = {
          ...marker,
          state: 'deleted',
          completedAt: timestamp,
          completedBy: actorId,
          membershipsRemoved: Number(removed.rows[0].count),
          requestsRemoved: requests.rowCount,
        };
        await db.query(
          "UPDATE platform_users SET deletion=$2,profile='{}'::jsonb,profile_issued_at=0 WHERE user_id=$1",
          [input.userId, completed],
        );
        const changeId = ids();
        await db.query(
          'INSERT INTO membership_audits(change_id,space_id,timestamp,data) VALUES($1,NULL,$2,$3)',
          [
            changeId,
            timestamp,
            {
              changeId,
              timestamp,
              actorId,
              targetUserId: input.userId,
              action: 'user-deleted',
              userDeletionOperationId: input.operationId,
              identityMode: 'application-access',
              membershipsRemoved: completed.membershipsRemoved,
              requestsRemoved: completed.requestsRemoved,
            },
          ],
        );
        return completed;
      });
    },
  });
}
