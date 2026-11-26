// "Source Control" tab — platform-wide code-host credentials, one question:
// "which code hosts can spaces deliver to, and is anything incomplete?".
// Configured methods are open, incomplete/unknown ones collapsed with their
// warning, unused hosts grouped under one disclosure. GitHub OAuth and
// GitHub App coexist as two methods; GitLab and Bitbucket are OAuth-only;
// CodeCommit is one IAM role. Spaces pick a method when repositories are bound.
//
// Status truth lives here: the OAuth slot statuses come from the shared
// `/trackers/providers` read owned by the page, the GitHub App and CodeCommit
// statuses from their own admin reads. The method components only render the
// summary/form for a config that is already known.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ConfigSection, type ConfigSectionItem } from '@/components/ui/config-section';
import { Disclosure } from '@/components/ui/disclosure';
import { Skeleton } from '@/components/ui/skeleton';
import { AzureReposIcon } from '@/components/icons/git-providers';
import {
  BitbucketIcon,
  CodeCommitIcon,
  GitHubIcon,
  GitLabIcon,
} from '@/components/icons/git-providers';
import { RefreshIndicator } from '@/components/settings/RefreshIndicator';
import { useSettingsQuery } from '@/components/settings/useSettingsQuery';
import { useTrackerProviders } from '@/hooks/useTrackerProviders';
import { appOrigin, isNonCanonicalOrigin } from '@/lib/appOrigin';
import type { UseQueryOptions, QueryKey } from '@tanstack/react-query';
import { codecommitAdminConfigQuery, githubAdminConfigQuery } from '@/lib/settingsQueries';
import type { ConfigStatusKey } from '@/lib/statusModel';
import type { GitHubAdminConfig } from '@/services/gitProvider';
import type { CodeCommitAdminConfig } from '@/services/codecommit';
import type { TrackerProviderStatus } from '@/services/trackers';
import { GitHubSourceControlCard } from '../GitHubSourceControlCard';
import { CodeCommitSourceControlCard } from '../CodeCommitSourceControlCard';
import { OAuthAppConfigForm } from '../OAuthAppConfigForm';
import { PrStrategyCard } from '../PrStrategyCard';
import { LaneSyncPolicyCard } from '../LaneSyncPolicyCard';

interface Props {
  providers: TrackerProviderStatus[];
  providersLoading: boolean;
  /** The shared `/trackers/providers` read failed: OAuth slot statuses are unknown. */
  providersFailed?: boolean;
  /** Cached provider statuses are shown while a newer read is in flight. */
  providersRefreshing?: boolean;
  onProvidersChanged: () => void | Promise<void>;
}

interface RemoteConfig<T> {
  data: T | null;
  loaded: boolean;
  error: string | null;
  refreshing: boolean;
  reload: () => void;
  setData: (fresh: T) => void;
}

// A cached status keeps showing while it is refreshed; a failed refresh keeps
// it too, so only a status that was never read reports the error.
function useRemoteConfig<T, K extends QueryKey>(
  options: UseQueryOptions<T, Error, T, K>,
): RemoteConfig<T> {
  const query = useSettingsQuery(options);
  const { reload: reread, setData: patch } = query;
  const reload = useCallback(() => void reread(), [reread]);
  const setData = useCallback((fresh: T) => patch(() => fresh), [patch]);
  const failed = query.data === undefined && query.error;
  return {
    data: query.data ?? null,
    loaded: !query.loading,
    error: failed
      ? query.error instanceof Error
        ? query.error.message
        : 'Failed to load configuration'
      : null,
    refreshing: query.refreshing,
    reload,
    setData,
  };
}

const GITHUB_CONFIG = githubAdminConfigQuery();
const CODECOMMIT_CONFIG = codecommitAdminConfigQuery();

const oauthSlotStatus = (
  providers: TrackerProviderStatus[],
  id: string,
  failed: boolean,
): ConfigStatusKey => {
  if (failed) return 'unknown';
  const configured = providers.find((p) => p.id === id)?.configured;
  if (configured === undefined) return 'unknown';
  return configured ? 'configured' : 'none';
};

const githubAppStatus = (remote: RemoteConfig<GitHubAdminConfig>): ConfigStatusKey => {
  if (remote.error || !remote.data) return 'unknown';
  const { data } = remote;
  if (data.appConfigured) return 'configured';
  if (data.appConfigurationError) return 'error';
  if (data.appId || data.privateKeySet) return 'incomplete';
  return 'none';
};

const githubAppDescription = (config: GitHubAdminConfig | null, status: ConfigStatusKey) => {
  if (status === 'error')
    return 'The saved App failed verification. Fix the App ID or private key below.';
  if (status === 'incomplete') {
    return config?.appId
      ? 'Add the private key to finish, or clear the App ID.'
      : 'Add the App ID to finish, or clear the stored key.';
  }
  return 'A platform GitHub App. Each space selects and verifies its installation when it binds a repository.';
};

const codecommitStatus = (remote: RemoteConfig<CodeCommitAdminConfig>): ConfigStatusKey => {
  if (remote.error || !remote.data) return 'unknown';
  return remote.data.roleArn ? 'configured' : 'none';
};

// Header values give way to the title on narrow screens; the open panel repeats them.
const HeaderValue = ({ children }: { children: ReactNode }) => (
  <span className="hidden sm:inline">{children}</span>
);

const UnavailableNote = ({ reason }: { reason?: string | null }) => (
  <p className="text-sm text-muted-foreground">
    The status could not be checked{reason ? `: ${reason.replace(/\.$/, '')}` : ''}. Retry before
    changing these credentials.
  </p>
);

const GITHUB_METHOD_IDS: ReadonlySet<string> = new Set(['github-oauth', 'github-app']);

export function SourceControlTab({
  providers,
  providersLoading,
  providersFailed = false,
  providersRefreshing = false,
  onProvidersChanged,
}: Props) {
  const githubApp = useRemoteConfig(GITHUB_CONFIG);
  const codecommit = useRemoteConfig(CODECOMMIT_CONFIG);
  // Set by the empty state's primary action; cleared once that method is saved.
  const [startingId, setStartingId] = useState<string | null>(null);

  const items = useMemo<ConfigSectionItem[]>(() => {
    const oauthItem = (
      id: string,
      providerId: string,
      title: string,
      icon: ReactNode,
      description: string,
    ): ConfigSectionItem => {
      const status = oauthSlotStatus(providers, providerId, providersFailed);
      return {
        id,
        title,
        icon,
        status,
        description,
        render: () =>
          status === 'unknown' ? (
            <UnavailableNote />
          ) : (
            <OAuthAppConfigForm
              providerId={providerId}
              configured={status === 'configured'}
              onSaved={() => void onProvidersChanged()}
            />
          ),
      };
    };

    const appStatus = githubAppStatus(githubApp);
    const ccStatus = codecommitStatus(codecommit);

    return [
      oauthItem(
        'github-oauth',
        'github-issues',
        'GitHub OAuth app',
        <GitHubIcon />,
        "Delegated access through a space owner's connected GitHub identity. Also powers GitHub Issues.",
      ),
      {
        id: 'github-app',
        title: 'GitHub App',
        icon: <GitHubIcon />,
        status: appStatus,
        description: githubAppDescription(githubApp.data, appStatus),
        summary:
          appStatus === 'configured' ? (
            <HeaderValue>{githubApp.data?.appIdentity || 'App verified'}</HeaderValue>
          ) : undefined,
        onRetry: githubApp.reload,
        render: () =>
          githubApp.data && appStatus !== 'unknown' ? (
            <GitHubSourceControlCard config={githubApp.data} onSaved={githubApp.setData} />
          ) : (
            <UnavailableNote reason={githubApp.error} />
          ),
      },
      oauthItem(
        'gitlab',
        'gitlab-issues',
        'GitLab OAuth app',
        <GitLabIcon />,
        'One platform OAuth app covers GitLab repository access and GitLab Issues.',
      ),
      oauthItem(
        'bitbucket',
        'bitbucket-issues',
        'Bitbucket OAuth app',
        <BitbucketIcon />,
        'OAuth app for Bitbucket repository access (clone, branches, pull requests).',
      ),
      oauthItem(
        'azure-devops',
        'azure-devops',
        'Azure Repos',
        <AzureReposIcon />,
        'Microsoft Entra app for Azure DevOps repository access and Azure Boards.',
      ),
      {
        id: 'codecommit',
        title: 'AWS CodeCommit',
        icon: <CodeCommitIcon />,
        status: ccStatus,
        description:
          'One platform IAM role for all spaces. Only for teams that use AWS CodeCommit.',
        summary:
          ccStatus === 'configured' ? (
            <HeaderValue>{codecommit.data?.region}</HeaderValue>
          ) : undefined,
        onRetry: codecommit.reload,
        render: () =>
          codecommit.data && ccStatus !== 'unknown' ? (
            <CodeCommitSourceControlCard config={codecommit.data} onSaved={codecommit.setData} />
          ) : (
            <UnavailableNote reason={codecommit.error} />
          ),
      },
    ];
  }, [codecommit, githubApp, onProvidersChanged, providers, providersFailed]);

  const starting = items.find((item) => item.id === startingId && item.status === 'none');
  useEffect(() => {
    if (startingId && !starting) setStartingId(null);
  }, [startingId, starting]);

  const EMPTY_STATE_START = 'github-oauth';
  const unused = items.filter((item) => item.status === 'none');
  const otherLabel = unused.some((item) => GITHUB_METHOD_IDS.has(item.id))
    ? 'Other code hosts and methods'
    : 'Other code hosts';

  // The section skeleton waits for the three first status reads (they decide
  // which methods are featured); the page around it and the delivery defaults
  // render at once. Refreshes keep the cards mounted so their "Saved" feedback
  // survives.
  const initialProvidersRead = providersLoading && providers.length === 0 && !providersFailed;
  const statusesLoading = initialProvidersRead || !githubApp.loaded || !codecommit.loaded;
  const refreshing = providersRefreshing || githubApp.refreshing || codecommit.refreshing;

  return (
    <div className="space-y-7">
      <section aria-labelledby="repository-access-heading" className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
          <div className="min-w-0 space-y-1">
            <h2 id="repository-access-heading" className="text-sm font-semibold">
              Repository access
            </h2>
            <p className="text-xs text-muted-foreground">
              Set up only the code hosts your teams use. Each space picks a method and verifies its
              repository access when it is bound.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <RefreshIndicator active={refreshing && !statusesLoading} />
          </div>
        </div>

        {providersFailed ? (
          <Alert
            tone="warning"
            live
            title="Code host statuses could not be loaded"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={providersLoading}
                onClick={() => void onProvidersChanged()}
              >
                <RefreshCw aria-hidden="true" />
                Retry
              </Button>
            }
          >
            <AlertDescription>
              GitHub OAuth, GitLab, Bitbucket and Azure Repos show as status unavailable until the check
              succeeds. GitHub App and AWS CodeCommit are not affected.
            </AlertDescription>
          </Alert>
        ) : null}

        {isNonCanonicalOrigin() ? (
          <Alert
            tone="warning"
            title="You are browsing a hostname that is not this deployment’s canonical hostname"
          >
            <AlertDescription>
              Callback URLs below use <code className="font-mono text-xs">{appOrigin()}</code>,
              which is what the providers must be configured with.
            </AlertDescription>
          </Alert>
        ) : null}

        {statusesLoading ? (
          <div className="space-y-3">
            <Skeleton label="Loading code host statuses" className="h-48 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : starting ? (
          <div data-slot="config-section" className="space-y-3">
            <Disclosure
              variant="card"
              icon={starting.icon}
              title={starting.title}
              description={starting.description}
              open
              onOpenChange={(open) => {
                if (!open) setStartingId(null);
              }}
            >
              {starting.render()}
            </Disclosure>
            <Disclosure variant="section" title={otherLabel}>
              <div className="divide-y">
                {unused
                  .filter((item) => item.id !== starting.id)
                  .map((item) => (
                    <Disclosure
                      key={item.id}
                      variant="row"
                      icon={item.icon}
                      title={item.title}
                      description={item.description}
                    >
                      {item.render()}
                    </Disclosure>
                  ))}
              </div>
            </Disclosure>
          </div>
        ) : (
          <ConfigSection
            // The empty state's primary action already covers GitHub OAuth, so the
            // grouped alternatives do not list it a second time.
            items={
              unused.length === items.length
                ? items.filter((item) => item.id !== EMPTY_STATE_START)
                : items
            }
            otherLabel={otherLabel}
            emptyState={{
              title: 'Connect a code host',
              description:
                'Spaces deliver work to GitHub, GitLab, Bitbucket, Azure Repos or AWS CodeCommit. Set up the platform credentials for the hosts your teams use; the alternatives stay available below.',
              action: (
                <Button type="button" size="sm" onClick={() => setStartingId(EMPTY_STATE_START)}>
                  Connect GitHub
                </Button>
              ),
            }}
          />
        )}
      </section>

      <section aria-labelledby="delivery-defaults-heading" className="space-y-3 border-t pt-5">
        <div className="space-y-1">
          <h2 id="delivery-defaults-heading" className="text-sm font-semibold">
            Delivery defaults
          </h2>
          <p className="text-xs text-muted-foreground">
            Choose how pull requests are grouped when a space inherits the platform default.
          </p>
        </div>
        <PrStrategyCard />
        <LaneSyncPolicyCard />
      </section>
    </div>
  );
}

// The tab as Platform Admin mounts it: the shared provider statuses come from
// the query cache, so a return to the tab renders without a request.
export function SourceControlPanel() {
  const { providers, loading, failed, refreshing, refresh } = useTrackerProviders();
  return (
    <SourceControlTab
      providers={providers}
      providersLoading={loading}
      providersFailed={failed}
      providersRefreshing={refreshing}
      onProvidersChanged={refresh}
    />
  );
}
