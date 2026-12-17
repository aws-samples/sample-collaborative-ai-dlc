import { spacePermissions } from '../../space-role-policy.js';
import { PlatformError, requireIdentifier } from '../contracts.js';

// Mutating repositories hold these row locks until their write commits. A
// prior API-layer membership check alone cannot fence concurrent revocation.
export async function requireSpaceAccess(db, projectId, userId, action = 'read') {
  requireIdentifier(projectId, 'projectId');
  requireIdentifier(userId, 'userId');
  const { rows } = await db.query(
    `SELECT m.role,m.data FROM memberships m JOIN platform_users u USING(user_id)
     WHERE m.space_id=$1 AND m.user_id=$2 AND u.deletion IS NULL FOR SHARE OF m,u`,
    [projectId, userId],
  );
  const member = rows[0];
  if (!member || !spacePermissions(member.role)[action])
    throw new PlatformError('SPACE_FORBIDDEN', `Space ${action} permission required`, 403);
  return { ...member.data, permissions: spacePermissions(member.role) };
}

export async function requireIntentAccess(db, scope, userId, action = 'read') {
  const member = await requireSpaceAccess(db, scope.projectId, userId, action);
  const { rows } = await db.query(
    'SELECT data FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2 FOR SHARE',
    [scope.projectId, requireIdentifier(scope.intentId, 'intentId')],
  );
  if (!rows.length)
    throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
  return { member, intent: rows[0].data };
}
