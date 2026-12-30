import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, ExternalLink, Plus, RefreshCw, ShieldCheck, Unplug, X } from 'lucide-react';
import { SlackIcon } from '@/components/icons/slack';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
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
  const query = useQuery({ ...slackNotificationSettingsQuery(), enabled: querySessionOpen });
  const [editing, setEditing] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const [wantsTypedReplies, setWantsTypedReplies] = useState<boolean | null>(null);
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
      setError(err instanceof Error ? err.message : 'Could not update Slack settings.');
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
      description="Slack app used for notifications."
    >
      {query.isPending ? (
        <Skeleton className="h-28 w-full" label="Loading Slack settings" />
      ) : !data ? (
        <div className="space-y-3">
          <p role="alert" className="text-xs text-destructive">
            Couldn&apos;t load Slack settings.
          </p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {query.isError && (
            <p role="alert" className="text-xs text-destructive">
              Couldn&apos;t refresh Slack settings.{' '}
              <button className="underline" onClick={() => void query.refetch()}>
                Try again
              </button>
            </p>
          )}
          {editing || !data.appConfigured ? (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="slack-client-id" className="text-xs">
                    Client ID
                  </Label>
                  <Input
                    id="slack-client-id"
                    autoComplete="off"
                    className="font-mono text-sm h-9"
                    value={clientId}
                    onChange={(event) => setClientId(event.target.value)}
                    placeholder={data.appConfigured ? 'New Client ID' : 'Paste from your OAuth app'}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="slack-client-secret" className="text-xs">
                    Client Secret
                  </Label>
                  <Input
                    id="slack-client-secret"
                    type="password"
                    autoComplete="off"
                    className="font-mono text-sm h-9"
                    value={clientSecret}
                    onChange={(event) => setClientSecret(event.target.value)}
                    placeholder={
                      data.appConfigured ? 'New Client Secret' : 'Paste from your OAuth app'
                    }
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="slack-signing-secret" className="text-xs">
                    Signing Secret (optional)
                  </Label>
                  <Input
                    id="slack-signing-secret"
                    type="password"
                    autoComplete="off"
                    aria-describedby="slack-signing-secret-hint"
                    className="font-mono text-sm h-9"
                    value={signingSecret}
                    onChange={(event) => setSigningSecret(event.target.value)}
                    placeholder={
                      data.repliesEnabled
                        ? 'Leave empty to keep the current one'
                        : 'Paste from Basic Information'
                    }
                  />
                  <p id="slack-signing-secret-hint" className="text-xs text-muted-foreground">
                    Lets people reply to discussions from Slack. Turn on Interactivity in the Slack
                    app first, as the setup guide describes.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <SaveStatusButton
                  label="Save credentials"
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
                      await service.saveApp(data.revision, {
                        clientId: clientId.trim(),
                        clientSecret: clientSecret.trim(),
                        ...(signingSecret.trim() ? { signingSecret: signingSecret.trim() } : {}),
                      });
                      setClientId('');
                      setClientSecret('');
                      setSigningSecret('');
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
                      setSigningSecret('');
                      setResult(null);
                      setError(null);
                    }}
                  >
                    Cancel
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
                {message === 'Credentials updated' ? message : 'Credentials stored securely'}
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
                <RefreshCw className="h-3 w-3" /> Rotate
              </Button>
            </div>
          )}
          {data.workspace && (
            <p className="text-sm">
              Workspace: <span className="font-medium">{data.workspace.name}</span>
            </p>
          )}
          {data.appConfigured && !editing && (
            <p className="text-xs text-muted-foreground">
              {data.repliesEnabled
                ? 'Replies from Slack are on.'
                : 'Replies from Slack are off. To turn them on, select Rotate and add the Signing Secret.'}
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
                  aria-label="Dismiss message"
                  onClick={() => setMessage(null)}
                >
                  <X aria-hidden="true" />
                </Button>
              }
            >
              {message}
            </Alert>
          )}
          {data.repliesEnabled && !editing && (
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <Label htmlFor="slack-typed-replies" className="text-xs">
                  Typed replies
                </Label>
                <p id="slack-typed-replies-hint" className="text-xs text-muted-foreground">
                  Lets the app read what people write to it, so they can type a reply in a Slack
                  thread. Takes effect when you select{' '}
                  {data.workspace ? 'Reconnect' : 'Add to Slack'}.
                </p>
              </div>
              <Switch
                id="slack-typed-replies"
                aria-describedby="slack-typed-replies-hint"
                checked={wantsTypedReplies ?? data.typedReplies}
                onCheckedChange={setWantsTypedReplies}
                disabled={!!busy}
              />
            </div>
          )}
          {data.appConfigured && !editing && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy || query.isFetching || query.isError}
                onClick={() =>
                  void run('authorize', async () => {
                    const { url } = await service.authorize(
                      data.revision,
                      data.repliesEnabled && (wantsTypedReplies ?? data.typedReplies),
                    );
                    window.location.assign(url);
                  })
                }
              >
                {data.workspace ? <RefreshCw aria-hidden="true" /> : <Plus aria-hidden="true" />}
                {data.workspace ? 'Reconnect' : 'Add to Slack'}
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
                        if (!checked.issue) setMessage('Slack connection is working.');
                      })
                    }
                    loading={busy === 'check'}
                  >
                    <CheckCircle2 aria-hidden="true" />
                    Check connection
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!busy || query.isFetching || query.isError}
                      >
                        <Unplug aria-hidden="true" />
                        Disconnect
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Disconnect Slack?</AlertDialogTitle>
                        <AlertDialogDescription>
                          Slack notifications will stop. Your app credentials and saved notification
                          choices will be kept.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() =>
                            void run('disconnect', async () => {
                              await service.disconnect(data.revision);
                              setMessage('Slack disconnected');
                            })
                          }
                        >
                          Disconnect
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
              Open Slack app management <ExternalLink className="h-3 w-3" />
            </a>
            <ol className="list-decimal list-inside space-y-1 leading-relaxed">
              <li>
                Create a Slack app: choose Pick features, name it AI-DLC and select your workspace.
              </li>
              <li>
                Under OAuth &amp; Permissions, add the bot scope <code>chat:write</code> and the
                callback URLs below. Personal account linking requests <code>openid</code> and{' '}
                <code>profile</code> separately when each person signs in with Slack.
              </li>
              <li>
                Copy the Client ID and Client Secret from Basic Information, then save them above.
              </li>
              <li>Click Add to Slack and approve access to your workspace.</li>
              <li>
                To let people reply from Slack, turn on Interactivity &amp; Shortcuts with the
                Request URL below, then save the Signing Secret from Basic Information with the
                credentials above.
              </li>
              <li>
                For typed replies, turn on Event Subscriptions with the same Request URL, subscribe
                to the bot event <code>message.im</code>, and allow messages under App Home. Then
                turn on Typed replies here and reconnect.
              </li>
            </ol>
            <div className="space-y-1">
              <p className="font-medium text-foreground">Authorization callback URL</p>
              <code className="block break-all rounded-md border bg-background px-2 py-1.5 font-mono text-[11px]">
                {data.redirectUri}
              </code>
              <p className="font-medium text-foreground">Account linking callback URL</p>
              <code className="block break-all rounded-md border bg-background px-2 py-1.5 font-mono text-[11px]">
                {data.redirectUri.replace('/slack/callback', '/slack/account/callback')}
              </code>
              <p className="font-medium text-foreground">Interactivity Request URL</p>
              <code className="block break-all rounded-md border bg-background px-2 py-1.5 font-mono text-[11px]">
                {data.redirectUri.replace('/slack/callback', '/api/slack/interactions')}
              </code>
            </div>
          </SetupGuideToggle>
        </div>
      )}
    </SettingsCard>
  );
}
