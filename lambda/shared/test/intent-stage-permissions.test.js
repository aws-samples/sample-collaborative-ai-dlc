import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { seedMembership } from '../../../test/seed-membership.js';
import {
  listSpaceMembers,
  mayActOnStages,
  membersWhoMayActOnStages,
} from '../intent-stage-permissions.js';

// The rule for an intent without a workflow. What a platform intent's stages
// permit is covered through the intents and users handlers.
describe('mayActOnStages for a native intent', () => {
  const meta = { projectId: 'space', engine: 'native', workflowId: null, workflowVersion: null };
  const ddb = { send: vi.fn() };
  const ask = (over) =>
    mayActOnStages({
      ddb,
      s3: {},
      meta,
      stageIds: [undefined],
      userId: 'someone',
      action: 'decide',
      ...over,
    });

  beforeEach(() => {
    vi.stubEnv('BLOCKS_TABLE', 'blocks');
    ddb.send.mockReset().mockResolvedValue({ Items: [] });
  });

  it.each([
    ['owner', 'decide', true],
    ['owner', 'edit', true],
    ['member', 'decide', true],
    ['member', 'edit', true],
    ['viewer', 'decide', false],
    ['viewer', 'edit', false],
    ['', 'decide', false],
  ])('answers a %s who wants to %s with %s', async (membershipRole, action, allowed) => {
    expect(await ask({ membershipRole, action })).toBe(allowed);
    // No workflow is read for it: the row names none.
    expect(ddb.send).not.toHaveBeenCalled();
  });

  it('refuses a request without a user', async () => {
    expect(await ask({ userId: undefined, membershipRole: 'owner' })).toBe(false);
  });

  it('does not depend on the stage ids of the request', async () => {
    for (const stageIds of [[], [undefined], ['a-stage', 'another']])
      expect(await ask({ stageIds, membershipRole: 'member' })).toBe(true);
  });

  it('still reads the workflow of a platform intent', async () => {
    await expect(
      ask({
        meta: { projectId: 'space', workflowId: 'flow', workflowVersion: 3 },
        membershipRole: 'member',
      }),
    ).rejects.toThrow('Workflow version is unavailable');
    expect(ddb.send).toHaveBeenCalled();
  });
});

// The same rule, asked for every member of the space: the people a pending
// gate notifies (lambda/intents/gate-access.js). The members are on DynamoDB
// Local.
describe('membersWhoMayActOnStages for a native intent', () => {
  const ddb = { send: vi.fn() };
  let space;
  let people;

  beforeEach(async () => {
    vi.stubEnv('BLOCKS_TABLE', 'blocks');
    ddb.send.mockReset().mockResolvedValue({ Items: [] });
    space = `space-${randomUUID()}`;
    people = { owner: randomUUID(), member: randomUUID(), viewer: randomUUID() };
    for (const [role, userId] of Object.entries(people)) await seedMembership(space, userId, role);
  });

  const meta = () => ({
    projectId: space,
    engine: 'native',
    workflowId: null,
    workflowVersion: null,
  });

  it('lists the members of the space with their space role', async () => {
    expect(
      (await listSpaceMembers(space)).toSorted((a, b) => a.userId.localeCompare(b.userId)),
    ).toEqual(
      Object.entries(people)
        .map(([membershipRole, userId]) => ({ userId, membershipRole }))
        .toSorted((a, b) => a.userId.localeCompare(b.userId)),
    );
    expect(await listSpaceMembers(`space-${randomUUID()}`)).toEqual([]);
  });

  it.each(['decide', 'edit'])(
    'names every Owner and Member, and no Viewer, for %s',
    async (action) => {
      const named = await membersWhoMayActOnStages({
        ddb,
        s3: {},
        meta: meta(),
        stageIds: [undefined],
        action,
      });

      expect(named.toSorted()).toEqual([people.owner, people.member].toSorted());
      // No workflow is read for it: the row names none.
      expect(ddb.send).not.toHaveBeenCalled();
    },
  );

  it('names exactly the people mayActOnStages accepts', async () => {
    const request = { ddb, s3: {}, meta: meta(), stageIds: [undefined], action: 'decide' };
    const named = await membersWhoMayActOnStages(request);

    for (const [membershipRole, userId] of Object.entries(people)) {
      expect(await mayActOnStages({ ...request, userId, membershipRole })).toBe(
        named.includes(userId),
      );
    }
  });

  it('still reads the workflow of a platform intent', async () => {
    await expect(
      membersWhoMayActOnStages({
        ddb,
        s3: {},
        meta: { projectId: space, workflowId: 'flow', workflowVersion: 3 },
        stageIds: ['a-stage'],
        action: 'decide',
      }),
    ).rejects.toThrow('Workflow version is unavailable');
  });
});
