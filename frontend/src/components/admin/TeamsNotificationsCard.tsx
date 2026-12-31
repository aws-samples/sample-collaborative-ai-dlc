// Platform Admin → Notifications → Microsoft Teams: the credentials of the
// single-tenant bot the platform sends with. The server stores them only once
// Microsoft Entra ID accepted them, and never returns the client secret.
import { uiI18n } from '@/lib/i18n';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  ExternalLink,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Unplug,
  X,
} from 'lucide-react';
import { MsIcon } from '@/components/icons/ms';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert } from '@/components/ui/alert';
import { CopyButton } from '@/components/ui/key-value-list';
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
import { teamsNotificationSettingsQuery } from '@/lib/settingsQueries';
import { querySessionOpen } from '@/lib/queryClient';
import type { ConfigStatusKey } from '@/lib/statusModel';
import {
  teamsNotificationSettingsService as service,
  type NotificationChannelState,
  type TeamsBotCredentials,
  type TeamsNotificationSettings,
} from '@/services/notificationSettings';

const EMPTY_CREDENTIALS: TeamsBotCredentials = { tenantId: '', clientId: '', clientSecret: '' };

const CREDENTIAL_FIELDS: { key: keyof TeamsBotCredentials; label: string; secret?: boolean }[] = [
  {
    key: 'tenantId',
    get label() {
      return uiI18n.t('teamsNotificationsCard.directoryTenantId');
    },
  },
  {
    key: 'clientId',
    get label() {
      return uiI18n.t('teamsNotificationsCard.appClientId');
    },
  },
  {
    key: 'clientSecret',
    get label() {
      return uiI18n.t('teamsNotificationsCard.clientSecret');
    },
    secret: true,
  },
];

const STATUS: Record<NotificationChannelState, ConfigStatusKey> = {
  configured: 'configured',
  error: 'error',
  not_configured: 'none',
};

const trimmed = (credentials: TeamsBotCredentials): TeamsBotCredentials => ({
  tenantId: credentials.tenantId.trim(),
  clientId: credentials.clientId.trim(),
  clientSecret: credentials.clientSecret.trim(),
});

export function TeamsNotificationsCard() {
  const query = useQuery({ ...teamsNotificationSettingsQuery(), enabled: querySessionOpen });
  const data = query.data;
  return (
    <SettingsCard
      icon={
        // The card title already names the provider: the icon is decoration.
        <span aria-hidden="true">
          <MsIcon />
        </span>
      }
      title="Microsoft Teams"
      badge={data && <ConfigStatusBadge status={STATUS[data.state]} />}
      description={uiI18n.t('teamsNotificationsCard.botUsedForNotifications')}
    >
      {query.isPending ? (
        <Skeleton
          className="h-28 w-full"
          label={uiI18n.t('teamsNotificationsCard.loadingSettings')}
        />
      ) : !data ? (
        <div className="space-y-3">
          <p role="alert" className="text-xs text-destructive">
            {uiI18n.t('teamsNotificationsCard.couldNotLoad')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            {uiI18n.t('notifications.tryAgain')}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {query.isError && (
            <p role="alert" className="text-xs text-destructive">
              {uiI18n.t('teamsNotificationsCard.couldNotRefresh')}{' '}
              <button className="underline" onClick={() => void query.refetch()}>
                {uiI18n.t('notifications.tryAgain')}
              </button>
            </p>
          )}
          <TeamsSettings data={data} isStale={query.isFetching || query.isError} />
        </div>
      )}
    </SettingsCard>
  );
}

function TeamsSettings({ data, isStale }: { data: TeamsNotificationSettings; isStale: boolean }) {
  const [editing, setEditing] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: string, work: () => Promise<string | null>) => {
    setBusy(action);
    setError(null);
    setMessage(null);
    setSaveResult(null);
    try {
      setMessage(await work());
      if (action === 'save') setSaveResult('saved');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : uiI18n.t('teamsNotificationsCard.couldNotUpdate'),
      );
      if (action === 'save') setSaveResult('error');
    } finally {
      setBusy(null);
    }
  };

  const save = (credentials: TeamsBotCredentials) =>
    run('save', async () => {
      await service.saveApp(data.revision, trimmed(credentials));
      setEditing(false);
      return uiI18n.t('teamsNotificationsCard.connected');
    });
  const check = () =>
    run('check', async () => {
      const checked = await service.check(data.revision);
      return checked.issue ? null : uiI18n.t('teamsNotificationsCard.connectionWorking');
    });
  const disconnect = () =>
    run('disconnect', async () => {
      await service.disconnect(data.revision);
      return uiI18n.t('teamsNotificationsCard.disconnected');
    });

  const isFormShown = editing || !data.appConfigured;
  return (
    <div className="space-y-4">
      {isFormShown ? (
        <CredentialsForm
          saving={busy === 'save'}
          saveResult={saveResult}
          error={error}
          disabled={!!busy || isStale}
          canCancel={data.appConfigured}
          onSave={save}
          onCancel={() => {
            setEditing(false);
            setError(null);
          }}
        />
      ) : (
        <StoredCredentials
          data={data}
          disabled={!!busy}
          onRotate={() => {
            setEditing(true);
            setMessage(null);
          }}
        />
      )}
      {data.issue && (
        <p role="alert" className="text-xs text-destructive">
          {data.issue.message}
        </p>
      )}
      {error && !isFormShown && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {message && <SuccessMessage message={message} onDismiss={() => setMessage(null)} />}
      {data.appConfigured && !editing && (
        <ConnectionActions
          isConnected={data.state !== 'not_configured'}
          checking={busy === 'check'}
          disabled={!!busy || isStale}
          onCheck={() => void check()}
          onDisconnect={() => void disconnect()}
        />
      )}
      <SetupGuideToggle open={guideOpen} onOpenChange={setGuideOpen}>
        <SetupGuide accountRedirectUri={data.accountRedirectUri} />
      </SetupGuideToggle>
    </div>
  );
}

function CredentialsForm({
  saving,
  saveResult,
  error,
  disabled,
  canCancel,
  onSave,
  onCancel,
}: {
  saving: boolean;
  saveResult: SaveResult;
  error: string | null;
  disabled: boolean;
  canCancel: boolean;
  onSave: (credentials: TeamsBotCredentials) => Promise<void>;
  onCancel: () => void;
}) {
  const [credentials, setCredentials] = useState(EMPTY_CREDENTIALS);
  const isComplete = Object.values(credentials).every((value) => value.trim());
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        {CREDENTIAL_FIELDS.map(({ key, label, secret }) => (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={`teams-${key}`} className="text-xs">
              {label}
            </Label>
            <Input
              id={`teams-${key}`}
              type={secret ? 'password' : 'text'}
              autoComplete={secret ? 'new-password' : 'off'}
              className="font-mono text-sm h-9"
              value={credentials[key]}
              onChange={(event) => setCredentials({ ...credentials, [key]: event.target.value })}
            />
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <SaveStatusButton
          label={uiI18n.t('teamsNotificationsCard.saveAndConnect')}
          saving={saving}
          result={saveResult}
          disabled={disabled || !isComplete}
          errorMessage={error ?? undefined}
          onClick={() => void onSave(credentials)}
        />
        {canCancel && (
          <Button variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
            {uiI18n.t('common.cancel')}
          </Button>
        )}
      </div>
    </div>
  );
}

function StoredCredentials({
  data,
  disabled,
  onRotate,
}: {
  data: TeamsNotificationSettings;
  disabled: boolean;
  onRotate: () => void;
}) {
  return (
    <div className="space-y-2">
      <dl className="grid gap-1 text-sm sm:grid-cols-[max-content_1fr] sm:gap-x-3">
        <dt className="text-muted-foreground">{uiI18n.t('teamsNotificationsCard.tenantId')}</dt>
        <dd className="font-mono text-xs break-all">{data.tenantId}</dd>
        <dt className="text-muted-foreground">{uiI18n.t('teamsNotificationsCard.appId')}</dt>
        <dd className="font-mono text-xs break-all">{data.clientId}</dd>
      </dl>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-dashed px-3.5 py-2.5">
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-agent-success" />
          {uiI18n.t('teamsNotificationsCard.clientSecretStoredSecurely')}
        </p>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={onRotate}
          className="h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="h-3 w-3" /> {uiI18n.t('teamsNotificationsCard.replaceCredentials')}
        </Button>
      </div>
    </div>
  );
}

function SuccessMessage({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <Alert
      tone="success"
      action={
        <Button
          variant="ghost"
          size="icon"
          className="-my-1 h-7 w-7"
          aria-label={uiI18n.t('slackNotificationsCard.dismissMessage')}
          onClick={onDismiss}
        >
          <X aria-hidden="true" />
        </Button>
      }
    >
      {message}
    </Alert>
  );
}

function ConnectionActions({
  isConnected,
  checking,
  disabled,
  onCheck,
  onDisconnect,
}: {
  isConnected: boolean;
  checking: boolean;
  disabled: boolean;
  onCheck: () => void;
  onDisconnect: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={disabled} onClick={onCheck} loading={checking}>
        {isConnected ? <CheckCircle2 aria-hidden="true" /> : <PlugZap aria-hidden="true" />}
        {isConnected
          ? uiI18n.t('slackNotificationsCard.checkConnection')
          : uiI18n.t('jiraCallback.connect')}
      </Button>
      {isConnected && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" size="sm" disabled={disabled}>
              <Unplug aria-hidden="true" />
              {uiI18n.t('git.disconnect')}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {uiI18n.t('teamsNotificationsCard.disconnectMicrosoftTeams')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {uiI18n.t('teamsNotificationsCard.disconnectDescription')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{uiI18n.t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={onDisconnect}>
                {uiI18n.t('git.disconnect')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

// The steps on the Microsoft side that the platform cannot show here.
const TEAMS_APP_GUIDE =
  'https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/main/docs/getting-started/setup.md#set-up-the-microsoft-side';

function SetupGuide({ accountRedirectUri }: { accountRedirectUri: string | null }) {
  return (
    <>
      <a
        href="https://learn.microsoft.com/azure/bot-service/bot-service-quickstart-registration"
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
      >
        {uiI18n.t('teamsNotificationsCard.registerBotWithAzure')}{' '}
        <ExternalLink className="h-3 w-3" />
      </a>
      <ol className="list-decimal list-inside space-y-1 leading-relaxed">
        <li>
          {uiI18n.t('teamsNotificationsCard.guideRegisterAppBefore')}{' '}
          <strong>{uiI18n.t('teamsNotificationsCard.singleTenantOnly')}</strong>
          {uiI18n.t('teamsNotificationsCard.guideRegisterAppAfter')}
        </li>
        <li>
          {uiI18n.t('teamsNotificationsCard.guideCreateBotBefore')}{' '}
          <strong>{uiI18n.t('teamsNotificationsCard.singleTenant')}</strong>{' '}
          {uiI18n.t('teamsNotificationsCard.guideCreateBotAfter')}
        </li>
        <li>
          <a
            href={TEAMS_APP_GUIDE}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
          >
            {uiI18n.t('teamsNotificationsCard.createAndInstallTeamsApp')}{' '}
            <ExternalLink className="h-3 w-3" />
          </a>
          {uiI18n.t('teamsNotificationsCard.teamsAcceptsMessages')}
        </li>
        <li>
          {uiI18n.t('teamsNotificationsCard.guideCopyIdsBefore')}{' '}
          <strong>{uiI18n.t('teamsNotificationsCard.secretValue')}</strong>{' '}
          {uiI18n.t('teamsNotificationsCard.guideCopyIdsAfter')}
        </li>
        {accountRedirectUri && (
          <li>
            {uiI18n.t('teamsNotificationsCard.guideRedirectBefore')}{' '}
            <strong>{uiI18n.t('teamsNotificationsCard.webPlatform')}</strong>{' '}
            {uiI18n.t('teamsNotificationsCard.guideRedirectAfter')}
          </li>
        )}
      </ol>
      {accountRedirectUri && (
        <div className="space-y-1">
          <p className="font-medium text-foreground">
            {uiI18n.t('teamsNotificationsCard.accountRedirectUri')}
          </p>
          <div className="flex items-center gap-1 rounded-md border bg-background px-2 py-1.5">
            <code className="min-w-0 flex-1 break-all font-mono text-[11px]">
              {accountRedirectUri}
            </code>
            <CopyButton
              label={uiI18n.t('teamsNotificationsCard.accountRedirectUri')}
              text={accountRedirectUri}
            />
          </div>
        </div>
      )}
    </>
  );
}
