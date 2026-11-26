// "Trackers" tab — issue-tracker configuration. Jira Cloud is the only
// tracker with its own OAuth app; GitHub Issues and GitLab Issues reuse the
// source-control credentials, so they appear here as status rows pointing at
// the matching card of the Source Control tab. Tracker data migration lives at
// the bottom.

import { useCallback, useMemo } from 'react';
import { Link } from 'react-router';
import { AlertCircle, ArrowRight, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfigSection, type ConfigSectionItem } from '@/components/ui/config-section';
import { Skeleton } from '@/components/ui/skeleton';
import { RefreshIndicator } from '@/components/settings/RefreshIndicator';
import { useSettingsQuery } from '@/components/settings/useSettingsQuery';
import { useTrackerProviders } from '@/hooks/useTrackerProviders';
import { githubAdminConfigQuery } from '@/lib/settingsQueries';
import { getTrackerProvider } from '@/lib/trackerProviders';
import type { ConfigStatusKey } from '@/lib/statusModel';
import type { TrackerProviderStatus } from '@/services/trackers';
import { OAuthAppConfigForm } from '../OAuthAppConfigForm';
import { TrackerMigrationCard } from '../TrackerMigrationCard';

interface Props {
  providers: TrackerProviderStatus[];
  providersLoading: boolean;
  /** Cached provider statuses are shown while a newer read is in flight. */
  providersRefreshing?: boolean;
  onProvidersChanged: () => void;
}

const GIT_BACKED_TRACKERS: Record<string, string> = {
  'github-issues': 'GitHub',
  'gitlab-issues': 'GitLab',
  'azure-boards': 'Azure Repos',
};

const SOURCE_CONTROL_HREF = '/admin?tab=source-control';

// GitHub App status: `undefined` while loading, `null` when the request failed.
type AppStatus = boolean | null | undefined;

const GITHUB_CONFIG = githubAdminConfigQuery();

// Shares the Source Control tab's cached GitHub admin config read.
function useGithubAppStatus(enabled: boolean) {
  const query = useSettingsQuery(GITHUB_CONFIG, { enabled });
  const { reload } = query;
  const retry = useCallback(() => void reload(), [reload]);
  let appConfigured: AppStatus;
  if (query.data) appConfigured = query.data.appConfigured;
  else if (query.error) appConfigured = null;
  return { appConfigured, retry, refreshing: query.refreshing };
}

function gitBackedStatus(oauthConfigured: boolean, appConfigured: AppStatus): ConfigStatusKey {
  if (oauthConfigured || appConfigured === true) return 'configured';
  if (appConfigured === null) return 'unknown';
  return 'none';
}

// Header room is tight at 390 px: the title and the status pill win there.
const wideOnly = (text: string | undefined) =>
  text ? <span className="hidden sm:inline">{text}</span> : undefined;

function gitBackedSummary(host: string, oauthConfigured: boolean, appConfigured: AppStatus) {
  const methods = [
    appConfigured === true ? `${host} App` : null,
    oauthConfigured ? 'OAuth app' : null,
  ].filter(Boolean);
  return methods.length > 0 ? `via ${methods.join(' and ')}` : undefined;
}

function GitBackedTrackerDetails({ host, configured }: { host: string; configured: boolean }) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-xs text-muted-foreground">
        {configured
          ? `Spaces browse ${host} issues with the same ${host} connection they use for repositories.`
          : `Connect ${host} in Source Control first — one setup covers repositories and issues.`}
      </p>
      <Button asChild size="xs" variant="outline" className="shrink-0">
        <Link to={SOURCE_CONTROL_HREF}>
          {configured ? 'Manage in Source Control' : 'Configure in Source Control'}
          <ArrowRight aria-hidden="true" />
        </Link>
      </Button>
    </div>
  );
}

export function TrackersTab({
  providers,
  providersLoading,
  providersRefreshing = false,
  onProvidersChanged,
}: Props) {
  const jira = providers.find((p) => p.id === 'jira-cloud');
  const github = providers.find((p) => p.id === 'github-issues');
  const gitBacked = providers.filter((p) => p.id in GIT_BACKED_TRACKERS);

  // Only GitHub combines two credential types; its App status lives outside
  // `/trackers/providers`, and matters only when the OAuth app is absent.
  const needsAppStatus = github !== undefined && !github.configured;
  const { appConfigured, retry, refreshing } = useGithubAppStatus(needsAppStatus);

  const items = useMemo<ConfigSectionItem[]>(() => {
    const list: ConfigSectionItem[] = [];
    if (jira) {
      const JiraIcon = getTrackerProvider('jira-cloud').icon;
      list.push({
        id: jira.id,
        title: jira.label,
        icon: <JiraIcon />,
        status: jira.configured ? 'configured' : 'none',
        summary: wideOnly(jira.configured ? 'OAuth app stored' : undefined),
        description:
          'Needs its own Atlassian OAuth app. Users then connect their Atlassian account from Space settings → Trackers.',
        render: () => (
          <OAuthAppConfigForm
            providerId="jira-cloud"
            configured={jira.configured}
            onSaved={onProvidersChanged}
          />
        ),
      });
    }
    for (const provider of gitBacked) {
      const host = GIT_BACKED_TRACKERS[provider.id];
      const Icon = getTrackerProvider(provider.id).icon;
      const app = provider.id === 'github-issues' ? appConfigured : false;
      const status = gitBackedStatus(provider.configured, app);
      list.push({
        id: provider.id,
        title: provider.label,
        icon: <Icon />,
        status,
        summary: wideOnly(gitBackedSummary(host, provider.configured, app)),
        description: `Uses the ${host} connection from Source Control.`,
        render: () => <GitBackedTrackerDetails host={host} configured={status === 'configured'} />,
        onRetry: provider.id === 'github-issues' ? retry : undefined,
      });
    }
    return list;
  }, [appConfigured, gitBacked, jira, onProvidersChanged, retry]);

  // The tracker list waits for its first statuses; the migration card is an
  // independent read and renders at once. Refreshes keep the cards mounted so
  // their "Saved" feedback survives.
  const waitingForAppStatus = needsAppStatus && appConfigured === undefined;
  const statusesLoading = (providersLoading && providers.length === 0) || waitingForAppStatus;

  return (
    <div className="space-y-6">
      {statusesLoading ? (
        <div className="space-y-3">
          <Skeleton label="Loading tracker statuses" className="h-40 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <div className="relative">
          <RefreshIndicator
            active={providersRefreshing || refreshing}
            className="absolute right-0 top-0 -translate-y-full pb-1"
          />
          <ConfigSection
            items={items}
            otherLabel="Other trackers"
            emptyState={{
              title: 'No issue tracker is set up yet',
              description:
                'GitHub and GitLab issues come with the code host connection. Jira Cloud needs its own OAuth app.',
              action: (
                <Button asChild size="sm">
                  <Link to={SOURCE_CONTROL_HREF}>Set up a code host</Link>
                </Button>
              ),
            }}
          />
        </div>
      )}

      <TrackerMigrationCard />
    </div>
  );
}

// The tab as Platform Admin mounts it, reading the cached provider statuses.
export function TrackersPanel() {
  const { providers, loading, failed, refreshing, refresh } = useTrackerProviders();
  if (failed) return <ProviderStatusError onRetry={refresh} loading={loading} />;
  return (
    <TrackersTab
      providers={providers}
      providersLoading={loading}
      providersRefreshing={refreshing}
      onProvidersChanged={() => void refresh()}
    />
  );
}

function ProviderStatusError({
  onRetry,
  loading,
}: {
  onRetry: () => Promise<void>;
  loading: boolean;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="flex items-start gap-2 text-sm text-destructive">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        Provider configuration could not be loaded. Retry to check current status before editing.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={() => void onRetry()}
        disabled={loading}
      >
        <RefreshCw className={`mr-2 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        {loading ? 'Checking…' : 'Retry'}
      </Button>
    </div>
  );
}
