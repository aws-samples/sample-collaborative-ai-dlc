import { useCallback, useEffect, useState } from 'react';
import { useTrackerProviders } from './useTrackerProviders';
import {
  codecommitStatus,
  githubAppService,
  trackerIdForGitProvider,
  type GitProvider,
} from '@/services/gitProvider';

const GIT_PROVIDERS: GitProvider[] = [
  'github',
  'gitlab',
  'bitbucket',
  'azure-devops',
  'codecommit',
];

/** Configuration for the choices shown during space creation, independent of personal login. */
export function useSpaceIntegrations() {
  const catalog = useTrackerProviders();
  const [platform, setPlatform] = useState<{
    appConfigured: boolean;
    appInstances: Record<string, boolean>;
    codecommitConfigured: boolean;
    codecommitRegion: string | null;
  } | null>(null);
  const [platformLoading, setPlatformLoading] = useState(true);
  const [platformFailed, setPlatformFailed] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setPlatformLoading(true);
    Promise.all([githubAppService.getStatus(), codecommitStatus()])
      .then(([app, codecommit]) => {
        if (cancelled) return;
        setPlatform({
          appConfigured: app.configured,
          appInstances: app.instances ?? {},
          codecommitConfigured: codecommit.configured,
          codecommitRegion: codecommit.region,
        });
        setPlatformFailed(false);
      })
      .catch(() => {
        if (!cancelled) setPlatformFailed(true);
      })
      .finally(() => {
        if (!cancelled) setPlatformLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [revision]);

  const refresh = useCallback(() => {
    setRevision((value) => value + 1);
    void catalog.refresh();
  }, [catalog.refresh]);

  const oauthConfigured = (provider: GitProvider, instance?: string) =>
    catalog.providers.some(
      (entry) =>
        entry.id === trackerIdForGitProvider(provider) &&
        (instance ? entry.instances.includes(instance) : entry.configured),
    );
  const githubInstances = [
    ...new Set([
      ...(catalog.providers
        .find((entry) => entry.id === 'github-issues')
        ?.instances.filter((host) => host !== 'public') ?? []),
      ...Object.keys(platform?.appInstances ?? {}),
    ]),
  ].toSorted();
  const gitlabInstances =
    catalog.providers
      .find((entry) => entry.id === 'gitlab-issues')
      ?.instances.filter((host) => host !== 'public') ?? [];
  const availableProviders = GIT_PROVIDERS.filter((provider) => {
    if (provider === 'codecommit') return platform?.codecommitConfigured;
    if (provider === 'github' && (platform?.appConfigured || githubInstances.length > 0))
      return true;
    if (provider === 'gitlab' && gitlabInstances.length > 0) return true;
    return oauthConfigured(provider);
  });

  return {
    availableProviders,
    oauthConfigured,
    gitlabInstances,
    githubInstances,
    appConfigured: platform?.appConfigured ?? null,
    appConfiguredFor: (instance?: string) =>
      platform
        ? instance
          ? (platform.appInstances[instance] ?? false)
          : platform.appConfigured
        : null,
    codecommitRegion: platform?.codecommitRegion ?? null,
    jiraConfigured: catalog.providers.some(
      (entry) => entry.id === 'jira-cloud' && entry.configured,
    ),
    loading: catalog.loading || platformLoading,
    failed: catalog.failed || platformFailed,
    refresh,
  };
}
