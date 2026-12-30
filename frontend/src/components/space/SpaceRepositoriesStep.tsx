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
  const usesGitHubApp = authType === 'github-app';
  const hasRepositories = repos.length > 0 && repos.includes(primaryRepo);
  const connectionSummary = usesGitHubApp
    ? 'GitHub App installation'
    : authType === 'codecommit-role'
      ? `AWS CodeCommit (${codecommitRegion ?? 'region set by your platform admin'})`
      : authType === 'gitlab-platform'
        ? 'GitLab platform identity. You can bind only repositories that you and the identity can both push to.'
        : `Delegated ${gitProviderTerminology(provider).label} OAuth identity`;
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">
          Select repositories{' '}
          <span className="text-destructive" title="Required" aria-hidden="true">
            *
          </span>
        </h3>
        <p className="text-xs text-muted-foreground">
          Choose one or more repositories. The primary repository drives issue integration and the
          space name.
        </p>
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
          <legend className="sr-only">Primary repository</legend>
          <div className="bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
            Primary repository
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
                  Primary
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
          Access
        </h3>
        <p className="text-sm">
          {connectionSummary}
          {authType.endsWith('-oauth') && (
            <>
              {' '}
              <span className="text-destructive" title="Required" aria-hidden="true">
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
            I confirm that this space may use my connected identity for all selected repositories.
          </label>
        )}
        <p className="text-xs text-muted-foreground">
          Repository access is verified when you create the space.
        </p>
      </section>
    </div>
  );
}
