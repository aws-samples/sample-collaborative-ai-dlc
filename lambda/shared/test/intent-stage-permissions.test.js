import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mayActOnStages } from '../intent-stage-permissions.js';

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
