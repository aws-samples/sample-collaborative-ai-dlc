import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('@/services/api', () => ({ api: { get: vi.fn(() => new Promise(() => {})) } }));
const chunk = vi.hoisted(() => vi.fn());
vi.mock('./settingsTabs', () => ({ preloadSettingsTab: chunk }));

import { queryClient, type QueryKey } from './queryClient';
import { afterQueriesSettle } from './prefetch';
import * as prefetchScheduler from './prefetch';
import {
  ADMIN_TABS,
  SIBLING_CAP,
  adminSettingsTarget,
  prefetchSettingsTab,
  scheduleSettingsSiblings,
  settingsPrimary,
  settingsSiblingQueries,
  settingsTabQueries,
  type SettingsTarget,
} from './settingsPrefetch';
import { adminUsersQuery, trackerProvidersQuery } from './settingsQueries';
import type { AdminUser } from '@/services/adminUsers';

const admin = { isPlatformAdmin: true };
const member = { isPlatformAdmin: false };
const keys = (queries: { queryKey: QueryKey }[]) => queries.map((query) => query.queryKey);
const adminTab = (tab: string, subtab?: string): SettingsTarget =>
  adminSettingsTarget(new URLSearchParams({ tab, ...(subtab ? { subtab } : {}) }));

const everyTarget: SettingsTarget[] = [
  ...ADMIN_TABS.map((tab) => adminTab(tab)),
  adminTab('environments', 'tools'),
  { page: 'account' },
];

let prefetch: MockInstance<typeof prefetchScheduler.prefetchQuery>;
beforeEach(() => {
  queryClient.clear();
  chunk.mockReset();
  prefetch = vi.spyOn(prefetchScheduler, 'prefetchQuery').mockImplementation(() => undefined);
});
afterEach(() => {
  prefetch.mockRestore();
  vi.useRealTimers();
  queryClient.clear();
  Object.defineProperty(navigator, 'connection', { value: undefined, configurable: true });
});

describe('settings prefetch plan', () => {
  it('maps each tab to its primary reads, tab from ?tab=', () => {
    expect(keys(settingsPrimary(adminTab('users')))).toEqual([['admin', 'users']]);
    expect(keys(settingsPrimary(adminSettingsTarget(new URLSearchParams())))).toEqual([
      ['admin', 'users'],
    ]);
    expect(keys(settingsPrimary(adminTab('environments', 'tools')))).toEqual([['tools', false]]);
    expect(keys(settingsPrimary(adminTab('source-control')))).toEqual([
      ['trackers', 'providers'],
      ['admin', 'git', 'github'],
      ['admin', 'git', 'codecommit'],
    ]);
    expect(keys(settingsPrimary(adminTab('notifications')))).toEqual([
      ['admin', 'notification-settings'],
    ]);
    expect(keys(settingsPrimary(adminTab('unknown')))).toEqual([['admin', 'users']]);
    expect(keys(settingsPrimary({ page: 'account' }))).toEqual([['me', 'agent-credentials']]);
  });

  it('never plans a capability probe, on hover or at idle', () => {
    for (const target of everyTarget) {
      const planned = [
        ...settingsPrimary(target),
        ...settingsTabQueries(target, admin),
        ...settingsSiblingQueries(target, admin),
      ];
      for (const query of planned) expect(query.queryKey).not.toContain('capabilities');
    }
  });

  it('queues whole sibling tabs in tab order without the active tab, capped at six reads', () => {
    expect(keys(settingsSiblingQueries(adminTab('users'), admin))).toEqual([
      ['agents', 'settings'],
      ['environments', 'list', false],
      ['aidlc', 'channels'],
      ['aidlc', 'releases'],
    ]);
    // A read shared with the active tab is never a sibling task.
    expect(keys(settingsSiblingQueries(adminTab('trackers'), admin))).not.toContainEqual([
      'trackers',
      'providers',
    ]);
    for (const target of everyTarget)
      expect(settingsSiblingQueries(target, admin).length).toBeLessThanOrEqual(SIBLING_CAP);
  });

  it('plans no admin read for a non-admin', () => {
    for (const tab of ADMIN_TABS) {
      expect(settingsTabQueries(adminTab(tab), member)).toEqual([]);
      expect(settingsSiblingQueries(adminTab(tab), member)).toEqual([]);
    }
  });
});

describe('prefetchSettingsTab', () => {
  it('warms the tab chunk and its stale reads at intent priority', () => {
    queryClient.setQueryData(qkOf(trackerProvidersQuery()), []);
    prefetchSettingsTab(adminTab('trackers'), admin);
    expect(chunk).toHaveBeenCalledExactlyOnceWith('admin', 'trackers');
    expect(prefetch.mock.calls.map(([query]) => query.queryKey)).toEqual([
      ['admin', 'tracker-migration'],
      ['admin', 'git', 'github'],
    ]);
    expect(prefetch.mock.calls.every(([, options]) => options?.priority === 'intent')).toBe(true);
  });

  it('does nothing for a non-admin on an admin tab or under Save-Data', () => {
    prefetchSettingsTab(adminTab('users'), member);
    Object.defineProperty(navigator, 'connection', {
      value: { saveData: true },
      configurable: true,
    });
    prefetchSettingsTab(adminTab('trackers'), admin);
    expect(chunk).not.toHaveBeenCalled();
    expect(prefetch).not.toHaveBeenCalled();
  });
});

describe('scheduleSettingsSiblings', () => {
  it('queues siblings at idle only after the active tab primary reads end', async () => {
    let resolve!: (value: AdminUser[]) => void;
    void queryClient.fetchQuery({
      ...adminUsersQuery(),
      queryFn: () => new Promise<AdminUser[]>((done) => (resolve = done)),
    });
    scheduleSettingsSiblings(adminTab('users'), admin);
    expect(prefetch).not.toHaveBeenCalled();
    resolve([]);
    await vi.waitFor(() => expect(prefetch).toHaveBeenCalled());
    expect(prefetch.mock.calls.length).toBeLessThanOrEqual(SIBLING_CAP);
    expect(prefetch.mock.calls.every(([, options]) => options?.priority === 'idle')).toBe(true);
    expect(prefetch.mock.calls.map(([query]) => query.queryKey)).not.toContainEqual([
      'admin',
      'users',
    ]);
  });

  it('never queues when canceled before the primary reads end, or for a non-admin', async () => {
    let resolve!: (value: AdminUser[]) => void;
    void queryClient.fetchQuery({
      ...adminUsersQuery(),
      queryFn: () => new Promise<AdminUser[]>((done) => (resolve = done)),
    });
    const cancel = scheduleSettingsSiblings(adminTab('users'), admin);
    scheduleSettingsSiblings(adminTab('users'), member);
    cancel();
    resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetch).not.toHaveBeenCalled();
  });
});

describe('afterQueriesSettle', () => {
  it('stops waiting for a key the page never reads after a grace period', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    afterQueriesSettle([['never', 'read']], run);
    vi.advanceTimersByTime(2_999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledOnce();
  });

  it('runs at once when the reads are already cached', () => {
    queryClient.setQueryData(['cached'], 1);
    const run = vi.fn();
    afterQueriesSettle([['cached']], run);
    expect(run).toHaveBeenCalledOnce();
  });
});

function qkOf(query: { queryKey: QueryKey }) {
  return query.queryKey;
}
