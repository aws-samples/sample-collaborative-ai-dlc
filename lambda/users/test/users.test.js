import { mockClient } from 'aws-sdk-client-mock';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { membershipStore } from '../../shared/space-membership.js';
import { createNotificationStore } from '../../shared/notification-store.js';
import { personalRecipientKey } from '../../shared/notification-store-record.js';
import {
  cleanup as cleanupNotificationTables,
  createNotificationTable,
  ddb as notificationDdb,
} from '../../shared/test/helpers/notification-table.js';
import { seedMembership } from '../../../test/seed-membership.js';

const SSO_CONFIG = JSON.stringify({
  providers: {
    Entra: {
      roleMappings: {},
      requiredClaimValues: [],
      roleClaim: 'groups',
      displayName: 'Entra ID',
    },
  },
});

// The claims the sign-in trigger records for a federated member.
const recordSignIn = (subject, claimValues, providerName = 'Entra', sourceAttribute = 'groups') =>
  membershipStore.recordSsoClaims({ subject, providerName, sourceAttribute, claimValues });

const saveEntraMappings = async (roleMappings) =>
  membershipStore.saveRoleMappings({
    providerId: 'Entra',
    actorId: 'admin',
    roleMappings,
    expectedRevision: (await membershipStore.getRoleMappingRecord('Entra')).revision,
  });

const cleanup = vi.hoisted(() => ({ trackers: vi.fn(), sourceControl: vi.fn() }));
vi.mock('../../shared/tracker-binding-delegation.js', () => ({
  invalidateTrackerBindingsByDelegator: cleanup.trackers,
}));
vi.mock('../../shared/source-control-bindings.js', () => ({
  invalidateProjectBindingsByDelegator: cleanup.sourceControl,
}));

let conn;
let g;
let handler;
let projectId;
const bus = mockClient(EventBridgeClient);
const notificationRequests = () =>
  bus
    .commandCalls(PutEventsCommand)
    .flatMap(({ args }) => args[0].input.Entries.map(({ Detail }) => JSON.parse(Detail)));
beforeAll(async () => {
  const partition = randomUUID();
  vi.stubEnv('GREMLIN_PARTITION', partition);
  vi.stubEnv('AWS_PROFILE', undefined);
  // The handler's own DynamoDB client reads the notification store.
  vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);
  ({ handler } = await import('../index.js'));
  conn = new gremlin.driver.DriverRemoteConnection(
    `ws://${process.env.NEPTUNE_ENDPOINT}:${process.env.GREMLIN_PORT}/gremlin`,
  );
  g = gremlin.process.AnonymousTraversalSource.traversal()
    .withRemote(conn)
    .withStrategies(
      new PartitionStrategy({
        partitionKey: '_partition',
        writePartition: partition,
        readPartitions: [partition],
      }),
    );
});
afterAll(async () => {
  await conn.close();
  vi.unstubAllEnvs();
});
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  vi.stubEnv('NOTIFICATION_REQUEST_BUS', 'test-notification-bus');
  bus.reset();
  bus.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
  projectId = randomUUID();
  await g.addV('Project').property('id', projectId).next();
  await g.addV('User').property('id', 'owner').property('email', 'owner@example.com').next();
  await seedMembership(projectId, 'owner');
  cleanup.trackers.mockReset().mockResolvedValue(undefined);
  cleanup.sourceControl.mockReset().mockResolvedValue(undefined);
  vi.stubEnv('COGNITO_USER_POOL_ID', 'eu-central-1_testpool');
  vi.stubEnv('SSO_ROLE_CONFIG', '{}');
});
const request = (method, { actor = 'owner', userId, data, query, route = 'members' } = {}) =>
  handler({
    httpMethod: method,
    path: `/projects/${projectId}/${route}`,
    pathParameters: { projectId, userId },
    queryStringParameters: query,
    requestContext: { authorizer: { claims: { sub: actor } } },
    body: data ? JSON.stringify(data) : undefined,
  });

describe('space member API', () => {
  it('allows current Viewers to read responsibilities and denies outsiders before loading them', async () => {
    const previewModule = await import('../stage-responsibilities.js');
    const preview = vi
      .spyOn(previewModule, 'getStageResponsibilities')
      .mockResolvedValue({ previewOnly: true, stages: [] });
    await seedMembership(projectId, 'viewer', 'viewer');
    const response = await request('GET', { actor: 'viewer', route: 'stage-responsibilities' });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).previewOnly).toBe(true);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(
      (await request('GET', { actor: 'outsider', route: 'stage-responsibilities' })).statusCode,
    ).toBe(403);
    expect((await request('POST', { route: 'stage-responsibilities' })).statusCode).toBe(405);
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('lists the shared catalog and assignments for Members but only allows Owners to change them', async () => {
    await seedMembership(projectId, 'member', 'member');
    const route = 'members/member/business-roles';
    const catalog = JSON.parse(
      (await request('GET', { actor: 'member', route: 'business-roles' })).body,
    );
    expect(catalog).toHaveLength(9);
    expect(catalog.find((role) => role.id === 'product-owner').name).toBe(
      'Product Owner / Product Manager',
    );
    expect(
      (
        await request('PUT', {
          route,
          userId: 'member',
          data: { localRoles: ['developer', 'product-owner'] },
        })
      ).statusCode,
    ).toBe(200);
    const page = JSON.parse(
      (await request('GET', { actor: 'member', query: { paged: '1' } })).body,
    );
    expect(page.items.find((member) => member.userId === 'member')).toMatchObject({
      role: 'member',
      localRoles: ['developer', 'product-owner'],
    });
    for (const actor of ['member', 'outsider']) {
      expect(
        (await request('PUT', { actor, route, userId: 'member', data: { localRoles: [] } }))
          .statusCode,
      ).toBe(403);
      expect((await request('POST', { actor, data: { userId: 'new' } })).statusCode).toBe(403);
    }
    expect((await request('GET', { actor: 'outsider', route: 'business-roles' })).statusCode).toBe(
      403,
    );
    expect(
      (await request('PUT', { route, userId: 'member', data: { localRoles: [] } })).statusCode,
    ).toBe(200);
    expect((await membershipStore.get(projectId, 'member')).localRoles).toEqual([]);
    for (const localRoles of [['made-up'], null, 'developer']) {
      expect(
        (await request('PUT', { route, userId: 'member', data: { localRoles } })).statusCode,
      ).toBe(400);
    }
    expect(
      (await request('PUT', { route, userId: 'missing', data: { localRoles: ['developer'] } }))
        .statusCode,
    ).toBe(404);
  });

  it('requests one space notification only after a new member is added', async () => {
    const add = () =>
      request('POST', { data: { userId: 'new-person', email: 'new@example.com', role: 'member' } });
    expect((await add()).statusCode).toBe(201);
    const member = await membershipStore.get(projectId, 'new-person');
    expect(notificationRequests()).toEqual([
      expect.objectContaining({
        audience: 'space',
        eventType: 'space.member.added',
        projectId,
        sourceEventId: `member:${projectId}:new-person:${member.revision}`,
        display: { memberName: 'new@example.com' },
      }),
    ]);
    expect((await add()).statusCode).toBe(409);
    expect(notificationRequests()).toHaveLength(1);
    expect(
      (await request('PUT', { userId: 'new-person', data: { role: 'viewer' } })).statusCode,
    ).toBe(200);
    expect(notificationRequests()).toHaveLength(1);
  });

  it('keeps the committed membership when the notification bus rejects the request', async () => {
    bus.on(PutEventsCommand).resolves({ FailedEntryCount: 1 });
    expect(
      (await request('POST', { data: { userId: 'new-person', role: 'member' } })).statusCode,
    ).toBe(201);
    expect(await membershipStore.get(projectId, 'new-person')).not.toBeNull();
  });

  it('does not restore local assignments after removing and re-adding membership', async () => {
    await seedMembership(projectId, 'returning', 'member');
    await request('PUT', {
      route: 'members/returning/business-roles',
      userId: 'returning',
      data: { localRoles: ['architect'] },
    });
    expect((await request('DELETE', { userId: 'returning' })).statusCode).toBe(204);
    expect(
      (await request('POST', { data: { userId: 'returning', role: 'member' } })).statusCode,
    ).toBe(201);
    const member = JSON.parse((await request('GET')).body).find((m) => m.userId === 'returning');
    expect(member.localRoles).toEqual([]);
  });

  it('authorizes history reads and bounds timestamp-range results to 50 entries', async () => {
    await seedMembership(projectId, 'member', 'member');
    for (let i = 0; i < 51; i++)
      await membershipStore.changeLocalRoles({
        spaceId: projectId,
        userId: 'member',
        actorId: 'owner',
        localRoles: i % 2 ? [] : ['architect'],
      });
    const route = 'membership-history';
    const first = JSON.parse((await request('GET', { actor: 'member', route })).body);
    expect(first.items).toHaveLength(50);
    const second = JSON.parse(
      (await request('GET', { route, query: { nextToken: first.nextToken } })).body,
    );
    expect(second.items).toHaveLength(3);
    const timestamp = first.items[0].timestamp;
    const ranged = JSON.parse(
      (await request('GET', { route, query: { from: timestamp, to: timestamp } })).body,
    );
    expect(ranged.items.length).toBeGreaterThan(0);
    expect(ranged.items.every((entry) => entry.timestamp === timestamp)).toBe(true);
    expect((await request('GET', { route, query: { from: 'invalid' } })).statusCode).toBe(400);
    expect((await request('GET', { actor: 'outsider', route })).statusCode).toBe(403);
  });

  it('accepts legacy admin input as Owner and lets the resulting Owner manage other Owners', async () => {
    expect(
      (
        await request('POST', {
          data: { userId: 'former-admin', role: 'admin', email: 'admin@example.com' },
        })
      ).statusCode,
    ).toBe(201);
    expect((await membershipStore.get(projectId, 'former-admin')).membershipRole).toBe('owner');
    expect(
      (await request('PUT', { actor: 'former-admin', userId: 'owner', data: { role: 'member' } }))
        .statusCode,
    ).toBe(200);
    const history = await membershipStore.listHistory(projectId);
    expect(history.items.find((entry) => entry.action === 'role-changed')).toMatchObject({
      actorId: 'former-admin',
      targetUserId: 'owner',
      before: { membershipRole: 'owner' },
      after: { membershipRole: 'member' },
    });
  });

  it('rejects last-owner demotion/removal and an unavailable owner query', async () => {
    expect((await request('DELETE', { userId: 'owner' })).statusCode).toBe(400);
    expect((await request('PUT', { userId: 'owner', data: { role: 'member' } })).statusCode).toBe(
      400,
    );
    vi.spyOn(membershipStore, 'listMembers').mockRejectedValue(new Error('Unavailable'));
    // findOtherOwner closes over the store query; spy on the public guard for the
    // handler failure, with the actual query failure covered in shared tests.
    vi.spyOn(membershipStore, 'findOtherOwner').mockRejectedValue(new Error('Unavailable'));
    expect((await request('DELETE', { userId: 'owner' })).statusCode).toBe(500);
    expect((await membershipStore.get(projectId, 'owner')).membershipRole).toBe('owner');
  });

  it('cleans delegated access before revocation and never restores it on re-add', async () => {
    await seedMembership(projectId, 'removed', 'member');
    expect((await request('DELETE', { userId: 'removed' })).statusCode).toBe(204);
    expect(cleanup.trackers).toHaveBeenCalledWith(
      expect.anything(),
      'removed',
      'delegator_removed',
      projectId,
    );
    expect(cleanup.sourceControl).toHaveBeenCalledWith(
      expect.anything(),
      projectId,
      'removed',
      'delegator_removed',
      { actor: 'owner' },
    );
    expect(await membershipStore.get(projectId, 'removed')).toBeNull();
    expect((await request('GET', { actor: 'removed' })).statusCode).toBe(403);
    expect(
      (await request('POST', { data: { userId: 'removed', role: 'member' } })).statusCode,
    ).toBe(201);
    expect(cleanup.sourceControl).toHaveBeenCalledTimes(1);
    expect(
      (await membershipStore.listHistory(projectId)).items.filter(
        (e) => e.targetUserId === 'removed',
      ),
    ).toHaveLength(3);
  });

  it('retains membership if delegated-access cleanup fails', async () => {
    await seedMembership(projectId, 'member', 'member');
    cleanup.sourceControl.mockRejectedValue(new Error('Unavailable'));
    expect((await request('DELETE', { userId: 'member' })).statusCode).toBe(500);
    expect((await membershipStore.get(projectId, 'member')).membershipRole).toBe('member');
  });

  describe('notification records of a removed member', () => {
    let tableName;
    let notifications;
    let userId;
    let recipientKey;
    beforeAll(async () => {
      tableName = await createNotificationTable();
      notifications = createNotificationStore({ ddb: notificationDdb, tableName });
    });
    afterAll(cleanupNotificationTables);
    beforeEach(async () => {
      vi.stubEnv('NOTIFICATION_REQUEST_BUS', 'test-notification-bus');
      bus.reset();
      bus.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
      vi.stubEnv('NOTIFICATION_STORE_TABLE', tableName);
      userId = `removed-${randomUUID()}`;
      recipientKey = personalRecipientKey(userId);
      await seedMembership(projectId, userId, 'member');
    });
    afterEach(() => vi.stubEnv('NOTIFICATION_STORE_TABLE', undefined));

    // The records the discussions service stores for a member: a mention of
    // one message, and the latest reply of a thread.
    const mention = (spaceId, messageId, recipient = recipientKey) =>
      notifications.createNotification({
        recipientKey: recipient,
        projectId: spaceId,
        sourceEventId: `discussion.mention:disc-${spaceId}:${messageId}`,
        eventType: 'discussion.mention',
        display: { authorName: 'Ada', excerpt: 'A message of the space' },
      });
    const reply = (spaceId, messageId) =>
      notifications.putLatestNotification({
        recipientKey,
        projectId: spaceId,
        sourceEventId: `discussion.reply:disc-${spaceId}`,
        eventType: 'discussion.reply',
        display: { authorName: 'Ada', excerpt: 'A reply in the space' },
        occurredAt: Date.now(),
        occurrenceId: messageId,
      });
    const recordsOf = async (recipient = recipientKey) =>
      (await notifications.listNotifications({ recipientKey: recipient, pageSize: 100 }))
        .notifications;

    it('deletes the records the member has of the space, and keeps those of another space', async () => {
      const otherSpace = randomUUID();
      await mention(projectId, 'dm-1');
      await reply(projectId, 'dm-2');
      const kept = [await mention(otherSpace, 'dm-1'), await reply(otherSpace, 'dm-2')].map(
        ({ notification }) => notification,
      );
      const ofOwner = (await mention(projectId, 'dm-1', personalRecipientKey('owner')))
        .notification;
      // A record that is written while the membership is removed goes as well.
      const { change } = membershipStore;
      vi.spyOn(membershipStore, 'change').mockImplementation(async (input) => {
        await mention(projectId, 'dm-3');
        return change(input);
      });

      expect((await request('DELETE', { userId })).statusCode).toBe(204);

      expect(await membershipStore.get(projectId, userId)).toBeNull();
      expect(await recordsOf()).toEqual(expect.arrayContaining(kept));
      expect(await recordsOf()).toHaveLength(kept.length);
      expect(await notifications.getNotification(ofOwner)).toEqual(ofOwner);
    });

    it('retains membership when the records cannot be deleted, and deletes them when the removal is repeated', async () => {
      await mention(projectId, 'dm-1');
      vi.stubEnv('NOTIFICATION_STORE_TABLE', `missing-${randomUUID()}`);

      expect((await request('DELETE', { userId })).statusCode).toBe(500);
      expect((await membershipStore.get(projectId, userId)).membershipRole).toBe('member');
      expect(await recordsOf()).toHaveLength(1);

      vi.stubEnv('NOTIFICATION_STORE_TABLE', tableName);
      expect((await request('DELETE', { userId })).statusCode).toBe(204);
      expect(await membershipStore.get(projectId, userId)).toBeNull();
      expect(await recordsOf()).toEqual([]);
    });
  });

  it('denies membership administration to Members and to a nonmember platform admin', async () => {
    await seedMembership(projectId, 'member', 'member');
    expect((await request('POST', { actor: 'member', data: { userId: 'new' } })).statusCode).toBe(
      403,
    );
    expect((await request('GET', { actor: 'nonmember' })).statusCode).toBe(403);
  });

  it('ignores old graph edges and fails closed when the access read fails', async () => {
    await g
      .addV('User')
      .property('id', 'stale')
      .as('user')
      .V()
      .has('Project', 'id', projectId)
      .addE('HAS_MEMBER')
      .property('role', 'owner')
      .to('user')
      .next();
    expect((await request('GET', { actor: 'stale' })).statusCode).toBe(403);
    vi.spyOn(membershipStore, 'get').mockRejectedValue(new Error('Unavailable'));
    expect((await request('GET')).statusCode).toBe(500);
  });

  it('returns bounded member pages and rejects a token from another space', async () => {
    for (let i = 0; i < 51; i++) await seedMembership(projectId, `paged-${i}`, 'member');
    const first = JSON.parse((await request('GET', { query: { paged: '1' } })).body);
    expect(first.items).toHaveLength(50);
    const second = JSON.parse(
      (await request('GET', { query: { paged: '1', nextToken: first.nextToken } })).body,
    );
    expect(second.items).toHaveLength(2);
    const legacy = JSON.parse((await request('GET')).body);
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(52);
    expect(legacy.find((member) => member.userId === 'owner')).toMatchObject({
      email: 'owner@example.com',
      role: 'owner',
    });
    projectId = randomUUID();
    await g.addV('Project').property('id', projectId).next();
    await seedMembership(projectId, 'owner');
    expect(
      (await request('GET', { query: { paged: '1', nextToken: first.nextToken } })).statusCode,
    ).toBe(400);
  });

  it('keeps local sign-in behavior without SSO and never reads recorded claims', async () => {
    const claims = vi.spyOn(membershipStore, 'getSsoClaims');
    await seedMembership(projectId, 'member', 'member');
    await request('PUT', {
      route: 'members/member/business-roles',
      userId: 'member',
      data: { localRoles: ['developer'] },
    });
    const members = JSON.parse((await request('GET')).body);
    expect(members.find((m) => m.userId === 'member')).toMatchObject({
      ssoRoles: [],
      excludedRoles: [],
      localRoles: ['developer'],
      effectiveRoles: ['developer'],
    });
    expect(claims).not.toHaveBeenCalled();
    // Without SSO there is nothing inherited, so new exclusions are rejected.
    expect(
      (
        await request('PUT', {
          route: 'members/member/excluded-roles',
          userId: 'member',
          data: { excludedRoles: ['developer'] },
        })
      ).statusCode,
    ).toBe(400);
  });

  it.each(['ui', 'terraform'])(
    'computes per-space SSO roles from %s with independent exclusions',
    async (source) => {
      const config = JSON.parse(SSO_CONFIG);
      if (source === 'terraform') {
        config.providers.Entra.roleMappings = { developer: ['Engineering'] };
      }
      vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
      await saveEntraMappings({
        ...(source === 'ui' ? { developer: ['Engineering'] } : {}),
        architect: ['Engineering', 'Architects'],
      });
      await recordSignIn('alice', ['Engineering']);
      await seedMembership(projectId, 'alice', 'member');
      const listed = JSON.parse((await request('GET')).body).find((m) => m.userId === 'alice');
      expect(listed).toMatchObject({
        ssoRoles: ['architect', 'developer'],
        excludedRoles: [],
        effectiveRoles: ['architect', 'developer'],
      });
      const spaceA = JSON.parse(
        (
          await request('PUT', {
            route: 'members/alice/excluded-roles',
            userId: 'alice',
            data: { excludedRoles: ['developer'] },
          })
        ).body,
      );
      expect(spaceA).toMatchObject({
        excludedRoles: ['developer'],
        effectiveRoles: ['architect'],
      });
      // Space B excludes Architect instead; Space A's exclusion is untouched.
      const spaceAId = projectId;
      projectId = randomUUID();
      await g.addV('Project').property('id', projectId).next();
      await seedMembership(projectId, 'owner');
      await seedMembership(projectId, 'alice', 'member');
      const spaceB = JSON.parse(
        (
          await request('PUT', {
            route: 'members/alice/excluded-roles',
            userId: 'alice',
            data: { excludedRoles: ['architect'] },
          })
        ).body,
      );
      expect(spaceB).toMatchObject({ effectiveRoles: ['developer'] });
      expect((await membershipStore.get(spaceAId, 'alice')).excludedRoles).toEqual(['developer']);
    },
  );

  it('keeps a local assignment active when the same SSO role is excluded, then removes it independently', async () => {
    vi.stubEnv('SSO_ROLE_CONFIG', SSO_CONFIG);
    await saveEntraMappings({ developer: ['Engineering'] });
    await recordSignIn('leo', ['Engineering']);
    await seedMembership(projectId, 'leo', 'member');
    await request('PUT', {
      route: 'members/leo/business-roles',
      userId: 'leo',
      data: { localRoles: ['developer'] },
    });
    const excluded = JSON.parse(
      (
        await request('PUT', {
          route: 'members/leo/excluded-roles',
          userId: 'leo',
          data: { excludedRoles: ['developer'] },
        })
      ).body,
    );
    expect(excluded).toMatchObject({
      localRoles: ['developer'],
      excludedRoles: ['developer'],
      effectiveRoles: ['developer'],
    });
    const removedLocal = JSON.parse(
      (
        await request('PUT', {
          route: 'members/leo/business-roles',
          userId: 'leo',
          data: { localRoles: [] },
        })
      ).body,
    );
    expect(removedLocal).toMatchObject({
      localRoles: [],
      excludedRoles: ['developer'],
      effectiveRoles: [],
    });
  });

  it('derives SSO roles from the recorded claims with the current mapping and access gate', async () => {
    const config = JSON.parse(SSO_CONFIG);
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    const [recorded, unrecorded] = [randomUUID(), randomUUID()];
    await recordSignIn(recorded, ['Engineering', 'aidlc-user']);
    await seedMembership(projectId, recorded, 'member');
    await seedMembership(projectId, unrecorded, 'member');
    const roles = async () =>
      Object.fromEntries(
        JSON.parse((await request('GET')).body).map((m) => [m.userId, m.ssoRoles]),
      );
    // A mapping saved after the sign-in applies without a new sign-in.
    await saveEntraMappings({ developer: ['Engineering'] });
    expect(await roles()).toMatchObject({ [recorded]: ['developer'], [unrecorded]: [] });
    // Admission follows the current configuration, as at sign-in.
    config.providers.Entra.requiredClaimValues = ['aidlc-admin'];
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    expect((await roles())[recorded]).toEqual([]);
  });

  it('never reads recorded values under another or a removed source attribute', async () => {
    const config = JSON.parse(SSO_CONFIG);
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    const member = randomUUID();
    await recordSignIn(member, ['Engineering']);
    await seedMembership(projectId, member, 'member');
    await saveEntraMappings({ developer: ['Engineering'] });
    const roles = async () =>
      JSON.parse((await request('GET')).body).find((m) => m.userId === member).ssoRoles;
    expect(await roles()).toEqual(['developer']);
    // Same value, new source: the old group strings are not reinterpreted.
    config.providers.Entra.roleClaim = 'roles';
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    expect(await roles()).toEqual([]);
    // No source: saved UI additions no longer grant anything.
    config.providers.Entra.roleClaim = '';
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    expect(await roles()).toEqual([]);
    // A sign-in under the new source applies the mappings again.
    config.providers.Entra.roleClaim = 'roles';
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    await recordSignIn(member, ['Engineering'], 'Entra', 'roles');
    expect(await roles()).toEqual(['developer']);
  });

  it('denies exclusion changes to Members and outsiders and rejects non-inherited roles', async () => {
    vi.stubEnv('SSO_ROLE_CONFIG', SSO_CONFIG);
    await recordSignIn('member', ['Quality']);
    await seedMembership(projectId, 'member', 'member');
    for (const actor of ['member', 'outsider']) {
      expect(
        (
          await request('PUT', {
            actor,
            route: 'members/member/excluded-roles',
            userId: 'member',
            data: { excludedRoles: [] },
          })
        ).statusCode,
      ).toBe(403);
    }
    // 'Quality' maps to nothing, so no role is inherited and the exclusion fails.
    expect(
      (
        await request('PUT', {
          route: 'members/member/excluded-roles',
          userId: 'member',
          data: { excludedRoles: ['qa-tester'] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await request('GET', { route: 'members/member/excluded-roles', userId: 'member' }))
        .statusCode,
    ).toBe(405);
  });

  it('fails member reads when claim or mapping lookups fail instead of returning empty roles', async () => {
    vi.stubEnv('SSO_ROLE_CONFIG', SSO_CONFIG);
    const claims = vi
      .spyOn(membershipStore, 'getSsoClaims')
      .mockRejectedValue(new Error('Unavailable'));
    expect((await request('GET')).statusCode).toBe(500);
    claims.mockRestore();
    await recordSignIn('owner', ['Engineering']);
    vi.spyOn(membershipStore, 'getRoleMappings').mockRejectedValue(new Error('Unavailable'));
    expect((await request('GET')).statusCode).toBe(500);
  });

  it('does not commit a local-role change when the claim lookup fails', async () => {
    vi.stubEnv('SSO_ROLE_CONFIG', SSO_CONFIG);
    vi.spyOn(membershipStore, 'getSsoClaims').mockRejectedValue(new Error('Unavailable'));
    await seedMembership(projectId, 'member', 'member');
    expect(
      (
        await request('PUT', {
          route: 'members/member/business-roles',
          userId: 'member',
          data: { localRoles: ['developer'] },
        })
      ).statusCode,
    ).toBe(500);
    // The reported failure means nothing changed: roles and history are intact.
    expect((await membershipStore.get(projectId, 'member')).localRoles).toBeUndefined();
    expect(
      (await membershipStore.listHistory(projectId)).items.filter(
        (entry) => entry.action === 'local-roles-changed',
      ),
    ).toHaveLength(0);
  });
});

describe('Viewer membership', () => {
  it('preserves business roles and audits demotion; Viewers can read but cannot manage members', async () => {
    await seedMembership(projectId, 'reader', 'member');
    await membershipStore.changeLocalRoles({
      spaceId: projectId,
      userId: 'reader',
      actorId: 'owner',
      localRoles: ['developer'],
    });
    expect((await request('PUT', { userId: 'reader', data: { role: 'viewer' } })).statusCode).toBe(
      200,
    );
    const member = await membershipStore.get(projectId, 'reader');
    expect(member).toMatchObject({ membershipRole: 'viewer', localRoles: ['developer'] });
    const history = await membershipStore.listHistory(projectId);
    expect(history.items.find((item) => item.action === 'role-changed')).toMatchObject({
      before: { membershipRole: 'member', localRoles: ['developer'] },
      after: { membershipRole: 'viewer', localRoles: ['developer'] },
    });
    expect((await request('GET', { actor: 'reader' })).statusCode).toBe(200);
    expect(
      (await request('GET', { actor: 'reader', route: 'membership-history' })).statusCode,
    ).toBe(200);
    expect(
      (await request('PUT', { actor: 'reader', userId: 'reader', data: { role: 'owner' } }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await request('PUT', {
          actor: 'reader',
          userId: 'reader',
          route: 'members/reader/business-roles',
          data: { localRoles: ['architect'] },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('does not demote the last Owner to Viewer, including when owner pagination fails', async () => {
    expect((await request('PUT', { userId: 'owner', data: { role: 'viewer' } })).statusCode).toBe(
      400,
    );
    vi.spyOn(membershipStore, 'findOtherOwner').mockRejectedValueOnce(new Error('Read failed'));
    expect((await request('PUT', { userId: 'owner', data: { role: 'viewer' } })).statusCode).toBe(
      500,
    );
    expect((await membershipStore.get(projectId, 'owner')).membershipRole).toBe('owner');
    await seedMembership(projectId, 'another-owner', 'owner');
    expect((await request('PUT', { userId: 'owner', data: { role: 'viewer' } })).statusCode).toBe(
      200,
    );
  });
});
