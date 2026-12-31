import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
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
  defaultAuthTypeFor,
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

const authOptions = (provider: GitProvider): SourceControlAuthType[] =>
  SOURCE_CONTROL_AUTH_OPTIONS[provider].map((option) => option.authType);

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
  onAuthTypeChange,
  onConfirmedChange,
  beforeConnect,
}: {
  provider: GitProvider;
  instance?: string;
  authType: SourceControlAuthType;
  confirmed: boolean;
  disabled: boolean;
  onAuthTypeChange: (value: SourceControlAuthType) => void;
  onConfirmedChange: (value: boolean) => void;
  beforeConnect: () => void;
}) {
  const { t } = useTranslation();
  const { status, loading, error, refresh } = useGitProviderStatus(provider, instance);
  const oauth = authType.endsWith('-oauth');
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
            {authOptions(provider).map((option) => (
              <SelectItem key={option} value={option}>
                {authLabel(option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {oauth && !loading && (
          <Badge variant={status?.connected ? 'secondary' : 'outline'} className="text-[10px]">
            {status?.connected
              ? t('sourceControlBindingSection.identityConnected')
              : t('sourceControlBindingSection.connectionRequired')}
          </Badge>
        )}
        {codecommit && !loading && (
          <Badge variant={status?.connected ? 'secondary' : 'outline'} className="text-[10px]">
            {status?.connected
              ? t('sourceControlBindingSection.platformConnectionReady')
              : t('status.missing')}
          </Badge>
        )}
      </div>

      {codecommit && (
        <p className="ml-0 text-xs text-muted-foreground sm:ml-[4.5rem]">
          {status?.connected
            ? t('sourceControlBindingSection.repositoriesAreReachedThroughTheCodeCommitConnection')
            : t('sourceControlBindingSection.codecommitIsNotSetUpYetAsk')}
        </p>
      )}

      {oauth && isOAuthGitProvider(provider) && (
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
          <label className="flex items-start gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => onConfirmedChange(event.target.checked)}
              disabled={disabled}
              className="mt-0.5 h-4 w-4"
            />
            {t('sourceControlBindingSection.delegateMyConnectedIdentityToAll')}{' '}
            {instance ?? provider} {t('sourceControlBindingSection.repositoriesInThisSpace')}
          </label>
        </div>
      )}
    </div>
  );
}

export function SourceControlBindingSection({ project, canEdit, onStatusChange }: Props) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ProjectSourceControlStatus | null>(null);
  const [authTypes, setAuthTypes] = useState<Partial<Record<GitProvider, SourceControlAuthType>>>(
    {},
  );
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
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
      setAuthTypes((current) => {
        const updated = { ...current };
        for (const { provider } of connections) {
          const existing = next.repositories.find(
            (repository) => repository.provider === provider && repository.authType,
          );
          updated[provider] = existing?.authType ?? defaultAuthTypeFor(provider);
        }
        return updated;
      });
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : t('sourceControlBindingSection.failedToLoadSourceControl'),
      );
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
        setError(
          t('sourceControlBindingSection.confirmValueOAuthDelegationBeforeBinding', {
            value: instance ?? provider,
          }),
        );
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
      setError(
        saveError instanceof Error
          ? saveError.message
          : t('sourceControlBindingSection.failedToBindSourceControl'),
      );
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
      setError(
        deleteError instanceof Error
          ? deleteError.message
          : t('sourceControlBindingSection.failedToRemoveBindings'),
      );
    } finally {
      setSaving(false);
    }
  };

  const ready = status?.ready ?? connections.length === 0;

  return (
    <SettingsCard
      icon={<ShieldCheck />}
      title={t('sourceControlBindingSection.projectSourceControl')}
      badge={
        <Badge variant={ready ? 'secondary' : 'destructive'} className="text-[10px]">
          {ready ? t('status.ready') : t('sourceControlBindingSection.setupRequired')}
        </Badge>
      }
      description={t('sourceControlBindingSection.authenticationDelegatedToThisSpaceForRepository')}
    >
      {loading ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />{' '}
          {t('sourceControlBindingSection.checkingBindings')}
        </p>
      ) : connections.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t('sourceControlBindingSection.thisSpaceHasNoRepositoriesAndDoes')}
        </p>
      ) : (
        <div className="space-y-4">
          {!ready && (
            <p className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-300">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {t('sourceControlBindingSection.sourceControlSetupRequiredStartsRemainBlocked')}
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
                  {repository.authType
                    ? authLabel(repository.authType)
                    : t('sourceControlBindingSection.unbound')}
                </Badge>
                {/* Capabilities are what the last verification proved; an
                    invalidated binding no longer has them. */}
                {repository.status === 'active' && repository.capabilities.repositoryWrite && (
                  <Badge variant="secondary" className="text-[10px]">
                    {t('sourceControlBindingSection.writeVerified')}
                  </Badge>
                )}
                {repository.status === 'active' &&
                  repository.authType === 'github-app' &&
                  repository.capabilities.workflows !== 'write' && (
                    <span className="flex w-full items-start gap-1.5 pl-5 text-[11px] text-amber-700 dark:text-amber-300">
                      <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                      {t('sourceControlBindingSection.theGitHubAppInstallationDoesNotGrant')}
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
                    beforeConnect={() =>
                      sessionStorage.setItem(
                        'oauth_return_to',
                        `/space/${project.id}/settings?tab=source-control`,
                      )
                    }
                    onAuthTypeChange={(value) =>
                      setAuthTypes((current) => ({ ...current, [provider]: value }))
                    }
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
                  {ready
                    ? t('sourceControlBindingSection.rebindAndVerify')
                    : t('sourceControlBindingSection.bindAndVerify')}
                </Button>
                {status?.repositories.some((repository) => repository.authType) && (
                  <Button size="sm" variant="outline" onClick={unbind} disabled={saving}>
                    <Unplug className="mr-1.5 h-3.5 w-3.5" />
                    {t('sourceControlBindingSection.removeBindings')}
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
