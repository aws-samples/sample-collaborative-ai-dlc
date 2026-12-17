// The Notifications card of the account settings: for each registered kind of
// notification, whether the person gets it at all, and on which of the
// delivery channels the platform has set up besides the bell.
//
// A kind that is switched off is not written for the person: it is neither
// under the bell nor on a channel. The kinds and the channels come from the
// server (lambda/shared/notification-registry.js); this card knows none of
// them.
//
// What the person changed stays in this card until it is saved. A save
// refreshes the shared read (services/notificationSettings.ts), and the card
// shows that read: it never puts the answer of a save into the cache itself,
// so a late answer for one account cannot appear for another.

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { querySessionOpen } from '@/lib/queryClient';
import { personalNotificationSettingsQuery } from '@/lib/settingsQueries';
import {
  notificationSettingsService,
  type NotificationTypeChoices,
  type NotificationTypeSetting,
} from '@/services/notificationSettings';

type Choice = Pick<NotificationTypeSetting, 'enabled' | 'channels'>;

const sameChoice = (a: Choice, b: Choice) =>
  a.enabled === b.enabled &&
  a.channels.length === b.channels.length &&
  a.channels.every((channel) => b.channels.includes(channel));

export function NotificationSettingsCard() {
  const settings = useQuery({
    ...personalNotificationSettingsQuery(),
    enabled: querySessionOpen,
  });
  // What the person chose in this card, by type ID. An entry that equals what
  // is in force is no change.
  const [chosen, setChosen] = useState<Record<string, Choice>>({});
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);

  const types = settings.data?.types ?? [];
  const channels = settings.data?.channels ?? [];
  const available = channels.filter((channel) => channel.state === 'configured');
  const choiceOf = (type: NotificationTypeSetting): Choice => chosen[type.id] ?? type;
  const changed = types.some((type) => !sameChoice(choiceOf(type), type));

  const choose = (type: NotificationTypeSetting, change: Partial<Choice>) => {
    setSaveResult(null);
    setChosen((current) => ({ ...current, [type.id]: { ...choiceOf(type), ...change } }));
  };

  const save = async () => {
    setSaving(true);
    setSaveResult(null);
    // The channels of a kind are sent only when the person could choose among
    // them. With no available channel, the server keeps earlier choices, or
    // uses the defaults if the person has never chosen.
    const choices: NotificationTypeChoices = Object.fromEntries(
      types.map((type) => {
        const { enabled, channels: selected } = choiceOf(type);
        return [type.id, available.length > 0 ? { enabled, channels: selected } : { enabled }];
      }),
    );
    try {
      await notificationSettingsService.saveMine(choices);
      setSaveResult('saved');
    } catch (error) {
      console.error('Failed to save notification settings:', error);
      setSaveResult('error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard
      icon={<Bell />}
      title="Notifications"
      description="Choose which kinds of notification you get. A kind you switch off no longer reaches you: not under the bell and not on a delivery channel."
    >
      {settings.isPending ? (
        <Skeleton className="h-24 w-full" label="Loading notification settings" />
      ) : !settings.data ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            Couldn&apos;t load your notification settings.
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
      ) : (
        <div className="space-y-4">
          {channels.length === 0 ? (
            <p
              className="rounded-lg border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground"
              data-testid="notification-settings-no-channels"
            >
              No delivery channel is available on this platform yet, so the kinds you switch on
              reach you under the bell only.
            </p>
          ) : (
            <ul className="space-y-1.5" aria-label="Delivery channels">
              {channels.map((channel) => (
                <li key={channel.id} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium">{channel.label}</span>
                  <ConfigStatusBadge
                    status={channel.state === 'configured' ? 'configured' : 'none'}
                    label={channel.state === 'configured' ? 'Available' : 'Not available'}
                  />
                  <span className="text-muted-foreground">{channel.description}</span>
                </li>
              ))}
            </ul>
          )}

          <ul className="divide-y rounded-lg border">
            {types.map((type) => {
              const choice = choiceOf(type);
              const switchId = `notification-type-${type.id}`;
              return (
                <li key={type.id} className="space-y-2 px-3.5 py-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="space-y-1">
                      <label htmlFor={switchId} className="text-sm font-medium">
                        {type.label}
                      </label>
                      <p id={`${switchId}-description`} className="text-xs text-muted-foreground">
                        {type.description}
                      </p>
                    </div>
                    <Switch
                      id={switchId}
                      aria-describedby={`${switchId}-description`}
                      checked={choice.enabled}
                      onCheckedChange={(enabled) => choose(type, { enabled })}
                    />
                  </div>
                  {choice.enabled && available.length > 0 && (
                    <fieldset className="flex flex-wrap gap-x-4 gap-y-1.5">
                      <legend className="sr-only">{type.label}: delivery channels</legend>
                      {available.map((channel) => (
                        <label key={channel.id} className="flex items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            className="h-4 w-4 accent-primary"
                            aria-label={`${type.label}: ${channel.label}`}
                            checked={choice.channels.includes(channel.id)}
                            onChange={(event) =>
                              choose(type, {
                                channels: event.target.checked
                                  ? [...choice.channels, channel.id]
                                  : choice.channels.filter((id) => id !== channel.id),
                              })
                            }
                          />
                          {channel.label}
                        </label>
                      ))}
                    </fieldset>
                  )}
                </li>
              );
            })}
          </ul>

          <SaveStatusButton
            onClick={save}
            disabled={!changed}
            saving={saving}
            label="Save notifications"
            result={saveResult}
            errorMessage="Couldn't save your notification settings. Try again."
          />
        </div>
      )}
    </SettingsCard>
  );
}
