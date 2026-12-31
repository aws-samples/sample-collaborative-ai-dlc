// Account settings → Microsoft Teams: the Microsoft account of the signed-in
// person, verified by a Microsoft sign-in through the bot a platform
// administrator connected. Only the display name comes back from the server.
import { uiI18n } from '@/lib/i18n';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Unlink } from 'lucide-react';
import { MsIcon } from '@/components/icons/ms';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfigStatusBadge } from './ConfigStatusBadge';
import { SettingsCard } from './SettingsCard';
import { personalTeamsAccountQuery } from '@/lib/settingsQueries';
import { querySessionOpen } from '@/lib/queryClient';
import { teamsAccountService, type TeamsAccountSettings } from '@/services/notificationSettings';

// The text next to it already names Microsoft: the icon is decoration.
const DecorativeMsIcon = ({ className }: { className?: string }) => (
  <span aria-hidden="true">
    <MsIcon className={className} />
  </span>
);

export function TeamsAccountCard() {
  const query = useQuery({
    ...personalTeamsAccountQuery(),
    enabled: querySessionOpen,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  // Set by a successful disconnect until a read shows no account, so a
  // refresh that fails or returns late does not show the old link.
  const [unlinked, setUnlinked] = useState(false);
  const heading = useRef<HTMLSpanElement>(null);
  const data = query.data;
  useEffect(() => {
    if (data && !data.account) setUnlinked(false);
  }, [data]);
  if (data && !data.available && !data.account) return null;
  const connected = Boolean(data?.connected) && !unlinked;

  return (
    <SettingsCard
      icon={<DecorativeMsIcon />}
      title={
        <span ref={heading} tabIndex={-1}>
          Microsoft Teams
        </span>
      }
      badge={
        data && (
          <ConfigStatusBadge
            status={connected ? 'configured' : 'none'}
            label={
              connected
                ? uiI18n.t('account.linked')
                : data.available
                  ? uiI18n.t('account.unlinked')
                  : uiI18n.t('account.unavailable')
            }
          />
        )
      }
      description={uiI18n.t('teamsAccountCard.connectYourMicrosoftAccount')}
    >
      {query.isPending ? (
        <Skeleton className="h-16 w-full" label={uiI18n.t('teamsAccountCard.loadingAccount')} />
      ) : !data ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            {uiI18n.t('teamsAccountCard.couldNotLoad')}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
            loading={query.isFetching}
          >
            {uiI18n.t('notifications.tryAgain')}
          </Button>
        </div>
      ) : (
        <TeamsAccount
          data={data}
          connected={connected}
          unlinked={unlinked}
          isRefreshFailed={query.isError}
          heading={heading}
          onRetry={() => void query.refetch()}
          onUnlinked={async () => {
            setUnlinked(true);
            await query.refetch({ cancelRefetch: false });
          }}
        />
      )}
    </SettingsCard>
  );
}

function TeamsAccount({
  data,
  connected,
  unlinked,
  isRefreshFailed,
  heading,
  onRetry,
  onUnlinked,
}: {
  data: TeamsAccountSettings;
  connected: boolean;
  unlinked: boolean;
  isRefreshFailed: boolean;
  heading: RefObject<HTMLSpanElement | null>;
  onRetry: () => void;
  onUnlinked: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isFocusPending, setFocusPending] = useState(false);
  const connectButton = useRef<HTMLButtonElement>(null);
  const hasAccount = Boolean(data.account) && !unlinked;
  // The Unlink button is gone after an unlink: keep the keyboard on the card,
  // on the button that links again, or on the title when it cannot be used.
  useEffect(() => {
    if (!isFocusPending || busy) return;
    const button = connectButton.current;
    (button && !button.disabled ? button : heading.current)?.focus();
    setFocusPending(false);
  }, [isFocusPending, busy, heading]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : uiI18n.t('teamsAccountCard.couldNotUpdate'),
      );
    } finally {
      setBusy(false);
    }
  };
  const connect = () =>
    run(async () => {
      const { url } = await teamsAccountService.authorize();
      window.location.assign(url);
    });
  const disconnect = () =>
    run(async () => {
      await teamsAccountService.disconnect();
      await onUnlinked();
      setFocusPending(true);
    });

  return (
    <div className="space-y-4">
      {hasAccount && <p className="text-sm">{data.account?.displayName}</p>}
      {!data.available ? (
        <p className="text-sm text-muted-foreground">
          {uiI18n.t('teamsAccountCard.notConnectedOnPlatform')}
        </p>
      ) : !connected ? (
        <p className="text-sm text-muted-foreground">
          {uiI18n.t('teamsAccountCard.signInWithWorkAccount')}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          {uiI18n.t('teamsAccountCard.messagesArriveInChat')}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {isRefreshFailed && (
        <p role="alert" className="text-sm text-destructive">
          {uiI18n.t('teamsAccountCard.couldNotRefresh')}{' '}
          <button className="underline" onClick={onRetry}>
            {uiI18n.t('notifications.tryAgain')}
          </button>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {data.available && !connected && (
          <Button
            ref={connectButton}
            variant="outline"
            disabled={busy || isRefreshFailed}
            onClick={() => void connect()}
          >
            <DecorativeMsIcon className="h-4 w-4" />
            {uiI18n.t('teamsAccountCard.connectMicrosoftTeams')}
          </Button>
        )}
        {hasAccount && (
          <Button variant="outline" disabled={busy} onClick={() => void disconnect()}>
            <Unlink aria-hidden="true" className="h-4 w-4" />
            {uiI18n.t('account.unlink')}
          </Button>
        )}
      </div>
    </div>
  );
}
