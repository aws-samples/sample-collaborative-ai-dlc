// Platform Admin — tabbed replacement for the old single-scroll Admin page.
// Seven tabs grouped by concern:
//   Users           → platform-admin role management and business roles
//   Agents          → credentials, CLIs, models, advanced toggles (one save) + sandboxing
//   Environments    → managed environments and tools
//   AI-DLC versions → registered releases and their channels
//   Source Control  → GitHub (OAuth/App), GitLab, Bitbucket OAuth and CodeCommit
//   Trackers        → Jira OAuth, git-backed tracker status, data migration
//   Notifications   → retention period and delivery channels
//
// The active tab is synced to the URL (?tab=…) so views are deep-linkable and
// survive refreshes. The page never waits for data: each tab reads through the
// query cache and shows its own section skeletons, so a return to a tab
// renders its last values at once. Tracker-provider statuses are one cached
// read shared by the Source Control and Trackers tabs (both render the same
// underlying per-platform OAuth slots).
//
// The deployment chip next to the title is page-level context rather than a
// setting, shown on every tab: the canonical hostname it reports is what the
// OAuth callback URLs are built from.

import { Suspense, useEffect, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Bell, Bot, Boxes, ClipboardList, GitBranch, Milestone, Users } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Skeleton } from '@/components/ui/skeleton';
import { SettingsSectionSelect } from '@/components/settings/SettingsSectionSelect';
import { DeploymentChip } from '@/components/admin/DeploymentInfoCard';
import { BusinessRolesCard } from '@/components/admin/BusinessRolesCard';
import {
  adminSettingsTarget,
  prefetchSettingsTab,
  scheduleSettingsSiblings,
  type AdminTab,
} from '@/lib/settingsPrefetch';
import { ADMIN_TAB_PAGES } from '@/lib/settingsTabs';

// One chunk per tab: the page shell (header, tab strip) paints from this
// chunk alone, and a tab's code is fetched when it is opened or hovered.
const {
  users: UsersTab,
  agents: AgentsTab,
  environments: EnvironmentsTab,
  'aidlc-versions': AidlcReleasesTab,
  'source-control': SourceControlTab,
  trackers: TrackersTab,
  notifications: NotificationsTab,
} = ADMIN_TAB_PAGES;

type TabId = AdminTab;
const DEFAULT_TAB: TabId = 'users';
const TAB_OPTIONS = [
  { value: 'users', label: 'Users' },
  { value: 'agents', label: 'Agents' },
  { value: 'environments', label: 'Environments' },
  { value: 'aidlc-versions', label: 'AI-DLC versions' },
  { value: 'source-control', label: 'Source Control' },
  { value: 'trackers', label: 'Trackers' },
  { value: 'notifications', label: 'Notifications' },
] as const;

// The route renders behind ProtectedRoute requirePlatformAdmin.
const PLATFORM_ADMIN = { isPlatformAdmin: true };

const prefetchTab = (tab: TabId) => () =>
  prefetchSettingsTab({ page: 'admin', tab }, PLATFORM_ADMIN);

// The tab's own section skeletons take over once its chunk has loaded.
function TabPanel({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="space-y-4">
          <Skeleton label={`Loading ${label}`} className="h-40 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      }
    >
      {children}
    </Suspense>
  );
}

export default function PlatformAdmin() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { tab: activeTab, subtab: activeSubtab } = adminSettingsTarget(searchParams);

  // Once this tab's own reads have ended, warm the other tabs at idle.
  useEffect(
    () =>
      scheduleSettingsSiblings(
        { page: 'admin', tab: activeTab, subtab: activeSubtab },
        PLATFORM_ADMIN,
      ),
    [activeTab, activeSubtab],
  );

  // A section change replaces the entry, as before; sub-tabs record history.
  const selectTab = (value: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === DEFAULT_TAB) next.delete('tab');
        else next.set('tab', value);
        next.delete('subtab');
        return next;
      },
      { replace: true },
    );
  };

  const agentSubtab = searchParams.get('subtab') === 'sandboxing' ? 'sandboxing' : 'general';
  const selectAgentSubtab = (value: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === 'general') next.delete('subtab');
      else next.set('subtab', value);
      return next;
    });
  };
  const environmentSubtab = searchParams.get('subtab') === 'tools' ? 'tools' : 'environments';
  const selectEnvironmentSubtab = (value: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === 'environments') next.delete('subtab');
      else next.set('subtab', value);
      return next;
    });
  };

  const trigger = (tab: TabId, icon: ReactNode, label: string) => (
    <TabsTrigger
      value={tab}
      className="shrink-0 gap-1.5 whitespace-nowrap px-3.5"
      onPointerEnter={prefetchTab(tab)}
      onFocus={prefetchTab(tab)}
    >
      {icon} {label}
    </TabsTrigger>
  );

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="space-y-6">
        <div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-xl font-bold tracking-tight">Platform Admin</h1>
            <DeploymentChip />
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Users, agents, source control and issue trackers — all platform-wide settings.
          </p>
        </div>

        <Tabs value={activeTab} onValueChange={selectTab}>
          <SettingsSectionSelect
            ariaLabel="Platform settings section"
            value={activeTab}
            options={TAB_OPTIONS}
            onValueChange={selectTab}
            onOptionIntent={(tab) => prefetchTab(tab as TabId)()}
          />
          <TabsList className="hidden h-10 max-w-full flex-nowrap gap-1 overflow-x-auto bg-muted/60 p-1 [touch-action:pan-x] md:flex">
            {trigger('users', <Users className="h-3.5 w-3.5" />, 'Users')}
            {trigger('agents', <Bot className="h-3.5 w-3.5" />, 'Agents')}
            {trigger('environments', <Boxes className="h-3.5 w-3.5" />, 'Environments')}
            {trigger('aidlc-versions', <Milestone className="h-3.5 w-3.5" />, 'AI-DLC versions')}
            {trigger('source-control', <GitBranch className="h-3.5 w-3.5" />, 'Source Control')}
            {trigger('trackers', <ClipboardList className="h-3.5 w-3.5" />, 'Trackers')}
            {trigger('notifications', <Bell className="h-3.5 w-3.5" />, 'Notifications')}
          </TabsList>

          <TabsContent value="users" className="mt-5 space-y-6">
            <TabPanel label="users">
              <UsersTab />
            </TabPanel>
            <BusinessRolesCard />
          </TabsContent>

          <TabsContent value="agents" className="mt-5">
            <TabPanel label="agent settings">
              <AgentsTab activeTab={agentSubtab} onTabChange={selectAgentSubtab} />
            </TabPanel>
          </TabsContent>

          <TabsContent value="environments" className="mt-5">
            <TabPanel label="environments">
              <EnvironmentsTab
                activeTab={environmentSubtab}
                onTabChange={selectEnvironmentSubtab}
              />
            </TabPanel>
          </TabsContent>

          <TabsContent value="aidlc-versions" className="mt-5">
            <TabPanel label="AI-DLC versions">
              <AidlcReleasesTab />
            </TabPanel>
          </TabsContent>

          <TabsContent value="source-control" className="mt-5">
            <TabPanel label="source control">
              <SourceControlTab />
            </TabPanel>
          </TabsContent>

          <TabsContent value="trackers" className="mt-5">
            <TabPanel label="trackers">
              <TrackersTab />
            </TabPanel>
          </TabsContent>

          <TabsContent value="notifications" className="mt-5">
            <TabPanel label="notifications">
              <NotificationsTab />
            </TabPanel>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
