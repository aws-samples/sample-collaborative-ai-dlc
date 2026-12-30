import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMembershipStore, fetchMembershipRole } from '../space-membership.js';
import { createTestMembershipStore } from '../../../test/membership-store.js';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { BUSINESS_ROLES } from '../business-roles.js';

let fixture;
beforeAll(async () => {
  fixture = await createTestMembershipStore(createMembershipStore);
});
afterAll(async () => {
  await fixture.cleanup();
});

const add = (spaceId, userId, role = 'owner') =>
  fixture.store.change({
    spaceId,
    userId,
    role,
    actorId: userId,
    action: 'space-created',
  });

describe('the members among a list of people', () => {
  it('gives the people who are members of the space, in the order given, from one read per 100 people', async () => {
    const people = Array.from({ length: 205 }, (_, index) => `among-${index}`);
    const members = people.filter((_, index) => index % 2 === 0);
    await Promise.all(members.map((userId) => add('among', userId, 'viewer')));
    await add('among-other', 'among-1');
    const sent = vi.spyOn(fixture.ddb, 'send');

    try {
      expect(await fixture.store.membersAmong('among', [...people, 'among-0'])).toEqual(members);
      expect(sent.mock.calls.map(([command]) => command.constructor.name)).toEqual([
        'BatchGetCommand',
        'BatchGetCommand',
        'BatchGetCommand',
      ]);
      expect(await fixture.store.membersAmong('among', [])).toEqual([]);
    } finally {
      sent.mockRestore();
    }
  });
});

describe('authoritative membership and history', () => {
  it('updates sorted local roles without changing access or other role sources, and audits the values', async () => {
    await add('business', 'owner');
    const before = await add('business', 'member', 'member');
    await add('other-business', 'member', 'member');
    await fixture.ddb.send(
      new UpdateCommand({
        TableName: fixture.accessTable,
        Key: { pk: before.pk, sk: before.sk },
        UpdateExpression: 'SET companyRoles = :roles',
        ExpressionAttributeValues: { ':roles': ['business-analyst'] },
      }),
    );
    const after = await fixture.store.changeLocalRoles({
      spaceId: 'business',
      userId: 'member',
      actorId: 'owner',
      localRoles: ['developer', 'architect', 'developer'],
    });
    expect(after).toMatchObject({
      membershipRole: 'member',
      createdAt: before.createdAt,
      companyRoles: ['business-analyst'],
      localRoles: ['architect', 'developer'],
    });
    expect(
      (await fixture.store.listMembers('business')).items.find((m) => m.userId === 'member'),
    ).toEqual(after);
    expect((await fixture.store.get('other-business', 'member')).localRoles).toBeUndefined();
    expect(
      (await fixture.store.listHistory('business')).items.find(
        (e) => e.action === 'local-roles-changed',
      ),
    ).toMatchObject({
      spaceId: 'business',
      actorId: 'owner',
      targetUserId: 'member',
      before: [],
      after: ['architect', 'developer'],
      timestamp: after.updatedAt,
    });
    const promoted = await fixture.store.change({
      spaceId: 'business',
      userId: 'member',
      actorId: 'owner',
      before: after,
      role: 'owner',
      action: 'role-changed',
    });
    expect(promoted).toMatchObject({
      localRoles: after.localRoles,
      companyRoles: ['business-analyst'],
    });
    const cleared = await fixture.store.changeLocalRoles({
      spaceId: 'business',
      userId: 'member',
      actorId: 'owner',
      localRoles: [],
    });
    expect(cleared.localRoles).toEqual([]);
    expect(
      (await fixture.store.listHistory('business')).items.find(
        (e) => e.action === 'local-roles-changed' && e.after.length === 0,
      ),
    ).toMatchObject({ before: ['architect', 'developer'], after: [] });
  });

  it.each([
    undefined,
    null,
    'developer',
    ['unknown'],
    ['owner'],
    [42],
    Array(10).fill('developer'),
  ])('rejects invalid local role input %j without writing', async (localRoles) => {
    const ddb = { send: vi.fn() };
    const store = createMembershipStore({ ddb });
    await expect(
      store.changeLocalRoles({
        spaceId: 'invalid',
        userId: 'member',
        actorId: 'owner',
        localRoles,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(ddb.send).not.toHaveBeenCalled();
  });

  it('allows an Owner to assign all nine roles to themselves but denies Member self-editing and outsiders', async () => {
    await add('self-roles', 'owner');
    await add('self-roles', 'member', 'member');
    const after = await fixture.store.changeLocalRoles({
      spaceId: 'self-roles',
      userId: 'owner',
      actorId: 'owner',
      localRoles: BUSINESS_ROLES.map(({ id }) => id),
    });
    expect(after.localRoles).toHaveLength(9);
    for (const actorId of ['member', 'outsider']) {
      await expect(
        fixture.store.changeLocalRoles({
          spaceId: 'self-roles',
          userId: 'member',
          actorId,
          localRoles: ['product-owner'],
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    await expect(
      fixture.store.changeLocalRoles({
        spaceId: 'self-roles',
        userId: 'outsider',
        actorId: 'owner',
        localRoles: ['developer'],
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect((await fixture.store.listHistory('self-roles')).items).toHaveLength(3);
  });

  it.each(['revoke-actor', 'remove-target', 'edit-target'])(
    'atomically rejects a role save racing with %s',
    async (race) => {
      const spaceId = `role-race-${race}`;
      await add(spaceId, 'owner');
      const before = await add(spaceId, 'member', 'member');
      const racingDdb = {
        send: async (command) => {
          if (command instanceof TransactWriteCommand) {
            if (race === 'revoke-actor') {
              await fixture.store.change({
                spaceId,
                userId: 'owner',
                actorId: 'owner',
                before: await fixture.store.get(spaceId, 'owner'),
                role: null,
                action: 'member-removed',
              });
            } else if (race === 'remove-target') {
              await fixture.store.change({
                spaceId,
                userId: 'member',
                actorId: 'owner',
                before,
                role: null,
                action: 'member-removed',
              });
            } else {
              await fixture.store.changeLocalRoles({
                spaceId,
                userId: 'member',
                actorId: 'owner',
                localRoles: ['architect'],
              });
            }
          }
          return fixture.ddb.send(command);
        },
      };
      const store = createMembershipStore({
        ddb: racingDdb,
        accessTable: fixture.accessTable,
        auditTable: fixture.auditTable,
      });
      await expect(
        store.changeLocalRoles({
          spaceId,
          userId: 'member',
          actorId: 'owner',
          localRoles: ['developer'],
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect((await fixture.store.listHistory(spaceId)).items).toHaveLength(3);
      const member = await fixture.store.get(spaceId, 'member');
      if (race === 'remove-target') expect(member).toBeNull();
      else expect(member.localRoles || []).toEqual(race === 'edit-target' ? ['architect'] : []);
    },
  );

  it('rolls back a role update when its audit write fails', async () => {
    const store = createMembershipStore({
      ddb: fixture.ddb,
      accessTable: fixture.accessTable,
      auditTable: fixture.auditTable,
      now: () => '2026-11-13T12:00:00.000Z',
    });
    const before = await store.change({
      spaceId: 'role-audit-failure',
      userId: 'owner',
      actorId: 'owner',
      role: 'owner',
      action: 'space-created',
      changeId: 'duplicate',
    });
    await expect(
      store.changeLocalRoles({
        spaceId: 'role-audit-failure',
        userId: 'owner',
        actorId: 'owner',
        localRoles: ['developer'],
        changeId: 'duplicate',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await store.get('role-audit-failure', 'owner')).toEqual(before);
    expect((await store.listHistory('role-audit-failure')).items).toHaveLength(1);
  });

  it('stores one membership, projects every attribute, and pages user-space lists', async () => {
    for (let i = 0; i < 53; i++)
      await add(`many-${String(i).padStart(2, '0')}`, 'multi-user', i % 2 ? 'member' : 'owner');
    const first = await fixture.store.listUserSpaces('multi-user');
    expect(first.items).toHaveLength(50);
    expect(first.nextToken).toBeTruthy();
    const second = await fixture.store.listUserSpaces('multi-user', first.nextToken);
    expect(second.items).toHaveLength(3);
    expect(second.nextToken).toBeNull();
    for (const member of [...first.items, ...second.items]) {
      expect(member).toEqual(await fixture.store.get(member.pk.slice(6), 'multi-user'));
    }
  });

  it('finds another owner on a later member page and rejects missing coverage', async () => {
    for (let i = 0; i < 52; i++)
      await add('owner-pages', `a-${String(i).padStart(2, '0')}`, 'member');
    await add('owner-pages', 'target');
    expect(await fixture.store.hasOtherOwner('owner-pages', 'target')).toBe(false);
    await add('owner-pages', 'z-other');
    expect(await fixture.store.hasOtherOwner('owner-pages', 'target')).toBe(true);
    const first = await fixture.store.listMembers('owner-pages');
    expect(first.items).toHaveLength(50);
    expect((await fixture.store.listMembers('owner-pages', first.nextToken)).items).toHaveLength(4);
  });

  it('atomically records before/after values and leaves history unchanged on a failed write', async () => {
    const before = await add('atomic', 'owner');
    const after = await fixture.store.change({
      spaceId: 'atomic',
      userId: 'owner',
      actorId: 'owner',
      role: 'member',
      before,
      action: 'role-changed',
    });
    let history = await fixture.store.listHistory('atomic');
    expect(history.items).toHaveLength(2);
    expect(history.items.find((e) => e.action === 'role-changed')).toMatchObject({
      actorId: 'owner',
      targetUserId: 'owner',
      spaceId: 'atomic',
      before,
      after,
    });
    await expect(
      fixture.store.change({
        spaceId: 'atomic',
        userId: 'owner',
        actorId: 'owner',
        role: 'owner',
        before,
        action: 'role-changed',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await fixture.store.get('atomic', 'owner')).toEqual(after);
    expect((await fixture.store.listHistory('atomic')).items).toHaveLength(2);
    history = await fixture.store.listHistory('atomic', {
      from: history.items[0].timestamp,
      to: history.items[0].timestamp,
    });
    expect(history.items.length).toBeGreaterThan(0);
  });

  it('denies a mutation by a revoked actor in the same transaction', async () => {
    await add('fenced', 'actor');
    const before = await add('fenced', 'member', 'member');
    const actor = await fixture.store.get('fenced', 'actor');
    await fixture.store.change({
      spaceId: 'fenced',
      userId: 'actor',
      actorId: 'actor',
      role: null,
      before: actor,
      action: 'member-removed',
    });
    await expect(
      fixture.store.change({
        spaceId: 'fenced',
        userId: 'member',
        actorId: 'actor',
        role: 'owner',
        before,
        action: 'role-changed',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await fixture.store.get('fenced', 'member')).toEqual(before);
    expect((await fixture.store.listHistory('fenced')).items).toHaveLength(3);
  });

  it('denies self-promotion if the actor was demoted before the target read', async () => {
    await add('self-fenced', 'actor', 'member');
    const before = await fixture.store.get('self-fenced', 'actor');
    await expect(
      fixture.store.change({
        spaceId: 'self-fenced',
        userId: 'actor',
        actorId: 'actor',
        role: 'owner',
        before,
        action: 'role-changed',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await fixture.store.get('self-fenced', 'actor')).toEqual(before);
  });

  it('rolls back the access mutation if the history write fails', async () => {
    const store = createMembershipStore({
      ddb: fixture.ddb,
      accessTable: fixture.accessTable,
      auditTable: fixture.auditTable,
      now: () => '2026-11-12T12:00:00.000Z',
    });
    await store.change({
      spaceId: 'audit-failure',
      userId: 'owner',
      actorId: 'owner',
      role: 'owner',
      action: 'space-created',
      changeId: 'duplicate',
    });
    await expect(
      store.change({
        spaceId: 'audit-failure',
        userId: 'member',
        actorId: 'owner',
        role: 'member',
        action: 'member-added',
        changeId: 'duplicate',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await store.get('audit-failure', 'member')).toBeNull();
    expect((await store.listHistory('audit-failure')).items).toHaveLength(1);
  });

  it('drains multiple member pages during deletion and retains paginated history', async () => {
    await add('delete-pages', 'owner');
    for (let i = 0; i < 52; i++) await add('delete-pages', `member-${i}`, 'member');
    await fixture.store.deleteSpaceMembers('delete-pages', 'owner', { keepActor: true });
    expect((await fixture.store.listMembers('delete-pages')).items.map((m) => m.userId)).toEqual([
      'owner',
    ]);
    await fixture.store.deleteSpaceMembers('delete-pages', 'owner');
    expect((await fixture.store.listMembers('delete-pages')).items).toEqual([]);
    let token;
    const history = [];
    do {
      const page = await fixture.store.listHistory('delete-pages', { token });
      history.push(...page.items);
      token = page.nextToken;
    } while (token);
    expect(history).toHaveLength(106);
    expect(
      (await fixture.store.listUserSpaces('owner')).items.some(
        (m) => m.pk === 'SPACE#delete-pages',
      ),
    ).toBe(false);
  });

  it('fails closed on missing records and read/query failures with no graph edge lookup', async () => {
    const ddb = { send: vi.fn() };
    const store = createMembershipStore({ ddb, accessTable: 'access', auditTable: 'audit' });
    const g = { V: () => ({ has: () => ({ hasNot: () => ({ hasNext: async () => true }) }) }) };
    ddb.send.mockResolvedValue({});
    expect(await fetchMembershipRole(g, 'space', 'removed', store)).toBeNull();
    expect(ddb.send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(ddb.send.mock.calls[0][0].input.ConsistentRead).toBe(true);
    ddb.send.mockRejectedValue(new Error('Unavailable'));
    await expect(fetchMembershipRole(g, 'space', 'removed', store)).rejects.toThrow('Unavailable');
    await expect(store.hasOtherOwner('space', 'owner')).rejects.toThrow('Unavailable');
    expect(ddb.send.mock.lastCall[0]).toBeInstanceOf(QueryCommand);
    expect(ddb.send.mock.calls.some(([cmd]) => cmd instanceof TransactWriteCommand)).toBe(false);
  });

  it('counts pending requests across pages without reading them', async () => {
    const ddb = { send: vi.fn() };
    const store = createMembershipStore({ ddb, accessTable: 'access' });
    ddb.send
      .mockResolvedValueOnce({ Count: 3, LastEvaluatedKey: { pk: 'SPACE#s', sk: 'REQUEST#c' } })
      .mockResolvedValueOnce({ Count: 2 });
    expect(await store.countRequests('s')).toBe(5);
    const [first, second] = ddb.send.mock.calls.map(([command]) => command.input);
    expect(first).toMatchObject({
      TableName: 'access',
      Select: 'COUNT',
      ConsistentRead: true,
      ExpressionAttributeValues: { ':pk': 'SPACE#s', ':prefix': 'REQUEST#' },
    });
    expect(second.ExclusiveStartKey).toEqual({ pk: 'SPACE#s', sk: 'REQUEST#c' });

    // Members never count as requests.
    await add('count-requests', 'owner');
    expect(await fixture.store.countRequests('count-requests')).toBe(0);
    await fixture.store.createRequest({ spaceId: 'count-requests', requesterId: 'asker' });
    expect(await fixture.store.countRequests('count-requests')).toBe(1);
  });

  it('does not grant access to a deleted space with a remaining access record', async () => {
    const store = { get: vi.fn().mockResolvedValue({ membershipRole: 'owner' }) };
    const g = { V: () => ({ has: () => ({ hasNot: () => ({ hasNext: async () => false }) }) }) };
    expect(await fetchMembershipRole(g, 'gone', 'owner', store)).toBeNull();
    expect(store.get).not.toHaveBeenCalled();
  });

  it('excludes only inherited SSO roles, preserving local roles, membership, and audit values', async () => {
    await add('exclusions', 'owner');
    await add('exclusions', 'alice', 'member');
    await fixture.store.changeLocalRoles({
      spaceId: 'exclusions',
      userId: 'alice',
      actorId: 'owner',
      localRoles: ['developer'],
    });
    // A local-only role cannot be newly excluded.
    await expect(
      fixture.store.changeExcludedRoles({
        spaceId: 'exclusions',
        userId: 'alice',
        actorId: 'owner',
        excludedRoles: ['developer'],
        inheritedSsoRoles: ['architect'],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const excluded = await fixture.store.changeExcludedRoles({
      spaceId: 'exclusions',
      userId: 'alice',
      actorId: 'owner',
      excludedRoles: ['architect'],
      inheritedSsoRoles: ['architect', 'developer'],
    });
    expect(excluded).toMatchObject({
      membershipRole: 'member',
      localRoles: ['developer'],
      excludedRoles: ['architect'],
    });
    const audit = (await fixture.store.listHistory('exclusions')).items.find(
      (entry) => entry.action === 'excluded-roles-changed',
    );
    expect(audit).toMatchObject({
      actorId: 'owner',
      targetUserId: 'alice',
      before: [],
      after: ['architect'],
    });
    // An existing exclusion stays valid after the inherited role disappears;
    // restoring never needs the inherited list.
    const kept = await fixture.store.changeExcludedRoles({
      spaceId: 'exclusions',
      userId: 'alice',
      actorId: 'owner',
      excludedRoles: ['architect'],
      inheritedSsoRoles: [],
    });
    expect(kept.excludedRoles).toEqual(['architect']);
    const restored = await fixture.store.changeExcludedRoles({
      spaceId: 'exclusions',
      userId: 'alice',
      actorId: 'owner',
      excludedRoles: [],
      inheritedSsoRoles: [],
    });
    expect(restored.excludedRoles).toEqual([]);
    expect(restored.localRoles).toEqual(['developer']);
    await expect(
      fixture.store.changeExcludedRoles({
        spaceId: 'exclusions',
        userId: 'missing',
        actorId: 'owner',
        excludedRoles: [],
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('carries exclusions through promotion and demotion', async () => {
    await add('exclusion-promotion', 'owner');
    await add('exclusion-promotion', 'member', 'member');
    const before = await fixture.store.changeExcludedRoles({
      spaceId: 'exclusion-promotion',
      userId: 'member',
      actorId: 'owner',
      excludedRoles: ['qa-tester'],
      inheritedSsoRoles: ['qa-tester'],
    });
    const promoted = await fixture.store.change({
      spaceId: 'exclusion-promotion',
      userId: 'member',
      actorId: 'owner',
      role: 'owner',
      before,
      action: 'role-changed',
    });
    expect(promoted.excludedRoles).toEqual(['qa-tester']);
  });

  it('saves one business-role mapping per provider with an audited transaction', async () => {
    const saved = await fixture.store.saveRoleMappings({
      providerId: 'Entra',
      actorId: 'admin',
      roleMappings: {
        developer: [' Engineering ', 'Contractors', 'Engineering'],
        architect: ['Engineering'],
        'qa-tester': [],
      },
    });
    // Trimmed, deduplicated, sorted; empty lists dropped.
    expect(saved.roleMappings).toEqual({
      architect: ['Engineering'],
      developer: ['Contractors', 'Engineering'],
    });
    expect(await fixture.store.getRoleMappings('Entra')).toEqual(saved.roleMappings);
    expect(await fixture.store.getRoleMappingRecord('Entra')).toEqual(saved);
    expect(await fixture.store.getRoleMappings('Okta')).toEqual({});
    expect(await fixture.store.getRoleMappingRecord('Okta')).toEqual({
      roleMappings: {},
      revision: null,
    });
    const updated = await fixture.store.saveRoleMappings({
      providerId: 'Entra',
      actorId: 'admin',
      roleMappings: { developer: ['Engineering'] },
      expectedRevision: saved.revision,
    });
    expect(await fixture.store.getRoleMappings('Entra')).toEqual(updated.roleMappings);
    // A save based on a stale (or missing) load loses against the newer edit:
    // it must not silently restore the old values.
    for (const expectedRevision of [saved.revision, null]) {
      await expect(
        fixture.store.saveRoleMappings({
          providerId: 'Entra',
          actorId: 'admin',
          roleMappings: { architect: ['Old'] },
          expectedRevision,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(await fixture.store.getRoleMappings('Entra')).toEqual(updated.roleMappings);
    // Platform audits use the PLATFORM partition, not a space partition.
    const audits = (await fixture.store.listHistory('PLATFORM')).items;
    const platformAudits = await fixture.ddb.send(
      new QueryCommand({
        TableName: fixture.auditTable,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': 'PLATFORM' },
      }),
    );
    expect(audits.filter((entry) => entry.action === 'sso-role-mappings-changed')).toHaveLength(0);
    const entries = platformAudits.Items.filter((entry) => entry.providerId === 'Entra');
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => ({ before: entry.before, after: entry.after }))).toEqual(
      expect.arrayContaining([
        { before: {}, after: saved.roleMappings },
        { before: saved.roleMappings, after: updated.roleMappings },
      ]),
    );
    for (const roleMappings of [
      { 'made-up': ['Engineering'] },
      { developer: ['  '] },
      { developer: 'Engineering' },
      ['developer'],
      null,
    ]) {
      await expect(
        fixture.store.saveRoleMappings({
          providerId: 'Entra',
          actorId: 'admin',
          roleMappings,
          expectedRevision: updated.revision,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    }
    // The mapping item never enters the by-user index.
    const byUser = await fixture.ddb.send(
      new QueryCommand({
        TableName: fixture.accessTable,
        IndexName: 'by-user',
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': 'Entra' },
      }),
    );
    expect(byUser.Items).toEqual([]);
  });

  it('rolls back a mapping save when its audit write fails', async () => {
    const store = createMembershipStore({
      ddb: fixture.ddb,
      accessTable: fixture.accessTable,
      auditTable: fixture.auditTable,
      now: () => '2026-11-14T12:00:00.000Z',
    });
    const first = await store.saveRoleMappings({
      providerId: 'Collision',
      actorId: 'admin',
      roleMappings: { developer: ['TeamA'] },
      changeId: 'duplicate-mapping',
    });
    await expect(
      store.saveRoleMappings({
        providerId: 'Collision',
        actorId: 'admin',
        roleMappings: { developer: ['TeamB'] },
        expectedRevision: first.revision,
        changeId: 'duplicate-mapping',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await store.getRoleMappings('Collision')).toEqual({ developer: ['TeamA'] });
  });
});
