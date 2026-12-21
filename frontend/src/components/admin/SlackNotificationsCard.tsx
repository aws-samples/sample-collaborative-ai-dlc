import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, ExternalLink, Plus, RefreshCw, ShieldCheck, Unplug, X } from 'lucide-react';
import { SlackIcon } from '@/components/icons/slack';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SetupGuideToggle } from './SetupGuideToggle';
import { slackNotificationSettingsQuery } from '@/lib/settingsQueries';
import { querySessionOpen } from '@/lib/queryClient';
import { slackNotificationSettingsService as service } from '@/services/notificationSettings';

export function SlackNotificationsCard() {
  const { t } = useTranslation();
  const query = useQuery({ ...slackNotificationSettingsQuery(), enabled: querySessionOpen });
  const [editing, setEditing] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<SaveResult>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = query.data;

  const run = async (action: string, work: () => Promise<void>) => {
    setBusy(action);
    setError(null);
    setMessage(null);
    setResult(null);
    try {
      await work();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('slackNotificationsCard.couldNotUpdateSlackSettings'),
      );
      if (action === 'save') setResult('error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsCard
      icon={<SlackIcon size={24} />}
      title="Slack"
      badge={
        data && (
          <ConfigStatusBadge
            status={
              data.state === 'configured' ? 'configured' : data.state === 'error' ? 'error' : 'none'
            }
          />
        )
      }
      description={t('slackNotificationsCard.slackAppUsedForNotifications')}
    >
      {query.isPending ? (
        <Skeleton
          className="h-28 w-full"
          label={t('slackNotificationsCard.loadingSlackSettings')}
        />
      ) : !data ? (
        <div className="space-y-3">
          <p role="alert" className="text-xs text-destructive">
            {t('slackNotificationsCard.couldnTLoadSlackSettings')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            {t('notifications.tryAgain')}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {query.isError && (
            <p role="alert" className="text-xs text-destructive">
              {t('slackNotificationsCard.couldnTRefreshSlackSettings')}{' '}
              <button className="underline" onClick={() => void query.refetch()}>
                {t('notifications.tryAgain')}
              </button>
            </p>
          )}
          {editing || !data.appConfigured ? (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="slack-client-id" className="text-xs">
                    {t('oAuthAppConfigForm.clientID')}
                  </Label>
                  <Input
                    id="slack-client-id"
                    autoComplete="off"
                    className="font-mono text-sm h-9"
                    value={clientId}
                    onChange={(event) => setClientId(event.target.value)}
                    placeholder={
                      data.appConfigured
                        ? t('oAuthAppConfigForm.newClientID')
                        : t('oAuthAppConfigForm.pasteFromYourOAuthApp')
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="slack-client-secret" className="text-xs">
                    {t('oAuthAppConfigForm.clientSecret')}
                  </Label>
                  <Input
                    id="slack-client-secret"
                    type="password"
                    autoComplete="off"
                    className="font-mono text-sm h-9"
                    value={clientSecret}
                    onChange={(event) => setClientSecret(event.target.value)}
                    placeholder={
                      data.appConfigured
                        ? t('oAuthAppConfigForm.newClientSecret')
                        : t('oAuthAppConfigForm.pasteFromYourOAuthApp')
                    }
                  />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <SaveStatusButton
                  label={t('keys.save')}
                  saving={busy === 'save'}
                  result={result}
                  disabled={
                    !!busy ||
                    query.isFetching ||
                    query.isError ||
                    !clientId.trim() ||
                    !clientSecret.trim()
                  }
                  errorMessage={error ?? undefined}
                  onClick={() =>
                    void run('save', async () => {
                      await service.saveApp(data.revision, clientId.trim(), clientSecret.trim());
                      setClientId('');
                      setClientSecret('');
                      setEditing(false);
                      setResult('saved');
                      setMessage('Credentials updated');
                    })
                  }
                />
                {data.appConfigured && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!!busy}
                    onClick={() => {
                      setEditing(false);
                      setClientId('');
                      setClientSecret('');
                      setResult(null);
                      setError(null);
                    }}
                  >
                    {t('common.cancel')}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-dashed px-3.5 py-2.5">
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                {message === 'Credentials updated' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-agent-success" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5 text-agent-success" />
                )}
                {message === 'Credentials updated'
                  ? t('oAuthAppConfigForm.credentialsUpdated')
                  : t('oAuthAppConfigForm.credentialsStoredSecurely')}
              </p>
              <Button
                variant="ghost"
                size="sm"
                disabled={!!busy}
                onClick={() => {
                  setEditing(true);
                  setMessage(null);
                  setResult(null);
                }}
                className="h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <RefreshCw className="h-3 w-3" /> {t('keys.rotate')}
              </Button>
            </div>
          )}
          {data.workspace && (
            <p className="text-sm">
              {t('slackNotificationsCard.workspace')}{' '}
              <span className="font-medium">{data.workspace.name}</span>
            </p>
          )}
          {data.issue && (
            <p role="alert" className="text-xs text-destructive">
              {data.issue.message}
            </p>
          )}
          {error && result !== 'error' && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          {message && message !== 'Credentials updated' && (
            <Alert
              tone="success"
              action={
                <Button
                  variant="ghost"
                  size="icon"
                  className="-my-1 h-7 w-7"
                  aria-label={t('slackNotificationsCard.dismissMessage')}
                  onClick={() => setMessage(null)}
                >
                  <X aria-hidden="true" />
                </Button>
              }
            >
              {message}
            </Alert>
          )}
          {data.appConfigured && !editing && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy || query.isFetching || query.isError}
                onClick={() =>
                  void run('authorize', async () => {
                    const { url } = await service.authorize(data.revision);
                    window.location.assign(url);
                  })
                }
              >
                {data.workspace ? <RefreshCw aria-hidden="true" /> : <Plus aria-hidden="true" />}
                {data.workspace ? t('jira.retry') : t('slackNotificationsCard.addToSlack')}
              </Button>
              {data.workspace && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!!busy || query.isFetching || query.isError}
                    onClick={() =>
                      void run('check', async () => {
                        const checked = await service.check(data.revision);
                        if (!checked.issue)
                          setMessage(t('slackNotificationsCard.slackConnectionIsWorking'));
                      })
                    }
                    loading={busy === 'check'}
                  >
                    <CheckCircle2 aria-hidden="true" />
                    {t('slackNotificationsCard.checkConnection')}
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!busy || query.isFetching || query.isError}
                      >
                        <Unplug aria-hidden="true" />
                        {t('git.disconnect')}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>
                          {t('slackNotificationsCard.disconnectSlack')}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          {t('slackNotificationsCard.slackNotificationsWillStopYourAppCredentials')}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() =>
                            void run('disconnect', async () => {
                              await service.disconnect(data.revision);
                              setMessage(t('slackNotificationsCard.slackDisconnected'));
                            })
                          }
                        >
                          {t('git.disconnect')}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </>
              )}
            </div>
          )}
          <SetupGuideToggle open={guideOpen} onOpenChange={setGuideOpen}>
            <a
              href="https://api.slack.com/apps"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
            >
              {t('slackNotificationsCard.openSlackAppManagement')}{' '}
              <ExternalLink className="h-3 w-3" />
            </a>
            <ol className="list-decimal list-inside space-y-1 leading-relaxed">
              <li>{t('slackNotificationsCard.createASlackAppChoosePickFeatures')}</li>
              <li>
                {t('slackNotificationsCard.underOAuthPermissionsAddTheBotScope')}{' '}
                <code>chat:write</code>{' '}
                {t('slackNotificationsCard.andTheCallbackURLsBelowPersonalAccount')}{' '}
                <code>openid</code> {t('slackNotificationsCard.and')} <code>profile</code>{' '}
                {t('slackNotificationsCard.separatelyWhenEachPersonSignsInWith')}
              </li>
              <li>{t('slackNotificationsCard.copyTheClientIDAndClientSecret')}</li>
              <li>{t('slackNotificationsCard.clickAddToSlackAndApproveAccess')}</li>
            </ol>
            <div className="space-y-1">
              <p className="font-medium text-foreground">
                {t('oAuthAppConfigForm.authorizationCallbackURL')}
              </p>
              <code className="block break-all rounded-md border bg-background px-2 py-1.5 font-mono text-[11px]">
                {data.redirectUri}
              </code>
              <p className="font-medium text-foreground">
                {t('slackNotificationsCard.accountLinkingCallbackURL')}
              </p>
              <code className="block break-all rounded-md border bg-background px-2 py-1.5 font-mono text-[11px]">
                {data.redirectUri.replace('/slack/callback', '/slack/account/callback')}
              </code>
            </div>
          </SetupGuideToggle>
        </div>
      )}
    </SettingsCard>
  );
}
