// Platform Admin → Notifications: how long a notification is kept, the state
// of the delivery channels the platform has registered
// (lambda/shared/notification-registry.js), and the set-up of Slack, of
// Microsoft Teams and of browser push. The in-app channel needs no set-up; a channel that does
// brings its own set-up with it.
//
// The card shows the shared read and never puts the answer of a save into the
// cache itself (services/notificationSettings.ts refreshes the read).

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BellRing, Clock, Send } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RelativeTime } from '@/components/ui/relative-time';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SlackNotificationsCard } from '../SlackNotificationsCard';
import { TeamsNotificationsCard } from '../TeamsNotificationsCard';
import { useAuth } from '@/contexts/AuthContext';
import { querySessionOpen } from '@/lib/queryClient';
import { platformNotificationSettingsQuery } from '@/lib/settingsQueries';
import type { ConfigStatusKey } from '@/lib/statusModel';
import {
  WEB_PUSH_CHANNEL,
  isWebPushContact,
  notificationSettingsService,
  webPushSettingsOf,
  type NotificationChannel,
  type NotificationChannelState,
  type PlatformNotificationSettings,
} from '@/services/notificationSettings';

// Chat providers bring a card of their own instead of a line in the list.
const PROVIDER_CHANNELS = ['slack', 'teams'];

const CHANNEL_STATUS: Record<NotificationChannelState, ConfigStatusKey> = {
  configured: 'configured',
  error: 'error',
  not_configured: 'none',
};

export function NotificationsTab() {
  const settings = useQuery({
    ...platformNotificationSettingsQuery(),
    enabled: querySessionOpen,
  });

  if (settings.isPending) {
    return <Skeleton className="h-40 w-full" label="Loading notification settings" />;
  }
  if (!settings.data) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t load the notification settings.
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void settings.refetch()}
          loading={settings.isFetching}
        >
          Try again
        </Button>
      </div>
    );
  }
  const { channels } = settings.data;
  const webPush = channels.find(({ id }) => id === WEB_PUSH_CHANNEL);
  const hasChannel = (id: string) => channels.some((channel) => channel.id === id);
  const listedChannels = channels.filter(({ id }) => !PROVIDER_CHANNELS.includes(id));
  return (
    <div className="space-y-6">
      <RetentionCard settings={settings.data} />
      {hasChannel('slack') && <SlackNotificationsCard />}
      {hasChannel('teams') && <TeamsNotificationsCard />}
      {listedChannels.length > 0 && <ChannelsCard channels={listedChannels} />}
      {webPush && <BrowserPushCard channel={webPush} />}
    </div>
  );
}

function RetentionCard({ settings }: { settings: PlatformNotificationSettings }) {
  const { minDays, maxDays, defaultDays } = settings.retentionLimits;
  // The text of the field once it was edited. A text that equals the stored
  // period is no change.
  const [entered, setEntered] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);

  const text = entered ?? String(settings.retentionDays);
  const days = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  const valid = days >= minDays && days <= maxDays;

  const save = async () => {
    setSaving(true);
    setSaveResult(null);
    try {
      await notificationSettingsService.savePlatform(days);
      setSaveResult('saved');
    } catch (error) {
      console.error('Failed to save the notification retention period:', error);
      setSaveResult('error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard
      icon={<Clock />}
      title="Retention"
      description="How long a notification stays in the inbox of a person before it is removed."
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="notification-retention-days" className="text-xs font-medium">
            Keep notifications for (days)
          </label>
          <Input
            id="notification-retention-days"
            type="number"
            inputMode="numeric"
            min={minDays}
            max={maxDays}
            step={1}
            className="w-28"
            value={text}
            aria-invalid={!valid}
            aria-describedby="notification-retention-help"
            onChange={(event) => {
              setSaveResult(null);
              setEntered(event.target.value);
            }}
          />
          {!valid && (
            <p role="alert" className="text-xs text-destructive">
              Enter a whole number of days from {minDays} to {maxDays}.
            </p>
          )}
          <p id="notification-retention-help" className="text-[11px] text-muted-foreground">
            From {minDays} to {maxDays} days; {defaultDays} unless you change it. The period counts
            from the time a notification is written, read or not. A change applies to notifications
            written afterwards, within a few minutes; the ones that exist keep the date they were
            given.
          </p>
        </div>
        <SaveStatusButton
          onClick={save}
          disabled={!valid || days === settings.retentionDays}
          saving={saving}
          label="Save retention"
          result={saveResult}
          errorMessage="Couldn't save the retention period. Try again."
        />
      </div>
    </SettingsCard>
  );
}

function ChannelsCard({ channels }: { channels: NotificationChannel[] }) {
  return (
    <SettingsCard
      icon={<Send />}
      title="Delivery channels"
      description="Where a notification reaches a person besides the inbox. A person can choose a channel once it is configured."
    >
      <ul className="divide-y rounded-lg border">
        {channels.map((channel) => (
          <li key={channel.id} className="space-y-1 px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{channel.label}</span>
              <ConfigStatusBadge status={CHANNEL_STATUS[channel.state]} />
            </div>
            <p className="text-xs text-muted-foreground">{channel.description}</p>
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

// The set-up of browser push: the key pair of the platform, which the
// platform generates itself, and the contact the push services are given.
// The private key is stored as a secret and never comes back to the browser.
function BrowserPushCard({ channel }: { channel: NotificationChannel }) {
  const { user } = useAuth();
  const stored = webPushSettingsOf(channel);
  // The text of the field once it was edited. Until a contact is stored, the
  // address of the administrator is offered.
  const [entered, setEntered] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<'keys' | 'contact' | null>(null);
  const [result, setResult] = useState<'generated' | 'saved' | 'error' | null>(null);

  const text = entered ?? stored?.contact ?? (user?.email ? `mailto:${user.email}` : '');
  const contact = text.trim();
  const valid = isWebPushContact(contact);

  const run = async (kind: 'keys' | 'contact', change: () => Promise<unknown>) => {
    setBusy(kind);
    setResult(null);
    try {
      await change();
      setEntered(null);
      setResult(kind === 'keys' ? 'generated' : 'saved');
    } catch (error) {
      console.error('Failed to change the set-up of browser push:', error);
      setResult('error');
    } finally {
      setBusy(null);
    }
  };
  const generate = () => run('keys', () => notificationSettingsService.generatePushKeys(contact));
  const saveContact = () =>
    run('contact', () => notificationSettingsService.savePushContact(contact));

  return (
    <SettingsCard
      icon={<BellRing />}
      title="Browser push"
      badge={<ConfigStatusBadge status={CHANNEL_STATUS[channel.state]} />}
      description="Notifications that reach a person in their browser or on their device, also while the application is closed. It needs a key pair, which the platform generates here."
    >
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground" data-testid="browser-push-key-state">
          {stored ? (
            <>
              A key pair exists. <RelativeTime value={stored.generatedAt} prefix="Generated" />. The
              private key is stored as a secret and is not shown.
            </>
          ) : (
            'No key pair yet. Generate one to make browser push available to everybody.'
          )}
        </p>

        <div className="space-y-1.5">
          <label htmlFor="browser-push-contact" className="text-xs font-medium">
            Contact
          </label>
          <Input
            id="browser-push-contact"
            className="max-w-md"
            placeholder="mailto:platform@example.com"
            value={text}
            aria-invalid={!valid}
            aria-describedby="browser-push-contact-help"
            onChange={(event) => {
              setResult(null);
              setEntered(event.target.value);
            }}
          />
          {!valid && (
            <p role="alert" className="text-xs text-destructive">
              Enter an address that starts with mailto: or https://.
            </p>
          )}
          <p id="browser-push-contact-help" className="text-[11px] text-muted-foreground">
            The push services of the browser vendors are given this address with every message, to
            reach the operator of this platform if something is wrong. Use a shared mailbox or a
            page, not a person who may leave.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {stored ? (
            <>
              <Button
                size="sm"
                onClick={() => void saveContact()}
                disabled={!valid || contact === stored.contact || busy !== null}
                loading={busy === 'contact'}
              >
                Save contact
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirming(true)}
                disabled={!valid || busy !== null}
                loading={busy === 'keys'}
              >
                Generate a new key pair
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              onClick={() => void generate()}
              disabled={!valid}
              loading={busy === 'keys'}
            >
              Generate key pair
            </Button>
          )}
          {result === 'generated' && (
            <span role="status" className="text-xs text-muted-foreground">
              Key pair generated
            </span>
          )}
          {result === 'saved' && (
            <span role="status" className="text-xs text-muted-foreground">
              Saved
            </span>
          )}
          {result === 'error' && (
            <span role="alert" className="text-xs text-destructive">
              Couldn&apos;t change the set-up of browser push. Try again.
            </span>
          )}
        </div>
      </div>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Generate a new key pair?</AlertDialogTitle>
            <AlertDialogDescription>
              Every device that has browser push turned on stops receiving it: a device works only
              with the key pair it subscribed with. Each browser subscribes again by itself the next
              time its person opens the application; until then that person gets no push
              notifications. Notifications still arrive under the bell.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                void generate();
              }}
            >
              Generate a new key pair
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}
