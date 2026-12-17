import { PlatformError, requireFields, requirePlatformAdminIdentity } from './contracts.js';
import { readHttpJson } from './http.js';

export function createAdminUsersHttp({ platform }) {
  const retire = async (actor, username, userId) => {
    if (userId === actor.userId)
      throw new PlatformError(
        'SELF_DELETION_FORBIDDEN',
        'You cannot remove your own application account. Ask another Platform Admin.',
        409,
      );
    await platform.adminUsers.getTarget({ actor, username, userId });
    if (platform.realtime && typeof platform.realtime.disconnectUser !== 'function')
      throw new PlatformError(
        'USER_RETIREMENT_UNAVAILABLE',
        'Managed connection retirement is not configured',
        501,
      );
    const marker = await platform.membership.beginUserDeletion({ userId, actorId: actor.userId });
    if (marker.state === 'deleted') return;
    let activated;
    try {
      activated = await platform.membership.activateUserDeletion({
        userId,
        operationId: marker.operationId,
      });
    } catch (error) {
      if (error.code === 'LAST_SPACE_OWNER')
        await platform.membership.cancelUserDeletion({ userId, operationId: marker.operationId });
      throw error;
    }
    if (activated.state === 'deleted') return;
    if (platform.realtime) {
      try {
        await platform.realtime.disconnectUser(userId);
      } catch (error) {
        throw new PlatformError(
          'USER_RETIREMENT_PENDING',
          'Application access is blocked, but managed connection retirement is pending. Retry access removal.',
          502,
          { cause: error },
        );
      }
    }
    let token;
    do {
      const page = await platform.membership.listUserSpaces(userId, token);
      for (const scanned of page.items) {
        const spaceId = scanned.pk.slice('SPACE#'.length);
        const before = await platform.membership.get(spaceId, userId);
        if (!before) continue;
        try {
          await platform.membership.removeUserMembership({
            actor,
            operationId: marker.operationId,
            spaceId,
            userId,
            before,
          });
        } catch (error) {
          if (error.code !== 'CONDITION_FAILED' || (await platform.membership.get(spaceId, userId)))
            throw error;
        }
      }
      token = page.nextToken;
    } while (token);
    await platform.adminUsers.completeRetirement({
      actor,
      username,
      userId,
      operationId: marker.operationId,
    });
  };
  return async (request, user, route) => {
    const match = /^\/admin\/users(?:\/([^/]+)(?:\/(spaces|platform-admin))?)?$/.exec(route);
    if (!match) return null;
    requirePlatformAdminIdentity(user);
    if (!platform.adminUsers || !platform.identity?.platformAdminRole)
      throw new PlatformError(
        'USER_DIRECTORY_UNAVAILABLE',
        'Application user administration is not configured',
        501,
      );
    const params = new URL(request.url).searchParams;
    requireFields(Object.fromEntries(params), match[2] === 'spaces' ? ['userId'] : []);
    let username;
    try {
      username = match[1] ? decodeURIComponent(match[1]) : null;
    } catch {
      throw new PlatformError('INVALID_PATH', 'Malformed user path');
    }
    if (!username && request.method === 'GET')
      return {
        status: 200,
        body: await platform.adminUsers.list({
          actor: user,
          adminRole: platform.identity.platformAdminRole,
        }),
      };
    if (username && match[2] === 'spaces' && request.method === 'GET')
      return {
        status: 200,
        body: await platform.adminUsers.listSpaces({
          actor: user,
          username,
          userId: params.get('userId'),
        }),
      };
    if (username && match[2] === 'platform-admin' && request.method === 'PUT')
      throw new PlatformError(
        'ROLE_MANAGED_EXTERNALLY',
        'Platform roles are managed by Microsoft Entra ID, not this application',
        501,
      );
    if (username && !match[2] && request.method === 'DELETE') {
      const data = await readHttpJson(request);
      requireFields(data, ['userId']);
      try {
        await retire(user, username, data.userId);
      } catch (error) {
        if (error instanceof PlatformError && error.code === 'LAST_SPACE_OWNER')
          return {
            status: 409,
            body: { error: error.message, code: error.code, spaces: error.spaces },
          };
        throw error;
      }
      return { status: 204, body: null };
    }
    throw new PlatformError('METHOD_NOT_ALLOWED', 'Method not allowed', 405);
  };
}
