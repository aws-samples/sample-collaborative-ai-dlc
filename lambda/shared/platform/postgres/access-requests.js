import { normalizeRequestMessage, publicAccessRequest } from '../../access-request-contract.js';
import { PlatformError, requireIdentifier, conditionalFailure } from '../contracts.js';
import { requireSpaceAccess } from './access.js';
import { transaction } from './database.js';

const missing = () => new PlatformError('REQUEST_NOT_FOUND', 'Request not found', 404);
const directoryLimit = () => {
  throw new PlatformError(
    'DIRECTORY_RESULT_LIMIT',
    'Space directory exceeds 5000 spaces, 10000 owners or 4 MiB',
    413,
  );
};
const lockScope = async (db, spaceId) => {
  const result = await db.query(
    'SELECT space_id FROM membership_scopes WHERE space_id=$1 FOR UPDATE',
    [requireIdentifier(spaceId, 'spaceId')],
  );
  return Boolean(result.rowCount);
};
const activeUser = async (db, userId) => {
  const result = await db.query(
    'SELECT profile FROM platform_users WHERE user_id=$1 AND deletion IS NULL FOR SHARE',
    [requireIdentifier(userId, 'userId')],
  );
  if (!result.rowCount)
    throw new PlatformError('USER_DELETING', 'Application access has been removed', 403);
  return result.rows[0].profile;
};

export function createPostgresAccessRequests(
  pool,
  { clock, ids, applyMembership, audit, cursor, pageResult },
) {
  return Object.freeze({
    async listDiscoverableSpaces(userId) {
      requireIdentifier(userId, 'userId');
      return transaction(pool, async (db) => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        if (
          !(
            await db.query('SELECT 1 FROM platform_users WHERE user_id=$1 AND deletion IS NULL', [
              userId,
            ])
          ).rowCount
        )
          throw new PlatformError('USER_DELETING', 'Application access has been removed', 403);
        // No settings, repository metadata or private request text enters this projection.
        const visible = `FROM knowledge_projects p
          WHERE p.data->'discoverable'='true'::jsonb AND EXISTS(
            SELECT 1 FROM memberships m JOIN platform_users u USING(user_id)
            WHERE m.space_id=p.project_id AND m.role='owner' AND u.deletion IS NULL
          )`;
        const total = (
          await db.query(
            `SELECT count(*) AS count,
           COALESCE(sum(octet_length(p.project_id)+octet_length(COALESCE(p.data->>'name',''))+
             octet_length(COALESCE(p.data->>'description',''))),0) AS bytes ${visible}`,
          )
        ).rows[0];
        if (Number(total.count) > 5000 || Number(total.bytes) > 4 * 1024 * 1024) directoryLimit();
        const spaces = (
          await db.query(
            `SELECT p.project_id AS id,COALESCE(p.data->>'name','') AS name,
            COALESCE(p.data->>'description','') AS description,
            CASE WHEN EXISTS(SELECT 1 FROM memberships m WHERE m.space_id=p.project_id AND m.user_id=$1)
              THEN 'member'
              WHEN EXISTS(SELECT 1 FROM space_access_requests r WHERE r.space_id=p.project_id AND r.requester_id=$1)
              THEN 'pending' ELSE 'none' END AS access
           ${visible} ORDER BY p.data->>'name',p.project_id LIMIT 5001`,
            [userId],
          )
        ).rows;
        const spaceIds = spaces.map((space) => space.id);
        const ownersWhere = `FROM memberships m JOIN platform_users u USING(user_id)
          WHERE m.space_id=ANY($1::text[]) AND m.role='owner' AND u.deletion IS NULL`;
        const ownerTotal = (
          await db.query(
            `SELECT count(*) AS count,COALESCE(sum(octet_length(COALESCE(u.profile->>'email',''))),0) AS bytes
           ${ownersWhere}`,
            [spaceIds],
          )
        ).rows[0];
        if (
          Number(ownerTotal.count) > 10000 ||
          Number(total.bytes) + Number(ownerTotal.bytes) > 4 * 1024 * 1024
        )
          directoryLimit();
        const owners = (
          await db.query(
            `SELECT m.space_id,COALESCE(u.profile->>'email','') AS email
           ${ownersWhere} ORDER BY m.space_id,m.user_id LIMIT 10001`,
            [spaceIds],
          )
        ).rows;
        const bySpace = new Map();
        for (const { space_id, email } of owners) {
          if (!bySpace.has(space_id)) bySpace.set(space_id, []);
          bySpace.get(space_id).push({ email });
        }
        const result = spaces.map((space) => ({ ...space, owners: bySpace.get(space.id) ?? [] }));
        if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) directoryLimit();
        return result;
      });
    },
    async createRequest({ spaceId, requesterId, message }) {
      const normalized = normalizeRequestMessage(message);
      if (!normalized.valid) throw new PlatformError('INVALID_REQUEST_MESSAGE', normalized.error);
      return transaction(pool, async (db) => {
        if (!(await lockScope(db, spaceId)))
          throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
        const profile = await activeUser(db, requesterId);
        if (
          (
            await db.query('SELECT 1 FROM memberships WHERE space_id=$1 AND user_id=$2', [
              spaceId,
              requesterId,
            ])
          ).rowCount
        )
          throw new PlatformError('MEMBER_EXISTS', 'You are already a member of this space', 409);
        const project = (
          await db.query('SELECT data FROM knowledge_projects WHERE project_id=$1 FOR SHARE', [
            spaceId,
          ])
        ).rows[0]?.data;
        if (project?.discoverable !== true)
          throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
        const data = {
          pk: `SPACE#${spaceId}`,
          sk: `REQUEST#${requesterId}`,
          spaceId,
          requesterId,
          email: profile.email ?? '',
          message: normalized.value,
          createdAt: clock(),
        };
        const inserted = await db.query(
          `INSERT INTO space_access_requests(space_id,requester_id,data) VALUES($1,$2,$3)
           ON CONFLICT DO NOTHING RETURNING data`,
          [spaceId, requesterId, data],
        );
        if (!inserted.rowCount)
          throw new PlatformError(
            'REQUEST_EXISTS',
            'You already have a pending request for this space',
            409,
          );
        return data;
      });
    },
    async listRequests(spaceId, actorId, token) {
      const scope = JSON.stringify(['access-requests', requireIdentifier(spaceId, 'spaceId')]);
      const after = cursor(token, scope);
      return transaction(pool, async (db) => {
        await requireSpaceAccess(db, spaceId, actorId, 'manage');
        const rows = (
          await db.query(
            `SELECT requester_id,data FROM space_access_requests WHERE space_id=$1 AND requester_id>$2
           ORDER BY requester_id LIMIT 51`,
            [spaceId, after],
          )
        ).rows;
        const page = pageResult(rows, scope, 'requester_id');
        return { ...page, items: page.items.map(publicAccessRequest) };
      });
    },
    async withdrawRequest({ spaceId, requesterId, actorId }) {
      if (requireIdentifier(requesterId, 'requesterId') !== requireIdentifier(actorId, 'actorId'))
        throw new PlatformError('REQUEST_FORBIDDEN', 'You can only withdraw your own request', 403);
      return transaction(pool, async (db) => {
        if (!(await lockScope(db, spaceId))) throw missing();
        await activeUser(db, actorId);
        const result = await db.query(
          'DELETE FROM space_access_requests WHERE space_id=$1 AND requester_id=$2',
          [spaceId, requesterId],
        );
        if (!result.rowCount) throw missing();
      });
    },
    async decideRequest({ spaceId, requesterId, actorId, decision, role = 'member' }) {
      requireIdentifier(requesterId, 'requesterId');
      if (!['approve', 'decline'].includes(decision))
        throw new PlatformError('INVALID_ACCESS_DECISION', 'decision must be approve or decline');
      const membershipRole = role === 'admin' ? 'owner' : role;
      if (decision === 'approve' && !['owner', 'member', 'viewer'].includes(membershipRole))
        throw new PlatformError('INVALID_ROLE', 'Invalid membership role');
      const outcome = await transaction(pool, async (db) => {
        await lockScope(db, spaceId);
        await requireSpaceAccess(db, spaceId, actorId, 'manage');
        const request = (
          await db.query(
            'SELECT data FROM space_access_requests WHERE space_id=$1 AND requester_id=$2 FOR UPDATE',
            [spaceId, requesterId],
          )
        ).rows[0]?.data;
        if (!request) throw missing();
        if (decision === 'approve') {
          const target = (
            await db.query('SELECT deletion FROM platform_users WHERE user_id=$1 FOR UPDATE', [
              requesterId,
            ])
          ).rows[0];
          const member = (
            await db.query('SELECT 1 FROM memberships WHERE space_id=$1 AND user_id=$2', [
              spaceId,
              requesterId,
            ])
          ).rowCount;
          if (!target || target.deletion || member) {
            if (!target || target.deletion?.state === 'removing' || member)
              await db.query(
                'DELETE FROM space_access_requests WHERE space_id=$1 AND requester_id=$2',
                [spaceId, requesterId],
              );
            return {
              error: member
                ? new PlatformError('MEMBER_EXISTS', 'User is already a member of this space', 409)
                : new PlatformError('USER_DELETING', 'This account is being deleted', 409),
            };
          }
          await applyMembership(db, {
            spaceId,
            userId: requesterId,
            actorId,
            role: membershipRole,
            action: 'access-request-approved',
            accessRequest: 'approve',
          });
        } else {
          const removed = await db.query(
            'DELETE FROM space_access_requests WHERE space_id=$1 AND requester_id=$2',
            [spaceId, requesterId],
          );
          if (!removed.rowCount) throw conditionalFailure('Access request changed');
          const timestamp = clock(),
            changeId = ids();
          await audit(db, {
            pk: `SPACE#${spaceId}`,
            sk: `AUDIT#${timestamp}#${changeId}`,
            spaceId,
            actorId,
            action: 'access-request-declined',
            targetUserId: requesterId,
            before: { requesterId, createdAt: request.createdAt },
            after: null,
            timestamp,
            changeId,
          });
        }
        return {
          result: {
            projectId: spaceId,
            userId: requesterId,
            decision: decision === 'approve' ? 'approved' : 'declined',
            ...(decision === 'approve' ? { role: membershipRole } : {}),
          },
        };
      });
      if (outcome.error) throw outcome.error;
      return outcome.result;
    },
  });
}
