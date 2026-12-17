import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPlatform } from '../index.js';
import { createAzureRealtimePublisher } from '../azure/realtime.js';
import { createApplicationHttp } from '../application-http.js';
import { membershipAccessGeneration } from '../contracts.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'none',
    },
  });
});
afterAll(async () => pool?.end());
const user = async () => ({
  userId: await platform.identities.resolve({
    issuer: 'https://test.invalid',
    subject: randomUUID(),
  }),
  groups: [],
});
const space = async (owner, member) => {
  const projectId = randomUUID();
  await platform.knowledge.createProject({
    projectId,
    name: 'Membership retirement',
    settings: { kind: 'v2' },
  });
  for (const [who, role] of [
    [owner, 'owner'],
    [member, 'member'],
  ])
    await platform.membership.change({
      spaceId: projectId,
      userId: who.userId,
      actorId: owner.userId,
      role,
      action: role === 'owner' ? 'space-created' : 'member-added',
    });
  const meta = await platform.execution.createBusinessDraft({
    projectId,
    userId: owner.userId,
    input: { draftOnly: true, title: 'Audience' },
  });
  await platform.knowledge.ensureIntent({ projectId, intentId: meta.intentId, title: 'Audience' });
  return { projectId, intentId: meta.intentId };
};
const remove = (handle, scope, actor, target) =>
  handle(
    new Request(
      `https://api.example.invalid/projects/${scope.projectId}/members/${target.userId}`,
      { method: 'DELETE' },
    ),
    actor,
    `/projects/${scope.projectId}/members/${target.userId}`,
  );
const managedClient = () => {
  const sockets = [];
  const issued = [];
  const closeGroups = [];
  const client = {
    async getClientAccessToken(options) {
      issued.push(structuredClone(options));
      return { url: `wss://example.invalid/${issued.length}` };
    },
    group(name) {
      return {
        async sendToAll(payload) {
          for (const socket of sockets)
            if (socket.open && socket.groups.includes(name)) socket.messages.push(payload);
        },
        async closeAllConnections() {
          closeGroups.push(name);
          for (const socket of sockets) if (socket.groups.includes(name)) socket.open = false;
        },
      };
    },
  };
  return {
    client,
    issued,
    closeGroups,
    // Reusing the same token reuses exactly its original immutable groups.
    reconnect(token) {
      const socket = { ...structuredClone(token), open: true, messages: [] };
      sockets.push(socket);
      return socket;
    },
  };
};

it('uses current admission groups, retiring one project without reviving a removed or re-added user through an old token', async () => {
  const owner = await user(),
    member = await user();
  const first = await space(owner, member),
    second = await space(owner, member);
  const service = managedClient();
  const realtime = createAzureRealtimePublisher({
    hub: 'aidlc',
    client: service.client,
    audience: platform.membership.realtimeAudience,
  });
  const handle = createApplicationHttp({ platform: { ...platform, realtime } });
  for (const scope of [first, second]) await realtime.connect({ identity: member, scope });
  const oldToken = service.issued[0],
    unrelatedToken = service.issued[1];
  const original = service.reconnect(oldToken),
    unrelated = service.reconnect(unrelatedToken);
  await realtime.publish(first, { type: 'before' });
  expect(original.messages).toEqual([{ type: 'before' }]);
  expect(unrelated.messages).toEqual([]);
  const before = await platform.membership.get(first.projectId, member.userId);
  await platform.membership.change({
    spaceId: first.projectId,
    userId: member.userId,
    actorId: owner.userId,
    role: 'viewer',
    before,
    action: 'role-changed',
  });
  await realtime.publish(first, { type: 'role-updated' });
  expect(original.messages.at(-1)).toEqual({ type: 'role-updated' });
  expect(
    membershipAccessGeneration(await platform.membership.get(first.projectId, member.userId)),
  ).toBe(membershipAccessGeneration(before));
  expect(await remove(handle, first, owner, member)).toMatchObject({ status: 204 });
  expect(service.closeGroups).toEqual([oldToken.groups[1]]);
  expect(original.open).toBe(false);
  expect(unrelated.open).toBe(true);
  const replayed = service.reconnect(oldToken);
  await realtime.publish(first, { type: 'after-removal' });
  expect(replayed.messages).toEqual([]);
  await expect(realtime.connect({ identity: member, scope: first })).rejects.toMatchObject({
    statusCode: 403,
  });
  await realtime.publish(second, { type: 'still-authorized' });
  expect(unrelated.messages).toEqual([{ type: 'still-authorized' }]);
  await platform.membership.change({
    spaceId: first.projectId,
    userId: member.userId,
    actorId: owner.userId,
    role: 'member',
    action: 'member-added',
  });
  await realtime.connect({ identity: member, scope: first });
  const currentToken = service.issued.at(-1);
  expect(currentToken.groups).not.toEqual(oldToken.groups);
  const current = service.reconnect(currentToken);
  await realtime.publish(first, { type: 'new-admission' });
  expect(current.messages).toEqual([{ type: 'new-admission' }]);
  expect(replayed.messages).toEqual([]);
  const closed = service.closeGroups.length;
  await expect(remove(handle, first, owner, owner)).rejects.toMatchObject({ code: 'LAST_OWNER' });
  expect(service.closeGroups).toHaveLength(closed);
});

it('keeps membership on a retirement failure and refuses to remove a concurrently changed admission', async () => {
  const owner = await user(),
    member = await user(),
    outsider = await user();
  const scope = await space(owner, member);
  const before = await platform.membership.get(scope.projectId, member.userId);
  const retirement = vi.fn(async () => {
    throw new Error('Managed retirement unavailable');
  });
  const handle = createApplicationHttp({
    platform: { ...platform, realtime: { disconnectMembership: retirement } },
  });
  await expect(remove(handle, scope, outsider, member)).rejects.toMatchObject({ statusCode: 403 });
  expect(retirement).not.toHaveBeenCalled();
  await expect(remove(handle, scope, owner, member)).rejects.toThrow(
    'Managed retirement unavailable',
  );
  expect(await platform.membership.get(scope.projectId, member.userId)).toEqual(before);
  retirement.mockImplementationOnce(async () => {
    await platform.membership.change({
      spaceId: scope.projectId,
      userId: member.userId,
      actorId: owner.userId,
      role: null,
      before,
      action: 'member-removed',
    });
    await platform.membership.change({
      spaceId: scope.projectId,
      userId: member.userId,
      actorId: owner.userId,
      role: 'member',
      action: 'member-added',
    });
  });
  await expect(remove(handle, scope, owner, member)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
  });
  const readmitted = await platform.membership.get(scope.projectId, member.userId);
  expect(readmitted.membershipRole).toBe('member');
  expect(membershipAccessGeneration(readmitted)).not.toBe(membershipAccessGeneration(before));
});

it('preserves a non-deleting owner when removals race and leaves an auditable committed result', async () => {
  const a = await user(),
    b = await user();
  const scope = await space(a, b);
  await platform.membership.change({
    spaceId: scope.projectId,
    userId: b.userId,
    actorId: a.userId,
    role: 'owner',
    before: await platform.membership.get(scope.projectId, b.userId),
    action: 'role-changed',
  });
  const handle = createApplicationHttp({ platform });
  const results = await Promise.allSettled([
    remove(handle, scope, a, a),
    remove(handle, scope, b, b),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const owners = await platform.membership.listOwners(scope.projectId);
  expect(owners.items).toHaveLength(1);
  expect(await platform.membership.getUserDeletion(owners.items[0].userId)).toBeNull();
  const history = await platform.membership.listHistory(scope.projectId);
  expect(history.items.filter((entry) => entry.action === 'member-removed')).toHaveLength(1);
});
