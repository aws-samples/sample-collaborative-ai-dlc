import { useTranslation } from 'react-i18next';
// OAuth-app credential form for one provider (client id / client secret +
// collapsible setup guide). Card-free so it can live inside the GitHub
// source-control card, the GitLab card, or the Jira tracker card alike.
//
// Progressive disclosure: once credentials are stored the form collapses to a
// compact summary row with a "Rotate" action — no wall of empty inputs.
//
// One OAuth app per platform: for GitHub/GitLab these credentials power BOTH
// repo operations (clone/push/PRs) and issue browsing — the parent card's copy
// is responsible for making that clear.

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CheckCircle2, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react';
import { trackersService } from '@/services/trackers';
import { getTrackerProvider } from '@/lib/trackerProviders';
import { appOrigin } from '@/lib/appOrigin';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { SetupGuideToggle } from '@/components/admin/SetupGuideToggle';

interface Props {
  /** Tracker-provider id owning the OAuth secret slot (e.g. 'github-issues'). */
  providerId: string;
  configured: boolean;
  onSaved: () => void;
}

export function OAuthAppConfigForm({ providerId, configured, onSaved }: Props) {
  const { t } = useTranslation();
  // Collapsed summary when credentials already exist; expanded form otherwise.
  const [editing, setEditing] = useState(!configured);
  const [justRotated, setJustRotated] = useState(false);

  const [tenant, setTenant] = useState('');
  const needsTenant = providerId === 'azure-devops';
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);

  const meta = getTrackerProvider(providerId);
  const guide = meta.registration;
  // Built from the deployment's canonical origin, not the browsing origin — see
  // lib/appOrigin. This value has to match the redirect URI the backend sends.
  const callbackUrl = meta.callbackPath ? `${appOrigin()}${meta.callbackPath}` : null;

  const canSave =
    clientId.trim() !== '' &&
    clientSecret.trim() !== '' &&
    (!needsTenant || !!tenant.trim()) &&
    !saving;

  const handleSave = async () => {
    setSaving(true);
    setSaveResult(null);
    setErrorMessage(null);
    try {
      await trackersService.setOAuthConfig(
        providerId,
        clientId.trim(),
        clientSecret.trim(),
        ...(needsTenant ? [tenant.trim()] : []),
      );
      setClientId('');
      setClientSecret('');
      setTenant('');
      onSaved();
      if (configured) {
        // Rotation flow: collapse back and flash confirmation on the summary.
        setEditing(false);
        setJustRotated(true);
        setTimeout(() => setJustRotated(false), 4000);
      } else {
        setSaveResult('saved');
        setTimeout(() => setSaveResult((prev) => (prev === 'saved' ? null : prev)), 4000);
      }
    } catch (err) {
      setSaveResult('error');
      setErrorMessage(
        err instanceof Error ? err.message : t('oAuthAppConfigForm.failedToSaveCredentials'),
      );
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-dashed px-3.5 py-2.5">
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          {justRotated ? (
            <>
              <CheckCircle2 className="h-3.5 w-3.5 text-agent-success" />
              <span className="text-agent-success">
                {t('oAuthAppConfigForm.credentialsUpdated')}
              </span>
            </>
          ) : (
            <>
              <ShieldCheck className="h-3.5 w-3.5 text-agent-success" />
              {t('oAuthAppConfigForm.credentialsStoredSecurely')}
            </>
          )}
        </p>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setEditing(true)}
          className="h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="h-3 w-3" /> {t('keys.rotate')}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {needsTenant && (
        <div className="space-y-1.5">
          <Label htmlFor={`${providerId}-tenant`} className="text-xs">
            {t('oAuthAppConfigForm.directoryTenantID')}
          </Label>
          <Input
            id={`${providerId}-tenant`}
            value={tenant}
            onChange={(e) => setTenant(e.target.value)}
            autoComplete="off"
            className="font-mono text-sm h-9"
          />
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${providerId}-client-id`} className="text-xs">
            {t('oAuthAppConfigForm.clientID')}
          </Label>
          <Input
            id={`${providerId}-client-id`}
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder={
              configured
                ? t('oAuthAppConfigForm.newClientID')
                : t('oAuthAppConfigForm.pasteFromYourOAuthApp')
            }
            className="font-mono text-sm h-9"
            autoComplete="off"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${providerId}-client-secret`} className="text-xs">
            {t('oAuthAppConfigForm.clientSecret')}
          </Label>
          <Input
            id={`${providerId}-client-secret`}
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            placeholder={
              configured
                ? t('oAuthAppConfigForm.newClientSecret')
                : t('oAuthAppConfigForm.pasteFromYourOAuthApp')
            }
            className="font-mono text-sm h-9"
            autoComplete="off"
          />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <SaveStatusButton
          onClick={handleSave}
          disabled={!canSave}
          saving={saving}
          label={t('keys.save')}
          result={saveResult}
          errorMessage={errorMessage}
        />
        {configured && (
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 h-8 text-xs text-muted-foreground"
            onClick={() => {
              setEditing(false);
              setClientId('');
              setClientSecret('');
              setTenant('');
              setSaveResult(null);
            }}
          >
            {t('common.cancel')}
          </Button>
        )}
      </div>

      {guide && (
        <SetupGuideToggle open={guideOpen} onOpenChange={setGuideOpen}>
          <a
            href={guide.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
          >
            {t('common.open')} {guide.label} <ExternalLink className="h-3 w-3" />
          </a>
          <ol className="list-decimal list-inside space-y-1 leading-relaxed">
            {guide.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
          {guide.scopeNote && (
            <p className="text-[11px] text-amber-600 dark:text-amber-400">
              {t('oAuthAppConfigForm.note')} {guide.scopeNote}
            </p>
          )}
          {callbackUrl && (
            <div className="space-y-1">
              <p className="font-medium text-foreground">
                {t('oAuthAppConfigForm.authorizationCallbackURL')}
              </p>
              <code className="block break-all rounded-md border bg-background px-2 py-1.5 font-mono text-[11px]">
                {callbackUrl}
              </code>
            </div>
          )}
        </SetupGuideToggle>
      )}
    </div>
  );
}
