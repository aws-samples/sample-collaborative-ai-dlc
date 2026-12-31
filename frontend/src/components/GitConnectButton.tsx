import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Check } from 'lucide-react';
import {
  getGitProviderService,
  gitProviderTerminology,
  trackerIdForGitProvider,
  type OAuthGitProvider,
} from '../services/gitProvider';
import { ApiError } from '../services/api';
import { useTrackerProviders } from '@/hooks/useTrackerProviders';
import { Button } from './ui/button';

// Only providers with a personal OAuth connection. CodeCommit uses the one
// platform connection set by an admin, so it can never reach here.
export interface GitConnectButtonProps {
  provider: OAuthGitProvider;
  instance?: string;
  connected: boolean;
  reauthorizationRequired?: boolean;
  missingScopes?: string[];
  onDisconnect: () => void;
  allowReconnect?: boolean;
  beforeConnect?: () => void;
}

export function GitConnectButton({
  provider,
  instance,
  connected,
  reauthorizationRequired = false,
  missingScopes = [],
  onDisconnect,
  allowReconnect = false,
  beforeConnect,
}: GitConnectButtonProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { label } = gitProviderTerminology(provider);
  const service = getGitProviderService(provider, instance);

  // Operator-side OAuth-app config — disable the Connect button when the
  // deployment hasn't populated this provider's OAuth secret yet, with helper
  // text pointing the user at the Admin panel. The git provider and its
  // issue-tracker share one OAuth app, so config status is keyed by tracker id.
  const trackerId = trackerIdForGitProvider(provider);
  const { providers, loading: providersLoading, failed: providersFailed } = useTrackerProviders();
  // null while loading; true if the provider reports configured OR the fetch
  // itself failed (let the user try anyway rather than block on a transient blip).
  const configured = instance
    ? true
    : providersLoading
      ? null
      : providersFailed
        ? true
        : (providers.find((p) => p.id === trackerId)?.configured ?? false);

  const handleConnect = async () => {
    setLoading(true);
    setError(null);
    try {
      const { url } = await service.getAuthUrl();
      try {
        beforeConnect?.();
      } catch (saveError) {
        setLoading(false);
        setError(saveError instanceof Error ? saveError.message : t('git.saveError'));
        return;
      }
      window.location.href = url;
    } catch (err) {
      setLoading(false);
      const serverMsg =
        err instanceof ApiError && typeof err.body?.error === 'string' ? err.body.error : null;
      setError(serverMsg ?? t('git.startError', { label }));
    }
  };

  const handleDisconnect = async () => {
    setLoading(true);
    try {
      await service.disconnect();
      onDisconnect();
    } finally {
      setLoading(false);
    }
  };

  if (connected && !allowReconnect) {
    return (
      <div className="flex items-center gap-3">
        <span className="inline-flex items-center gap-1 text-agent-success-fg text-sm">
          <Check className="w-4 h-4" /> {label} {t('git.connected')}
        </span>
        <button
          type="button"
          onClick={handleDisconnect}
          disabled={loading}
          className="inline-flex items-center px-3 py-1 text-sm font-medium rounded border border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-red-700 dark:hover:bg-red-950/40"
        >
          {loading ? t('git.disconnecting') : t('git.disconnect')}
        </button>
      </div>
    );
  }

  if (configured === false) {
    return (
      <div className="flex flex-col gap-2">
        <Button
          type="button"
          disabled
          variant="outline"
          size="sm"
          title={t('git.credentials', { label })}
          className="self-start"
        >
          {t('git.connect', { label })}
        </Button>
        <p className="text-xs text-gray-600 max-w-md">
          {t('git.setup', { label })} <strong>{t('git.path')}</strong>.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {connected && (
          <span className="inline-flex items-center gap-1.5 text-sm text-agent-success-fg">
            <Check className="h-4 w-4" aria-hidden="true" /> {label} {t('git.connectedStatus')}
          </span>
        )}
        <Button
          type="button"
          onClick={handleConnect}
          disabled={loading || configured === null}
          variant="outline"
          size="sm"
        >
          {loading
            ? reauthorizationRequired
              ? t('git.authorizing')
              : t('git.connecting')
            : reauthorizationRequired
              ? t('git.authorize', { label })
              : connected
                ? t('git.reconnect', { label })
                : t('git.connect', { label })}
        </Button>
      </div>
      {provider === 'github' && instance && (
        <p className="text-xs text-muted-foreground max-w-md">
          {t('git.before')}{' '}
          <a
            href={`https://${instance}/settings/emails`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            {t('git.emailSettings')}
          </a>
          {t('git.emailHint')}
        </p>
      )}
      {reauthorizationRequired && (
        <p className="text-xs text-amber-700 dark:text-amber-400 max-w-md">
          {missingScopes.length > 0
            ? t('git.scopes', { permissions: missingScopes.join(', ') })
            : t('git.restore')}
        </p>
      )}
      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-3 py-2 rounded text-sm">
          {error}
        </div>
      )}
    </div>
  );
}
