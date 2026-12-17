import { randomUUID } from 'node:crypto';
import { normalizeExcludedRoles, normalizeLocalRoles } from '../../business-roles.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
  normalizeIdentityProfile,
  membershipAccessGeneration,
  requirePlatformAdminIdentity,
} from '../contracts.js';
import { transaction } from './database.js';
import { requireSpaceAccess } from './access.js';
import { createPostgresAccessRequests } from './access-requests.js';
import { createPostgresRoleResolver } from './roles.js';
import { newProjectRecord } from '../project-input.js';

const conflict = () => conditionalFailure('Membership changed. Reload and try again.');
const validRole = (role) => ['owner', 'member', 'viewer'].includes(role);

const retainUserSpaceOwners = async (db, userId) => {
  const scopes = await db.query(
    'SELECT space_id FROM memberships WHERE user_id=$1 ORDER BY space_id LIMIT 5001',
    [userId],
  );
  if (scopes.rows.length > 5000)
    throw new PlatformError('MEMBER_RESULT_LIMIT', 'User retirement exceeds 5000 spaces', 413);
  await db.query(
    'SELECT space_id FROM membership_scopes WHERE space_id=ANY($1::text[]) ORDER BY space_id FOR UPDATE',
    [scopes.rows.map((row) => row.space_id)],
  );
  const blockers = await db.query(
    `SELECT m.space_id AS id,COALESCE(p.data->>'name',m.space_id) AS name
     FROM memberships m LEFT JOIN knowledge_projects p ON p.project_id=m.space_id
     WHERE m.user_id=$1 AND m.role='owner' AND NOT EXISTS (
       SELECT 1 FROM memberships other JOIN platform_users u USING(user_id)
       WHERE other.space_id=m.space_id AND other.user_id<>$1
       AND other.role='owner' AND u.deletion IS NULL
     ) ORDER BY m.space_id`,
    [userId],
  );
  if (blockers.rowCount)
    throw Object.assign(
      new PlatformError(
        'LAST_SPACE_OWNER',
        'This user is the last Owner of one or more spaces. Assign another Owner first.',
        409,
      ),
      { spaces: blockers.rows },
    );
};

export const createIdentityRepository = (pool, ids = randomUUID) => ({
  recordClaims: (input) =>
    createPostgresRoleResolver(pool, { issuer: input.issuer, mappings: {} }).recordClaims(input),
  async resolve({ issuer, subject, profile, issuedAt = 0 }) {
    requireIdentifier(issuer, 'issuer');
    requireIdentifier(subject, 'subject');
    if (!Number.isSafeInteger(issuedAt) || issuedAt < 0 || (profile !== undefined && !issuedAt))
      throw new PlatformError(
        'INVALID_IDENTITY_PROFILE',
        'A validated profile issue time is required',
      );
    const normalized = normalizeIdentityProfile(profile);
    // Display claims never participate in identity lookup or account linking.
    const { rows } = await pool.query(
      `INSERT INTO platform_users(user_id,issuer,subject,profile,profile_issued_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT(issuer, subject) DO UPDATE SET
         profile=CASE WHEN platform_users.profile_issued_at<EXCLUDED.profile_issued_at
           THEN EXCLUDED.profile ELSE platform_users.profile END,
         profile_issued_at=GREATEST(platform_users.profile_issued_at,EXCLUDED.profile_issued_at)
       WHERE platform_users.deletion IS NULL
       RETURNING user_id, deletion`,
      [ids(), issuer, subject, normalized, issuedAt],
    );
    if (!rows.length || rows[0].deletion)
      throw new PlatformError('USER_DELETING', 'The application user is being deleted', 403);
    return rows[0].user_id;
  },
  async list(issuer) {
    const { rows } = await pool.query(
      'SELECT user_id,profile FROM platform_users WHERE issuer=$1 AND deletion IS NULL ORDER BY user_id LIMIT 5001',
      [requireIdentifier(issuer, 'issuer')],
    );
    if (rows.length > 5000)
      throw new PlatformError(
        'DIRECTORY_RESULT_LIMIT',
        'Application directory exceeds the supported result size',
        413,
      );
    return rows.map((row) => ({
      userId: row.user_id,
      ...normalizeIdentityProfile(row.profile),
      enabled: true,
      status: 'SIGNED_IN',
      identitySource: 'sso',
      identityProvider: 'Microsoft Entra ID',
      roleManagedExternally: true,
    }));
  },
  async profiles(userIds, issuer) {
    if (!Array.isArray(userIds) || userIds.length > 100)
      throw new PlatformError(
        'DIRECTORY_RESULT_LIMIT',
        'Request at most 100 application profiles',
        413,
      );
    userIds.forEach((id) => requireIdentifier(id, 'userId'));
    const { rows } = await pool.query(
      'SELECT user_id,profile FROM platform_users WHERE user_id=ANY($1::text[]) AND issuer=$2 AND deletion IS NULL',
      [userIds, requireIdentifier(issuer, 'issuer')],
    );
    return new Map(rows.map((row) => [row.user_id, normalizeIdentityProfile(row.profile)]));
  },
});

const cursor = (token, scope) => {
  if (!token) return '';
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      typeof token !== 'string' ||
      token.length > 4096 ||
      parsed.scope !== scope ||
      typeof parsed.after !== 'string' ||
      !parsed.after
    )
      throw new Error();
    return parsed.after;
  } catch {
    throw new PlatformError('INVALID_CURSOR', 'Continuation token does not belong to this scope');
  }
};
const pageResult = (rows, scope, key) => ({
  items: rows.slice(0, 50).map((row) => row.data),
  nextToken:
    rows.length > 50
      ? Buffer.from(JSON.stringify({ scope, after: rows[49][key] })).toString('base64url')
      : null,
});

export function createPostgresMembershipRepository(
  pool,
  { clock = () => new Date().toISOString(), ids = randomUUID } = {},
) {
  const get = async (spaceId, userId, db = pool) => {
    requireIdentifier(spaceId, 'spaceId');
    requireIdentifier(userId, 'userId');
    const { rows } = await db.query(
      'SELECT data FROM memberships WHERE space_id=$1 AND user_id=$2',
      [spaceId, userId],
    );
    return rows[0]?.data ?? null;
  };
  const audit = (db, item) =>
    db.query(
      'INSERT INTO membership_audits(change_id, space_id, timestamp, data) VALUES ($1,$2,$3,$4)',
      [item.changeId, item.spaceId ?? null, item.timestamp, item],
    );
  const list = async (spaceId, token, role = null) => {
    requireIdentifier(spaceId, 'spaceId');
    const scope = JSON.stringify([spaceId, role]);
    const { rows } = await pool.query(
      `SELECT data, user_id FROM memberships WHERE space_id=$1 AND user_id>$2
       AND ($3::text IS NULL OR role=$3) ORDER BY user_id LIMIT 51`,
      [spaceId, cursor(token, scope), role],
    );
    return pageResult(rows, scope, 'user_id');
  };
  const getUserDeletion = async (userId) => {
    const { rows } = await pool.query('SELECT deletion FROM platform_users WHERE user_id=$1', [
      requireIdentifier(userId, 'userId'),
    ]);
    return rows[0]?.deletion ?? null;
  };
  const stagePolicy = (override) => ({
    platformDefault: true,
    override,
    enforceStageRoles: override ?? true,
  });
  const applyMembership = async (db, input, { deletionOperationId } = {}) => {
    requireFields(input, [
      'spaceId',
      'userId',
      'actorId',
      'role',
      'before',
      'action',
      'changeId',
      'localRoles',
      'excludedRoles',
      'remainingOwner',
      'accessRequest',
    ]);
    const { spaceId, userId, actorId, role, before = null, action, remainingOwner } = input;
    for (const name of ['spaceId', 'userId', 'actorId', 'action'])
      requireIdentifier(input[name], name);
    if (role !== null && !validRole(role))
      throw new PlatformError('INVALID_ROLE', 'Invalid membership role');
    if (
      input.accessRequest !== undefined &&
      (!['clear', 'approve'].includes(input.accessRequest) || role === null)
    )
      throw new PlatformError('INVALID_ACCESS_REQUEST_CHANGE', 'Invalid access-request transition');
    if (input.localRoles !== undefined && input.excludedRoles !== undefined)
      throw new PlatformError('INVALID_ROLE_CHANGE', 'Change one business-role field at a time');
    let fields;
    try {
      fields =
        input.localRoles !== undefined
          ? { localRoles: normalizeLocalRoles(input.localRoles) }
          : input.excludedRoles !== undefined
            ? { excludedRoles: normalizeExcludedRoles(input.excludedRoles) }
            : {};
    } catch (error) {
      if (error.statusCode === 400)
        throw new PlatformError('INVALID_ROLE_CHANGE', error.message, 400, { cause: error });
      throw error;
    }
    const timestamp = clock();
    const changeId = input.changeId ?? ids();
    await db.query('INSERT INTO membership_scopes(space_id) VALUES($1) ON CONFLICT DO NOTHING', [
      spaceId,
    ]);
    await db.query('SELECT space_id FROM membership_scopes WHERE space_id=$1 FOR UPDATE', [
      spaceId,
    ]);
    const { rows: users } = await db.query(
      'SELECT user_id, deletion FROM platform_users WHERE user_id=ANY($1::text[]) ORDER BY user_id FOR UPDATE',
      [[...new Set([userId, actorId, remainingOwner?.userId].filter(Boolean))]],
    );
    if (
      !users.some((user) => user.user_id === actorId && !user.deletion) ||
      (role !== null && !users.some((user) => user.user_id === userId && !user.deletion))
    )
      throw conflict();
    const current = await get(spaceId, userId, db);
    if (before ? current?.revision !== before.revision : current !== null) throw conflict();
    if (action === 'space-created') {
      const existing = await db.query('SELECT 1 FROM memberships WHERE space_id=$1 LIMIT 1', [
        spaceId,
      ]);
      if (actorId !== userId || role !== 'owner' || existing.rowCount) throw conflict();
    } else if (deletionOperationId) {
      const marker = users.find((user) => user.user_id === userId)?.deletion;
      if (
        role !== null ||
        marker?.operationId !== deletionOperationId ||
        marker.state !== 'removing'
      )
        throw conflict();
    } else if ((await get(spaceId, actorId, db))?.membershipRole !== 'owner') {
      throw new PlatformError('SPACE_MANAGE_FORBIDDEN', 'Space Owner access required', 403);
    }
    if (
      remainingOwner &&
      !users.some((user) => user.user_id === remainingOwner.userId && !user.deletion)
    )
      throw conflict();
    if (current?.membershipRole === 'owner' && role !== 'owner') {
      const { rows } = await db.query(
        `SELECT m.user_id FROM memberships m JOIN platform_users u USING(user_id)
           WHERE m.space_id=$1 AND m.user_id<>$2 AND m.role='owner' AND u.deletion IS NULL
           ORDER BY m.user_id FOR UPDATE OF u`,
        [spaceId, userId],
      );
      if (
        !rows.length ||
        (remainingOwner && !rows.some((row) => row.user_id === remainingOwner.userId))
      )
        throw new PlatformError('LAST_OWNER', 'A space must retain a non-deleting Owner', 409);
    }
    const after =
      role === null
        ? null
        : {
            ...current,
            pk: `SPACE#${spaceId}`,
            sk: `MEMBER#${userId}`,
            userId,
            membershipRole: role,
            createdAt: current?.createdAt ?? timestamp,
            updatedAt: timestamp,
            revision: changeId,
            accessGeneration: current ? membershipAccessGeneration(current) : changeId,
            ...fields,
          };
    if (after)
      await db.query(
        `INSERT INTO memberships(space_id,user_id,role,data) VALUES($1,$2,$3,$4)
         ON CONFLICT(space_id,user_id) DO UPDATE SET role=EXCLUDED.role,data=EXCLUDED.data`,
        [spaceId, userId, role, after],
      );
    else
      await db.query('DELETE FROM memberships WHERE space_id=$1 AND user_id=$2', [spaceId, userId]);
    if (input.accessRequest || role === null) {
      const removed = await db.query(
        'DELETE FROM space_access_requests WHERE space_id=$1 AND requester_id=$2',
        [spaceId, userId],
      );
      if (input.accessRequest === 'approve' && !removed.rowCount) throw conflict();
    }
    await audit(db, {
      pk: `SPACE#${spaceId}`,
      sk: `AUDIT#${timestamp}#${changeId}`,
      spaceId,
      actorId,
      action,
      targetUserId: userId,
      before: current,
      after,
      timestamp,
      changeId,
      ...(deletionOperationId ? { userDeletionOperationId: deletionOperationId } : {}),
    });
    return after;
  };
  const change = (input) => transaction(pool, (db) => applyMembership(db, input));
  return {
    get,
    change,
    getUserDeletion,
    async createOwnedProject({ userId, ...input }) {
      const project = newProjectRecord(input, clock());
      try {
        return await transaction(pool, async (db) => {
          await db.query('INSERT INTO knowledge_projects(project_id,data) VALUES($1,$2)', [
            project.id,
            project,
          ]);
          const member = await applyMembership(db, {
            spaceId: project.id,
            userId,
            actorId: userId,
            role: 'owner',
            action: 'space-created',
          });
          return { project, member };
        });
      } catch (error) {
        if (error.code === '23505') throw conditionalFailure('Space already exists');
        throw error;
      }
    },
    removeUserMembership({ actor, operationId, spaceId, userId, before }) {
      const actorId = requirePlatformAdminIdentity(actor);
      requireIdentifier(operationId, 'operationId');
      return transaction(pool, (db) =>
        applyMembership(
          db,
          {
            spaceId,
            userId,
            actorId,
            role: null,
            before,
            action: 'member-removed',
          },
          { deletionOperationId: operationId },
        ),
      );
    },
    async realtimeAudience({ projectId, intentId }, userId = null) {
      requireIdentifier(projectId, 'projectId');
      requireIdentifier(intentId, 'intentId');
      if (userId !== null) requireIdentifier(userId, 'userId');
      const { rows } = await pool.query(
        `SELECT m.user_id,m.data FROM memberships m JOIN platform_users u USING(user_id)
         JOIN knowledge_intents i ON i.project_id=m.space_id AND i.intent_id=$2
         WHERE m.space_id=$1 AND u.deletion IS NULL AND ($3::text IS NULL OR m.user_id=$3)
         ORDER BY m.user_id LIMIT 5001`,
        [projectId, intentId, userId],
      );
      if (rows.length > 5000)
        throw new PlatformError(
          'MEMBER_RESULT_LIMIT',
          'Realtime audience exceeds 5000 members',
          413,
        );
      return rows.map((row) => ({
        userId: row.user_id,
        generation: membershipAccessGeneration(row.data),
      }));
    },
    ...createPostgresAccessRequests(pool, {
      clock,
      ids,
      applyMembership,
      audit,
      cursor,
      pageResult,
    }),
    async getStageRoleEnforcement(spaceId) {
      const { rows } = await pool.query(
        'SELECT stage_role_override FROM membership_scopes WHERE space_id=$1',
        [requireIdentifier(spaceId, 'spaceId')],
      );
      if (!rows.length) throw new PlatformError('SPACE_NOT_FOUND', 'Space policy not found', 404);
      return stagePolicy(rows[0].stage_role_override);
    },
    async setStageRoleOverride({ spaceId, actorId, override }) {
      if (typeof override !== 'boolean' && override !== null)
        throw new PlatformError(
          'INVALID_STAGE_ROLE_OVERRIDE',
          'override must be true, false, or null',
        );
      return transaction(pool, async (db) => {
        const { rows } = await db.query(
          'SELECT stage_role_override FROM membership_scopes WHERE space_id=$1 FOR UPDATE',
          [requireIdentifier(spaceId, 'spaceId')],
        );
        if (!rows.length) throw new PlatformError('SPACE_NOT_FOUND', 'Space policy not found', 404);
        await requireSpaceAccess(db, spaceId, actorId, 'manage');
        const before = stagePolicy(rows[0].stage_role_override);
        const after = stagePolicy(override);
        if (before.override === override) return after;
        await db.query('UPDATE membership_scopes SET stage_role_override=$2 WHERE space_id=$1', [
          spaceId,
          override,
        ]);
        const timestamp = clock();
        const changeId = ids();
        await audit(db, {
          pk: `SPACE#${spaceId}`,
          sk: `AUDIT#${timestamp}#${changeId}`,
          spaceId,
          actorId,
          action: 'stage-role-enforcement-changed',
          before,
          after,
          timestamp,
          changeId,
        });
        return after;
      });
    },
    listMembers: (spaceId, token) => list(spaceId, token),
    listOwners: (spaceId, token) => list(spaceId, token, 'owner'),
    async listUserSpaces(userId, token) {
      const scope = requireIdentifier(userId, 'userId');
      const { rows } = await pool.query(
        'SELECT data, space_id FROM memberships WHERE user_id=$1 AND space_id>$2 ORDER BY space_id LIMIT 51',
        [userId, cursor(token, scope)],
      );
      return pageResult(rows, scope, 'space_id');
    },
    async listHistory(spaceId, { from, to, token } = {}) {
      const bounds = [from, to].map((value) => {
        if (value === undefined) return null;
        if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
          throw new PlatformError('INVALID_HISTORY_RANGE', 'Use ISO timestamps for history bounds');
        return new Date(value).toISOString();
      });
      if (bounds[0] && bounds[1] && bounds[0] > bounds[1])
        throw new PlatformError('INVALID_HISTORY_RANGE', 'History start must not follow its end');
      const scope = JSON.stringify(['history', requireIdentifier(spaceId, 'spaceId'), ...bounds]);
      let after = null;
      const decoded = cursor(token, scope);
      if (decoded) {
        try {
          after = JSON.parse(decoded);
          if (
            !Array.isArray(after) ||
            after.length !== 2 ||
            typeof after[0] !== 'string' ||
            !Number.isFinite(Date.parse(after[0]))
          )
            throw new Error();
          requireIdentifier(after[1], 'changeId');
        } catch {
          throw new PlatformError('INVALID_CURSOR', 'Invalid membership history cursor');
        }
      }
      const { rows } = await pool.query(
        `SELECT data,timestamp,change_id FROM membership_audits WHERE space_id=$1
         AND ($2::text IS NULL OR timestamp>=$2) AND ($3::text IS NULL OR timestamp<=$3)
         AND ($4::text IS NULL OR (timestamp,change_id)<($4,$5))
         ORDER BY timestamp DESC,change_id DESC LIMIT 51`,
        [spaceId, ...bounds, ...(after ?? [null, null])],
      );
      return {
        items: rows.slice(0, 50).map((row) => row.data),
        nextToken:
          rows.length > 50
            ? Buffer.from(
                JSON.stringify({
                  scope,
                  after: JSON.stringify([rows[49].timestamp, rows[49].change_id]),
                }),
              ).toString('base64url')
            : null,
      };
    },
    async beginUserDeletion({ userId, actorId }) {
      requireIdentifier(userId, 'userId');
      requireIdentifier(actorId, 'actorId');
      const marker = { actorId, startedAt: clock(), operationId: ids(), state: 'checking' };
      return transaction(pool, async (db) => {
        const { rows: users } = await db.query(
          'SELECT user_id,deletion FROM platform_users WHERE user_id=ANY($1::text[]) ORDER BY user_id FOR UPDATE',
          [[...new Set([userId, actorId])]],
        );
        const user = users.find((row) => row.user_id === userId);
        if (!user) throw new PlatformError('USER_NOT_FOUND', 'User not found', 404);
        if (!users.some((row) => row.user_id === actorId && !row.deletion))
          throw new PlatformError('USER_DELETING', 'The acting user is unavailable', 403);
        if (user.deletion) return user.deletion;
        // The target row fences new memberships before discovering every scope.
        // Scope locks then serialize last-owner decisions with ordinary changes.
        await retainUserSpaceOwners(db, userId);
        await db.query('UPDATE platform_users SET deletion=$2 WHERE user_id=$1', [userId, marker]);
        await audit(db, {
          actorId,
          targetUserId: userId,
          action: 'user-deletion-started',
          timestamp: marker.startedAt,
          changeId: marker.operationId,
        });
        return marker;
      });
    },
    async cancelUserDeletion({ userId, operationId }) {
      return transaction(pool, async (db) => {
        const updated = await db.query(
          "UPDATE platform_users SET deletion=NULL WHERE user_id=$1 AND deletion->>'operationId'=$2 AND deletion->>'state'='checking' RETURNING user_id",
          [userId, operationId],
        );
        return { cancelled: updated.rowCount > 0 };
      });
    },
    async activateUserDeletion({ userId, operationId }) {
      requireIdentifier(userId, 'userId');
      requireIdentifier(operationId, 'operationId');
      return transaction(pool, async (db) => {
        const row = (
          await db.query('SELECT deletion FROM platform_users WHERE user_id=$1 FOR UPDATE', [
            userId,
          ])
        ).rows[0];
        const marker = row?.deletion;
        if (marker?.operationId !== operationId) throw conflict();
        if (['removing', 'deleted'].includes(marker.state)) return marker;
        if (marker.state !== 'checking') throw conflict();
        await retainUserSpaceOwners(db, userId);
        const updated = { ...marker, state: 'removing' };
        await db.query('UPDATE platform_users SET deletion=$2 WHERE user_id=$1', [userId, updated]);
        return updated;
      });
    },
  };
}
