// Platform Admin → Notifications: how long a notification is kept, and the
// state of the delivery channels the platform has registered
// (lambda/shared/notification-registry.js). The in-app channel needs no
// set-up; a channel that does brings its own setup with it.
//
// The card shows the shared read and never puts the answer of a save into the
// cache itself (services/notificationSettings.ts refreshes the read).

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SlackNotificationsCard } from '../SlackNotificationsCard';
import { querySessionOpen } from '@/lib/queryClient';
import { platformNotificationSettingsQuery } from '@/lib/settingsQueries';
import type { ConfigStatusKey } from '@/lib/statusModel';
import {
  notificationSettingsService,
  type NotificationChannel,
  type NotificationChannelState,
  type PlatformNotificationSettings,
} from '@/services/notificationSettings';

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
  return (
    <div className="space-y-6">
      <RetentionCard settings={settings.data} />
      {settings.data.channels.some(({ id }) => id === 'slack') && <SlackNotificationsCard />}
      {settings.data.channels.some(({ id }) => id !== 'slack') && (
        <ChannelsCard channels={settings.data.channels.filter(({ id }) => id !== 'slack')} />
      )}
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
