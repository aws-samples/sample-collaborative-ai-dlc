import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  GitBranch,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Unplug,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { GitConnectButton } from '@/components/GitConnectButton';
import { useGitProviderStatus } from '@/hooks/useGitProviderStatus';
import { isOAuthGitProvider, repoDisplayName, type GitProvider } from '@/services/gitProvider';
import type { Project } from '@/services/projects';
import {
  sourceControlService,
  SOURCE_CONTROL_AUTH_OPTIONS,
  availableAuthOptions,
  defaultAuthTypeFor,
  needsPersonalConnection,
  sourceControlConnections,
  type ProjectSourceControlStatus,
  type SourceControlAuthType,
  type SourceControlProviderSelection,
} from '@/services/sourceControl';

interface Props {
  project: Project;
  canEdit: boolean;
  onStatusChange?: (status: ProjectSourceControlStatus) => void;
}

const authLabel = (authType: SourceControlAuthType) => {
  for (const options of Object.values(SOURCE_CONTROL_AUTH_OPTIONS)) {
    const match = options.find((option) => option.authType === authType);
    if (match) return match.label;
  }
  return authType;
};

const readableReason = (reason: string | null) =>
  reason ? reason.replaceAll('_', ' ').replace(/^\w/, (value) => value.toUpperCase()) : null;

function ProviderBindingControl({
  provider,
  instance,
  authType,
  confirmed,
  disabled,
  defaultPending,
  onAuthTypeChange,
  onDefaultResolved,
  onConfirmedChange,
  beforeConnect,
}: {
  provider: GitProvider;
  instance?: string;
  authType: SourceControlAuthType;
  confirmed: boolean;
  disabled: boolean;
  defaultPending: boolean;
  onAuthTypeChange: (value: SourceControlAuthType) => void;
  onDefaultResolved: (value: SourceControlAuthType) => void;
  onConfirmedChange: (value: boolean) => void;
  beforeConnect: () => void;
}) {
  const { status, loading, error, refresh } = useGitProviderStatus(provider, instance);
  const oauth = authType.endsWith('-oauth');
  // The GitLab platform identity delivers, but the member's own connection
  // decides which repositories they may bind, so it is connected here too.
  const personal = needsPersonalConnection(authType);
  const platformIdentity = authType === 'gitlab-platform';
  const options = availableAuthOptions(provider, {
    platformIdentityConfigured: status?.platformIdentity?.configured,
    current: authType,
  });
  // An unbound space preselects the deployment's default way for the host.
  const platformDefault = status?.platformIdentity?.defaultAuthType;
  useEffect(() => {
    if (!defaultPending || loading || !status) return;
    onDefaultResolved(platformDefault ?? authType);
  }, [defaultPending, loading, status, platformDefault, authType, onDefaultResolved]);
  // CodeCommit binds to the one platform connection; there is nothing per-user
  // to configure here (an admin owns the role). Rebinding re-verifies against
  // that connection.
  const codecommit = authType === 'codecommit-role';

  return (
    <div className="space-y-3 border-t pt-3 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-16 text-xs font-semibold capitalize">{instance ?? provider}</span>
        <Select
          value={authType}
          onValueChange={(value) => onAuthTypeChange(value as SourceControlAuthType)}
          disabled={disabled}
        >
          <SelectTrigger className="h-8 w-56 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.authType} value={option.authType}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {personal && !loading && (
          <Badge variant={status?.connected ? 'secondary' : 'outline'} className="text-[10px]">
            {status?.connected ? 'Identity connected' : 'Connection required'}
          </Badge>
        )}
        {codecommit && !loading && (
          <Badge variant={status?.connected ? 'secondary' : 'outline'} className="text-[10px]">
            {status?.connected ? 'Platform connection ready' : 'Not configured'}
          </Badge>
        )}
      </div>

      {codecommit && (
        <p className="ml-0 text-xs text-muted-foreground sm:ml-[4.5rem]">
          {status?.connected
            ? 'Repositories are reached through the CodeCommit connection set by your platform admin. Rebind to re-verify.'
            : 'CodeCommit is not set up yet. Ask a platform admin to configure it in Platform Admin › Source Control.'}
        </p>
      )}

      {platformIdentity && (
        <p className="ml-0 text-xs text-muted-foreground sm:ml-[4.5rem]">
          {status?.platformIdentity?.configured === false
            ? 'No GitLab platform identity is set up for this host. Ask a platform admin to configure one.'
            : 'Commits and merge requests are made as the GitLab platform identity. You can bind only repositories your own GitLab account can push to.'}
        </p>
      )}

      {personal && isOAuthGitProvider(provider) && (
        <div className="ml-0 space-y-2 sm:ml-[4.5rem]">
          {error ? (
            <p className="text-xs text-destructive">{error}</p>
          ) : (
            <GitConnectButton
              provider={provider}
              instance={instance}
              connected={status?.connected ?? false}
              reauthorizationRequired={status?.reauthorizationRequired}
              missingScopes={status?.missingScopes}
              onDisconnect={refresh}
              beforeConnect={beforeConnect}
            />
          )}
          {oauth && (
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => onConfirmedChange(event.target.checked)}
                disabled={disabled}
                className="mt-0.5 h-4 w-4"
              />
              Delegate my connected identity to all {instance ?? provider} repositories in this
              space.
            </label>
          )}
        </div>
      )}
    </div>
  );
}

export function SourceControlBindingSection({ project, canEdit, onStatusChange }: Props) {
  const [status, setStatus] = useState<ProjectSourceControlStatus | null>(null);
  const [authTypes, setAuthTypes] = useState<Partial<Record<GitProvider, SourceControlAuthType>>>(
    {},
  );
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  // Providers with no binding yet, whose way still follows the deployment default.
  const [defaultPending, setDefaultPending] = useState<Partial<Record<GitProvider, boolean>>>({});
  const resolveDefault = useCallback((provider: GitProvider, value: SourceControlAuthType) => {
    setDefaultPending((current) =>
      current[provider] ? { ...current, [provider]: false } : current,
    );
    setAuthTypes((current) =>
      current[provider] === value ? current : { ...current, [provider]: value },
    );
  }, []);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connections = useMemo(
    () => sourceControlConnections(project.repos, project.gitProvider),
    [project.gitProvider, project.repos],
  );
  const repositoryKey = (project.repos ?? [])
    .map((repo) => `${repo.provider}:${repo.url}`)
    .toSorted()
    .join('|');

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await sourceControlService.getStatus(project.id);
      setStatus(next);
      onStatusChange?.(next);
      const pending: Partial<Record<GitProvider, boolean>> = {};
      setAuthTypes((current) => {
        const updated = { ...current };
        for (const { provider } of connections) {
          const existing = next.repositories.find(
            (repository) => repository.provider === provider && repository.authType,
          );
          updated[provider] = existing?.authType ?? defaultAuthTypeFor(provider);
          if (!existing) pending[provider] = true;
        }
        return updated;
      });
      setDefaultPending(pending);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load source control');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // repositoryKey deliberately refreshes status after repository add/remove.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, repositoryKey]);

  const bind = async () => {
    const selections: SourceControlProviderSelection = {};
    for (const { provider, instance, key } of connections) {
      const authType = authTypes[provider];
      if (!authType) return;
      if (authType.endsWith('-oauth') && !confirmed[key]) {
        setError(`Confirm ${instance ?? provider} OAuth delegation before binding.`);
        return;
      }
      // codecommit-role binds to the one platform connection: no per-user role,
      // the backend resolves the role ARN and external ID server-side.
      selections[provider] = {
        authType,
        ...(authType.endsWith('-oauth') ? { confirmDelegation: true } : {}),
      };
    }
    setSaving(true);
    setError(null);
    try {
      const next = await sourceControlService.bind(project.id, selections);
      setStatus(next);
      onStatusChange?.(next);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Failed to bind source control');
    } finally {
      setSaving(false);
    }
  };

  const unbind = async () => {
    setSaving(true);
    setError(null);
    try {
      await sourceControlService.unbind(project.id);
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : 'Failed to remove bindings');
    } finally {
      setSaving(false);
    }
  };

  const ready = status?.ready ?? connections.length === 0;

  return (
    <SettingsCard
      icon={<ShieldCheck />}
      title="Project source control"
      badge={
        <Badge variant={ready ? 'secondary' : 'destructive'} className="text-[10px]">
          {ready ? 'Ready' : 'Setup required'}
        </Badge>
      }
      description="Authentication delegated to this space for repository automation."
    >
      {loading ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking bindings...
        </p>
      ) : connections.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          This space has no repositories and does not require a source-control binding.
        </p>
      ) : (
        <div className="space-y-4">
          {!ready && (
            <p className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-300">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              Source control setup required. Starts remain blocked until every repository is
              verified.
            </p>
          )}

          <div className="divide-y rounded-md border">
            {(status?.repositories ?? []).map((repository) => (
              <div
                key={`${repository.provider}:${repository.repo}`}
                className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-xs"
              >
                {repository.status === 'active' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-amber-600" />
                )}
                <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono" title={repository.repo}>
                  {repoDisplayName(repository.provider, repository.repo)}
                </span>
                <Badge variant="outline" className="text-[10px]">
                  {repository.authType ? authLabel(repository.authType) : 'Unbound'}
                </Badge>
                {/* Capabilities are what the last verification proved; an
                    invalidated binding no longer has them. */}
                {repository.status === 'active' && repository.capabilities.repositoryWrite && (
                  <Badge variant="secondary" className="text-[10px]">
                    Write verified
                  </Badge>
                )}
                {repository.status === 'active' &&
                  repository.authType === 'github-app' &&
                  repository.capabilities.workflows !== 'write' && (
                    <span className="flex w-full items-start gap-1.5 pl-5 text-[11px] text-amber-700 dark:text-amber-300">
                      <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                      The GitHub App installation does not grant Workflows read &amp; write — the
                      agent cannot create or modify files under .github/workflows/.
                    </span>
                  )}
                {/* CodeCommit is one platform connection: the row shows the
                    region, never the role ARN (admin-only). */}
                {repository.authType === 'codecommit-role' ? (
                  <span className="w-full truncate pl-5 text-[11px] text-muted-foreground">
                    CodeCommit{repository.region ? ` (${repository.region})` : ''}
                  </span>
                ) : (
                  (repository.delegatedBy ||
                    repository.installationAccount ||
                    repository.actor) && (
                    <span className="text-muted-foreground">
                      {repository.delegatedBy || repository.installationAccount || repository.actor}
                    </span>
                  )
                )}
                {repository.invalidReason && (
                  <span className="w-full pl-5 text-[11px] text-destructive">
                    {readableReason(repository.invalidReason)}
                  </span>
                )}
              </div>
            ))}
          </div>

          {canEdit && (
            <>
              <div className="space-y-3">
                {connections.map(({ provider, instance, key }) => (
                  <ProviderBindingControl
                    key={key}
                    instance={instance}
                    provider={provider}
                    authType={authTypes[provider] ?? defaultAuthTypeFor(provider)}
                    confirmed={Boolean(confirmed[key])}
                    disabled={saving}
                    defaultPending={Boolean(defaultPending[provider])}
                    onDefaultResolved={(value) => resolveDefault(provider, value)}
                    beforeConnect={() =>
                      sessionStorage.setItem(
                        'oauth_return_to',
                        `/space/${project.id}/settings?tab=source-control`,
                      )
                    }
                    onAuthTypeChange={(value) => {
                      setDefaultPending((current) => ({ ...current, [provider]: false }));
                      setAuthTypes((current) => ({ ...current, [provider]: value }));
                    }}
                    onConfirmedChange={(value) =>
                      setConfirmed((current) => ({ ...current, [key]: value }))
                    }
                  />
                ))}
              </div>

              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={bind} disabled={saving}>
                  {saving ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {ready ? 'Rebind and verify' : 'Bind and verify'}
                </Button>
                {status?.repositories.some((repository) => repository.authType) && (
                  <Button size="sm" variant="outline" onClick={unbind} disabled={saving}>
                    <Unplug className="mr-1.5 h-3.5 w-3.5" />
                    Remove bindings
                  </Button>
                )}
              </div>
            </>
          )}

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      )}
    </SettingsCard>
  );
}
