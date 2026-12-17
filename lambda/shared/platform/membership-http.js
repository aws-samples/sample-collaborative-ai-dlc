import { BUSINESS_ROLES, memberRoleView } from '../business-roles.js';
import { readHttpJson } from './http.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  membershipAccessGeneration,
} from './contracts.js';
import { publicAccessRequest } from '../access-request-contract.js';

export function createMembershipHttp({ platform, access }) {
  const views = async (members, issuer) => {
    const ids = members.map((member) => member.userId);
    const [profiles, roles] = await Promise.all([
      platform.identities.profiles(ids, issuer),
      platform.roles?.forMembers(ids) ?? new Map(),
    ]);
    return members.map((member) => ({
      ...profiles.get(member.userId),
      ...memberRoleView(member, roles.get(member.userId)),
    }));
  };
  return async (request, user, projectId, tail) => {
    const { method } = request;
    const params = new URL(request.url).searchParams;
    const result = (body, status = 200) => ({ status, body });
    const accessRequest = /^access-requests(?:\/([^/]+))?$/.exec(tail);
    if (accessRequest) {
      let requesterId;
      if (accessRequest[1]) {
        try {
          requesterId = decodeURIComponent(accessRequest[1]);
        } catch {
          throw new PlatformError('INVALID_PATH', 'Malformed access-request path');
        }
        requireIdentifier(requesterId, 'requesterId');
      }
      if (!requesterId && method === 'POST') {
        const input = await readHttpJson(request);
        requireFields(input, ['message']);
        const pending = await platform.membership.createRequest({
          spaceId: projectId,
          requesterId: user.userId,
          message: input.message,
        });
        return result({ projectId, ...publicAccessRequest(pending), status: 'pending' }, 201);
      }
      if (!requesterId && method === 'GET')
        return result(
          await platform.membership.listRequests(projectId, user.userId, params.get('nextToken')),
        );
      if (requesterId && method === 'DELETE') {
        await platform.membership.withdrawRequest({
          spaceId: projectId,
          requesterId,
          actorId: user.userId,
        });
        return result(null, 204);
      }
      if (requesterId && method === 'PUT') {
        await access(projectId, user, 'manage');
        const input = await readHttpJson(request);
        requireFields(input, ['decision', 'role']);
        return result(
          await platform.membership.decideRequest({
            spaceId: projectId,
            requesterId,
            actorId: user.userId,
            decision: input.decision,
            role: input.role,
          }),
        );
      }
      throw new PlatformError('METHOD_NOT_ALLOWED', 'Method not allowed', 405);
    }
    if (!tail && params.get('section') === 'stageRoles' && ['GET', 'PUT'].includes(method)) {
      await access(projectId, user, method === 'PUT' ? 'manage' : 'read');
      if (method === 'GET')
        return result(await platform.membership.getStageRoleEnforcement(projectId));
      const input = await readHttpJson(request);
      requireFields(input, ['override']);
      return result(
        await platform.membership.setStageRoleOverride({
          spaceId: projectId,
          actorId: user.userId,
          override: input.override,
        }),
      );
    }
    if (tail === 'business-roles' && method === 'GET') {
      await access(projectId, user);
      return result(BUSINESS_ROLES);
    }
    if (tail === 'membership-history' && method === 'GET') {
      await access(projectId, user);
      return result(
        await platform.membership.listHistory(projectId, {
          from: params.get('from') ?? undefined,
          to: params.get('to') ?? undefined,
          token: params.get('nextToken') ?? undefined,
        }),
      );
    }
    if (tail === 'members' && method === 'GET') {
      await access(projectId, user);
      const items = [];
      let token = params.get('nextToken');
      do {
        const page = await platform.membership.listMembers(projectId, token);
        items.push(...(await views(page.items, user.issuer)));
        token = page.nextToken;
        if (params.get('paged') === '1' || params.has('nextToken'))
          return result({ items, nextToken: token });
        if (items.length > 5000)
          throw new PlatformError(
            'MEMBER_RESULT_LIMIT',
            'Use paged member reads for large spaces',
            413,
          );
      } while (token);
      return result(items);
    }
    const target = /^members\/([^/]+)(?:\/(business-roles|excluded-roles))?$/.exec(tail);
    if (target && method === 'DELETE') {
      await access(projectId, user, 'manage');
      if (target[2]) throw new PlatformError('METHOD_NOT_ALLOWED', 'Method not allowed', 405);
      requireFields(Object.fromEntries(params), []);
      let userId;
      try {
        userId = decodeURIComponent(target[1]);
      } catch {
        throw new PlatformError('INVALID_PATH', 'Malformed member path');
      }
      requireIdentifier(userId, 'userId');
      const before = await platform.membership.get(projectId, userId);
      if (!before) return result(null, 204);
      let remainingOwner;
      if (before.membershipRole === 'owner') {
        let token;
        do {
          const page = await platform.membership.listOwners(projectId, token);
          for (const owner of page.items) {
            if (
              owner.userId !== userId &&
              !(await platform.membership.getUserDeletion(owner.userId))
            ) {
              remainingOwner = owner;
              break;
            }
          }
          token = page.nextToken;
        } while (!remainingOwner && token);
        if (!remainingOwner)
          throw new PlatformError('LAST_OWNER', 'A space must retain a non-deleting Owner', 409);
      }
      if (platform.realtime) {
        if (typeof platform.realtime.disconnectMembership !== 'function')
          throw new PlatformError(
            'MEMBER_REMOVAL_UNAVAILABLE',
            'The configured realtime publisher cannot retire a membership',
            501,
          );
        // Retire only this admission's project connections. A failed retirement
        // leaves membership discoverable for retry, like delegated-access cleanup.
        await platform.realtime.disconnectMembership({
          projectId,
          userId,
          generation: membershipAccessGeneration(before),
        });
      }
      await platform.membership.change({
        spaceId: projectId,
        userId,
        actorId: user.userId,
        role: null,
        before,
        remainingOwner,
        action: 'member-removed',
      });
      return result(null, 204);
    }
    if (!(tail === 'members' && method === 'POST') && !(target && method === 'PUT')) return null;
    await access(projectId, user, 'manage');
    const input = await readHttpJson(request);
    const roleField =
      target?.[2] === 'business-roles'
        ? 'localRoles'
        : target?.[2] === 'excluded-roles'
          ? 'excludedRoles'
          : null;
    requireFields(
      input,
      method === 'POST' ? ['userId', 'email', 'role'] : roleField ? [roleField] : ['role'],
    );
    if (roleField && !Object.hasOwn(input, roleField))
      throw new PlatformError('INVALID_ROLE_CHANGE', `${roleField} is required`);
    let userId = input.userId;
    if (target) {
      try {
        userId = decodeURIComponent(target[1]);
      } catch {
        throw new PlatformError('INVALID_PATH', 'Malformed member path');
      }
    }
    requireIdentifier(userId, 'userId');
    const before = await platform.membership.get(projectId, userId);
    if (method === 'POST' && before)
      throw new PlatformError('MEMBER_EXISTS', 'User is already a member of this space', 409);
    if (method === 'PUT' && !before)
      throw new PlatformError('MEMBER_NOT_FOUND', 'Member not found', 404);
    const profiles = await platform.identities.profiles([userId], user.issuer);
    if (!profiles.has(userId))
      throw new PlatformError(
        'USER_NOT_FOUND',
        'The user must first sign in to this application',
        404,
      );
    // Resolve inherited roles before a mutation, so unavailable claims cannot
    // produce a successful write followed by an error while building its DTO.
    const roles = (await platform.roles?.forMembers([userId])) ?? new Map();
    const ssoRoles = roles.get(userId) ?? [];
    if (roleField === 'excludedRoles') {
      if (
        !Array.isArray(input.excludedRoles) ||
        input.excludedRoles.some(
          (role) => !before.excludedRoles?.includes(role) && !ssoRoles.includes(role),
        )
      )
        throw new PlatformError(
          'INVALID_ROLE_CHANGE',
          'New exclusions must be roles currently inherited through SSO',
        );
    }
    const role = roleField
      ? before.membershipRole
      : (input.role ?? (method === 'POST' ? 'member' : undefined));
    const member = await platform.membership.change({
      spaceId: projectId,
      userId,
      actorId: user.userId,
      role: role === 'admin' ? 'owner' : role,
      before,
      action:
        roleField === 'localRoles'
          ? 'local-roles-changed'
          : roleField === 'excludedRoles'
            ? 'excluded-roles-changed'
            : method === 'POST'
              ? 'member-added'
              : 'role-changed',
      ...(roleField ? { [roleField]: input[roleField] } : {}),
      ...(method === 'POST' ? { accessRequest: 'clear' } : {}),
    });
    return result(
      { projectId, ...profiles.get(userId), ...memberRoleView(member, ssoRoles) },
      method === 'POST' ? 201 : 200,
    );
  };
}
