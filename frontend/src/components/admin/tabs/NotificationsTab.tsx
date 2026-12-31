import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation();
  const settings = useQuery({
    ...platformNotificationSettingsQuery(),
    enabled: querySessionOpen,
  });

  if (settings.isPending) {
    return <Skeleton className="h-40 w-full" label={t('account.loading')} />;
  }
  if (!settings.data) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {t('notificationsTab.couldnTLoadTheNotificationSettings')}
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void settings.refetch()}
          loading={settings.isFetching}
        >
          {t('notifications.tryAgain')}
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
  const { t } = useTranslation();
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
      title={t('notificationsTab.retention')}
      description={t('notificationsTab.howLongANotificationStaysInThe')}
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="notification-retention-days" className="text-xs font-medium">
            {t('notificationsTab.keepNotificationsForDays')}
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
              {t('notificationsTab.enterAWholeNumberOfDaysFrom')} {minDays}{' '}
              {t('notificationsTab.to')} {maxDays}.
            </p>
          )}
          <p id="notification-retention-help" className="text-[11px] text-muted-foreground">
            {t('notificationsTab.from')} {minDays} {t('notificationsTab.to')} {maxDays}{' '}
            {t('notificationsTab.days')} {defaultDays}{' '}
            {t('notificationsTab.unlessYouChangeItThePeriodCounts')}
          </p>
        </div>
        <SaveStatusButton
          onClick={save}
          disabled={!valid || days === settings.retentionDays}
          saving={saving}
          label={t('notificationsTab.saveRetention')}
          result={saveResult}
          errorMessage={t('notificationsTab.couldnTSaveTheRetentionPeriodTry')}
        />
      </div>
    </SettingsCard>
  );
}

function ChannelsCard({ channels }: { channels: NotificationChannel[] }) {
  const { t } = useTranslation();
  return (
    <SettingsCard
      icon={<Send />}
      title={t('account.channels')}
      description={t('notificationsTab.whereANotificationReachesAPersonBesides')}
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
  const { t } = useTranslation();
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
      title={t('account.push')}
      badge={<ConfigStatusBadge status={CHANNEL_STATUS[channel.state]} />}
      description={t('notificationsTab.notificationsThatReachAPersonInTheir')}
    >
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground" data-testid="browser-push-key-state">
          {stored ? (
            <>
              {t('notificationsTab.aKeyPairExists')}{' '}
              <RelativeTime value={stored.generatedAt} prefix={t('notificationsTab.generated')} />
              {uiI18n.t('notificationsTab.thePrivateKeyIsStoredAsA')}
            </>
          ) : (
            t('notificationsTab.noKeyPairYetGenerateOneTo')
          )}
        </p>

        <div className="space-y-1.5">
          <label htmlFor="browser-push-contact" className="text-xs font-medium">
            {t('notificationsTab.contact')}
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
              {t('notificationsTab.enterAnAddressThatStartsWithMailto')}
            </p>
          )}
          <p id="browser-push-contact-help" className="text-[11px] text-muted-foreground">
            {t('notificationsTab.thePushServicesOfTheBrowserVendors')}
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
                {t('notificationsTab.saveContact')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirming(true)}
                disabled={!valid || busy !== null}
                loading={busy === 'keys'}
              >
                {t('notificationsTab.generateANewKeyPair')}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              onClick={() => void generate()}
              disabled={!valid}
              loading={busy === 'keys'}
            >
              {t('notificationsTab.generateKeyPair')}
            </Button>
          )}
          {result === 'generated' && (
            <span role="status" className="text-xs text-muted-foreground">
              {t('notificationsTab.keyPairGenerated')}
            </span>
          )}
          {result === 'saved' && (
            <span role="status" className="text-xs text-muted-foreground">
              {t('keys.saved')}
            </span>
          )}
          {result === 'error' && (
            <span role="alert" className="text-xs text-destructive">
              {t('notificationsTab.couldnTChangeTheSetUpOf')}
            </span>
          )}
        </div>
      </div>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('notificationsTab.generateANewKeyPair2')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('notificationsTab.everyDeviceThatHasBrowserPushTurned')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                void generate();
              }}
            >
              {t('notificationsTab.generateANewKeyPair')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}
