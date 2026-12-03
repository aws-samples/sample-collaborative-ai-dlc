import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REFRESH_SETTINGS,
  createRefresher,
  newGatedFindings,
  nextScheduledRun,
  normalizeRefreshSettings,
  refreshSettingsView,
} from '../refresh.js';
import { createStatusHandler } from '../status.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

// One status poll (status.js) over the fake store: it is what continues a
// revision whose findings were accepted.
const pollStatus = (store, controlClient) =>
  createStatusHandler({
    store,
    ecrClient: { send: vi.fn() },
    controlClient,
    runtimeClient: { send: vi.fn() },
    cleanupStore: {
      enqueue: vi.fn(),
      listPending: vi.fn().mockResolvedValue([]),
      recordAttempt: vi.fn(),
      remove: vi.fn(),
    },
  })({ action: 'poll' });

describe('refresh settings', () => {
  it('fills in defaults for omitted fields', () => {
    expect(normalizeRefreshSettings({})).toEqual({
      schedule: { ...DEFAULT_REFRESH_SETTINGS.schedule },
      patchStandard: true,
      rebuildDependents: true,
      publishMode: 'off',
    });
  });

  it('reads the stored publish mode', () => {
    expect(refreshSettingsView({ publishMode: 'known-findings' }).publishMode).toBe(
      'known-findings',
    );
    expect(refreshSettingsView({}).publishMode).toBe('off');
  });

  it.each(['UTC', 'Europe/London', 'America/Argentina/Buenos_Aires', 'Etc/GMT+1'])(
    'accepts the time zone %s',
    (timeZone) => {
      expect(normalizeRefreshSettings({ schedule: { timeZone } }).schedule.timeZone).toBe(timeZone);
    },
  );

  it.each([
    [{ schedule: { frequency: 'hourly' } }, 'schedule.frequency'],
    [{ schedule: { day: 7 } }, 'schedule.day'],
    [{ schedule: { time: '25:00' } }, 'schedule.time'],
    [{ schedule: { timeZone: 'Mars/Olympus' } }, 'schedule.timeZone'],
    [{ schedule: { timeZone: 'BST' } }, 'schedule.timeZone'],
    [{ schedule: { timeZone: 'GMT' } }, 'schedule.timeZone'],
    [{ publishMode: 'sometimes' }, 'publishMode'],
  ])('rejects %j', (input, path) => {
    expect(() => normalizeRefreshSettings(input)).toThrow(
      expect.objectContaining({
        statusCode: 400,
        issues: expect.arrayContaining([expect.objectContaining({ path })]),
      }),
    );
  });

  it('shows defaults when nothing is stored', () => {
    expect(refreshSettingsView(null)).toMatchObject({
      schedule: { frequency: 'off' },
      nextRunAt: null,
      lastRun: null,
      lastFollow: null,
      updatedAt: null,
    });
  });
});

describe('nextScheduledRun', () => {
  const daily = (time, timeZone = 'UTC') => ({ frequency: 'daily', day: 1, time, timeZone });

  it('has no next run when the schedule is off', () => {
    expect(nextScheduledRun({ ...daily('03:00'), frequency: 'off' }, new Date())).toBeNull();
  });

  it('runs later today, or tomorrow once the time has passed', () => {
    expect(nextScheduledRun(daily('03:00'), new Date('2026-11-27T02:00:00Z'))).toBe(
      '2026-11-27T03:00:00.000Z',
    );
    expect(nextScheduledRun(daily('03:00'), new Date('2026-11-27T03:00:00Z'))).toBe(
      '2026-11-28T03:00:00.000Z',
    );
  });

  it('runs weekly on the chosen day in the chosen time zone', () => {
    // Monday 03:00 Europe/London: GMT in winter, BST in summer.
    const weekly = { frequency: 'weekly', day: 1, time: '03:00', timeZone: 'Europe/London' };
    expect(nextScheduledRun(weekly, new Date('2026-11-27T10:00:00Z'))).toBe(
      '2026-11-30T03:00:00.000Z',
    );
    expect(nextScheduledRun(weekly, new Date('2026-03-27T10:00:00Z'))).toBe(
      '2026-03-30T02:00:00.000Z',
    );
  });

  it('follows the zone across the day boundary', () => {
    // 01:00 in Auckland (UTC+13 in November) is 12:00 UTC the day before.
    expect(
      nextScheduledRun(daily('01:00', 'Pacific/Auckland'), new Date('2026-11-27T10:00:00Z')),
    ).toBe('2026-11-27T12:00:00.000Z');
  });
});

// In-memory registry with the store methods the refresh uses.
const createFakeStore = (
  { environments = [], revisions = [], settings = null } = {},
  now = () => new Date('2026-11-30T03:02:00Z'),
) => {
  const envs = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const revs = new Map(
    revisions.map((revision) => [`${revision.environmentId}/${revision.revisionId}`, revision]),
  );
  let stored = settings;
  let counter = 0;
  const store = {
    getEnvironment: vi.fn(async (id) => envs.get(id) ?? null),
    getRevision: vi.fn(async (id, revisionId) => revs.get(`${id}/${revisionId}`) ?? null),
    listEnvironments: vi.fn(async () => [...envs.values()]),
    listRevisionsByStatus: vi.fn(async (status) =>
      [...revs.values()].filter((revision) => revision.status === status),
    ),
    createRevision: async ({
      environment,
      recipe,
      createdBy,
      reason,
      expectedCurrentRevisionId,
    }) => {
      // The store refuses to replace current work that changed since the check.
      if (
        expectedCurrentRevisionId &&
        envs.get(environment.environmentId)?.currentRevisionId !== expectedCurrentRevisionId
      ) {
        throw Object.assign(new Error('changed'), {
          statusCode: 409,
          code: 'CURRENT_REVISION_CHANGED',
        });
      }
      counter += 1;
      const revision = {
        environmentId: environment.environmentId,
        revisionId: `r-new-${counter}`,
        status: 'DRAFT',
        recipe,
        createdBy,
        reason,
        createdAt: now().toISOString(),
      };
      revs.set(`${environment.environmentId}/${revision.revisionId}`, revision);
      envs.set(environment.environmentId, {
        ...envs.get(environment.environmentId),
        currentRevisionId: revision.revisionId,
        status: 'DRAFT',
      });
      return revision;
    },
    updateRevision: vi.fn(
      async (environmentId, revisionId, patch, { fromStatus, scanEvaluatedAt } = {}) => {
        const key = `${environmentId}/${revisionId}`;
        const current = revs.get(key);
        if (
          (fromStatus && current.status !== fromStatus) ||
          (scanEvaluatedAt !== undefined &&
            (current.scanFindings?.evaluatedAt ?? null) !== scanEvaluatedAt)
        ) {
          throw Object.assign(new Error('stale'), { name: 'ConditionalCheckFailedException' });
        }
        revs.set(key, { ...current, ...patch });
        return revs.get(key);
      },
    ),
    // The store's conditions: the environment still has this revision current,
    // and is not retired.
    updateEnvironment: vi.fn(async (environmentId, patch, { ifCurrentRevisionId } = {}) => {
      const current = envs.get(environmentId);
      if (
        !current ||
        current.status === 'RETIRED' ||
        (ifCurrentRevisionId && current.currentRevisionId !== ifCurrentRevisionId)
      ) {
        throw Object.assign(new Error('stale'), { name: 'ConditionalCheckFailedException' });
      }
      envs.set(environmentId, { ...current, ...patch });
      return envs.get(environmentId);
    }),
    publishRevision: vi.fn(
      async ({ environment, revision, expectedCurrentRevisionId, expectedScanEvaluatedAt }) => {
        // The store's conditions for background publication.
        const current = revs.get(`${environment.environmentId}/${revision.revisionId}`);
        if (
          (expectedCurrentRevisionId &&
            envs.get(environment.environmentId)?.currentRevisionId !== expectedCurrentRevisionId) ||
          (expectedScanEvaluatedAt !== undefined &&
            (current?.scanFindings?.evaluatedAt ?? null) !== expectedScanEvaluatedAt)
        ) {
          throw Object.assign(new Error('conflict'), { statusCode: 409, code: 'PUBLISH_CONFLICT' });
        }
        revs.set(`${environment.environmentId}/${revision.revisionId}`, {
          ...revision,
          status: 'PUBLISHED',
        });
        envs.set(environment.environmentId, {
          ...environment,
          publishedRevisionId: revision.revisionId,
          status: 'PUBLISHED',
        });
        return { environment: envs.get(environment.environmentId) };
      },
    ),
    // Flags the environments built on the base, as the store does.
    markDependentsUpdateAvailable: vi.fn(async (baseEnvironmentId) => {
      for (const environment of envs.values()) {
        if (environment.baseEnvironmentId === baseEnvironmentId) {
          envs.set(environment.environmentId, { ...environment, updateAvailable: true });
        }
      }
      return [];
    }),
    getRefreshSettings: vi.fn(async () => stored),
    claimRefreshRun: vi.fn(async ({ expectedNextRunAt, nextRunAt, activeRun }) => {
      if (stored?.nextRunAt !== expectedNextRunAt) return null;
      const pendingRun = stored.pendingRun ?? null;
      stored = { ...stored, nextRunAt, pendingRun: undefined, activeRun };
      return { pendingRun };
    }),
    reclaimRefreshRun: vi.fn(async ({ runId, expectedLeaseUntil, leaseUntil }) => {
      const active = stored?.activeRun;
      if (active?.runId !== runId || active.leaseUntil !== expectedLeaseUntil) return null;
      stored = { ...stored, activeRun: { ...active, leaseUntil } };
      return stored.activeRun;
    }),
    recordRefreshRun: vi.fn(async (run) => {
      stored = {
        ...stored,
        lastRun: run,
        ...(stored?.activeRun?.runId === run.runId ? { activeRun: undefined } : {}),
      };
    }),
    recordRefreshFollow: vi.fn(async (follow) => {
      stored = { ...stored, lastFollow: follow };
    }),
  };
  return { store, envs, revs, settings: () => stored };
};

const env = (environmentId, overrides = {}) => ({
  environmentId,
  baseEnvironmentId: 'standard',
  status: 'PUBLISHED',
  currentRevisionId: 'r-1',
  publishedRevisionId: 'r-1',
  updateAvailable: false,
  ...overrides,
});

const rev = (environmentId, revisionId, overrides = {}) => ({
  environmentId,
  revisionId,
  status: 'PUBLISHED',
  createdBy: 'admin@example.com',
  recipe: { base: { environmentId: 'standard', revisionId: 'core-1', imageDigest: DIGEST } },
  ...overrides,
});

const setup = (registry, now = new Date('2026-11-30T03:02:00Z'), deps = {}) => {
  const fake = createFakeStore(registry, () => now);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const startBuild = vi.fn(async ({ revision }) => ({ revision }));
  const cloneOnLatestBase = vi.fn(
    ({ store, environment, actor, reason, expectedCurrentRevisionId }) =>
      store.createRevision({
        environment,
        recipe: { base: {} },
        createdBy: actor,
        reason,
        expectedCurrentRevisionId,
      }),
  );
  const createStandardPatchRevision = vi.fn(({ store, actor, expectedCurrentRevisionId }) =>
    store.createRevision({
      environment: fake.envs.get('standard'),
      recipe: { osUpdates: true },
      createdBy: actor,
      reason: 'os-patch',
      expectedCurrentRevisionId,
    }),
  );
  const refresher = createRefresher({
    store: fake.store,
    startBuild,
    cloneOnLatestBase,
    createStandardPatchRevision,
    logger,
    now: () => now,
    ids: () => 'run-1',
    ...deps,
  });
  return {
    ...fake,
    refresher,
    startBuild,
    cloneOnLatestBase,
    createStandardPatchRevision,
    logger,
  };
};

const STANDARD = env('standard', {
  baseEnvironmentId: null,
  currentRevisionId: 'core-1',
  publishedRevisionId: 'core-1',
});
const STANDARD_REVISION = rev('standard', 'core-1', { createdBy: 'platform', recipe: {} });
const DUE = {
  schedule: { frequency: 'weekly', day: 1, time: '03:00', timeZone: 'UTC' },
  patchStandard: true,
  rebuildDependents: true,
  publishMode: 'off',
  nextRunAt: '2026-11-30T03:00:00.000Z',
  // Set by an administrator's save.
  updatedAt: '2026-11-29T12:00:00.000Z',
};

describe('scheduled refresh run', () => {
  it('starts a requested run on the next tick, as the administrator who asked', async () => {
    const { refresher, settings } = setup({
      environments: [STANDARD],
      revisions: [STANDARD_REVISION],
      settings: {
        ...DUE,
        nextRunAt: '2026-11-30T03:01:00.000Z',
        pendingRun: { requestedBy: 'admin@example.com', requestedAt: '2026-11-30T03:01:00.000Z' },
      },
    });

    const { run } = await refresher.tick();

    expect(run).toMatchObject({ trigger: 'manual', requestedBy: 'admin@example.com' });
    expect(run.started).toEqual([expect.objectContaining({ environmentId: 'standard' })]);
    // The request is used up and the schedule takes over again.
    expect(settings().pendingRun).toBeUndefined();
    expect(settings().nextRunAt).toBe('2026-12-07T03:00:00.000Z');
  });

  it('patches Standard and leaves its dependents to follow it', async () => {
    const { refresher, startBuild, settings } = setup({
      environments: [STANDARD, env('team-base')],
      revisions: [
        STANDARD_REVISION,
        rev('team-base', 'r-1', { recipe: { osUpdates: true, base: { revisionId: 'core-1' } } }),
      ],
      settings: DUE,
    });

    const { run } = await refresher.tick();

    expect(run.trigger).toBe('schedule');
    expect(run.started).toEqual([
      { environmentId: 'standard', revisionId: 'r-new-1', reason: 'os-patch' },
    ]);
    expect(run.skipped).toEqual([{ environmentId: 'team-base', reason: 'follows-base' }]);
    expect(startBuild).toHaveBeenCalledTimes(1);
    // The next run moves on a week, and the run is recorded.
    expect(settings().nextRunAt).toBe('2026-12-07T03:00:00.000Z');
    expect(settings().lastRun.runId).toBe('run-1');
  });

  it('rebuilds environments with OS updates on, and only those', async () => {
    const { refresher, cloneOnLatestBase } = setup({
      environments: [
        STANDARD,
        env('patched', { baseEnvironmentId: 'other' }),
        env('plain', { baseEnvironmentId: 'other' }),
        env('opted-out', { baseEnvironmentId: 'other', autoRebuild: false }),
        env('other', { baseEnvironmentId: null }),
      ],
      revisions: [
        STANDARD_REVISION,
        rev('patched', 'r-1', { recipe: { osUpdates: true } }),
        rev('plain', 'r-1'),
        rev('opted-out', 'r-1', { recipe: { osUpdates: true } }),
      ],
      settings: { ...DUE, patchStandard: false },
    });

    const { run } = await refresher.tick();

    expect(run.started).toEqual([
      { environmentId: 'patched', revisionId: 'r-new-1', reason: 'os-patch' },
    ]);
    expect(cloneOnLatestBase).toHaveBeenCalledTimes(1);
  });

  it('leaves an administrator draft alone', async () => {
    const { refresher, startBuild } = setup({
      environments: [
        STANDARD,
        env('drafted', { baseEnvironmentId: 'x', currentRevisionId: 'r-2' }),
      ],
      revisions: [
        STANDARD_REVISION,
        rev('drafted', 'r-1', { recipe: { osUpdates: true } }),
        rev('drafted', 'r-2', { status: 'DRAFT' }),
      ],
      settings: { ...DUE, patchStandard: false },
    });

    const { run } = await refresher.tick();

    expect(run.skipped).toEqual([{ environmentId: 'drafted', reason: 'busy' }]);
    expect(startBuild).not.toHaveBeenCalled();
  });

  it('leaves Standard alone while a staged core update awaits a decision', async () => {
    const { refresher, createStandardPatchRevision } = setup({
      environments: [{ ...STANDARD, currentRevisionId: 'core-1-bbbb', status: 'UPDATE_AVAILABLE' }],
      revisions: [
        STANDARD_REVISION,
        rev('standard', 'core-1-bbbb', {
          status: 'READY',
          createdBy: 'platform',
          reason: 'core-update',
        }),
      ],
      settings: DUE,
    });

    const { run } = await refresher.tick();

    expect(createStandardPatchRevision).not.toHaveBeenCalled();
    expect(run.skipped).toEqual([{ environmentId: 'standard', reason: 'busy' }]);
  });

  it('rebuilds OS-update dependents in the run when Rebuild dependents is off', async () => {
    const { refresher, cloneOnLatestBase } = setup({
      environments: [STANDARD, env('team-base')],
      revisions: [STANDARD_REVISION, rev('team-base', 'r-1', { recipe: { osUpdates: true } })],
      settings: { ...DUE, rebuildDependents: false },
    });

    const { run, followed } = await refresher.tick();

    expect(run.started).toEqual([
      { environmentId: 'standard', revisionId: 'r-new-1', reason: 'os-patch' },
      { environmentId: 'team-base', revisionId: 'r-new-2', reason: 'os-patch' },
    ]);
    expect(run.skipped).toEqual([]);
    expect(cloneOnLatestBase).toHaveBeenCalledTimes(1);
    expect(followed).toBeNull();
  });

  it('leaves the dependents of an environment that follows its base to follow it too', async () => {
    const { refresher, startBuild } = setup({
      environments: [STANDARD, env('team-base'), env('team', { baseEnvironmentId: 'team-base' })],
      revisions: [
        STANDARD_REVISION,
        rev('team-base', 'r-1', { recipe: { osUpdates: true } }),
        rev('team', 'r-1', { recipe: { osUpdates: true } }),
      ],
      settings: DUE,
    });

    const { run } = await refresher.tick();

    expect(run.skipped).toEqual([
      { environmentId: 'team-base', reason: 'follows-base' },
      { environmentId: 'team', reason: 'follows-base' },
    ]);
    expect(startBuild).toHaveBeenCalledTimes(1);
  });

  it('starts nothing before the run is due, or when another tick claimed it', async () => {
    const early = setup(
      { environments: [STANDARD], revisions: [STANDARD_REVISION], settings: DUE },
      new Date('2026-11-30T02:58:00Z'),
    );
    expect((await early.refresher.tick()).run).toBeNull();

    const claimed = setup({
      environments: [STANDARD],
      revisions: [STANDARD_REVISION],
      settings: DUE,
    });
    claimed.store.claimRefreshRun.mockResolvedValueOnce(null);
    expect((await claimed.refresher.tick()).run).toBeNull();
    expect(claimed.startBuild).not.toHaveBeenCalled();
  });

  it('records a failed build start and carries on', async () => {
    const { refresher, startBuild } = setup({
      environments: [
        STANDARD,
        env('one', { baseEnvironmentId: 'x' }),
        env('two', { baseEnvironmentId: 'x' }),
      ],
      revisions: [
        STANDARD_REVISION,
        rev('one', 'r-1', { recipe: { osUpdates: true } }),
        rev('two', 'r-1', { recipe: { osUpdates: true } }),
      ],
      settings: { ...DUE, patchStandard: false },
    });
    startBuild.mockRejectedValueOnce(
      Object.assign(new Error('Unable to start'), { code: 'IMAGE_BUILD_START_FAILED' }),
    );

    const { run } = await refresher.tick();

    expect(run.skipped).toEqual([
      expect.objectContaining({ environmentId: 'one', code: 'IMAGE_BUILD_START_FAILED' }),
    ]);
    expect(run.started).toEqual([expect.objectContaining({ environmentId: 'two' })]);
  });
});

describe('following base updates', () => {
  const registry = (overrides = {}) => ({
    environments: [
      { ...STANDARD, publishedRevisionId: 'r-patched', currentRevisionId: 'r-patched' },
      env('team-base', { updateAvailable: true, ...overrides }),
    ],
    revisions: [rev('team-base', 'r-1')],
    settings: { ...DUE, nextRunAt: null },
  });

  it('rebuilds an environment whose base published a newer revision', async () => {
    const { refresher, cloneOnLatestBase } = setup(registry());

    const { followed } = await refresher.tick();

    expect(followed.started).toEqual([
      { environmentId: 'team-base', revisionId: 'r-new-1', reason: 'latest-base' },
    ]);
    expect(cloneOnLatestBase).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'platform', reason: 'latest-base' }),
    );
  });

  it('does not rebuild for a tool update on the same base', async () => {
    const { refresher, cloneOnLatestBase } = setup({
      ...registry(),
      environments: [STANDARD, env('team-base', { updateAvailable: true })],
    });

    await refresher.tick();

    expect(cloneOnLatestBase).not.toHaveBeenCalled();
  });

  it('respects Auto rebuild off and the deployment setting', async () => {
    const optedOut = setup(registry({ autoRebuild: false }));
    await optedOut.refresher.tick();
    expect(optedOut.cloneOnLatestBase).not.toHaveBeenCalled();

    const disabled = setup({
      ...registry(),
      settings: { ...DUE, nextRunAt: null, rebuildDependents: false },
    });
    await disabled.refresher.tick();
    expect(disabled.cloneOnLatestBase).not.toHaveBeenCalled();
  });
});

describe('following base updates before and after a failure', () => {
  const registry = (settings = { ...DUE, nextRunAt: null }) => ({
    environments: [
      { ...STANDARD, publishedRevisionId: 'r-patched', currentRevisionId: 'r-patched' },
      env('team-base', { updateAvailable: true }),
    ],
    revisions: [rev('team-base', 'r-1')],
    settings,
  });

  it.each([
    ['no settings item', null],
    ['only a Run now request', { nextRunAt: null, pendingRun: null }],
  ])('follows no base before the settings are saved (%s)', async (_label, settings) => {
    const { refresher, cloneOnLatestBase, store } = setup(registry(settings));

    const { followed, run } = await refresher.tick();

    expect(followed).toBeNull();
    expect(run).toBeNull();
    expect(cloneOnLatestBase).not.toHaveBeenCalled();
    expect(store.recordRefreshFollow).not.toHaveBeenCalled();
  });

  it('tries an environment that cannot be built once per base revision, and records it', async () => {
    const { refresher, cloneOnLatestBase, envs, logger, settings } = setup(registry());
    cloneOnLatestBase.mockRejectedValue(
      Object.assign(new Error('Instances compute is not configured'), {
        statusCode: 409,
        code: 'INSTANCES_COMPUTE_NOT_CONFIGURED',
      }),
    );

    const first = await refresher.tick();
    await refresher.tick();
    await refresher.tick();

    expect(cloneOnLatestBase).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const failure = {
      environmentId: 'team-base',
      reason: 'failed',
      code: 'INSTANCES_COMPUTE_NOT_CONFIGURED',
      error: 'Instances compute is not configured',
      baseRevisionId: 'r-patched',
      failedAt: '2026-11-30T03:02:00.000Z',
    };
    expect(first.followed).toEqual({ started: [], skipped: [failure] });
    // Stored once for the Refresh card, not rewritten while nothing changes.
    expect(settings().lastFollow).toEqual({
      completedAt: '2026-11-30T03:02:00.000Z',
      started: [],
      skipped: [failure],
    });

    // A new base revision is tried again, and the stored record follows.
    envs.set('standard', {
      ...envs.get('standard'),
      publishedRevisionId: 'r-patched-2',
      currentRevisionId: 'r-patched-2',
    });
    cloneOnLatestBase.mockImplementation(({ store, environment, actor, reason }) =>
      store.createRevision({ environment, recipe: { base: {} }, createdBy: actor, reason }),
    );
    const retried = await refresher.tick();
    expect(retried.followed.started).toEqual([
      { environmentId: 'team-base', revisionId: 'r-new-1', reason: 'latest-base' },
    ]);
    expect(settings().lastFollow).toMatchObject({ started: retried.followed.started, skipped: [] });
  });
});

describe('publishing refresh revisions', () => {
  const readyRegistry = (revisionOverrides = {}, environmentOverrides = {}) => ({
    environments: [
      env('team-base', { currentRevisionId: 'r-2', status: 'READY', ...environmentOverrides }),
    ],
    revisions: [
      rev('team-base', 'r-1'),
      rev('team-base', 'r-2', {
        status: 'READY',
        createdBy: 'platform',
        reason: 'os-patch',
        ...revisionOverrides,
      }),
    ],
    settings: { ...DUE, nextRunAt: null, publishMode: 'clean' },
  });

  it('publishes a clean refresh revision and flags its dependents', async () => {
    const { refresher, store } = setup(readyRegistry());

    const { published } = await refresher.tick();

    expect(published).toEqual([
      { environmentId: 'team-base', revisionId: 'r-2', reason: 'os-patch' },
    ]);
    expect(store.publishRevision).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'platform' }),
    );
    expect(store.markDependentsUpdateAvailable).toHaveBeenCalledWith('team-base', 'r-2');
  });

  it.each([
    ['an administrator revision', { createdBy: 'admin@example.com' }, {}],
    ['a core update of another environment', { reason: 'core-update' }, {}],
    ['accepted findings', { securityFindingsAcceptedAt: '2026-11-30T03:10:00Z' }, {}],
    ['a superseded attempt', {}, { currentRevisionId: 'r-3' }],
  ])('does not publish %s', async (_label, revisionOverrides, environmentOverrides) => {
    const { refresher, store } = setup(readyRegistry(revisionOverrides, environmentOverrides));

    await refresher.tick();

    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('skips a revision another change published first and carries on', async () => {
    const registry = readyRegistry();
    const { refresher, store } = setup({
      ...registry,
      environments: [
        ...registry.environments,
        env('other', { currentRevisionId: 'r-2', status: 'READY' }),
      ],
      revisions: [
        ...registry.revisions,
        rev('other', 'r-1'),
        rev('other', 'r-2', { status: 'READY', createdBy: 'platform', reason: 'os-patch' }),
      ],
    });
    // The store's error when its publish transaction is cancelled.
    store.publishRevision.mockRejectedValueOnce(
      Object.assign(new Error('Environment publish conflicted with another update'), {
        statusCode: 409,
        code: 'PUBLISH_CONFLICT',
      }),
    );

    const { published } = await refresher.tick();

    expect(store.publishRevision).toHaveBeenCalledTimes(2);
    expect(published).toEqual([{ environmentId: 'other', revisionId: 'r-2', reason: 'os-patch' }]);
  });

  it('publishes nothing when the setting is off', async () => {
    const registry = readyRegistry();
    const { refresher, store } = setup({
      ...registry,
      settings: { ...registry.settings, publishMode: 'off' },
    });

    await refresher.tick();

    expect(store.publishRevision).not.toHaveBeenCalled();
  });
});

const scan = (findings, extra = {}) => ({
  status: 'COMPLETE',
  findings,
  findingsTruncated: false,
  severityCounts: findings.reduce(
    (counts, finding) => ({ ...counts, [finding.severity]: (counts[finding.severity] ?? 0) + 1 }),
    {},
  ),
  ...extra,
});
const finding = (id, packageName, severity = 'HIGH') => ({ id, packageName, severity });

describe('newGatedFindings', () => {
  const baseline = scan([
    finding('CVE-1', 'openssl'),
    finding('CVE-2', 'git'),
    finding('CVE-9', 'zlib', 'MEDIUM'),
  ]);

  it('compares findings, not counts', () => {
    // Fewer findings than the baseline, but one of them is new.
    expect(newGatedFindings(scan([finding('CVE-3', 'expat')]), baseline)).toEqual([
      finding('CVE-3', 'expat'),
    ]);
    expect(newGatedFindings(scan([finding('CVE-1', 'openssl')]), baseline)).toEqual([]);
  });

  it('matches on the package as well as the finding id', () => {
    expect(newGatedFindings(scan([finding('CVE-1', 'git')]), baseline)).toHaveLength(1);
  });

  it('ignores findings below High', () => {
    expect(newGatedFindings(scan([finding('CVE-8', 'curl', 'MEDIUM')]), baseline)).toEqual([]);
  });

  it.each([
    ['a truncated scan', { findingsTruncated: true }],
    ['an incomplete scan', { incomplete: true }],
    ['a scan still in progress', { status: 'IN_PROGRESS' }],
    ['counts the list does not hold', { severityCounts: { HIGH: 5 } }],
    ['a finding with no id', { findings: [{ packageName: 'openssl', severity: 'HIGH' }] }],
  ])('cannot compare %s', (_label, extra) => {
    const partial = scan([finding('CVE-1', 'openssl')], extra);
    expect(newGatedFindings(partial, baseline)).toBeNull();
    expect(newGatedFindings(scan([]), { ...baseline, ...extra })).toBeNull();
  });
});

describe('publishing with no new findings', () => {
  const registry = (findings, settings = {}) => ({
    environments: [env('team-base', { currentRevisionId: 'r-2', status: 'SECURITY_REVIEW' })],
    revisions: [
      rev('team-base', 'r-1', {
        scanFindings: scan([finding('CVE-1', 'openssl'), finding('CVE-2', 'git')]),
      }),
      rev('team-base', 'r-2', {
        status: 'SECURITY_REVIEW',
        createdBy: 'platform',
        reason: 'os-patch',
        scanFindings: scan(findings),
      }),
    ],
    settings: { ...DUE, nextRunAt: null, publishMode: 'known-findings', ...settings },
  });

  it('accepts a revision whose findings are all in the published one', async () => {
    const { refresher, revs } = setup(registry([finding('CVE-1', 'openssl')]));

    const { accepted } = await refresher.tick();

    expect(accepted).toEqual([
      { environmentId: 'team-base', revisionId: 'r-2', baselineRevisionId: 'r-1' },
    ]);
    expect(revs.get('team-base/r-2')).toMatchObject({
      status: 'SECURITY_REVIEW',
      securityFindingsAcceptedBy: 'platform',
      securityFindingsAcceptance: { basis: 'known-findings', baselineRevisionId: 'r-1' },
    });
  });

  it('leaves a revision with a new finding for an administrator', async () => {
    const { refresher, store } = setup(
      registry([finding('CVE-1', 'openssl'), finding('CVE-3', 'expat')]),
    );

    expect((await refresher.tick()).accepted).toEqual([]);
    expect(store.updateRevision).not.toHaveBeenCalled();
  });

  it('carries on with the tick when a comparison fails', async () => {
    const { refresher, store } = setup(registry([finding('CVE-1', 'openssl')]));
    store.updateRevision.mockRejectedValueOnce(new Error('throttled'));

    const result = await refresher.tick();

    expect(result.accepted).toEqual([]);
    expect(result.followed).toEqual({ started: [], skipped: [] });
  });

  it('accepts nothing in the clean mode', async () => {
    const { refresher, store } = setup(
      registry([finding('CVE-1', 'openssl')], { publishMode: 'clean' }),
    );

    expect((await refresher.tick()).accepted).toEqual([]);
    expect(store.updateRevision).not.toHaveBeenCalled();
  });

  it('publishes the accepted revision once it is READY, only against the same baseline', async () => {
    const ready = (baselineRevisionId, publishMode = 'known-findings') => ({
      environments: [env('team-base', { currentRevisionId: 'r-2', status: 'READY' })],
      revisions: [
        rev('team-base', 'r-1'),
        rev('team-base', 'r-2', {
          status: 'READY',
          createdBy: 'platform',
          reason: 'os-patch',
          securityFindingsAcceptedAt: '2026-11-30T03:10:00Z',
          securityFindingsAcceptedBy: 'platform',
          securityFindingsAcceptance: {
            basis: 'known-findings',
            baselineRevisionId,
            scanEvaluatedAt: null,
          },
        }),
      ],
      settings: { ...DUE, nextRunAt: null, publishMode },
    });

    const same = setup(ready('r-1'));
    expect((await same.refresher.tick()).published).toEqual([
      { environmentId: 'team-base', revisionId: 'r-2', reason: 'os-patch' },
    ]);

    const moved = setup(ready('r-0'));
    await moved.refresher.tick();
    expect(moved.store.publishRevision).not.toHaveBeenCalled();

    const clean = setup(ready('r-1', 'clean'));
    await clean.refresher.tick();
    expect(clean.store.publishRevision).not.toHaveBeenCalled();
  });
});

describe('announcing a revision that needs review', () => {
  const registry = (revisionOverrides = {}, settings = {}) => ({
    environments: [
      env('team-base', { name: 'Team Base', currentRevisionId: 'r-2', status: 'SECURITY_REVIEW' }),
    ],
    revisions: [
      rev('team-base', 'r-1', { scanFindings: scan([finding('CVE-1', 'openssl')]) }),
      rev('team-base', 'r-2', {
        status: 'SECURITY_REVIEW',
        createdBy: 'platform',
        reason: 'os-patch',
        scanFindings: scan([finding('CVE-1', 'openssl'), finding('CVE-3', 'expat')]),
        ...revisionOverrides,
      }),
    ],
    settings: { ...DUE, nextRunAt: null, publishMode: 'known-findings', ...settings },
  });

  it('sends the new findings once, and records that it did', async () => {
    const notify = vi.fn(async () => true);
    const { refresher, revs } = setup(registry(), undefined, { notify });

    const first = await refresher.tick();

    expect(first.reviewNotified).toEqual([{ environmentId: 'team-base', revisionId: 'r-2' }]);
    expect(notify).toHaveBeenCalledWith(
      'environment.review_needed',
      expect.objectContaining({
        eventId: 'team-base:r-2:review',
        environmentName: 'Team Base',
        baselineRevisionId: 'r-1',
        publishMode: 'known-findings',
        newFindings: [{ id: 'CVE-3', packageName: 'expat', severity: 'HIGH' }],
        newFindingCount: 1,
      }),
    );
    expect(revs.get('team-base/r-2').reviewNotifiedAt).toBeTruthy();

    await refresher.tick();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('tries again on the next tick when the event was not sent', async () => {
    const notify = vi.fn(async () => false);
    const { refresher, revs } = setup(registry(), undefined, { notify });

    await refresher.tick();
    await refresher.tick();

    expect(notify).toHaveBeenCalledTimes(2);
    expect(revs.get('team-base/r-2').reviewNotifiedAt).toBeUndefined();
  });

  it('sends null findings when the scans cannot be compared', async () => {
    const notify = vi.fn(async () => true);
    const { refresher } = setup(
      registry({ scanFindings: scan([finding('CVE-3', 'expat')], { findingsTruncated: true }) }),
      undefined,
      { notify },
    );

    await refresher.tick();

    expect(notify.mock.calls[0][1]).toMatchObject({ newFindings: null, newFindingCount: null });
  });

  it('does not announce a revision it accepted, or an administrator revision', async () => {
    const notify = vi.fn(async () => true);
    const accepted = setup(
      registry({ scanFindings: scan([finding('CVE-1', 'openssl')]) }),
      undefined,
      { notify },
    );
    await accepted.refresher.tick();

    const manual = setup(registry({ createdBy: 'admin@example.com' }), undefined, { notify });
    await manual.refresher.tick();

    expect(notify).not.toHaveBeenCalled();
  });
});

describe('a core update a deployment staged', () => {
  const PUBLISHED_SCAN = scan([finding('CVE-1', 'openssl')]);
  const registry = (coreScan, publishMode = 'clean', settings = {}) => ({
    environments: [
      { ...STANDARD, currentRevisionId: 'core-2-bbbb', status: 'UPDATE_AVAILABLE' },
      env('team-base', { autoRebuild: true }),
    ],
    revisions: [
      { ...STANDARD_REVISION, scanFindings: PUBLISHED_SCAN },
      rev('standard', 'core-2-bbbb', {
        status: 'READY',
        createdBy: 'platform',
        reason: 'core-update',
        ...(coreScan === undefined ? {} : { scanFindings: coreScan }),
      }),
      rev('team-base', 'r-1'),
    ],
    settings: { ...DUE, nextRunAt: null, publishMode, ...settings },
  });

  it('is published when its scan is clean, and its dependents follow in the same tick', async () => {
    const { refresher, store, envs } = setup(registry(scan([])));

    const { published, followed } = await refresher.tick();

    expect(published).toEqual([
      { environmentId: 'standard', revisionId: 'core-2-bbbb', reason: 'core-update' },
    ]);
    expect(store.publishRevision).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'platform' }),
    );
    expect(envs.get('standard').publishedRevisionId).toBe('core-2-bbbb');
    expect(followed.started).toEqual([
      { environmentId: 'team-base', revisionId: 'r-new-1', reason: 'latest-base' },
    ]);
  });

  it('is held in security review when its scan has findings in the clean mode', async () => {
    const { refresher, store, revs, envs } = setup(registry(PUBLISHED_SCAN));

    expect((await refresher.tick()).published).toEqual([]);
    expect(store.publishRevision).not.toHaveBeenCalled();
    // The check stage, as for a built revision the scan gate holds.
    expect(revs.get('standard/core-2-bbbb').status).toBe('SECURITY_REVIEW');
    expect(envs.get('standard').status).toBe('SECURITY_REVIEW');
  });

  it('is accepted, returned to READY by the status poll, and then published', async () => {
    const fake = setup(registry(PUBLISHED_SCAN, 'known-findings'));
    const controlClient = { send: vi.fn() };

    const first = await fake.refresher.tick();
    expect(first.published).toEqual([]);
    expect(fake.revs.get('standard/core-2-bbbb')).toMatchObject({
      status: 'SECURITY_REVIEW',
      securityFindingsAcceptedBy: 'platform',
      securityFindingsAcceptance: { basis: 'known-findings', baselineRevisionId: 'core-1' },
    });

    await pollStatus(fake.store, controlClient);
    expect(fake.revs.get('standard/core-2-bbbb').status).toBe('READY');
    expect(fake.envs.get('standard').status).toBe('READY');
    // It already runs on the core runtime: no second runtime is created.
    expect(controlClient.send).not.toHaveBeenCalled();

    const { published } = await fake.refresher.tick();
    expect(published).toEqual([expect.objectContaining({ revisionId: 'core-2-bbbb' })]);
    expect(fake.revs.get('standard/core-2-bbbb').status).toBe('PUBLISHED');
  });

  it("returns to READY without a new runtime on an administrator's acceptance", async () => {
    const fake = setup(registry(PUBLISHED_SCAN));
    const controlClient = { send: vi.fn() };
    await fake.refresher.tick();
    expect(fake.revs.get('standard/core-2-bbbb').status).toBe('SECURITY_REVIEW');

    // What the acknowledge API records.
    await fake.store.updateRevision(
      'standard',
      'core-2-bbbb',
      {
        securityFindingsAcceptedAt: '2026-11-30T03:05:00.000Z',
        securityFindingsAcceptedBy: 'admin@example.com',
      },
      { fromStatus: 'SECURITY_REVIEW' },
    );
    await pollStatus(fake.store, controlClient);

    expect(fake.revs.get('standard/core-2-bbbb')).toMatchObject({
      status: 'READY',
      securityFindingsAcceptedBy: 'admin@example.com',
    });
    expect(fake.envs.get('standard').status).toBe('READY');
    expect(controlClient.send).not.toHaveBeenCalled();
    // An administrator's acceptance is published by an administrator.
    await fake.refresher.tick();
    expect(fake.store.publishRevision).not.toHaveBeenCalled();
    expect(fake.revs.get('standard/core-2-bbbb').status).toBe('READY');
  });

  it("brings Standard's status in line on the next tick when it could not be set", async () => {
    const { refresher, store, revs, envs } = setup(registry(PUBLISHED_SCAN));
    store.updateEnvironment.mockRejectedValueOnce(new Error('throttled'));

    const first = await refresher.tick();
    expect(first.held).toEqual([{ environmentId: 'standard', revisionId: 'core-2-bbbb' }]);
    expect(revs.get('standard/core-2-bbbb').status).toBe('SECURITY_REVIEW');
    expect(envs.get('standard').status).toBe('UPDATE_AVAILABLE');

    const second = await refresher.tick();
    expect(second.held).toEqual([]);
    expect(envs.get('standard').status).toBe('SECURITY_REVIEW');
  });

  it('returns Standard to READY with its accepted core update if the poll could not', async () => {
    const accepted = registry(PUBLISHED_SCAN);
    accepted.environments[0] = { ...accepted.environments[0], status: 'SECURITY_REVIEW' };
    Object.assign(accepted.revisions[1], {
      securityFindingsAcceptedAt: '2026-11-30T03:05:00.000Z',
      securityFindingsAcceptedBy: 'admin@example.com',
    });
    const { refresher, envs } = setup(accepted);

    await refresher.tick();

    expect(envs.get('standard').status).toBe('READY');
  });

  it('does not report a core update another writer moved first as held', async () => {
    const { refresher, store, envs } = setup(registry(PUBLISHED_SCAN));
    store.updateRevision.mockRejectedValueOnce(
      Object.assign(new Error('stale'), { name: 'ConditionalCheckFailedException' }),
    );

    const { held } = await refresher.tick();

    expect(held).toEqual([]);
    expect(envs.get('standard').status).toBe('UPDATE_AVAILABLE');
  });

  it('is held again when a rescan withdraws the platform acceptance', async () => {
    // As the store leaves a platform-accepted core update whose scan changed.
    const rescanned = registry(
      scan([finding('CVE-1', 'openssl'), finding('CVE-7', 'curl')]),
      'known-findings',
    );
    Object.assign(rescanned.revisions[1], {
      securityFindingsAcceptedAt: null,
      securityFindingsAcceptedBy: null,
      securityFindingsAcceptance: null,
    });
    const { refresher, store, revs, envs } = setup(rescanned);

    await refresher.tick();

    expect(revs.get('standard/core-2-bbbb').status).toBe('SECURITY_REVIEW');
    expect(envs.get('standard').status).toBe('SECURITY_REVIEW');
    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('keeps an administrator acceptance through later ticks', async () => {
    const accepted = registry(PUBLISHED_SCAN, 'known-findings');
    Object.assign(accepted.revisions[1], {
      securityFindingsAcceptedAt: '2026-11-30T03:05:00.000Z',
      securityFindingsAcceptedBy: 'admin@example.com',
    });
    const { refresher, store, revs } = setup(accepted);

    await refresher.tick();

    expect(revs.get('standard/core-2-bbbb').status).toBe('READY');
    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('is not held when it is no longer the current revision', async () => {
    const superseded = registry(PUBLISHED_SCAN);
    superseded.environments[0] = { ...superseded.environments[0], currentRevisionId: 'core-1' };
    const { refresher, revs } = setup(superseded);

    await refresher.tick();

    expect(revs.get('standard/core-2-bbbb').status).toBe('READY');
  });

  it('waits for an administrator on a new finding', async () => {
    const { refresher, store, revs } = setup(
      registry(scan([finding('CVE-1', 'openssl'), finding('CVE-7', 'curl')]), 'known-findings'),
    );

    expect((await refresher.tick()).published).toEqual([]);
    expect(store.publishRevision).not.toHaveBeenCalled();
    expect(revs.get('standard/core-2-bbbb')).toMatchObject({ status: 'SECURITY_REVIEW' });
    expect(revs.get('standard/core-2-bbbb').securityFindingsAcceptedAt).toBeUndefined();
  });

  it('reads the scan again while it has none, and publishes once it is clean', async () => {
    const rescanCoreUpdate = vi.fn().mockResolvedValueOnce(null);
    const { refresher, store, revs } = setup(registry(null), undefined, { rescanCoreUpdate });

    expect((await refresher.tick()).published).toEqual([]);
    // Unscanned, it stays READY and is not published.
    expect(revs.get('standard/core-2-bbbb').status).toBe('READY');
    rescanCoreUpdate.mockImplementationOnce(async () => {
      const updated = { ...revs.get('standard/core-2-bbbb'), scanFindings: scan([]) };
      revs.set('standard/core-2-bbbb', updated);
      return { revision: updated, scanUnavailable: null };
    });
    expect((await refresher.tick()).published).toEqual([
      expect.objectContaining({ revisionId: 'core-2-bbbb' }),
    ]);
    expect(rescanCoreUpdate).toHaveBeenCalledTimes(2);
    expect(store.publishRevision).toHaveBeenCalledTimes(1);
  });

  // An enhanced scan reports ACTIVE before all its findings reach ECR.
  const unsettled = (findings) => ({
    ...scan(findings),
    status: 'ACTIVE',
    incomplete: false,
    settled: false,
  });

  it.each([
    ['clean', []],
    ['known-findings', [finding('CVE-1', 'openssl')]],
  ])(
    'is neither published nor accepted in the %s mode on an enhanced scan that has not settled',
    async (publishMode, findings) => {
      const rescanCoreUpdate = vi.fn(async () => null);
      const { refresher, store, revs } = setup(
        registry(unsettled(findings), publishMode),
        undefined,
        { rescanCoreUpdate },
      );

      const { published, held, accepted } = await refresher.tick();

      expect(published).toEqual([]);
      expect(held).toEqual([]);
      expect(accepted).toEqual([]);
      expect(store.publishRevision).not.toHaveBeenCalled();
      expect(revs.get('standard/core-2-bbbb').status).toBe('READY');
      // Read again until it has settled.
      expect(rescanCoreUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it('is published once its enhanced scan has settled clean', async () => {
    const rescanCoreUpdate = vi.fn(async () => null);
    const { refresher } = setup(registry({ ...unsettled([]), settled: true }), undefined, {
      rescanCoreUpdate,
    });

    const { published } = await refresher.tick();

    expect(published).toEqual([expect.objectContaining({ revisionId: 'core-2-bbbb' })]);
    expect(rescanCoreUpdate).not.toHaveBeenCalled();
  });

  it('is replaced by the patch run when its image scan cannot run', async () => {
    const rescanCoreUpdate = vi.fn(async () => ({ revision: null, scanUnavailable: 'FAILED' }));
    const { refresher, store, createStandardPatchRevision } = setup(
      registry(null, 'clean', { nextRunAt: DUE.nextRunAt }),
      undefined,
      { rescanCoreUpdate },
    );

    const { run, published, held } = await refresher.tick();

    expect(published).toEqual([]);
    expect(held).toEqual([]);
    expect(store.publishRevision).not.toHaveBeenCalled();
    expect(createStandardPatchRevision).toHaveBeenCalledTimes(1);
    expect(run.started).toEqual([
      expect.objectContaining({ environmentId: 'standard', reason: 'os-patch' }),
    ]);
  });

  it('keeps Standard busy while its core update scan is only pending', async () => {
    const rescanCoreUpdate = vi.fn(async () => ({ revision: null, scanUnavailable: null }));
    const { refresher, createStandardPatchRevision } = setup(
      registry(null, 'clean', { nextRunAt: DUE.nextRunAt }),
      undefined,
      { rescanCoreUpdate },
    );

    const { run } = await refresher.tick();

    expect(createStandardPatchRevision).not.toHaveBeenCalled();
    expect(run.skipped).toEqual([{ environmentId: 'standard', reason: 'busy' }]);
  });

  it('stays an administrator decision with the publish mode off', async () => {
    const { refresher, store } = setup(registry(scan([]), 'off'));

    await refresher.tick();

    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('is announced once while it waits for review, as a refresh revision is', async () => {
    const notify = vi.fn(async () => true);
    const { refresher, revs } = setup(
      registry(scan([finding('CVE-1', 'openssl'), finding('CVE-7', 'curl')]), 'known-findings'),
      undefined,
      { notify },
    );

    const first = await refresher.tick();
    await refresher.tick();

    expect(first.reviewNotified).toEqual([
      { environmentId: 'standard', revisionId: 'core-2-bbbb' },
    ]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      'environment.review_needed',
      expect.objectContaining({
        eventId: 'standard:core-2-bbbb:review',
        environmentId: 'standard',
        revisionId: 'core-2-bbbb',
        reason: 'core-update',
        baselineRevisionId: 'core-1',
        publishMode: 'known-findings',
        newFindings: [{ id: 'CVE-7', packageName: 'curl', severity: 'HIGH' }],
        newFindingCount: 1,
      }),
    );
    expect(revs.get('standard/core-2-bbbb')).toMatchObject({ status: 'SECURITY_REVIEW' });
    expect(revs.get('standard/core-2-bbbb').reviewNotifiedAt).toBeTruthy();
  });

  it.each(['off', 'clean'])(
    'is announced with findings in the %s publish mode, and not when clean',
    async (publishMode) => {
      const notify = vi.fn(async () => true);
      const gated = setup(registry(PUBLISHED_SCAN, publishMode), undefined, { notify });
      await gated.refresher.tick();
      expect(notify).toHaveBeenCalledTimes(1);

      notify.mockClear();
      const clean = setup(registry(scan([]), publishMode), undefined, { notify });
      await clean.refresher.tick();
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it('is accepted as the platform when its findings are known, and not announced', async () => {
    const notify = vi.fn(async () => true);
    const { refresher } = setup(registry(PUBLISHED_SCAN, 'known-findings'), undefined, {
      notify,
    });

    const { accepted } = await refresher.tick();

    expect(accepted).toEqual([
      { environmentId: 'standard', revisionId: 'core-2-bbbb', baselineRevisionId: 'core-1' },
    ]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('rebuilds its dependents only as the refresh settings allow', async () => {
    const off = setup(registry(scan([]), 'clean', { rebuildDependents: false }));
    expect((await off.refresher.tick()).followed).toBeNull();
    expect(off.cloneOnLatestBase).not.toHaveBeenCalled();
    expect(off.envs.get('team-base').updateAvailable).toBe(true);

    const unsaved = setup(registry(scan([]), 'clean', { updatedAt: undefined }));
    expect((await unsaved.refresher.tick()).followed).toBeNull();
    expect(unsaved.cloneOnLatestBase).not.toHaveBeenCalled();

    const optedOut = setup(registry(scan([])));
    optedOut.envs.set('team-base', { ...optedOut.envs.get('team-base'), autoRebuild: false });
    expect((await optedOut.refresher.tick()).followed.started).toEqual([]);
    expect(optedOut.cloneOnLatestBase).not.toHaveBeenCalled();
  });

  it('is recorded once as a run the deployment started', async () => {
    const staged = registry(null, 'off');
    staged.revisions[1].createdAt = '2026-11-30T02:55:00.000Z';
    const { refresher, store, settings } = setup(staged);

    const { deployment } = await refresher.tick();
    await refresher.tick();

    expect(deployment).toMatchObject({ trigger: 'deployment', requestedBy: 'platform' });
    expect(settings().lastRun).toEqual({
      runId: 'run-1',
      trigger: 'deployment',
      requestedBy: 'platform',
      startedAt: '2026-11-30T02:55:00.000Z',
      completedAt: '2026-11-30T02:55:00.000Z',
      started: [{ environmentId: 'standard', revisionId: 'core-2-bbbb', reason: 'core-update' }],
      skipped: [],
    });
    expect(store.recordRefreshRun).toHaveBeenCalledTimes(1);
  });

  it('is not recorded again after a later run, or once published', async () => {
    const staged = registry(null, 'off', {
      lastRun: { runId: 'run-0', trigger: 'schedule', startedAt: '2026-11-30T03:00:00.000Z' },
    });
    staged.revisions[1].createdAt = '2026-11-29T02:55:00.000Z';
    const later = setup(staged);
    expect((await later.refresher.tick()).deployment).toBeNull();

    const published = registry(null, 'off');
    published.environments[0] = { ...STANDARD, currentRevisionId: 'core-1' };
    const done = setup(published);
    expect((await done.refresher.tick()).deployment).toBeNull();
    expect(done.store.recordRefreshRun).not.toHaveBeenCalled();
  });
});

describe('refresh and an administrator saving a draft at the same time', () => {
  // The administrator's save lands after the refresh found the environment
  // idle and before its own write.
  const saveDraftFirst = (envs, environmentId) =>
    envs.set(environmentId, {
      ...envs.get(environmentId),
      currentRevisionId: 'r-admin',
      status: 'DRAFT',
    });

  it('keeps the draft current and skips the environment in the run', async () => {
    const { refresher, envs, cloneOnLatestBase } = setup({
      environments: [STANDARD, env('team-base', { baseEnvironmentId: 'other' })],
      revisions: [STANDARD_REVISION, rev('team-base', 'r-1', { recipe: { osUpdates: true } })],
      settings: { ...DUE, patchStandard: false },
    });
    const clone = cloneOnLatestBase.getMockImplementation();
    cloneOnLatestBase.mockImplementationOnce((args) => {
      saveDraftFirst(envs, 'team-base');
      return clone(args);
    });

    const { run } = await refresher.tick();

    expect(cloneOnLatestBase).toHaveBeenCalledWith(
      expect.objectContaining({ expectedCurrentRevisionId: 'r-1' }),
    );
    expect(run.started).toEqual([]);
    expect(run.skipped).toEqual([{ environmentId: 'team-base', reason: 'busy' }]);
    expect(envs.get('team-base').currentRevisionId).toBe('r-admin');
  });

  it('does not remember a base follow that lost to a draft as a failure', async () => {
    const registry = {
      environments: [
        { ...STANDARD, currentRevisionId: 'core-2', publishedRevisionId: 'core-2' },
        env('team', { updateAvailable: true }),
      ],
      revisions: [rev('standard', 'core-2'), rev('team', 'r-1')],
      settings: { ...DUE, nextRunAt: null },
    };
    const { refresher, envs, cloneOnLatestBase, settings } = setup(registry);
    const clone = cloneOnLatestBase.getMockImplementation();
    cloneOnLatestBase.mockImplementationOnce((args) => {
      saveDraftFirst(envs, 'team');
      return clone(args);
    });

    const { followed } = await refresher.tick();

    expect(followed).toEqual({ started: [], skipped: [] });
    expect(settings().lastFollow).toBeUndefined();
    expect(envs.get('team').currentRevisionId).toBe('r-admin');
  });

  it('does not publish over a draft saved after the check', async () => {
    const { refresher, store, envs } = setup({
      environments: [env('team-base', { currentRevisionId: 'r-2', status: 'READY' })],
      revisions: [
        rev('team-base', 'r-1'),
        rev('team-base', 'r-2', { status: 'READY', createdBy: 'platform', reason: 'os-patch' }),
      ],
      settings: { ...DUE, nextRunAt: null, publishMode: 'clean' },
    });
    const publish = store.publishRevision.getMockImplementation();
    store.publishRevision.mockImplementationOnce((args) => {
      saveDraftFirst(envs, 'team-base');
      return publish(args);
    });

    const { published } = await refresher.tick();

    expect(store.publishRevision).toHaveBeenCalledWith(
      expect.objectContaining({ expectedCurrentRevisionId: 'r-2', expectedScanEvaluatedAt: null }),
    );
    expect(published).toEqual([]);
    expect(envs.get('team-base')).toMatchObject({
      currentRevisionId: 'r-admin',
      publishedRevisionId: 'r-1',
    });
  });
});

describe('a platform acceptance and the scan it was made on', () => {
  const FIRST = scan([finding('CVE-1', 'openssl')], { evaluatedAt: '2026-11-30T03:00:00.000Z' });
  const RESCAN = scan([finding('CVE-1', 'openssl'), finding('CVE-7', 'curl')], {
    evaluatedAt: '2026-11-30T03:01:00.000Z',
  });
  const registry = (revisionOverrides = {}) => ({
    environments: [env('team-base', { currentRevisionId: 'r-2', status: 'SECURITY_REVIEW' })],
    revisions: [
      rev('team-base', 'r-1', { scanFindings: scan([finding('CVE-1', 'openssl')]) }),
      rev('team-base', 'r-2', {
        status: 'SECURITY_REVIEW',
        createdBy: 'platform',
        reason: 'os-patch',
        scanFindings: FIRST,
        ...revisionOverrides,
      }),
    ],
    settings: { ...DUE, nextRunAt: null, publishMode: 'known-findings' },
  });

  it('records the scan it accepted', async () => {
    const { refresher, revs } = setup(registry());

    await refresher.tick();

    expect(revs.get('team-base/r-2').securityFindingsAcceptance).toEqual({
      basis: 'known-findings',
      baselineRevisionId: 'r-1',
      scanEvaluatedAt: FIRST.evaluatedAt,
    });
  });

  it('accepts nothing when a rescan lands between the comparison and the write', async () => {
    const { refresher, store, revs } = setup(registry());
    const update = store.updateRevision.getMockImplementation();
    store.updateRevision.mockImplementationOnce((...args) => {
      revs.set('team-base/r-2', { ...revs.get('team-base/r-2'), scanFindings: RESCAN });
      return update(...args);
    });

    const { accepted } = await refresher.tick();

    expect(accepted).toEqual([]);
    expect(revs.get('team-base/r-2').securityFindingsAcceptedAt).toBeUndefined();
  });

  it('does not publish an accepted revision whose scan changed since', async () => {
    const { refresher, store } = setup(
      registry({
        status: 'READY',
        scanFindings: RESCAN,
        securityFindingsAcceptedAt: '2026-11-30T03:00:30.000Z',
        securityFindingsAcceptedBy: 'platform',
        securityFindingsAcceptance: {
          basis: 'known-findings',
          baselineRevisionId: 'r-1',
          scanEvaluatedAt: FIRST.evaluatedAt,
        },
      }),
    );

    expect((await refresher.tick()).published).toEqual([]);
    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('does not publish when a rescan lands just before the publication', async () => {
    const { refresher, store, revs } = setup(
      registry({
        status: 'READY',
        securityFindingsAcceptedAt: '2026-11-30T03:00:30.000Z',
        securityFindingsAcceptedBy: 'platform',
        securityFindingsAcceptance: {
          basis: 'known-findings',
          baselineRevisionId: 'r-1',
          scanEvaluatedAt: FIRST.evaluatedAt,
        },
      }),
    );
    const publish = store.publishRevision.getMockImplementation();
    store.publishRevision.mockImplementationOnce((args) => {
      revs.set('team-base/r-2', { ...revs.get('team-base/r-2'), scanFindings: RESCAN });
      return publish(args);
    });

    expect((await refresher.tick()).published).toEqual([]);
    expect(store.publishRevision).toHaveBeenCalledWith(
      expect.objectContaining({ expectedScanEvaluatedAt: FIRST.evaluatedAt }),
    );
    expect(revs.get('team-base/r-2').status).toBe('READY');
  });
});

describe('an interrupted refresh run', () => {
  const at = (iso) => new Date(iso);
  // A second invocation over the same registry, later.
  const laterRefresher = (fake, now) =>
    createRefresher({
      store: fake.store,
      startBuild: fake.startBuild,
      cloneOnLatestBase: fake.cloneOnLatestBase,
      createStandardPatchRevision: fake.createStandardPatchRevision,
      logger: fake.logger,
      now: () => now,
      ids: () => 'run-2',
    });

  it('is taken over once its claim lapses, and not repeated while it is live', async () => {
    const fake = setup({
      environments: [STANDARD],
      revisions: [STANDARD_REVISION],
      settings: DUE,
    });
    // The invocation stops right after claiming the run, before any build starts.
    const claim = fake.store.claimRefreshRun.getMockImplementation();
    fake.store.claimRefreshRun.mockImplementationOnce(async (args) => {
      const claimed = await claim(args);
      fake.store.getEnvironment.mockRejectedValueOnce(new Error('throttled'));
      return claimed;
    });

    await expect(fake.refresher.tick()).rejects.toThrow('throttled');
    expect(fake.settings()).toMatchObject({
      nextRunAt: '2026-12-07T03:00:00.000Z',
      activeRun: { runId: 'run-1', trigger: 'schedule', leaseUntil: '2026-11-30T03:07:00.000Z' },
    });

    // Still within the lease: another invocation may be finishing it.
    const live = await laterRefresher(fake, at('2026-11-30T03:05:00Z')).tick();
    expect(live.run).toBeNull();
    expect(fake.startBuild).not.toHaveBeenCalled();

    const resumed = await laterRefresher(fake, at('2026-11-30T03:08:00Z')).tick();
    expect(resumed.run).toMatchObject({
      runId: 'run-1',
      trigger: 'schedule',
      resumed: true,
      started: [expect.objectContaining({ environmentId: 'standard', reason: 'os-patch' })],
    });
    expect(fake.settings().activeRun).toBeUndefined();
    expect(fake.settings().lastRun.runId).toBe('run-1');
    expect(fake.settings().nextRunAt).toBe('2026-12-07T03:00:00.000Z');
  });

  it('replaces a refresh draft whose build never started', async () => {
    const abandoned = (createdAt) => ({
      environments: [{ ...STANDARD, currentRevisionId: 'r-stuck', status: 'DRAFT' }],
      revisions: [
        STANDARD_REVISION,
        rev('standard', 'r-stuck', {
          status: 'DRAFT',
          createdBy: 'platform',
          reason: 'os-patch',
          createdAt,
        }),
      ],
      settings: DUE,
    });

    const stale = setup(abandoned('2026-11-30T02:50:00.000Z'));
    const { run } = await stale.refresher.tick();
    expect(run.started).toEqual([expect.objectContaining({ environmentId: 'standard' })]);

    // One a build may still be starting from is left alone.
    const fresh = setup(abandoned('2026-11-30T03:01:00.000Z'));
    expect((await fresh.refresher.tick()).run.skipped).toEqual([
      { environmentId: 'standard', reason: 'busy' },
    ]);
  });
});
