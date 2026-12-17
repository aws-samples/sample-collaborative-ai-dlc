import { useEffect, useRef, useState } from 'react';
import { Card, CardHeader, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  copilotAuthorizationService,
  type CopilotAuthorizationStatus,
} from '@/services/copilotAuthorization';

const labels: Record<CopilotAuthorizationStatus['status'], string> = {
  'not-connected': 'Not authorized',
  connected: 'Your GitHub account is authorized',
  'reconnect-required': 'Authorization expired; reconnect your account',
  revoked: 'Disconnected from this application',
};
export function CopilotAuthorizationCard({
  service = copilotAuthorizationService,
  redirect = (url: string) => window.location.assign(url),
}: {
  service?: typeof copilotAuthorizationService;
  redirect?: (url: string) => void;
}) {
  const [status, setStatus] = useState<CopilotAuthorizationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void service.status(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setStatus(value);
      },
      (reason: unknown) => {
        if (!controller.signal.aborted)
          setError(
            reason instanceof Error ? reason.message : 'Copilot authorization is unavailable.',
          );
      },
    );
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [service]);
  const perform = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (reason) {
      if (mounted.current)
        setError(reason instanceof Error ? reason.message : 'Copilot authorization failed.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader>
        <h2 className="font-semibold">Your Copilot account</h2>
        <p className="text-sm text-muted-foreground">
          Authorize your own GitHub account separately from application sign-in and repository
          access. This does not enable hosted execution or verify your Copilot entitlement.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <p role="status" className="text-sm">
          {status
            ? labels[status.status]
            : error
              ? 'Authorization status unavailable'
              : 'Loading authorization status'}
          {status?.githubUserId ? ` (GitHub user ${status.githubUserId})` : ''}
        </p>
        <div className="flex flex-wrap gap-3">
          <Button
            disabled={!status || busy}
            loading={busy}
            onClick={() => void perform(async () => redirect(await service.begin()))}
          >
            {status?.status === 'connected' ? 'Reauthorize' : 'Authorize GitHub'}
          </Button>
          <Button
            variant="outline"
            disabled={
              !status || busy || status.status === 'not-connected' || status.status === 'revoked'
            }
            onClick={() =>
              void perform(async () => {
                if (status) setStatus(await service.disconnect(status.revision));
              })
            }
          >
            Disconnect
          </Button>
        </div>
        {error && (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                const next = await service.status();
                if (mounted.current) setStatus(next);
              })
            }
          >
            Reload status
          </Button>
        )}
        <p className="text-xs text-muted-foreground">
          Disconnect blocks future credential redemption here; it does not delete the authorization
          on GitHub. Hosted execution remains unavailable until its runtime is qualified.
        </p>
      </CardContent>
    </Card>
  );
}
