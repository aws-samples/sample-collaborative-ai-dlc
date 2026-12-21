import { useTranslation } from 'react-i18next';
import { GitRepoSelect } from '@/components/GitRepoSelect';
import { Badge } from '@/components/ui/badge';
import {
  gitProviderTerminology,
  repoDisplayName,
  type GitProvider,
  type GitRepo,
} from '@/services/gitProvider';
import type { SourceControlAuthType } from '@/services/sourceControl';

interface Props {
  provider: GitProvider;
  instance?: string;
  repos: string[];
  primaryRepo: string;
  authType: SourceControlAuthType;
  codecommitRegion: string | null;
  delegationConfirmed: boolean;
  disabled: boolean;
  onReposChange: (repos: GitRepo[]) => void;
  onPrimaryRepoChange: (repo: string) => void;
  onDelegationChange: (confirmed: boolean) => void;
  onAuthorizationRequired: (required: boolean) => void;
  onReviewConnection: () => void;
}

export function SpaceRepositoriesStep({
  provider,
  instance,
  repos,
  primaryRepo,
  authType,
  codecommitRegion,
  delegationConfirmed,
  disabled,
  onReposChange,
  onPrimaryRepoChange,
  onDelegationChange,
  onAuthorizationRequired,
  onReviewConnection,
}: Props) {
  const { t } = useTranslation();
  const usesGitHubApp = authType === 'github-app';
  const hasRepositories = repos.length > 0 && repos.includes(primaryRepo);
  const connectionSummary = usesGitHubApp
    ? t('wizard.app')
    : authType === 'codecommit-role'
      ? `AWS CodeCommit (${codecommitRegion ?? t('wizard.region')})`
      : t('wizard.identity', { provider: gitProviderTerminology(provider).label });
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">
          {t('wizard.selectRepos')}{' '}
          <span className="text-destructive" title={t('common.required')} aria-hidden="true">
            *
          </span>
        </h3>
        <p className="text-xs text-muted-foreground">{t('wizard.repoHint')}</p>
      </div>
      <GitRepoSelect
        provider={provider}
        instance={instance}
        multiple
        value={repos}
        onChange={onReposChange}
        repoSource={usesGitHubApp ? 'github-app' : 'oauth'}
        onAuthorizationRequired={onAuthorizationRequired}
        onReviewConnection={onReviewConnection}
      />
      {repos.length > 1 && (
        <fieldset className="divide-y rounded-md border">
          <legend className="sr-only">{t('wizard.primaryRepo')}</legend>
          <div className="bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
            {t('wizard.primaryRepo')}
          </div>
          {repos.map((repo) => (
            <label
              key={repo}
              className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-accent/50"
            >
              <input
                type="radio"
                name="primaryRepo"
                required
                checked={primaryRepo === repo}
                onChange={() => onPrimaryRepoChange(repo)}
                className="accent-primary"
              />
              <span className="flex-1 truncate text-sm" title={repo}>
                {provider ? repoDisplayName(provider, repo) : repo}
              </span>
              {primaryRepo === repo && (
                <Badge variant="secondary" size="sm">
                  {t('navigation.primary')}
                </Badge>
              )}
            </label>
          ))}
        </fieldset>
      )}
      <section
        aria-labelledby="repository-access-heading"
        className="space-y-2 rounded-md border bg-card p-4"
      >
        <h3 id="repository-access-heading" className="text-sm font-medium">
          {t('wizard.access')}
        </h3>
        <p className="text-sm">
          {connectionSummary}
          {authType.endsWith('-oauth') && (
            <>
              {' '}
              <span className="text-destructive" title={t('common.required')} aria-hidden="true">
                *
              </span>
            </>
          )}
        </p>
        {authType.endsWith('-oauth') && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              required
              checked={delegationConfirmed}
              onChange={(event) => onDelegationChange(event.target.checked)}
              disabled={disabled || !hasRepositories}
              className="mt-0.5 accent-primary"
            />
            {t('wizard.confirm')}
          </label>
        )}
        <p className="text-xs text-muted-foreground">{t('wizard.verify')}</p>
      </section>
    </div>
  );
}
