import { useTranslation } from 'react-i18next';
// Platform Admin — tabbed replacement for the old single-scroll Admin page.
// Tabs grouped by concern, among them:
//   Users          → platform-admin role management
//   Agents         → agent credentials + default models
//   Source Control → GitHub (auth mode + OAuth/App config) and GitLab OAuth
//   Trackers       → Jira OAuth, git-backed tracker status, data migration
//   Notifications  → retention period and delivery channels
//
// The active tab is synced to the URL (?tab=…) so views are deep-linkable and
// survive refreshes. Tracker-provider statuses are fetched once here and
// shared by the Source Control and Trackers tabs (both render the same
// underlying per-platform OAuth slots).
//
// The deployment strip under the header is page-level context rather than a
// setting: it is shown on every tab because the canonical hostname it reports
// is what the OAuth callback URLs on two of them are built from.

import { useSearchParams } from 'react-router';
import { Bell, Bot, Boxes, ClipboardList, GitBranch, Milestone, Shield, Users } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useTrackerProviders } from '@/hooks/useTrackerProviders';
import { DeploymentInfoCard } from '@/components/admin/DeploymentInfoCard';
import { UserManagementCard } from '@/components/admin/UserManagementCard';
import { BusinessRolesCard } from '@/components/admin/BusinessRolesCard';
import { AgentCredentialsCard } from '@/components/admin/AgentCredentialsCard';
import { AgentClisCard } from '@/components/admin/AgentClisCard';
import { AgentSandboxingCard } from '@/components/admin/AgentSandboxingCard';
import { DefaultModelsCard } from '@/components/admin/DefaultModelsCard';
import { GlobalMcpServersCard } from '@/components/admin/GlobalMcpServersCard';
import { GraphEnrichmentCard } from '@/components/admin/GraphEnrichmentCard';
import { StageSkippingCard } from '@/components/admin/StageSkippingCard';
import { ComposerCard } from '@/components/admin/ComposerCard';
import { AidlcReleasesTab } from '@/components/admin/AidlcReleasesTab';
import { SourceControlTab } from '@/components/admin/tabs/SourceControlTab';
import { TrackersTab } from '@/components/admin/tabs/TrackersTab';
import { EnvironmentsTab } from '@/components/admin/tabs/EnvironmentsTab';
import { NotificationsTab } from '@/components/admin/tabs/NotificationsTab';

const TAB_IDS = [
  'users',
  'agents',
  'environments',
  'aidlc-versions',
  'source-control',
  'trackers',
  'notifications',
] as const;
type TabId = (typeof TAB_IDS)[number];
const DEFAULT_TAB: TabId = 'users';

const isTabId = (value: string | null): value is TabId =>
  value !== null && (TAB_IDS as readonly string[]).includes(value);

export default function PlatformAdmin() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: TabId = isTabId(tabParam) ? tabParam : DEFAULT_TAB;

  const selectTab = (value: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === DEFAULT_TAB) next.delete('tab');
        else next.set('tab', value);
        return next;
      },
      { replace: true },
    );
  };

  // Tracker-provider OAuth slot statuses — shared by two tabs.
  const { providers, loading: providersLoading, refresh: refreshProviders } = useTrackerProviders();

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t('navigation.platformAdmin')}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">{t('settings.adminHint')}</p>
        </div>

        <DeploymentInfoCard />

        <Tabs value={activeTab} onValueChange={selectTab}>
          <TabsList className="h-10 max-w-full gap-1 overflow-x-auto bg-muted/60 p-1">
            <TabsTrigger value="users" className="gap-1.5 px-3.5">
              <Users className="h-3.5 w-3.5" /> {t('settings.users')}
            </TabsTrigger>
            <TabsTrigger value="agents" className="gap-1.5 px-3.5">
              <Bot className="h-3.5 w-3.5" /> {t('settings.agents')}
            </TabsTrigger>
            <TabsTrigger value="environments" className="gap-1.5 px-3.5">
              <Boxes className="h-3.5 w-3.5" /> {t('settings.environments')}
            </TabsTrigger>
            <TabsTrigger value="aidlc-versions" className="gap-1.5 px-3.5">
              <Milestone className="h-3.5 w-3.5" /> {t('settings.versions')}
            </TabsTrigger>
            <TabsTrigger value="source-control" className="gap-1.5 px-3.5">
              <GitBranch className="h-3.5 w-3.5" /> {t('settings.source')}
            </TabsTrigger>
            <TabsTrigger value="trackers" className="gap-1.5 px-3.5">
              <ClipboardList className="h-3.5 w-3.5" /> {t('settings.trackers')}
            </TabsTrigger>
            <TabsTrigger value="notifications" className="gap-1.5 px-3.5">
              <Bell className="h-3.5 w-3.5" /> {t('navigation.notifications')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="users" className="mt-5 space-y-6">
            <UserManagementCard />
            <BusinessRolesCard />
          </TabsContent>

          <TabsContent value="agents" className="mt-5">
            <Tabs defaultValue="general">
              <TabsList className="mb-5">
                <TabsTrigger value="general" className="gap-1.5">
                  <Bot className="h-3.5 w-3.5" /> {t('settings.general')}
                </TabsTrigger>
                <TabsTrigger value="sandboxing" className="gap-1.5">
                  <Shield className="h-3.5 w-3.5" /> {t('settings.sandbox')}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="general" className="space-y-6">
                <AgentCredentialsCard />
                <AgentClisCard />
                <DefaultModelsCard />
                <GlobalMcpServersCard />
                <GraphEnrichmentCard />
                <StageSkippingCard />
                <ComposerCard />
              </TabsContent>
              <TabsContent value="sandboxing" forceMount className="data-[state=inactive]:hidden">
                <AgentSandboxingCard />
              </TabsContent>
            </Tabs>
          </TabsContent>

          <TabsContent value="environments" className="mt-5">
            <EnvironmentsTab />
          </TabsContent>

          <TabsContent value="aidlc-versions" className="mt-5">
            <AidlcReleasesTab />
          </TabsContent>

          <TabsContent value="source-control" className="mt-5">
            <SourceControlTab
              providers={providers}
              providersLoading={providersLoading}
              onProvidersChanged={refreshProviders}
            />
          </TabsContent>

          <TabsContent value="trackers" className="mt-5">
            <TrackersTab
              providers={providers}
              providersLoading={providersLoading}
              onProvidersChanged={refreshProviders}
            />
          </TabsContent>

          <TabsContent value="notifications" className="mt-5">
            <NotificationsTab />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
