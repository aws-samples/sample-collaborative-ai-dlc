import { useTranslation } from 'react-i18next';
// The Browser push card of the account settings: turns push on and off for
// the browser or device the person is using, and lists the devices they have
// it on for.
//
// A push notification is shown by the browser, also while the application is
// closed (public/sw.js). Which kinds of notification arrive as push is chosen
// in the Notifications card, like for every channel.
//
// The card shows the shared read of the devices and never puts the answer of
// a change into the cache itself (services/notificationDevices.ts refreshes
// the read).

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BellRing } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { RelativeTime } from '@/components/ui/relative-time';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { querySessionOpen } from '@/lib/queryClient';
import { notificationDevicesQuery } from '@/lib/settingsQueries';
import { pushPermission, pushSupport, rememberedPushDevice } from '@/lib/webPush';
import { notificationDevicesService } from '@/services/notificationDevices';

type Problem = 'denied' | 'failed' | null;

const NOTE_CLASS = 'rounded-lg border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground';

export function BrowserPushCard({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const devices = useQuery({ ...notificationDevicesQuery(), enabled: querySessionOpen });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>(
    pushSupport() === 'supported' && pushPermission() === 'denied' ? 'denied' : null,
  );

  const support = pushSupport();
  const remembered = rememberedPushDevice();
  // On for this device: this person turned it on here, and the platform
  // still has the device.
  const here =
    remembered?.userId === userId
      ? devices.data?.devices.find(({ deviceId }) => deviceId === remembered.deviceId)
      : undefined;

  const run = async (change: () => Promise<Problem>) => {
    setBusy(true);
    setProblem(null);
    try {
      setProblem(await change());
    } catch (error) {
      console.error('Failed to change browser push:', error);
      setProblem('failed');
    } finally {
      setBusy(false);
    }
  };

  const turnOn = () =>
    run(async () => {
      const result = await notificationDevicesService.enableHere(userId);
      return result === 'enabled' ? null : result === 'denied' ? 'denied' : 'failed';
    });
  const remove = (deviceId: string) =>
    run(async () => {
      await notificationDevicesService.remove(userId, deviceId);
      return null;
    });

  return (
    <SettingsCard
      icon={<BellRing />}
      title={t('account.push')}
      badge={
        devices.data?.publicKey && support === 'supported' ? (
          <ConfigStatusBadge
            status={here ? 'configured' : 'none'}
            label={here ? t('account.on') : t('account.off')}
          />
        ) : undefined
      }
      description={t('account.pushHint')}
    >
      {devices.isPending ? (
        <Skeleton className="h-16 w-full" label={t('account.loadingDevices')} />
      ) : !devices.data ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            {t('account.devicesError')}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void devices.refetch()}
            loading={devices.isFetching}
          >
            {t('notifications.tryAgain')}
          </Button>
        </div>
      ) : !devices.data.publicKey ? (
        <p className={NOTE_CLASS} data-testid="browser-push-not-set-up">
          {t('account.setup')}
        </p>
      ) : (
        <div className="space-y-4">
          {support === 'unsupported' && <p className={NOTE_CLASS}>{t('account.unsupported')}</p>}
          {support === 'install' && <p className={NOTE_CLASS}>{t('account.ios')}</p>}
          {support === 'supported' && (
            <div className="space-y-2">
              {here ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void remove(here.deviceId)}
                  loading={busy}
                >
                  {t('account.disable')}
                </Button>
              ) : (
                <Button size="sm" onClick={() => void turnOn()} loading={busy}>
                  {t('account.enable')}
                </Button>
              )}
              {problem === 'denied' && (
                <p role="alert" className="text-xs text-destructive">
                  {t('account.blocked')}
                </p>
              )}
              {problem === 'failed' && (
                <p role="alert" className="text-xs text-destructive">
                  {t('account.changeError')}
                </p>
              )}
            </div>
          )}

          {devices.data.devices.length > 0 && (
            <ul className="divide-y rounded-lg border" aria-label={t('account.devices')}>
              {devices.data.devices.map((device) => (
                <li
                  key={device.deviceId}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3.5 py-2.5"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                      <span className="break-words">{device.label || t('account.unnamed')}</span>
                      {device.deviceId === here?.deviceId && (
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary">
                          {t('account.thisDevice')}
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      <RelativeTime
                        value={device.createdAt}
                        prefix={t('browserPushCard.turnedOn')}
                      />
                    </p>
                  </div>
                  {device.deviceId !== here?.deviceId && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void remove(device.deviceId)}
                      disabled={busy}
                      aria-label={t('account.removeDevice', {
                        name: device.label || t('account.noName'),
                      })}
                    >
                      {t('account.remove')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}

          <p className="text-[11px] text-muted-foreground">{t('account.kinds')}</p>
        </div>
      )}
    </SettingsCard>
  );
}
