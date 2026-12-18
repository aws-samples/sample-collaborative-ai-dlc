import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Bell, Send } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SlackIcon } from '@/components/icons/slack';
import { MsIcon } from '@/components/icons/ms';
import { querySessionOpen } from '@/lib/queryClient';
import { spaceNotificationSettingsQuery } from '@/lib/settingsQueries';
import {
  notificationSettingsService,
  type NotificationTypeSetting,
  type SpaceNotificationChannel,
} from '@/services/notificationSettings';

interface Props {
  projectId: string;
  canEdit: boolean;
}

type Choice = Pick<NotificationTypeSetting, 'enabled' | 'channels'>;
type Section = 'types' | `channel:${string}`;
const channelSection = (id: string): Section => `channel:${id}`;
// The card title names the provider, so its logo is decoration.
const CHANNEL_ICONS: Record<string, ReactNode> = {
  slack: <SlackIcon size={24} />,
  teams: (
    <span aria-hidden="true">
      <MsIcon />
    </span>
  ),
};
const sameChoice = (a: Choice, b: Choice) =>
  a.enabled === b.enabled &&
  a.channels.length === b.channels.length &&
  a.channels.every((channel) => b.channels.includes(channel));

export function NotificationsTab(props: Props) {
  const { user } = useAuth();
  // A draft and any late save feedback belong to one account and one space.
  return <SpaceNotifications key={`${user?.userId}:${props.projectId}`} {...props} />;
}

function SpaceNotifications({ projectId, canEdit }: Props) {
  const settings = useQuery({
    ...spaceNotificationSettingsQuery(projectId),
    enabled: querySessionOpen,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const [chosen, setChosen] = useState<Record<string, Choice>>({});
  const [channelDrafts, setChannelDrafts] = useState<Record<string, string>>({});
  // The destination field being typed in. Its error waits until the person
  // leaves the field, so that it is not announced while they type.
  const [typingIn, setTypingIn] = useState<string | null>(null);
  const [saving, setSaving] = useState<Section | null>(null);
  const [refreshFailed, setRefreshFailed] = useState<Section | null>(null);
  const [saveResults, setSaveResults] = useState<Partial<Record<Section, SaveResult>>>({});
  const types = settings.data?.types ?? [];
  const available = (settings.data?.channels ?? []).filter(({ state }) => state === 'configured');
  const busy = saving !== null || refreshFailed !== null;
  const preferencesDisabled = !canEdit || available.length === 0 || busy;
  const destinationDisabled = !canEdit || busy;
  const destinationOf = (channel: SpaceNotificationChannel) =>
    channelDrafts[channel.id] ?? channel.channelId;
  const invalidDestination = (channel: SpaceNotificationChannel) =>
    destinationOf(channel) !== '' &&
    !new RegExp(channel.destination.pattern).test(destinationOf(channel));
  const showsDestinationError = (channel: SpaceNotificationChannel) =>
    typingIn !== channel.id && invalidDestination(channel);
  const choiceOf = (type: NotificationTypeSetting): Choice =>
    chosen[type.id] ?? { enabled: type.enabled, channels: type.channels };
  const preferencesChanged = types.some((type) => !sameChoice(choiceOf(type), type));
  const result = (section: Section, value: SaveResult) =>
    setSaveResults((current) => ({ ...current, [section]: value }));
  const choose = (type: NotificationTypeSetting, change: Partial<Choice>) => {
    setChosen((current) => ({ ...current, [type.id]: { ...choiceOf(type), ...change } }));
    result('types', null);
  };

  const refreshSaved = async (section: Section) => {
    // Keep the committed choices visible until a fresh read arrives. If that
    // read fails, retry the read rather than submitting the saved form again.
    const refreshed = await settings.refetch({ cancelRefetch: false });
    setRefreshFailed(refreshed.isError ? section : null);
    if (!refreshed.isError) {
      if (section === 'types') setChosen({});
      else
        setChannelDrafts((current) => {
          const next = { ...current };
          delete next[section.slice('channel:'.length)];
          return next;
        });
    }
  };

  const save = async (section: Section) => {
    const channel =
      section === 'types' ? undefined : available.find(({ id }) => channelSection(id) === section);
    if (
      section === 'types'
        ? preferencesDisabled || !preferencesChanged
        : destinationDisabled ||
          !channel ||
          destinationOf(channel) === channel.channelId ||
          invalidDestination(channel)
    )
      return;
    setSaving(section);
    result(section, null);
    try {
      await notificationSettingsService.saveSpace(
        projectId,
        section === 'types'
          ? {
              types: Object.fromEntries(types.map((type) => [type.id, choiceOf(type)])),
            }
          : { channels: { [channel!.id]: { channelId: destinationOf(channel!) } } },
      );
      result(section, 'saved');
      await refreshSaved(section);
    } catch {
      result(section, 'error');
    } finally {
      setSaving(null);
    }
  };

  if (settings.isPending) {
    return <Skeleton className="h-40 w-full" label="Loading space notification settings" />;
  }
  if (!settings.data) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t load space notification settings.
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void (refreshFailed ? refreshSaved(refreshFailed) : settings.refetch())}
          loading={settings.isFetching}
        >
          Try again
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SettingsCard
        icon={<Bell />}
        title="Notifications"
        description={
          <>
            Choose which kinds of notification are sent to this space’s delivery channels.{' '}
            <Link to="/account/settings" className="underline">
              Personal notification settings
            </Link>{' '}
            are separate.
          </>
        }
      >
        <div className="space-y-4">
          {available.length > 0 && (
            <ul className="space-y-1.5" aria-label="Delivery channels">
              {available.map((channel) => {
                return (
                  <li key={channel.id} className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium">{channel.label}</span>
                    <ConfigStatusBadge status="configured" label="Available" />
                    <span className="text-muted-foreground">{channel.description}</span>
                  </li>
                );
              })}
            </ul>
          )}
          {available.length === 0 && (
            <p className="rounded-lg border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
              A platform administrator must configure a delivery channel before these settings can
              be changed.
            </p>
          )}
          {!canEdit && (
            <p className="text-xs text-muted-foreground">
              Only Space Owners can change notification settings.
            </p>
          )}
          <ul className="divide-y rounded-lg border">
            {types.map((type) => {
              const choice = choiceOf(type);
              return (
                <li key={type.id} className="space-y-2 px-3.5 py-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="space-y-1">
                      <label
                        htmlFor={`space-notification-${type.id}`}
                        className="text-sm font-medium"
                      >
                        {type.label}
                      </label>
                      <p
                        id={`space-notification-${type.id}-description`}
                        className="text-xs text-muted-foreground"
                      >
                        {type.description}
                      </p>
                    </div>
                    <Switch
                      id={`space-notification-${type.id}`}
                      aria-describedby={`space-notification-${type.id}-description`}
                      checked={choice.enabled}
                      disabled={preferencesDisabled}
                      onCheckedChange={(enabled) => choose(type, { enabled })}
                    />
                  </div>
                  {choice.enabled && available.length > 0 && (
                    <fieldset
                      className="flex flex-wrap gap-x-4 gap-y-1.5"
                      disabled={preferencesDisabled}
                    >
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
            onClick={() => void save('types')}
            disabled={preferencesDisabled || !preferencesChanged}
            saving={saving === 'types'}
            label="Save notifications"
            result={saveResults.types ?? null}
            errorMessage="Couldn't save space notification settings. Try again."
          />
        </div>
      </SettingsCard>
      {available.map((channel) => (
        <SettingsCard
          key={channel.id}
          icon={CHANNEL_ICONS[channel.id] ?? <Send />}
          title={channel.label}
          description={`Choose where ${channel.label} notifications are sent for this space.`}
        >
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor={`space-channel-${channel.id}`} className="text-sm font-medium">
                {channel.destination.label}
              </label>
              <Input
                id={`space-channel-${channel.id}`}
                value={destinationOf(channel)}
                placeholder={channel.destination.placeholder}
                disabled={destinationDisabled}
                aria-describedby={
                  showsDestinationError(channel)
                    ? `space-channel-${channel.id}-help space-channel-${channel.id}-error`
                    : `space-channel-${channel.id}-help`
                }
                aria-invalid={showsDestinationError(channel)}
                onChange={(event) => {
                  setTypingIn(channel.id);
                  setChannelDrafts((current) => ({
                    ...current,
                    [channel.id]: event.target.value.trim(),
                  }));
                  result(channelSection(channel.id), null);
                }}
                onBlur={() => setTypingIn(null)}
              />
              {/* The error is a live region that stays in the page, so that a
                  screen reader announces the text when it appears. */}
              <div>
                <p
                  id={`space-channel-${channel.id}-help`}
                  className="text-xs text-muted-foreground"
                >
                  {channel.destination.description}
                </p>
                <p
                  id={`space-channel-${channel.id}-error`}
                  aria-live="polite"
                  className="mt-2 text-xs text-destructive empty:mt-0"
                >
                  {showsDestinationError(channel) &&
                    `Enter a valid destination for ${channel.label}.`}
                </p>
              </div>
            </div>
            <SaveStatusButton
              onClick={() => void save(channelSection(channel.id))}
              disabled={
                destinationDisabled ||
                destinationOf(channel) === channel.channelId ||
                invalidDestination(channel)
              }
              saving={saving === channelSection(channel.id)}
              label={`Save ${channel.label} channel`}
              result={saveResults[channelSection(channel.id)] ?? null}
              errorMessage={`Couldn't save the ${channel.label} channel. Try again.`}
            />
          </div>
        </SettingsCard>
      ))}
      {refreshFailed && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-xs text-muted-foreground">
            Your settings were saved, but couldn&apos;t be reloaded. Reload them before making more
            changes.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshSaved(refreshFailed)}
            loading={settings.isFetching}
          >
            Reload settings
          </Button>
        </div>
      )}
    </div>
  );
}
