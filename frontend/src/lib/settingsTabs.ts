// The lazy tab chunks of the settings pages. The pages render them and the
// route prefetch loads the target tab's chunk together with its primary reads,
// so a first visit does not wait for the page chunk before fetching the tab's.

import { lazyWithPreload } from './lazyWithPreload';
import type { AdminTab } from './settingsPrefetch';

export const ADMIN_TAB_PAGES = {
  users: lazyWithPreload(() =>
    import('@/components/admin/UserManagementCard').then((m) => ({
      default: m.UserManagementCard,
    })),
  ),
  agents: lazyWithPreload(() =>
    import('@/components/admin/tabs/AgentsTab').then((m) => ({ default: m.AgentsTab })),
  ),
  environments: lazyWithPreload(() =>
    import('@/components/admin/tabs/EnvironmentsTab').then((m) => ({
      default: m.EnvironmentsTab,
    })),
  ),
  'aidlc-versions': lazyWithPreload(() =>
    import('@/components/admin/AidlcReleasesTab').then((m) => ({ default: m.AidlcReleasesTab })),
  ),
  'source-control': lazyWithPreload(() =>
    import('@/components/admin/tabs/SourceControlTab').then((m) => ({
      default: m.SourceControlPanel,
    })),
  ),
  trackers: lazyWithPreload(() =>
    import('@/components/admin/tabs/TrackersTab').then((m) => ({ default: m.TrackersPanel })),
  ),
  notifications: lazyWithPreload(() =>
    import('@/components/admin/tabs/NotificationsTab').then((m) => ({
      default: m.NotificationsTab,
    })),
  ),
} satisfies Record<AdminTab, unknown>;

/** Loads one settings tab's chunk, if it has its own. */
export function preloadSettingsTab(page: 'admin' | 'account', tab?: string): void {
  if (page === 'account' || !tab) return;
  const pages: Partial<Record<string, { preload: () => Promise<unknown> }>> = ADMIN_TAB_PAGES;
  void pages[tab]?.preload().catch(() => undefined);
}
