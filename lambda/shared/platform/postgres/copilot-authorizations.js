import { randomUUID } from 'node:crypto';
import { transaction } from './database.js';
import { conditionalFailure, PlatformError, requireIdentifier } from '../contracts.js';

export function createCopilotAuthorizationRepository(pool) {
  return {
    async get(userId) {
      return (
        (
          await pool.query(
            'SELECT c.data FROM copilot_user_connections c JOIN platform_users u USING(user_id) WHERE user_id=$1 AND u.deletion IS NULL',
            [requireIdentifier(userId, 'userId')],
          )
        ).rows[0]?.data ?? null
      );
    },
    async begin({ stateHash, userId, expiresAt, verifierReference, previousRevision }) {
      return transaction(pool, async (db) => {
        const user = await db.query(
          'SELECT 1 FROM platform_users WHERE user_id=$1 AND deletion IS NULL FOR SHARE',
          [userId],
        );
        if (!user.rowCount) throw new PlatformError('USER_DELETING', 'User is unavailable', 403);
        await db.query(
          'INSERT INTO copilot_oauth_requests(state_hash,user_id,expires_at,data) VALUES($1,$2,$3,$4)',
          [stateHash, userId, new Date(expiresAt), { verifierReference, previousRevision }],
        );
      });
    },
    async consume({ stateHash, userId }) {
      return transaction(pool, async (db) => {
        const user = await db.query(
          'SELECT 1 FROM platform_users WHERE user_id=$1 AND deletion IS NULL FOR SHARE',
          [userId],
        );
        if (!user.rowCount) throw new PlatformError('USER_DELETING', 'User is unavailable', 403);
        const result = await db.query(
          'DELETE FROM copilot_oauth_requests WHERE state_hash=$1 AND user_id=$2 AND expires_at>now() RETURNING data',
          [stateHash, userId],
        );
        if (!result.rowCount)
          throw new PlatformError(
            'COPILOT_CONSENT_EXPIRED',
            'Authorization expired, was already used, or belongs to another user',
            409,
          );
        return result.rows[0].data;
      });
    },
    async connect({ userId, expectedRevision, connection }) {
      return transaction(pool, async (db) => {
        const user = (
          await db.query('SELECT deletion FROM platform_users WHERE user_id=$1 FOR UPDATE', [
            userId,
          ])
        ).rows[0];
        if (!user || user.deletion)
          throw new PlatformError('USER_DELETING', 'User is unavailable', 403);
        const previous = (
          await db.query('SELECT revision,data FROM copilot_user_connections WHERE user_id=$1', [
            userId,
          ])
        ).rows[0];
        if ((previous?.revision ?? 0) !== expectedRevision)
          throw conditionalFailure('Copilot authorization changed during consent');
        const sameIdentity =
          previous?.data.status === 'connected' &&
          previous.data.githubUserId === connection.githubUserId &&
          previous.data.oauthClientId === connection.oauthClientId;
        const generation = previous?.data.bindingRevision ?? previous?.revision ?? 0;
        const data = {
          ...connection,
          userId,
          revision: expectedRevision + 1,
          connectionId: sameIdentity ? previous.data.connectionId : connection.connectionId,
          bindingRevision: sameIdentity ? generation : generation + 1,
        };
        await db.query(
          `INSERT INTO copilot_user_connections(user_id,connection_id,revision,data) VALUES($1,$2,$3,$4)
          ON CONFLICT(user_id) DO UPDATE SET connection_id=EXCLUDED.connection_id,revision=EXCLUDED.revision,data=EXCLUDED.data`,
          [userId, data.connectionId, data.revision, data],
        );
        return data;
      });
    },
    async revoke({ userId, expectedRevision }) {
      return transaction(pool, async (db) => {
        const user = await db.query(
          'SELECT user_id FROM platform_users WHERE user_id=$1 FOR UPDATE',
          [userId],
        );
        if (!user.rowCount) throw new PlatformError('USER_NOT_FOUND', 'User not found', 404);
        if (expectedRevision === 0) {
          const data = {
            userId,
            connectionId: randomUUID(),
            revision: 1,
            bindingRevision: 1,
            status: 'revoked',
          };
          const created = await db.query(
            'INSERT INTO copilot_user_connections(user_id,connection_id,revision,data) VALUES($1,$2,1,$3) ON CONFLICT DO NOTHING RETURNING data',
            [userId, data.connectionId, data],
          );
          if (!created.rowCount) throw conditionalFailure('Copilot authorization changed');
          return data;
        }
        const result = await db.query(
          `UPDATE copilot_user_connections SET revision=revision+1,
           data=(data - 'secretReference') || jsonb_build_object('revision',revision+1,'status','revoked',
             'bindingRevision',COALESCE((data->>'bindingRevision')::integer,revision)+1)
           WHERE user_id=$1 AND revision=$2 RETURNING data`,
          [userId, expectedRevision],
        );
        if (!result.rowCount) throw conditionalFailure('Copilot authorization changed');
        return result.rows[0].data;
      });
    },
  };
}
