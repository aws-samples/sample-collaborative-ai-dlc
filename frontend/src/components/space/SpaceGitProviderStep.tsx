import {
  GitHubIcon,
  GitLabIcon,
  BitbucketIcon,
  AzureReposIcon,
  CodeCommitIcon,
} from '@/components/icons/git-providers';
import { GitConnectButton } from '@/components/GitConnectButton';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { useGitProviderStatus } from '@/hooks/useGitProviderStatus';
import { gitProviderTerminology, type GitProvider } from '@/services/gitProvider';
import type { SourceControlAuthType } from '@/services/sourceControl';

interface Props {
  provider: GitProvider | '';
  instance?: string;
  authType: SourceControlAuthType;
  appConfigured: boolean | null;
  connection: GitConnection;
  authorizationRequired: boolean;
  onProviderChange: (provider: GitProvider) => void;
  onInstanceChange: (instance: string | undefined) => void;
  onAuthTypeChange: (authType: SourceControlAuthType) => void;
  beforeConnect: () => void;
}

export function SpaceGitProviderStep({
  provider,
  instance,
  authType,
  appConfigured,
  connection,
  authorizationRequired,
  onProviderChange,
  onInstanceChange,
  onAuthTypeChange,
  beforeConnect,
}: Props) {
  const usesGitHubApp = authType === 'github-app';
  const { instances: gitlabInstances, error: gitStatusError, refresh: gitRefresh } = connection;
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <Label htmlFor="git-provider-select">Git provider</Label>
          <span className="text-destructive" title="Required" aria-hidden="true">
            *
          </span>
        </div>
        <p className="text-xs text-muted-foreground">A space connects to a single git provider.</p>
        <Select value={provider} onValueChange={(v) => onProviderChange(v as GitProvider)}>
          <SelectTrigger id="git-provider-select" aria-required="true">
            <SelectValue placeholder="Select a git provider" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="github">
              <span className="flex items-center gap-2">
                <GitHubIcon className="h-4 w-4" />
                GitHub
              </span>
            </SelectItem>
            <SelectItem value="gitlab">
              <span className="flex items-center gap-2">
                <GitLabIcon className="h-4 w-4" />
                GitLab
              </span>
            </SelectItem>
            <SelectItem value="bitbucket">
              <span className="flex items-center gap-2">
                <BitbucketIcon className="h-4 w-4" />
                Bitbucket
              </span>
            </SelectItem>
            <SelectItem value="azure-devops">
              <span className="flex items-center gap-2">
                <AzureReposIcon className="h-4 w-4" />
                Azure Repos
              </span>
            </SelectItem>
            <SelectItem value="codecommit">
              <span className="flex items-center gap-2">
                <CodeCommitIcon className="h-4 w-4" />
                AWS CodeCommit
              </span>
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
      {provider === 'gitlab' && (gitlabInstances?.length || instance) ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1">
            <Label htmlFor="gitlab-instance-select">GitLab instance</Label>
            <span className="text-destructive" title="Required" aria-hidden="true">
              *
            </span>
          </div>
          <Select
            value={instance ?? 'gitlab.com'}
            onValueChange={(host) => onInstanceChange(host === 'gitlab.com' ? undefined : host)}
          >
            <SelectTrigger id="gitlab-instance-select" aria-required="true">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="gitlab.com">gitlab.com</SelectItem>
              {instance && !gitlabInstances?.includes(instance) && (
                <SelectItem value={instance} disabled>
                  {instance}
                </SelectItem>
              )}
              {(gitlabInstances ?? []).map((host) => (
                <SelectItem key={host} value={host}>
                  {host}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {gitStatusError && !usesGitHubApp && (
        <Alert
          tone="danger"
          action={
            <Button type="button" variant="outline" size="sm" onClick={gitRefresh}>
              Retry
            </Button>
          }
        >
          {gitStatusError}
        </Alert>
      )}
      {provider === 'github' && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">
            Authentication{' '}
            <span className="text-destructive" title="Required" aria-hidden="true">
              *
            </span>
          </legend>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="sourceControlAuthType"
              required
              checked={usesGitHubApp}
              onChange={() => onAuthTypeChange('github-app')}
              disabled={appConfigured === false}
              className="mt-1 accent-primary"
            />
            <span className="text-sm">
              <span className="font-medium">GitHub App</span>
              <span className="block text-xs text-muted-foreground">
                {appConfigured === false
                  ? 'Not configured — ask a platform admin to set up the GitHub App.'
                  : 'Uses the platform GitHub App installation. No personal GitHub connection needed.'}
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="sourceControlAuthType"
              required
              checked={authType === 'github-oauth'}
              onChange={() => onAuthTypeChange('github-oauth')}
              className="mt-1 accent-primary"
            />
            <span className="text-sm">
              <span className="font-medium">My GitHub OAuth identity</span>
              <span className="block text-xs text-muted-foreground">
                The space delegates your personal connection for repository access.
              </span>
            </span>
          </label>
        </fieldset>
      )}
      <ProviderConnectionNotice
        provider={provider}
        instance={instance}
        usesGitHubApp={usesGitHubApp}
        appConfigured={appConfigured}
        connection={connection}
        authorizationRequired={authorizationRequired}
        beforeConnect={beforeConnect}
      />
    </div>
  );
}

type GitConnection = ReturnType<typeof useGitProviderStatus>;

export function providerStepNavigation(
  provider: GitProvider | '',
  usesGitHubApp: boolean,
  appConfigured: boolean | null,
  { loading, status }: GitConnection,
  authorizationRequired: boolean,
) {
  if (!provider) return { canProceed: false, hint: 'Select a git provider' };
  if (usesGitHubApp) {
    return {
      canProceed: appConfigured === true,
      hint: appConfigured === false ? 'GitHub App is not configured' : null,
    };
  }
  if (loading) return { canProceed: false, hint: null };
  if (status?.configured === false) {
    return {
      canProceed: false,
      hint: `${gitProviderTerminology(provider).label} is not configured`,
    };
  }
  if (authorizationRequired)
    return {
      canProceed: false,
      hint: 'Review your Git Provider connection to continue',
    };
  if (status?.connected) return { canProceed: true, hint: null };
  const hint =
    provider === 'codecommit'
      ? 'CodeCommit is not set up yet'
      : `Connect ${gitProviderTerminology(provider).label} to continue`;
  return { canProceed: false, hint };
}

function ProviderConnectionNotice({
  provider,
  instance,
  usesGitHubApp,
  appConfigured,
  connection: { status, loading, error },
  authorizationRequired,
  beforeConnect,
}: {
  provider: GitProvider | '';
  instance?: string;
  usesGitHubApp: boolean;
  appConfigured: boolean | null;
  connection: GitConnection;
  authorizationRequired: boolean;
  beforeConnect: () => void;
}) {
  if (!provider) return null;
  if (usesGitHubApp && appConfigured !== null) return null;
  if (usesGitHubApp || loading) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {usesGitHubApp ? 'Checking GitHub App configuration…' : 'Checking connection…'}
      </p>
    );
  }
  if (provider === 'codecommit') {
    return status?.connected ? null : (
      <Alert tone="warning" title="CodeCommit is not set up yet.">
        Ask a platform admin to set up CodeCommit in Platform Admin › Source Control.
      </Alert>
    );
  }
  if (status?.configured === false) {
    return (
      <Alert tone="warning" title={`${gitProviderTerminology(provider).label} is not set up yet.`}>
        Ask a platform admin to configure it in Platform Admin › Source Control.
      </Alert>
    );
  }
  if (provider === 'gitlab' && instance && error) return null;
  return (
    <GitConnectButton
      provider={provider}
      instance={instance}
      connected={!!status?.connected && !authorizationRequired}
      allowReconnect
      beforeConnect={beforeConnect}
      reauthorizationRequired={authorizationRequired || status?.reauthorizationRequired}
      missingScopes={status?.missingScopes}
      onDisconnect={() => {}}
    />
  );
}
