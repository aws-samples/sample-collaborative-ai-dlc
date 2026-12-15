import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayActOnStages } from '../intent-stage-permissions.js';
import { membershipStore } from '../space-membership.js';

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

  // A native intent has stage rows once a turn has reported its progress, and
  // the routes hand over the stages of those rows as they do for a platform
  // intent: the stages that run or wait, and the stage of a gate.
  describe('that has stage rows', () => {
    const withRows = {
      ...meta,
      status: 'WAITING',
      currentPhase: 'shaping',
      currentStage: 'sketch',
      nativePlan: {
        scope: 'poc',
        phases: [{ id: 'shaping', name: 'Shaping', stages: [{ id: 'outline' }, { id: 'sketch' }] }],
      },
    };
    const HANDED_OVER = [
      ['the stage that waits', ['sketch']],
      ['every stage of the plan', ['outline', 'sketch']],
      ['a stage twice, and one that has no row', ['sketch', 'sketch', undefined]],
      ['a stage that the plan does not name', ['another-stage']],
    ];
    let members;
    beforeEach(() => {
      members = vi.spyOn(membershipStore, 'listMembers');
    });
    afterEach(() => members.mockRestore());

    it.each([
      ['owner', true],
      ['member', true],
      ['viewer', false],
      ['', false],
    ])(
      'answers a %s by the role in the space, whatever stages it is handed',
      async (membershipRole, allowed) => {
        for (const [label, stageIds] of HANDED_OVER) {
          for (const action of ['decide', 'edit']) {
            expect(
              await ask({ meta: withRows, stageIds, membershipRole, action }),
              `${label}, ${action}`,
            ).toBe(allowed);
          }
        }
        // It answers before it looks at a stage: no workflow is read to find
        // one in, and no member is listed to resolve the roles of one.
        expect(ddb.send).not.toHaveBeenCalled();
        expect(members).not.toHaveBeenCalled();
      },
    );

    it('looks the same stages up in the workflow of a platform intent', async () => {
      const platform = { projectId: 'space', workflowId: 'flow', workflowVersion: 3 };
      for (const [label, stageIds] of HANDED_OVER) {
        ddb.send.mockClear();
        await expect(
          ask({ meta: platform, stageIds, membershipRole: 'member' }),
          label,
        ).rejects.toThrow('Workflow version is unavailable');
        expect(ddb.send, label).toHaveBeenCalled();
      }
    });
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
