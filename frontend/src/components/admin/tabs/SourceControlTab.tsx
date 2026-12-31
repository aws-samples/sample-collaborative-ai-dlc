import { uiI18n } from '@/lib/i18n';
// "Source Control" tab — platform-wide git provider configuration.
// GitHub OAuth and App credentials coexist; GitLab and Bitbucket are OAuth-only;
// CodeCommit has no credential here at all (IAM role per space). Projects
// choose the credential type when their repository bindings are verified.

import { Skeleton } from '@/components/ui/skeleton';
import { getTrackerProvider } from '@/lib/trackerProviders';
import type { TrackerProviderStatus } from '@/services/trackers';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { GitHubSourceControlCard } from '../GitHubSourceControlCard';
import { CodeCommitSourceControlCard } from '../CodeCommitSourceControlCard';
import { OAuthAppConfigForm } from '../OAuthAppConfigForm';
import { PrStrategyCard } from '../PrStrategyCard';
import { LaneSyncPolicyCard } from '../LaneSyncPolicyCard';

interface Props {
  providers: TrackerProviderStatus[];
  providersLoading: boolean;
  onProvidersChanged: () => void;
}

const isConfigured = (providers: TrackerProviderStatus[], id: string) =>
  providers.find((p) => p.id === id)?.configured ?? false;

const oauthCards = [
  {
    id: 'gitlab-issues',
    get description() {
      return uiI18n.t('sourceControlTab.oneOAuthAppCoversRepoAccessMRs');
    },
  },
  {
    id: 'bitbucket-issues',
    get description() {
      return uiI18n.t('sourceControlTab.oauthAppForBitbucketRepositoryAccessClone');
    },
  },
  {
    id: 'azure-devops',
    get description() {
      return uiI18n.t('sourceControlTab.microsoftEntraAppForAzureDevOpsRepository');
    },
  },
];

export function SourceControlTab({ providers, providersLoading, onProvidersChanged }: Props) {
  // Skeleton only on the very first load — post-save refreshes keep the cards
  // mounted so their "Saved" feedback survives.
  if (providersLoading && providers.length === 0) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PrStrategyCard />
      <LaneSyncPolicyCard />
      <GitHubSourceControlCard
        oauthConfigured={isConfigured(providers, 'github-issues')}
        onOAuthSaved={onProvidersChanged}
      />

      {oauthCards.map(({ id, description }) => {
        const { tabLabel, icon: Icon } = getTrackerProvider(id);
        const configured = isConfigured(providers, id);
        return (
          <SettingsCard
            key={id}
            icon={<Icon />}
            title={tabLabel}
            badge={<ConfigStatusBadge ok={configured} notOkTone="warning" />}
            description={description}
          >
            <OAuthAppConfigForm
              providerId={id}
              configured={configured}
              onSaved={onProvidersChanged}
            />
          </SettingsCard>
        );
      })}
      <CodeCommitSourceControlCard />
    </div>
  );
}
