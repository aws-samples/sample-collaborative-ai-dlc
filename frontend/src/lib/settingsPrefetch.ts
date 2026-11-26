// What each settings tab reads, declared once per tab:
//
// - primary: the tab's main answer. Warmed with the tab's chunk on entry
//   intent (hover, focus, pointerdown on a link to the page), read on mount,
//   and warmed at idle for a few sibling tabs once the open tab has settled.
// - optional: the tab's other sections; warmed on tab hover/focus only.
//
// Never warmed: capability probes (they open a runtime session) and admin
// reads for anyone who is not a platform admin.

import { canPreloadOnHover, afterQueriesSettle, runAtIdle, prefetchQuery } from './prefetch';
import { preloadSettingsTab } from './settingsTabs';
import {
  hashKey as queryKeyHash,
  type FetchQueryOptions as QueryOptions,
} from '@tanstack/react-query';
import { queryClient, querySessionOpen } from './queryClient';
import {
  adminUsersQuery,
  agentsSettingsQuery,
  aidlcChannelsQuery,
  aidlcProfilesQuery,
  aidlcReleasesQuery,
  codecommitAdminConfigQuery,
  environmentDefaultQuery,
  environmentListQuery,
  githubAdminConfigQuery,
  personalCredentialsQuery,
  platformNotificationSettingsQuery,
  SETTINGS_STALE_MS,
  slackNotificationSettingsQuery,
  toolsQuery,
  trackerMigrationQuery,
  trackerProvidersQuery,
} from './settingsQueries';

export const ADMIN_TABS = [
  'users',
  'agents',
  'environments',
  'aidlc-versions',
  'source-control',
  'trackers',
  'notifications',
] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];

export type SettingsTarget =
  | { page: 'admin'; tab: AdminTab; subtab?: string }
  | { page: 'account' };

export type AdminSettingsTarget = Extract<SettingsTarget, { page: 'admin' }>;

export interface SettingsUser {
  isPlatformAdmin: boolean;
}

export const SIBLING_CAP = 6;

type Queries = QueryOptions<any, any, any, any>[];

const pick = <T extends string>(tabs: readonly T[], value: string | null, fallback: T): T =>
  value !== null && (tabs as readonly string[]).includes(value) ? (value as T) : fallback;

export function adminSettingsTarget(search: URLSearchParams): AdminSettingsTarget {
  const subtab = search.get('subtab') ?? search.get('section') ?? undefined;
  return { page: 'admin', tab: pick(ADMIN_TABS, search.get('tab'), 'users'), subtab };
}

export const ACCOUNT_SETTINGS_TARGET: SettingsTarget = { page: 'account' };

interface TabReads {
  primary: Queries;
  optional?: Queries;
}

/** The one read declaration of a settings tab. */
function settingsTabReads(target: SettingsTarget): TabReads {
  if (target.page === 'account') return { primary: [personalCredentialsQuery()] };
  switch (target.tab) {
    case 'users':
      return { primary: [adminUsersQuery()] };
    case 'agents':
      return { primary: [agentsSettingsQuery()] };
    case 'environments':
      return target.subtab === 'tools'
        ? { primary: [toolsQuery()] }
        : { primary: [environmentListQuery()], optional: [environmentDefaultQuery()] };
    case 'aidlc-versions':
      return {
        primary: [aidlcChannelsQuery(), aidlcReleasesQuery()],
        optional: [aidlcProfilesQuery()],
      };
    case 'source-control':
      return {
        primary: [trackerProvidersQuery(), githubAdminConfigQuery(), codecommitAdminConfigQuery()],
        optional: [agentsSettingsQuery()],
      };
    case 'trackers':
      return {
        primary: [trackerProvidersQuery()],
        optional: [trackerMigrationQuery(), githubAdminConfigQuery()],
      };
    case 'notifications':
      return {
        primary: [platformNotificationSettingsQuery()],
        optional: [slackNotificationSettingsQuery()],
      };
  }
}

/** The tab's primary reads: the registry's entry warm for the settings routes. */
export const settingsPrimary = (target: SettingsTarget): Queries =>
  settingsTabReads(target).primary;

const sideEffectFree = (queries: Queries) =>
  queries.filter(
    (query) =>
      !query.queryKey.includes('capabilities') && !query.queryKey.includes('agent-capabilities'),
  );

const allowed = (target: SettingsTarget, user: SettingsUser) =>
  target.page !== 'admin' || user.isPlatformAdmin;

const tabsOf = (target: SettingsTarget): SettingsTarget[] =>
  target.page === 'admin' ? ADMIN_TABS.map((tab) => ({ page: 'admin', tab })) : [];

/** One tab's primary and optional reads (tab hover/focus). */
export function settingsTabQueries(target: SettingsTarget, user: SettingsUser): Queries {
  if (!allowed(target, user)) return [];
  const { primary, optional = [] } = settingsTabReads(target);
  return sideEffectFree([...primary, ...optional]);
}

/**
 * The primary reads of the first sibling tabs that fit in SIBLING_CAP, in tab
 * order, without the active tab's own reads: a few tabs warmed whole rather
 * than every tab partially.
 */
export function settingsSiblingQueries(target: SettingsTarget, user: SettingsUser): Queries {
  if (!allowed(target, user)) return [];
  const own = new Set(settingsPrimary(target).map((query) => queryKeyHash(query.queryKey)));
  const active = target.page === 'account' ? undefined : target.tab;
  const siblings: Queries = [];
  for (const tab of tabsOf(target)) {
    if (tab.page === 'account' || tab.tab === active) continue;
    const reads = sideEffectFree(settingsPrimary(tab)).filter(
      (query) => !own.has(queryKeyHash(query.queryKey)),
    );
    if (siblings.length + reads.length > SIBLING_CAP) break;
    for (const query of reads) own.add(queryKeyHash(query.queryKey));
    siblings.push(...reads);
  }
  return siblings;
}

const warm = (queries: Queries, priority: 'intent' | 'idle') => {
  for (const query of queries)
    if (
      queryClient
        .getQueryCache()
        .find({ queryKey: query.queryKey })
        ?.isStaleByTime(
          typeof query.staleTime === 'number' ? query.staleTime : SETTINGS_STALE_MS,
        ) !== false
    )
      prefetchQuery(query, { priority });
};

const tabOf = (target: SettingsTarget) => (target.page === 'account' ? undefined : target.tab);

/** Tab trigger hover/focus: the tab's chunk and all its reads, intent priority. */
export function prefetchSettingsTab(target: SettingsTarget, user: SettingsUser): void {
  if (!querySessionOpen || !allowed(target, user) || !canPreloadOnHover()) return;
  try {
    preloadSettingsTab(target.page, tabOf(target));
    warm(settingsTabQueries(target, user), 'intent');
  } catch {
    /* speculation must never break the interaction */
  }
}

/**
 * After the active tab's primary reads have settled, queues a few sibling
 * tabs' primary reads at idle priority (the scheduler applies its gates) and
 * loads every sibling chunk in an idle callback. Returns a cancel.
 */
export function scheduleSettingsSiblings(target: SettingsTarget, user: SettingsUser): () => void {
  if (!allowed(target, user)) return () => {};
  let cancelIdle: (() => void) | undefined;
  const cancelSettle = afterQueriesSettle(
    settingsPrimary(target).map((query) => query.queryKey),
    () => {
      if (!querySessionOpen) return;
      warm(settingsSiblingQueries(target, user), 'idle');
      cancelIdle = runAtIdle(() => {
        for (const tab of tabsOf(target))
          if (tabOf(tab) !== tabOf(target)) preloadSettingsTab(tab.page, tabOf(tab));
      });
    },
  );
  return () => {
    cancelSettle();
    cancelIdle?.();
  };
}
