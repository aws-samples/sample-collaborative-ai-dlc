import { setTimeout as sleep } from 'node:timers/promises';
import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { removeSpaceMember } from './remove-space-member.js';

export const CLEANUP_ACTOR = 'system:user-access-cleanup';
const subjectOf = (user) =>
  (user.UserAttributes || user.Attributes || []).find(({ Name }) => Name === 'sub')?.Value;
// A pending access request: SPACE#<id> / REQUEST#<sub>, naming its subject
// requesterId rather than userId.
const isAccessRequest = (item) => item.pk.startsWith('SPACE#') && item.sk.startsWith('REQUEST#');
const subjectOfAccess = (item) =>
  item.pk.startsWith('SPACE#') ? item.userId || item.requesterId : item.pk.slice('USER#'.length);
// The hourly schedule passes the time it was due; retries keep that time, so
// they do not count as another hourly confirmation.
export const requireScheduledTime = (scheduledTime) => {
  const scheduledAt = typeof scheduledTime === 'string' ? Date.parse(scheduledTime) : NaN;
  if (!Number.isFinite(scheduledAt)) throw new Error('A valid scheduledTime is required');
  return scheduledAt;
};
const fail = (message, statusCode, code, details = {}) =>
  Object.assign(new Error(message), { statusCode, code, ...details });

// A failed, malformed, or looping page must never turn into an empty directory.
// Collect the complete result before any access changes.
export const readUserDirectory = async (cognito, userPoolId, Filter) => {
  const users = new Map();
  const tokens = new Set();
  let PaginationToken;
  do {
    const page = await cognito.send(
      new ListUsersCommand({
        UserPoolId: userPoolId,
        Limit: 60,
        PaginationToken,
        ...(Filter ? { Filter } : {}),
      }),
    );
    if (!Array.isArray(page.Users)) throw new Error('Incomplete Cognito directory read');
    for (const user of page.Users) {
      const sub = subjectOf(user);
      if (!sub || !user.Username) throw new Error('Cognito directory user has no stable identity');
      users.set(sub, user);
    }
    PaginationToken = page.PaginationToken;
    if (PaginationToken) {
      if (typeof PaginationToken !== 'string' || tokens.has(PaginationToken))
        throw new Error('Cognito directory pagination did not advance');
      tokens.add(PaginationToken);
    }
  } while (PaginationToken);
  return users;
};

// `notificationSettings` is the notification settings library
// (notification-settings.js): what a person chose for their notifications is
// removed with their access.
export const createUserDeletionService = ({
  store,
  cognito,
  userPoolId,
  g,
  ddb,
  notificationSettings,
  logger,
  wait = sleep,
}) => {
  const membershipsFor = async (userId) =>
    (await store.scanUserAccess(userId)).filter((item) => item.pk.startsWith('SPACE#'));
  // One scan for both: memberships to remove, and pending access requests,
  // which hold the requester's email and message.
  const accessFor = async (userId) => {
    const items = await store.scanUserAccess(userId, { includeRequests: true });
    return {
      memberships: items.filter((item) => item.pk.startsWith('SPACE#') && !isAccessRequest(item)),
      requests: items.filter(isAccessRequest),
    };
  };

  const getTarget = async (username, userId) => {
    let target;
    try {
      target = await cognito.send(
        new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }),
      );
    } catch (error) {
      if (error.name !== 'UserNotFoundException') throw error;
    }
    // A missing username does not prove that the supplied stable identity is gone.
    const identityChanged = target
      ? subjectOf(target) !== userId
      : (await readUserDirectory(cognito, userPoolId, `sub = ${JSON.stringify(userId)}`)).size > 0;
    if (identityChanged)
      throw fail(
        'This account has changed. Reload the user list before deleting it.',
        409,
        'USER_IDENTITY_CHANGED',
      );
    return target;
  };

  const spaceDetails = async (spaceId) => {
    const names = await g.V().has('Project', 'id', spaceId).values('name').toList();
    return { id: spaceId, name: names[0] || spaceId };
  };

  const listSpaces = async ({ username, userId }) => {
    if (!username || !userId) throw fail('username and userId are required', 400, 'INVALID_USER');
    await getTarget(username, userId);
    const spaces = [];
    for (const member of await membershipsFor(userId)) {
      spaces.push(await spaceDetails(member.pk.slice('SPACE#'.length)));
    }
    return spaces.toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  };

  const checkOwners = async (memberships, userId) => {
    const blockers = [];
    const owners = new Map();
    for (const member of memberships) {
      if (member.membershipRole !== 'owner') continue;
      const spaceId = member.pk.slice('SPACE#'.length);
      const owner = await store.findOtherOwner(spaceId, userId);
      if (owner) owners.set(spaceId, owner);
      else blockers.push(await spaceDetails(spaceId));
    }
    if (blockers.length)
      throw fail(
        'This user is the last Owner of one or more spaces. Assign another Owner first.',
        409,
        'LAST_SPACE_OWNER',
        { spaces: blockers },
      );
    return owners;
  };

  const removeAccess = async ({ userId, actorId, cleanup = false }) => {
    const marker = await store.beginUserDeletion({ userId, actorId });
    let memberships;
    let requests;
    let owners;
    try {
      // Fence additions before scanning so every committed membership and
      // access request is included.
      // An interrupted checking marker follows the same cancellation path on retry.
      ({ memberships, requests } = await accessFor(userId));
      owners = cleanup ? new Map() : await checkOwners(memberships, userId);
    } catch (error) {
      await store.cancelUserDeletion(marker);
      throw error;
    }
    // Once removal starts, the fence survives failures and overlapping retries.
    // If a rejected preflight cancelled it, activation fails before any removal.
    await store.activateUserDeletion(marker);
    const ownerlessSpaces = [];
    let membershipsRemoved = 0;
    for (const scanned of memberships) {
      const spaceId = scanned.pk.slice('SPACE#'.length);
      const before = await store.get(spaceId, userId);
      if (!before) continue;
      const losesOwner =
        cleanup &&
        before.membershipRole === 'owner' &&
        !(await store.hasOtherOwner(spaceId, userId));
      await removeSpaceMember({
        g,
        ddb,
        store,
        spaceId,
        userId,
        actorId,
        before,
        remainingOwner: owners.get(spaceId),
        userDeletion: true,
      });
      membershipsRemoved++;
      logger.info('User space membership removed', { userId, spaceId, actorId });
      if (losesOwner) {
        ownerlessSpaces.push(spaceId);
        logger.error('Cleanup left a space without an Owner', {
          event: 'UserCleanupOwnerlessSpace',
          userId,
          spaceId,
          actorId,
        });
      }
    }
    // Already gone on a retry, or withdrawn meanwhile: nothing to do.
    let requestsRemoved = 0;
    for (const request of requests) {
      if (await store.withdrawRequest(request.pk.slice('SPACE#'.length), userId)) requestsRemoved++;
    }
    if (requests.length) logger.info('User access requests removed', { userId, requestsRemoved });
    await notificationSettings.deleteUserSettings(userId);
    await store.recordUserDeletion({
      userId,
      actorId,
      action: cleanup ? 'orphaned-user-access-removed' : 'user-access-removed',
      removeClaims: true,
    });
    return { membershipsRemoved, ownerlessSpaces };
  };

  const deleteUser = async ({ username, userId, actorId }) => {
    if (!username || !userId) throw fail('username and userId are required', 400, 'INVALID_USER');
    if (userId === actorId)
      throw fail(
        'You cannot delete your own account. Ask another Platform Admin.',
        409,
        'SELF_DELETION_FORBIDDEN',
      );
    const target = await getTarget(username, userId);
    const result = await removeAccess({ userId, actorId });
    if (target) {
      // Exactly one attempt and two retries. The caller supplies a Cognito
      // client with SDK retries disabled to avoid multiplying this budget.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // A federated username can be recreated with a different subject.
          // Never delete that replacement account on a later retry.
          const current = await cognito.send(
            new AdminGetUserCommand({
              UserPoolId: userPoolId,
              Username: target.Username,
            }),
          );
          if (subjectOf(current) !== userId) break;
          await cognito.send(
            new AdminDeleteUserCommand({
              UserPoolId: userPoolId,
              Username: target.Username,
            }),
          );
          break;
        } catch (error) {
          if (error.name === 'UserNotFoundException') break;
          logger.warn('Cognito user deletion failed', {
            userId,
            attempt: attempt + 1,
            error: error.name,
          });
          if (attempt === 2)
            throw fail(
              'Space access was removed, but the account could not be deleted. Retry deletion.',
              502,
              'COGNITO_DELETION_FAILED',
              { accessRemoved: true },
            );
          await wait(200 * 2 ** attempt);
        }
      }
    }
    await store.recordUserDeletion({ userId, actorId, action: 'user-deleted' });
    logger.info('Platform user deleted', { userId, actorId, ...result });
    return result;
  };

  const cleanup = async ({ scheduledTime } = {}) => {
    if (!userPoolId) throw new Error('COGNITO_USER_POOL_ID is required');
    const scheduledAt = requireScheduledTime(scheduledTime);
    // Snapshot access first, then finish the directory read. A user created
    // during the directory listing is not accidentally added as a candidate.
    const access = await store.scanUserAccess(undefined, {
      includeCleanupChecks: true,
      includeRequests: true,
    });
    const directory = await readUserDirectory(cognito, userPoolId);
    const accessUsers = new Set(
      access.filter((item) => item.sk !== 'CLEANUP_CHECK').map(subjectOfAccess),
    );
    const previousChecks = new Set(
      access
        .filter((item) => item.sk === 'CLEANUP_CHECK')
        .map((item) => item.pk.slice('USER#'.length)),
    );
    const candidates = new Set(access.map(subjectOfAccess));
    const result = {
      usersRemoved: 0,
      usersDeferred: 0,
      membershipsRemoved: 0,
      ownerlessSpaces: [],
      failures: 0,
    };
    for (const userId of candidates) {
      if (!userId) continue;
      try {
        if (!accessUsers.has(userId)) {
          await store.clearUserCleanupCheck(userId);
          continue;
        }
        if (directory.has(userId)) {
          if (previousChecks.has(userId))
            await store.recordUserCleanupCheck({ userId, scheduledAt, missing: false });
          continue;
        }
        // Confirm candidates independently; a failed or incomplete check leaves
        // their access intact. Cognito's sub filter works for local and SSO users.
        let matches;
        try {
          matches = await readUserDirectory(cognito, userPoolId, `sub = ${JSON.stringify(userId)}`);
        } catch (error) {
          // An unreadable identity check breaks the sequence of confirmed absences.
          await store.recordUserCleanupCheck({ userId, scheduledAt, missing: false });
          throw error;
        }
        const confirmed = await store.recordUserCleanupCheck({
          userId,
          scheduledAt,
          missing: matches.size === 0,
        });
        if (matches.size) continue;
        if (!confirmed) {
          result.usersDeferred++;
          logger.info('User cleanup awaiting the next hourly confirmation', {
            userId,
            scheduledTime,
          });
          continue;
        }
        const removed = await removeAccess({ userId, actorId: CLEANUP_ACTOR, cleanup: true });
        result.usersRemoved++;
        result.membershipsRemoved += removed.membershipsRemoved;
        result.ownerlessSpaces.push(...removed.ownerlessSpaces);
      } catch (error) {
        result.failures++;
        logger.error('User access cleanup failed', { userId, error });
      }
    }
    logger.info('User access cleanup completed', result);
    return result;
  };
  return { deleteUser, listSpaces, cleanup };
};
