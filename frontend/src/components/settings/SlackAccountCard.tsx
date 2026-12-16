import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Unlink } from 'lucide-react';
import { SlackIcon } from '@/components/icons/slack';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfigStatusBadge } from './ConfigStatusBadge';
import { SettingsCard } from './SettingsCard';
import { personalSlackAccountQuery } from '@/lib/settingsQueries';
import { querySessionOpen } from '@/lib/queryClient';
import { slackAccountService } from '@/services/notificationSettings';

export function SlackAccountCard() {
  const query = useQuery({
    ...personalSlackAccountQuery(),
    enabled: querySessionOpen,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlinked, setUnlinked] = useState(false);
  const data = query.data;
  const connected = data?.connected && !unlinked;
  useEffect(() => {
    if (data && !data.account) setUnlinked(false);
  }, [data]);
  if (data && !data.available && !data.account) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update your Slack account.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard
      icon={<SlackIcon size={24} />}
      title="Slack"
      badge={
        data && (
          <ConfigStatusBadge
            status={connected ? 'configured' : 'none'}
            label={connected ? 'Linked' : data.available ? 'Not linked' : 'Not available'}
          />
        )
      }
      description="Link your Slack account to choose Slack for personal notifications."
    >
      {query.isPending ? (
        <Skeleton className="h-16 w-full" label="Loading Slack account" />
      ) : !data ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            Couldn&apos;t load your Slack account.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
            loading={query.isFetching}
          >
            Try again
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {data.account && !unlinked && (
            <p className="text-sm">
              {data.account.displayName}
              {data.account.workspaceId === data.workspace?.id && (
                <span className="text-muted-foreground"> · {data.workspace.name}</span>
              )}
            </p>
          )}
          {!data.available ? (
            <p className="text-sm text-muted-foreground">
              Slack is not connected on this platform.
            </p>
          ) : !connected ? (
            <p className="text-sm text-muted-foreground">
              Sign in to {data.workspace?.name} to verify your Slack account.
            </p>
          ) : null}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {query.isError && (
            <p role="alert" className="text-sm text-destructive">
              Couldn&apos;t refresh your Slack account.{' '}
              <button className="underline" onClick={() => void query.refetch()}>
                Try again
              </button>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {data.available && (!data.connected || unlinked) && (
              <Button
                variant="outline"
                disabled={busy || query.isError}
                onClick={() =>
                  void run(async () => {
                    const { url } = await slackAccountService.authorize();
                    window.location.assign(url);
                  })
                }
              >
                <SlackIcon size={16} />
                Sign in with Slack
              </Button>
            )}
            {data.account && !unlinked && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await slackAccountService.disconnect();
                    setUnlinked(true);
                    await query.refetch({ cancelRefetch: false });
                  })
                }
              >
                <Unlink className="h-4 w-4" />
                Unlink
              </Button>
            )}
          </div>
        </div>
      )}
    </SettingsCard>
  );
}
