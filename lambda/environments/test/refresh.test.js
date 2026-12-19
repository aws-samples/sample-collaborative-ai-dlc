import { describe, expect, it, vi } from 'vitest';
import { createRefreshSubmitter } from '../refresh.js';

const environments = [
  {
    environmentId: 'standard',
    status: 'PUBLISHED',
    baseEnvironmentId: null,
    publishedRevisionId: 'core-1',
    currentRevisionId: 'core-1',
  },
  {
    environmentId: 'node',
    status: 'PUBLISHED',
    baseEnvironmentId: 'standard',
    publishedRevisionId: 'r-node-1',
    currentRevisionId: 'r-node-1',
  },
  {
    environmentId: 'node-tools',
    status: 'PUBLISHED',
    baseEnvironmentId: 'node',
    publishedRevisionId: 'r-tools-1',
    currentRevisionId: 'r-tools-1',
  },
  {
    environmentId: 'opted-out',
    status: 'PUBLISHED',
    baseEnvironmentId: 'standard',
    publishedRevisionId: 'r-out-1',
    currentRevisionId: 'r-out-1',
  },
  {
    environmentId: 'retired',
    status: 'RETIRED',
    baseEnvironmentId: 'standard',
    publishedRevisionId: 'r-retired-1',
    currentRevisionId: 'r-retired-1',
  },
  {
    environmentId: 'unpublished',
    status: 'DRAFT',
    baseEnvironmentId: 'standard',
    publishedRevisionId: null,
    currentRevisionId: 'r-new',
  },
];

const OS_UPDATES = new Set(['r-node-1', 'r-tools-1', 'r-retired-1']);

const setup = ({ settings = { enabled: true, patchStandard: true }, request } = {}) => {
  const store = {
    getRefreshSettings: vi.fn().mockResolvedValue(settings),
    listEnvironments: vi.fn().mockResolvedValue(environments),
    getRevision: vi.fn().mockImplementation(async (environmentId, revisionId) => ({
      environmentId,
      revisionId,
      recipe: OS_UPDATES.has(revisionId) ? { osUpdates: true } : {},
    })),
    recordRefreshRun: vi.fn(),
  };
  const rebuilder = {
    request:
      request ??
      vi.fn().mockImplementation(async ({ environment, requestId, createRevision }) => {
        await createRevision({ revisionId: `rev-${environment.environmentId}`, requestId });
        return {
          outcome: 'started',
          environment,
          revision: {
            revisionId: `rev-${environment.environmentId}`,
            status: 'BUILDING',
            buildId: `build-${environment.environmentId}`,
            buildLogUrl: `https://logs/${environment.environmentId}`,
          },
        };
      }),
  };
  const createStandardPatch = vi.fn().mockResolvedValue({});
  const cloneOnBase = vi.fn().mockResolvedValue({});
  const submitter = createRefreshSubmitter({
    store,
    rebuilder,
    createStandardPatch,
    cloneOnBase,
    logger: { info: vi.fn(), warn: vi.fn() },
    now: () => new Date('2026-12-16T03:00:00.000Z'),
  });
  return { store, rebuilder, createStandardPatch, cloneOnBase, submitter };
};

describe('the refresh submission', () => {
  it('submits nothing at a scheduled time while the refresh is disabled', async () => {
    const { submitter, rebuilder, store } = setup({ settings: { enabled: false } });

    const result = await submitter.submit({
      trigger: 'schedule',
      requestKey: 'schedule:2026-12-16T03:00:00Z',
      actor: 'platform',
    });

    expect(result).toEqual({ skipped: 'disabled' });
    expect(rebuilder.request).not.toHaveBeenCalled();
    expect(store.recordRefreshRun).not.toHaveBeenCalled();
  });

  it('requests a rebuild of Standard and every opted-in environment, and records each', async () => {
    const { submitter, rebuilder, store, createStandardPatch, cloneOnBase } = setup();

    const run = await submitter.submit({
      trigger: 'schedule',
      requestKey: 'schedule:2026-12-16T03:00:00Z',
      actor: 'platform',
    });

    expect(rebuilder.request.mock.calls.map(([call]) => call.environment.environmentId)).toEqual([
      'standard',
      'node',
      'node-tools',
    ]);
    for (const [call] of rebuilder.request.mock.calls) {
      expect(call).toMatchObject({
        requestId: 'schedule:2026-12-16T03:00:00Z',
        actor: 'platform',
        protectCurrent: true,
      });
    }
    expect(createStandardPatch).toHaveBeenCalledTimes(1);
    expect(cloneOnBase).toHaveBeenCalledTimes(2);
    expect(run).toMatchObject({
      runId: 'schedule:2026-12-16T03:00:00Z',
      trigger: 'schedule',
      requestedBy: 'platform',
      startedAt: '2026-12-16T03:00:00.000Z',
      completedAt: '2026-12-16T03:00:00.000Z',
      targets: [
        {
          environmentId: 'standard',
          outcome: 'started',
          revisionId: 'rev-standard',
          status: 'BUILDING',
          buildId: 'build-standard',
          buildLogUrl: 'https://logs/standard',
        },
        expect.objectContaining({ environmentId: 'node', outcome: 'started' }),
        expect.objectContaining({ environmentId: 'node-tools', outcome: 'started' }),
      ],
    });
    expect(store.recordRefreshRun).toHaveBeenCalledWith(run);
  });

  // A child builds on the published base captured for the request: it does not
  // wait for, or pick up, a parent revision from the same run.
  it("builds each environment on its base's published revision as the run started", async () => {
    const { submitter, cloneOnBase } = setup();

    await submitter.submit({ trigger: 'manual', requestKey: 'manual:1', actor: 'admin' });

    expect(cloneOnBase).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({ environmentId: 'node' }),
        baseRevisionId: 'core-1',
        revisionId: 'rev-node',
        requestId: 'manual:1',
      }),
    );
    expect(cloneOnBase).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({ environmentId: 'node-tools' }),
        baseRevisionId: 'r-node-1',
      }),
    );
  });

  it('leaves Standard out when patching it is off', async () => {
    const { submitter, rebuilder, createStandardPatch } = setup({
      settings: { enabled: true, patchStandard: false },
    });

    await submitter.submit({ trigger: 'manual', requestKey: 'manual:2', actor: 'admin' });

    expect(createStandardPatch).not.toHaveBeenCalled();
    expect(rebuilder.request.mock.calls.map(([call]) => call.environment.environmentId)).toEqual([
      'node',
      'node-tools',
    ]);
  });

  it('records an environment it could not rebuild and carries on with the others', async () => {
    const request = vi.fn().mockImplementation(async ({ environment }) => {
      if (environment.environmentId === 'node') {
        throw Object.assign(new Error('compute disabled'), { code: 'COMPUTE_UNAVAILABLE' });
      }
      return {
        outcome: environment.environmentId === 'standard' ? 'busy' : 'reused',
        environment,
        revision: { revisionId: `rev-${environment.environmentId}`, status: 'SECURITY_REVIEW' },
      };
    });
    const { submitter } = setup({ request });

    const run = await submitter.submit({ trigger: 'manual', requestKey: 'manual:3', actor: 'a' });

    expect(run.targets).toEqual([
      expect.objectContaining({ environmentId: 'standard', outcome: 'busy' }),
      {
        environmentId: 'node',
        outcome: 'failed',
        code: 'COMPUTE_UNAVAILABLE',
        error: 'compute disabled',
      },
      expect.objectContaining({
        environmentId: 'node-tools',
        outcome: 'reused',
        status: 'SECURITY_REVIEW',
      }),
    ]);
  });
});
