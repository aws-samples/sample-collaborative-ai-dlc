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
        setError(saveError instanceof Error ? saveError.message : 'Could not save your choices.');
        return;
      }
      window.location.href = url;
    } catch (err) {
      setLoading(false);
      const serverMsg =
        err instanceof ApiError && typeof err.body?.error === 'string' ? err.body.error : null;
      setError(serverMsg ?? `Could not start ${label} connection. Please try again.`);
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
          <Check className="w-4 h-4" /> {label} Connected
        </span>
        <button
          type="button"
          onClick={handleDisconnect}
          disabled={loading}
          className="inline-flex items-center px-3 py-1 text-sm font-medium rounded border border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-red-700 dark:hover:bg-red-950/40"
        >
          {loading ? 'Disconnecting...' : 'Disconnect'}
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
          title={`${label} OAuth credentials are not configured for this deployment.`}
          className="self-start"
        >
          Connect {label}
        </Button>
        <p className="text-xs text-gray-600 max-w-md">
          {label} isn't configured for this deployment. Ask an administrator to add OAuth
          credentials in <strong>Platform Admin → Source Control</strong>.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {connected && (
          <span className="inline-flex items-center gap-1.5 text-sm text-agent-success-fg">
            <Check className="h-4 w-4" aria-hidden="true" /> {label} connected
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
              ? 'Reauthorizing...'
              : 'Connecting...'
            : reauthorizationRequired
              ? `Reauthorize ${label}`
              : connected
                ? `Reconnect ${label}`
                : `Connect ${label}`}
        </Button>
      </div>
      {provider === 'github' && instance && (
        <p className="text-xs text-muted-foreground max-w-md">
          Before connecting, set a verified primary email in your{' '}
          <a
            href={`https://${instance}/settings/emails`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            GitHub Enterprise email settings
          </a>
          . Collab uses it to attribute Git commits to you.
        </p>
      )}
      {reauthorizationRequired && (
        <p className="text-xs text-amber-700 dark:text-amber-400 max-w-md">
          {missingScopes.length > 0
            ? `Reauthorization is required to grant ${missingScopes.join(', ')} permission.`
            : 'Reauthorize your account to restore access.'}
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
