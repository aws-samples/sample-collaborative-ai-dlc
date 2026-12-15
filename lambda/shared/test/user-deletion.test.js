import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminDeleteUserCommand,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { createNotificationSettings } from '../notification-settings.js';
import { personalRecipientKey } from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import { createMembershipStore } from '../space-membership.js';
import { createTestMembershipStore } from '../../../test/membership-store.js';
import { createUserDeletionService, readUserDirectory, CLEANUP_ACTOR } from '../user-deletion.js';
import { resolveSpaceMemberRoles } from '../member-role-resolver.js';
import { generateStagePolicies, previewStageResponsibilities } from '../stage-responsibilities.js';
import {
  cleanup as cleanupNotificationTables,
  createNotificationSettingsTable,
  createNotificationTable,
  ddb as notificationDdb,
  getRawItem,
} from './helpers/notification-table.js';

const invalidation = vi.hoisted(() => ({ trackers: vi.fn(), sourceControl: vi.fn() }));
vi.mock('../tracker-binding-delegation.js', () => ({
  invalidateTrackerBindingsByDelegator: invalidation.trackers,
}));
vi.mock('../source-control-bindings.js', () => ({
  invalidateProjectBindingsByDelegator: invalidation.sourceControl,
}));

const cognito = new CognitoIdentityProviderClient({ maxAttempts: 1 });
const mock = mockClient(cognito);
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const user = (sub = 'target', username = 'Entra_target') => ({
  Username: username,
  UserAttributes: [{ Name: 'sub', Value: sub }],
});
let fixture;
let store;
let service;
// The notification settings are the real library on a table of its own.
let notificationSettings;
const repliesEnabledFor = async (userId) =>
  (await notificationSettings.getUserSettings(userId)).types.find(
    ({ id }) => id === 'discussion.reply',
  ).enabled;
const disableReplies = (userId) =>
  notificationSettings.putUserSettings(userId, {
    types: { 'discussion.reply': { enabled: false } },
  });

beforeAll(async () => {
  notificationSettings = createNotificationSettings({
    ddb: notificationDdb,
    tableName: await createNotificationSettingsTable(),
  });
});
const add = (spaceId, userId, role = 'owner') =>
  store.change({ spaceId, userId, actorId: userId, role, action: 'space-created' });
const deleteUser = () =>
  service.deleteUser({
    username: 'Entra_target',
    userId: 'target',
    actorId: 'admin',
  });
const notFound = () => Object.assign(new Error('Gone'), { name: 'UserNotFoundException' });
const cleanup = (hour = 0) =>
  service.cleanup({ scheduledTime: new Date(Date.UTC(2026, 10, 29, hour)).toISOString() });

beforeEach(async () => {
  fixture = await createTestMembershipStore(createMembershipStore);
  store = fixture.store;
  mock.reset();
  vi.clearAllMocks();
  invalidation.trackers.mockResolvedValue();
  invalidation.sourceControl.mockResolvedValue();
  mock.on(AdminGetUserCommand).resolves(user());
  mock.on(AdminDeleteUserCommand).resolves({});
  mock.on(ListUsersCommand).resolves({ Users: [] });
  // Only space-name lookup is simulated; membership transactions use DynamoDB Local.
  const traversal = {
    has: () => traversal,
    values: () => traversal,
    toList: async () => ['Space A'],
  };
  service = createUserDeletionService({
    store,
    cognito,
    userPoolId: 'pool',
    g: { V: () => traversal },
    ddb: fixture.ddb,
    notificationSettings,
    logger,
    wait: async () => {},
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fixture.cleanup();
});
afterAll(cleanupNotificationTables);

describe('user space preview', () => {
  it('lists every membership role without changing access, claims or deletion state', async () => {
    await add('c', 'target', 'viewer');
    await add('a', 'target', 'owner');
    await add('b', 'target', 'member');
    await add('other', 'someone-else');
    await store.recordSsoClaims({
      subject: 'target',
      providerName: 'Entra',
      claimValues: ['Developers'],
    });
    const before = await store.scanUserAccess('target');
    const history = await store.listHistory('a');
    expect(await service.listSpaces({ username: 'Entra_target', userId: 'target' })).toEqual([
      { id: 'a', name: 'Space A' },
      { id: 'b', name: 'Space A' },
      { id: 'c', name: 'Space A' },
    ]);
    expect(await store.scanUserAccess('target')).toEqual(before);
    expect(await store.listHistory('a')).toEqual(history);
    expect(await store.getUserDeletion('target')).toBeNull();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    expect(invalidation.trackers).not.toHaveBeenCalled();
  });

  it('returns an empty list for an account with no memberships', async () => {
    expect(await service.listSpaces({ username: 'Entra_target', userId: 'target' })).toEqual([]);
  });

  it('still previews stranded memberships when the Cognito account is already absent', async () => {
    await add('a', 'target');
    mock.on(AdminGetUserCommand).rejects(notFound());
    expect(await service.listSpaces({ username: 'Entra_target', userId: 'target' })).toEqual([
      { id: 'a', name: 'Space A' },
    ]);
    expect(await store.getUserDeletion('target')).toBeNull();
  });

  it('sorts names and uses the ID when a space no longer has a graph name', async () => {
    await add('z', 'target');
    await add('a', 'target');
    await add('missing', 'target');
    const preview = createUserDeletionService({
      store,
      cognito,
      userPoolId: 'pool',
      logger,
      g: {
        V: () => ({
          has: (_label, _key, id) => ({
            values: () => ({ toList: async () => ({ z: ['Alpha'], a: ['Zulu'] })[id] || [] }),
          }),
        }),
      },
    });
    expect(await preview.listSpaces({ username: 'Entra_target', userId: 'target' })).toEqual([
      { id: 'z', name: 'Alpha' },
      { id: 'missing', name: 'missing' },
      { id: 'a', name: 'Zulu' },
    ]);
  });
});

describe('admin account deletion', () => {
  it.each(['contributors', 'owners'])(
    'restores the %s stage fallback after deleting a Decision Maker',
    async (fallback) => {
      await add('a', 'owner');
      await add('a', 'target', 'member');
      await store.changeLocalRoles({
        spaceId: 'a',
        userId: 'target',
        actorId: 'owner',
        localRoles: ['product-owner'],
      });
      if (fallback === 'contributors') {
        await add('a', 'contributor', 'member');
        await store.changeLocalRoles({
          spaceId: 'a',
          userId: 'contributor',
          actorId: 'owner',
          localRoles: ['developer'],
        });
      }
      const placements = [
        {
          stageId: 'design',
          permissions: { decisionMakerRoles: ['product-owner'], contributorRoles: ['developer'] },
        },
      ];
      const workflow = { placements, cedarPolicies: generateStagePolicies(placements) };
      const preview = async () =>
        previewStageResponsibilities({
          workflow,
          members: await resolveSpaceMemberRoles({
            spaceId: 'a',
            store,
            resolveRoles: { forUser: async () => [] },
          }),
        }).stages[0];
      expect((await preview()).reason).toBe('decision-makers');
      expect((await preview()).decisionMakers).toEqual(
        expect.arrayContaining([expect.objectContaining({ userId: 'target' })]),
      );
      await deleteUser();
      const after = await preview();
      expect(after.reason).toBe(fallback);
      expect(after.decisionMakers.map((member) => member.userId)).not.toContain('target');
      expect(after.decisionMakers.map((member) => member.userId)).toContain(
        fallback === 'contributors' ? 'contributor' : 'owner',
      );
    },
  );

  it('blocks self deletion before reading or changing anything', async () => {
    await expect(
      service.deleteUser({ username: 'me', userId: 'me', actorId: 'me' }),
    ).rejects.toMatchObject({ code: 'SELF_DELETION_FORBIDDEN' });
    expect(mock.calls()).toHaveLength(0);
  });

  it('returns every sole-Owner space and leaves access, claims and Cognito untouched', async () => {
    await add('a', 'target');
    await add('b', 'target');
    await expect(deleteUser()).rejects.toMatchObject({
      code: 'LAST_SPACE_OWNER',
      spaces: expect.arrayContaining([
        { id: 'a', name: 'Space A' },
        { id: 'b', name: 'Space A' },
      ]),
    });
    expect(await store.getUserDeletion('target')).toBeNull();
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(invalidation.trackers).not.toHaveBeenCalled();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('removes all memberships and claims before Cognito, invalidates delegation and audits the admin', async () => {
    await add('a', 'target');
    await add('a', 'other');
    await add('b', 'target', 'viewer');
    await store.recordSsoClaims({
      subject: 'target',
      providerName: 'Entra',
      claimValues: ['Developers'],
    });
    await disableReplies('target');
    await disableReplies('other');
    mock.on(AdminDeleteUserCommand).callsFake(async () => {
      expect(await store.scanUserAccess('target', { includeRequests: true })).toEqual([]);
      // The notification settings of the person are gone, those of others stay.
      expect(await repliesEnabledFor('target')).toBe(true);
      expect(await repliesEnabledFor('other')).toBe(false);
      expect(invalidation.trackers).toHaveBeenCalledTimes(2);
      expect(invalidation.sourceControl).toHaveBeenCalledTimes(2);
      return {};
    });
    expect(await deleteUser()).toEqual({ membershipsRemoved: 2, ownerlessSpaces: [] });
    const history = await store.listHistory('a');
    expect(history.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorId: 'admin',
          action: 'member-removed',
          targetUserId: 'target',
        }),
      ]),
    );
    expect(await store.get('a', 'other')).not.toBeNull();
    // A late membership write or SSO sign-in cannot restore the deleted subject.
    await expect(add('c', 'target')).rejects.toMatchObject({ statusCode: 409 });
    await store.recordSsoClaims({ subject: 'target', providerName: 'Entra', claimValues: [] });
    expect(await store.getSsoClaims('target')).toBeNull();
    expect(
      await store.backfillSsoClaims({ subject: 'target', providerName: 'Entra', claimValues: [] }),
    ).toBe(false);
  });

  it('removes pending access requests with the account, and refuses new ones', async () => {
    await add('a', 'target', 'member');
    await add('b', 'owner-b');
    await add('c', 'owner-c');
    const ask = (spaceId, requesterId) =>
      store.createRequest({ spaceId, requesterId, email: `${requesterId}@x`, message: 'Hi' });
    await ask('b', 'target');
    await ask('c', 'target');
    await ask('b', 'other');
    mock.on(AdminDeleteUserCommand).callsFake(async () => {
      expect(await store.getRequest('b', 'target')).toBeNull();
      return {};
    });
    expect(await deleteUser()).toEqual({ membershipsRemoved: 1, ownerlessSpaces: [] });
    expect(await store.getRequest('c', 'target')).toBeNull();
    expect(await store.getRequest('b', 'other')).not.toBeNull();
    expect(logger.info).toHaveBeenCalledWith('User access requests removed', {
      userId: 'target',
      requestsRemoved: 2,
    });
    // A request written after deletion began would escape its scan.
    await expect(ask('c', 'target')).rejects.toMatchObject({
      statusCode: 409,
      message: 'This account is being deleted',
    });
    await expect(deleteUser()).resolves.toEqual({ membershipsRemoved: 0, ownerlessSpaces: [] });
  });

  it('keeps pending access requests when deletion is refused', async () => {
    await add('a', 'target');
    await add('b', 'owner-b');
    await store.createRequest({ spaceId: 'b', requesterId: 'target' });
    await expect(deleteUser()).rejects.toMatchObject({ code: 'LAST_SPACE_OWNER' });
    expect(await store.getRequest('b', 'target')).not.toBeNull();
    await store.withdrawRequest('b', 'target');
    await expect(
      store.createRequest({ spaceId: 'b', requesterId: 'target' }),
    ).resolves.toBeDefined();
  });

  it('makes one Cognito deletion attempt plus two retries, preserving removed access on failure', async () => {
    await add('a', 'target', 'member');
    mock.on(AdminDeleteUserCommand).rejects(new Error('Unavailable'));
    await expect(deleteUser()).rejects.toMatchObject({
      code: 'COGNITO_DELETION_FAILED',
      accessRemoved: true,
    });
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(3);
    expect(await store.get('a', 'target')).toBeNull();
    mock.on(AdminDeleteUserCommand).resolves({});
    await expect(deleteUser()).resolves.toMatchObject({ membershipsRemoved: 0 });
  });

  it('stops before Cognito deletion when delegated access cannot be invalidated', async () => {
    await add('a', 'target', 'member');
    invalidation.sourceControl.mockRejectedValueOnce(new Error('DynamoDB unavailable'));
    await expect(deleteUser()).rejects.toThrow('DynamoDB unavailable');
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    await expect(deleteUser()).resolves.toMatchObject({ membershipsRemoved: 1 });
  });

  it('does not delete Cognito until the claims-removal transaction succeeds', async () => {
    await add('a', 'target', 'member');
    await store.recordSsoClaims({ subject: 'target', providerName: 'Entra', claimValues: [] });
    vi.spyOn(store, 'recordUserDeletion').mockRejectedValueOnce(new Error('DynamoDB unavailable'));
    await expect(deleteUser()).rejects.toThrow('DynamoDB unavailable');
    expect(await store.get('a', 'target')).toBeNull();
    expect(await store.getSsoClaims('target')).not.toBeNull();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    await expect(deleteUser()).resolves.toMatchObject({ membershipsRemoved: 0 });
    expect(await store.getSsoClaims('target')).toBeNull();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(1);
  });

  it('keeps the active deletion fence when a scan fails during an overlapping retry', async () => {
    await add('a', 'target', 'member');
    const begin = store.beginUserDeletion;
    vi.spyOn(store, 'beginUserDeletion').mockImplementationOnce(async (input) => {
      const marker = await begin(input);
      // Another request has already started removal using this same marker.
      await store.activateUserDeletion(marker);
      return marker;
    });
    vi.spyOn(store, 'scanUserAccess').mockRejectedValueOnce(new Error('Read failed'));
    await expect(deleteUser()).rejects.toThrow('Read failed');
    expect(await store.getUserDeletion('target')).not.toBeNull();
    await expect(add('late', 'target')).rejects.toMatchObject({ statusCode: 409 });
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    store.scanUserAccess.mockRestore();
    await expect(deleteUser()).resolves.toMatchObject({ membershipsRemoved: 1 });
  });

  it('releases a rejected preflight without freezing the remaining Owner', async () => {
    await add('a', 'target');
    const other = await add('a', 'other');
    const begin = store.beginUserDeletion;
    vi.spyOn(store, 'beginUserDeletion').mockImplementationOnce(async (input) => {
      await store.change({
        spaceId: 'a',
        userId: 'other',
        actorId: 'other',
        role: 'member',
        before: other,
      });
      return begin(input);
    });
    await expect(deleteUser()).rejects.toMatchObject({ code: 'LAST_SPACE_OWNER' });
    expect(await store.getUserDeletion('target')).toBeNull();
    expect(await store.get('a', 'target')).not.toBeNull();
    await expect(
      store.changeLocalRoles({
        spaceId: 'a',
        userId: 'target',
        actorId: 'target',
        localRoles: ['architect'],
      }),
    ).resolves.toMatchObject({ localRoles: ['architect'] });
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('releases an interrupted preflight when a retry finds a sole Owner', async () => {
    await add('a', 'target');
    // The previous invocation stopped after writing its checking marker.
    await store.beginUserDeletion({ userId: 'target', actorId: 'admin' });
    await expect(deleteUser()).rejects.toMatchObject({ code: 'LAST_SPACE_OWNER' });
    expect(await store.getUserDeletion('target')).toBeNull();
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('cannot start removal after a concurrent preflight cancelled its marker', async () => {
    const marker = await store.beginUserDeletion({ userId: 'target', actorId: 'admin' });
    await store.cancelUserDeletion(marker);
    await expect(store.activateUserDeletion(marker)).rejects.toMatchObject({ statusCode: 409 });
    const replacement = await store.beginUserDeletion({ userId: 'target', actorId: 'admin' });
    await store.cancelUserDeletion(marker);
    expect((await store.getUserDeletion('target')).operationId).toBe(replacement.operationId);
  });

  it('never deletes an account whose stable identity changed', async () => {
    mock.on(AdminGetUserCommand).resolves(user('replacement'));
    await expect(deleteUser()).rejects.toMatchObject({ code: 'USER_IDENTITY_CHANGED' });
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('preserves access when a missing username is paired with another existing account identity', async () => {
    await add('a', 'target', 'member');
    await store.recordSsoClaims({
      subject: 'target',
      providerName: 'Entra',
      claimValues: ['Developers'],
    });
    const access = await store.scanUserAccess('target');
    mock.on(AdminGetUserCommand).rejects(notFound());
    mock
      .on(ListUsersCommand)
      .resolvesOnce({ Users: [], PaginationToken: 'next-page' })
      .resolves({
        Users: [{ Username: 'Entra_target', Attributes: [{ Name: 'sub', Value: 'target' }] }],
      });

    await expect(
      service.deleteUser({ username: 'typo', userId: 'target', actorId: 'admin' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_IDENTITY_CHANGED' });

    expect(mock.commandCalls(ListUsersCommand).map(({ args }) => args[0].input)).toEqual([
      { UserPoolId: 'pool', Limit: 60, Filter: 'sub = "target"', PaginationToken: undefined },
      { UserPoolId: 'pool', Limit: 60, Filter: 'sub = "target"', PaginationToken: 'next-page' },
    ]);
    expect(await store.scanUserAccess('target')).toEqual(access);
    expect(await store.getUserDeletion('target')).toBeNull();
    expect(invalidation.trackers).not.toHaveBeenCalled();
    expect(invalidation.sourceControl).not.toHaveBeenCalled();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it.each(['failed', 'incomplete'])(
    'preserves access when a %s directory read cannot confirm the identity is absent',
    async (outcome) => {
      await add('a', 'target', 'member');
      mock.on(AdminGetUserCommand).rejects(notFound());
      if (outcome === 'failed') {
        mock.on(ListUsersCommand).rejects(new Error('Cognito unavailable'));
      } else {
        mock.on(ListUsersCommand).resolves({});
      }

      await expect(deleteUser()).rejects.toThrow(
        outcome === 'failed' ? 'Cognito unavailable' : 'Incomplete Cognito directory read',
      );

      expect(await store.get('a', 'target')).not.toBeNull();
      expect(await store.getUserDeletion('target')).toBeNull();
      expect(invalidation.trackers).not.toHaveBeenCalled();
      expect(invalidation.sourceControl).not.toHaveBeenCalled();
      expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    },
  );

  it('does not delete a recreated SSO account during a retry', async () => {
    mock
      .on(AdminGetUserCommand)
      .resolvesOnce(user())
      .resolvesOnce(user())
      .resolves(user('replacement'));
    mock.on(AdminDeleteUserCommand).rejects(new Error('Response lost'));
    await deleteUser();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(1);
  });

  it('cleans remaining access idempotently when Cognito already removed the account', async () => {
    await add('a', 'target', 'member');
    mock.on(AdminGetUserCommand).rejects(notFound());
    await expect(deleteUser()).resolves.toMatchObject({ membershipsRemoved: 1 });
    await expect(deleteUser()).resolves.toMatchObject({ membershipsRemoved: 0 });
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('fences the remaining Owner atomically against concurrent demotion', async () => {
    await add('a', 'target');
    const other = await add('a', 'other');
    const remainingOwner = await store.findOtherOwner('a', 'target');
    await store.change({
      spaceId: 'a',
      userId: 'other',
      actorId: 'other',
      role: 'member',
      before: other,
    });
    await expect(
      store.removeUserMembership({
        spaceId: 'a',
        userId: 'target',
        actorId: 'admin',
        before: await store.get('a', 'target'),
        remainingOwner,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await store.get('a', 'target')).not.toBeNull();
  });
});

describe('directory cleanup', () => {
  it('requires the scheduled time before reading or changing access', async () => {
    await add('a', 'target', 'member');
    await expect(service.cleanup()).rejects.toThrow('scheduledTime');
    await expect(service.cleanup({ scheduledTime: 'invalid' })).rejects.toThrow('scheduledTime');
    await expect(service.cleanup({ scheduledTime: Date.UTC(2026, 10, 29) })).rejects.toThrow(
      'scheduledTime',
    );
    expect(mock.commandCalls(ListUsersCommand)).toHaveLength(0);
    expect(await store.get('a', 'target')).not.toBeNull();
  });

  it('waits for the next hourly slot without freezing memberships or claims', async () => {
    await add('a', 'target', 'member');
    await store.recordSsoClaims({ subject: 'target', providerName: 'Entra', claimValues: [] });
    expect(await cleanup()).toMatchObject({ usersRemoved: 0, usersDeferred: 1 });
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(await store.getSsoClaims('target')).not.toBeNull();
    expect(await store.getUserDeletion('target')).toBeNull();
    expect(invalidation.trackers).not.toHaveBeenCalled();
    await expect(add('b', 'target', 'member')).resolves.toBeDefined();
    await disableReplies('target');
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 1, membershipsRemoved: 2 });
    expect(await repliesEnabledFor('target')).toBe(true);
    expect(await store.getSsoClaims('target')).toBeNull();
    expect(await store.scanUserAccess(undefined, { includeCleanupChecks: true })).toEqual([]);
  });

  it('does not count retries or older deliveries as another hourly confirmation', async () => {
    await add('a', 'target', 'member');
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 0 });
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 0 });
    expect(await cleanup(0)).toMatchObject({ usersRemoved: 0 });
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(await cleanup(2)).toMatchObject({ usersRemoved: 1 });
  });

  it.each(['directory', 'identity confirmation'])(
    'restarts confirmation when the user reappears in the %s',
    async (where) => {
      await add('a', 'target', 'member');
      await cleanup(0);
      mock.resetHistory();
      if (where === 'directory') mock.on(ListUsersCommand).resolves({ Users: [user()] });
      else
        mock
          .on(ListUsersCommand)
          .resolvesOnce({ Users: [] })
          .resolves({ Users: [user()] });
      expect(await cleanup(1)).toMatchObject({ usersRemoved: 0 });
      if (where === 'identity confirmation')
        expect(mock.commandCalls(ListUsersCommand, { Filter: 'sub = "target"' })).toHaveLength(1);
      mock.on(ListUsersCommand).resolves({ Users: [] });
      // Even a retry of that same slot must retain the positive observation.
      expect(await cleanup(1)).toMatchObject({ usersRemoved: 0 });
      expect(await cleanup(2)).toMatchObject({ usersRemoved: 0 });
      expect(await cleanup(3)).toMatchObject({ usersRemoved: 1 });
    },
  );

  it('never removes access when any directory page fails', async () => {
    await add('a', 'target', 'member');
    await cleanup(0);
    mock.resetHistory();
    mock
      .on(ListUsersCommand)
      .resolvesOnce({ Users: [], PaginationToken: 'next' })
      .rejects(new Error('Throttled'));
    await expect(cleanup(1)).rejects.toThrow('Throttled');
    expect(mock.commandCalls(ListUsersCommand, { PaginationToken: 'next' })).toHaveLength(1);
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(invalidation.trackers).not.toHaveBeenCalled();
    mock.on(ListUsersCommand).resolves({ Users: [] });
    expect(await cleanup(2)).toMatchObject({ usersRemoved: 0 });
    expect(await cleanup(3)).toMatchObject({ usersRemoved: 1 });
  });

  it.each([{}, { Users: null }, { Users: [{}] }])(
    'rejects an incomplete directory page %j',
    async (page) => {
      mock.on(ListUsersCommand).resolves(page);
      await expect(readUserDirectory(cognito, 'pool')).rejects.toThrow();
    },
  );

  it('rejects non-advancing pagination', async () => {
    mock.on(ListUsersCommand).resolves({ Users: [], PaginationToken: 'same' });
    await expect(readUserDirectory(cognito, 'pool')).rejects.toThrow('pagination');
  });

  it('keeps users found on a later page and includes disabled accounts', async () => {
    await add('a', 'target', 'member');
    mock
      .on(ListUsersCommand)
      .resolvesOnce({ Users: [], PaginationToken: 'next' })
      .resolves({
        Users: [{ Username: 'target', Attributes: user().UserAttributes, Enabled: false }],
      });
    expect(await cleanup()).toMatchObject({ usersRemoved: 0 });
    expect(await store.get('a', 'target')).not.toBeNull();
  });

  it('preserves access when the independent identity confirmation fails', async () => {
    await add('a', 'target', 'member');
    await cleanup(0);
    mock.resetHistory();
    mock.on(ListUsersCommand).resolvesOnce({ Users: [] }).rejects(new Error('Unavailable'));
    expect(await cleanup(1)).toMatchObject({ failures: 1, usersRemoved: 0 });
    expect(mock.commandCalls(ListUsersCommand, { Filter: 'sub = "target"' })).toHaveLength(1);
    expect(await store.get('a', 'target')).not.toBeNull();
    mock.on(ListUsersCommand).resolves({ Users: [] });
    expect(await cleanup(2)).toMatchObject({ usersRemoved: 0 });
    expect(await cleanup(3)).toMatchObject({ usersRemoved: 1 });
  });

  it('audits system cleanup, signals ownerless spaces and is safe to repeat', async () => {
    await add('a', 'target');
    expect(await cleanup(0)).toMatchObject({ usersRemoved: 0, ownerlessSpaces: [] });
    expect(logger.error).not.toHaveBeenCalled();
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 1, ownerlessSpaces: ['a'] });
    expect(await store.get('a', 'target')).toBeNull();
    expect((await store.listHistory('a')).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actorId: CLEANUP_ACTOR, action: 'member-removed' }),
      ]),
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Cleanup left a space without an Owner',
      expect.objectContaining({ event: 'UserCleanupOwnerlessSpace', spaceId: 'a' }),
    );
    expect(await cleanup(2)).toMatchObject({ usersRemoved: 0 });
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('cleans orphaned SSO claims even when there are no memberships', async () => {
    await store.recordSsoClaims({ subject: 'target', providerName: 'Entra', claimValues: [] });
    expect(await cleanup(0)).toMatchObject({ usersRemoved: 0 });
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 1 });
    expect(await store.getSsoClaims('target')).toBeNull();
    const audit = await fixture.ddb.send(new ScanCommand({ TableName: fixture.auditTable }));
    expect(audit.Items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actorId: CLEANUP_ACTOR, action: 'orphaned-user-access-removed' }),
      ]),
    );
  });

  it('allows a confirmed cleanup to resume in the same slot after a removal failure', async () => {
    await add('a', 'target', 'member');
    await cleanup(0);
    invalidation.sourceControl.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await cleanup(1)).toMatchObject({ failures: 1, usersRemoved: 0 });
    expect(await cleanup(1)).toMatchObject({ failures: 0, usersRemoved: 1 });
  });

  it('cleans up a deleted account whose only access is a pending request', async () => {
    await add('b', 'owner-b');
    await store.createRequest({ spaceId: 'b', requesterId: 'target', email: 'target@x' });
    // The space's Owner is still in the directory; only the requester is gone.
    mock
      .on(ListUsersCommand)
      .resolves({ Users: [user('owner-b', 'owner-b')] })
      .on(ListUsersCommand, { Filter: 'sub = "target"' })
      .resolves({ Users: [] });
    expect(await cleanup(0)).toMatchObject({ usersRemoved: 0, usersDeferred: 1 });
    expect(await store.getRequest('b', 'target')).not.toBeNull();
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 1, membershipsRemoved: 0 });
    expect(await store.getRequest('b', 'target')).toBeNull();
    expect(await store.get('b', 'owner-b')).not.toBeNull();
  });

  it('does not remove access when the observation cannot be persisted', async () => {
    await add('a', 'target', 'member');
    await cleanup(0);
    vi.spyOn(store, 'recordUserCleanupCheck').mockRejectedValueOnce(new Error('Write failed'));
    expect(await cleanup(1)).toMatchObject({ failures: 1, usersRemoved: 0 });
    expect(await store.get('a', 'target')).not.toBeNull();
    expect(invalidation.trackers).not.toHaveBeenCalled();
  });

  it('discards observation rows when no access remains', async () => {
    const before = await add('a', 'target', 'member');
    await cleanup(0);
    await store.removeUserMembership({
      spaceId: 'a',
      userId: 'target',
      actorId: 'admin',
      before,
    });
    expect(await cleanup(1)).toMatchObject({ usersRemoved: 0 });
    expect(await store.scanUserAccess(undefined, { includeCleanupChecks: true })).toEqual([]);
  });

  it('lets admin deletion remove a pending candidate immediately', async () => {
    await add('a', 'target', 'member');
    await cleanup(0);
    await deleteUser();
    expect(mock.commandCalls(AdminDeleteUserCommand)).toHaveLength(1);
    expect(await store.scanUserAccess(undefined, { includeCleanupChecks: true })).toEqual([]);
  });
});

// The notification store is the real library on a table of its own, with an
// injected clock. Removing an account leaves what the store holds for the
// person as it is: a record expires as any other does.
describe('notification records of a deleted user', () => {
  it.each([
    ['an admin deletes the account', () => deleteUser()],
    [
      'cleanup removes the access of an account that is gone from the directory',
      async () => {
        await cleanup(0);
        await cleanup(1);
      },
    ],
  ])('are left as they are stored, to expire, when %s', async (_, removeAccount) => {
    const time = { now: Date.UTC(2026, 10, 29) };
    const tableName = await createNotificationTable();
    const notifications = createNotificationStore({
      ddb: notificationDdb,
      tableName,
      clock: () => time.now,
    });
    const recipientKey = personalRecipientKey('target');
    const { notification } = await notifications.createNotification({
      recipientKey,
      sourceEventId: 'discussion.mention#m-1',
      eventType: 'discussion.mention',
      display: { title: 'Ada mentioned you', excerpt: 'Can we check this today?' },
    });
    const stored = await getRawItem(tableName, notification);
    const served = async () => ({
      got: await notifications.getNotification(notification),
      listed: (await notifications.listNotifications({ recipientKey, pageSize: 10 })).notifications,
      unread: await notifications.countUnreadNotifications({ recipientKey }),
    });
    await add('a', 'target', 'member');

    await removeAccount();

    expect(await store.get('a', 'target')).toBeNull();
    expect(await getRawItem(tableName, notification)).toEqual(stored);
    time.now = notification.expiresAt - 1;
    expect(await served()).toEqual({ got: notification, listed: [notification], unread: 1 });

    time.now = notification.expiresAt;
    expect(await served()).toEqual({ got: null, listed: [], unread: 0 });
    // Hidden by its expiry, not removed: time to live deletes the item later.
    expect(await getRawItem(tableName, notification)).toEqual(stored);
  });
});
