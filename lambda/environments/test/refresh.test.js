import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REFRESH_SETTINGS,
  createRefresher,
  newGatedFindings,
  nextScheduledRun,
  normalizeRefreshSettings,
  refreshSettingsView,
} from '../refresh.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('refresh settings', () => {
  it('fills in defaults for omitted fields', () => {
    expect(normalizeRefreshSettings({})).toEqual({
      schedule: { ...DEFAULT_REFRESH_SETTINGS.schedule },
      patchStandard: true,
      rebuildDependents: true,
      publishMode: 'off',
    });
  });

  it('reads the earlier publishWhenClean flag as a publish mode', () => {
    expect(normalizeRefreshSettings({ publishWhenClean: true }).publishMode).toBe('clean');
    expect(refreshSettingsView({ publishWhenClean: true }).publishMode).toBe('clean');
    expect(refreshSettingsView({ publishWhenClean: false }).publishMode).toBe('off');
    expect(refreshSettingsView({ publishMode: 'known-findings' }).publishMode).toBe(
      'known-findings',
    );
  });

  it.each([
    [{ schedule: { frequency: 'hourly' } }, 'schedule.frequency'],
    [{ schedule: { day: 7 } }, 'schedule.day'],
    [{ schedule: { time: '25:00' } }, 'schedule.time'],
    [{ schedule: { timeZone: 'Mars/Olympus' } }, 'schedule.timeZone'],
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
const createFakeStore = ({ environments = [], revisions = [], settings = null } = {}) => {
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
    createRevision: async ({ environment, recipe, createdBy, reason }) => {
      counter += 1;
      const revision = {
        environmentId: environment.environmentId,
        revisionId: `r-new-${counter}`,
        status: 'DRAFT',
        recipe,
        createdBy,
        reason,
      };
      revs.set(`${environment.environmentId}/${revision.revisionId}`, revision);
      envs.set(environment.environmentId, {
        ...envs.get(environment.environmentId),
        currentRevisionId: revision.revisionId,
        status: 'DRAFT',
      });
      return revision;
    },
    updateRevision: vi.fn(async (environmentId, revisionId, patch, { fromStatus } = {}) => {
      const key = `${environmentId}/${revisionId}`;
      const current = revs.get(key);
      if (fromStatus && current.status !== fromStatus) {
        throw Object.assign(new Error('stale'), { name: 'ConditionalCheckFailedException' });
      }
      revs.set(key, { ...current, ...patch });
      return revs.get(key);
    }),
    publishRevision: vi.fn(async ({ environment, revision }) => {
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
    }),
    markDependentsUpdateAvailable: vi.fn(async () => []),
    getRefreshSettings: vi.fn(async () => stored),
    claimRefreshRun: vi.fn(async ({ expectedNextRunAt, nextRunAt }) => {
      if (stored?.nextRunAt !== expectedNextRunAt) return null;
      const pendingRun = stored.pendingRun ?? null;
      stored = { ...stored, nextRunAt, pendingRun: undefined };
      return { pendingRun };
    }),
    recordRefreshRun: vi.fn(async (run) => {
      stored = { ...stored, lastRun: run };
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

const setup = (registry, now = new Date('2026-11-30T03:02:00Z')) => {
  const fake = createFakeStore(registry);
  const startBuild = vi.fn(async ({ revision }) => ({ revision }));
  const cloneOnLatestBase = vi.fn(({ store, environment, actor, reason }) =>
    store.createRevision({ environment, recipe: { base: {} }, createdBy: actor, reason }),
  );
  const createStandardPatchRevision = vi.fn(({ store, actor }) =>
    store.createRevision({
      environment: fake.envs.get('standard'),
      recipe: { osUpdates: true },
      createdBy: actor,
      reason: 'os-patch',
    }),
  );
  const refresher = createRefresher({
    store: fake.store,
    startBuild,
    cloneOnLatestBase,
    createStandardPatchRevision,
    logger: { info: vi.fn(), warn: vi.fn() },
    now: () => now,
    ids: () => 'run-1',
  });
  return { ...fake, refresher, startBuild, cloneOnLatestBase, createStandardPatchRevision };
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
  publishWhenClean: false,
  nextRunAt: '2026-11-30T03:00:00.000Z',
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

  it('patches Standard over a staged core update', async () => {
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

    await refresher.tick();

    expect(createStandardPatchRevision).toHaveBeenCalledTimes(1);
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
    settings: { ...DUE, nextRunAt: null, publishWhenClean: true },
  });

  it('publishes a clean refresh revision and flags its dependents', async () => {
    const { refresher, store } = setup(readyRegistry());

    const { published } = await refresher.tick();

    expect(published).toEqual([{ environmentId: 'team-base', revisionId: 'r-2' }]);
    expect(store.publishRevision).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'platform' }),
    );
    expect(store.markDependentsUpdateAvailable).toHaveBeenCalledWith('team-base', 'r-2');
  });

  it.each([
    ['an administrator revision', { createdBy: 'admin@example.com' }, {}],
    ['a staged core update', { reason: 'core-update' }, {}],
    ['accepted findings', { securityFindingsAcceptedAt: '2026-11-30T03:10:00Z' }, {}],
    ['a superseded attempt', {}, { currentRevisionId: 'r-3' }],
  ])('does not publish %s', async (_label, revisionOverrides, environmentOverrides) => {
    const { refresher, store } = setup(readyRegistry(revisionOverrides, environmentOverrides));

    await refresher.tick();

    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('publishes nothing when the setting is off', async () => {
    const registry = readyRegistry();
    const { refresher, store } = setup({
      ...registry,
      settings: { ...registry.settings, publishWhenClean: false },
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
          securityFindingsAcceptance: { basis: 'known-findings', baselineRevisionId },
        }),
      ],
      settings: { ...DUE, nextRunAt: null, publishMode },
    });

    const same = setup(ready('r-1'));
    expect((await same.refresher.tick()).published).toEqual([
      { environmentId: 'team-base', revisionId: 'r-2' },
    ]);

    const moved = setup(ready('r-0'));
    await moved.refresher.tick();
    expect(moved.store.publishRevision).not.toHaveBeenCalled();

    const clean = setup(ready('r-1', 'clean'));
    await clean.refresher.tick();
    expect(clean.store.publishRevision).not.toHaveBeenCalled();
  });
});
