// OAuth-app credential form for one provider (client id / client secret +
// setup guide). Card-free so it can live inside the GitHub, GitLab or Bitbucket
// method of the Source Control tab, or the Jira tracker card alike.
//
// Progressive disclosure: once credentials are stored the form collapses to a
// summary with a "Rotate" action; the callback URL stays one action away.
//
// One OAuth app per platform: for GitHub/GitLab these credentials power BOTH
// repo operations (clone/push/PRs) and issue browsing — the parent card's copy
// is responsible for making that clear.

import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TechnicalDetails } from '@/components/ui/technical-details';
import { CheckCircle2, ExternalLink, RefreshCw, ShieldCheck } from 'lucide-react';
import { trackersService } from '@/services/trackers';
import { getTrackerProvider } from '@/lib/trackerProviders';
import { appOrigin, isNonCanonicalOrigin } from '@/lib/appOrigin';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { SetupGuideToggle } from '@/components/admin/SetupGuideToggle';

interface Props {
  /** Tracker-provider id owning the OAuth secret slot (e.g. 'github-issues'). */
  providerId: string;
  configured: boolean;
  onSaved: () => void;
}

export function OAuthAppConfigForm({ providerId, configured, onSaved }: Props) {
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
  const technicalDetails = callbackUrl ? (
    <>
      {/* An alias or the CloudFront domain still serves the app, but providers
          reject a callback that differs from the registered one at sign-in.
          Setup only: there the callback URL is shown open, while a stored app
          keeps it collapsed and would repeat the warning once per app. */}
      {!configured && isNonCanonicalOrigin() ? (
        <Alert
          tone="warning"
          title="You are browsing a hostname that is not this deployment’s canonical hostname"
        >
          <AlertDescription>
            The callback URL below uses <code className="font-mono text-xs">{appOrigin()}</code>,
            which is what the provider must be configured with.
          </AlertDescription>
        </Alert>
      ) : null}
      <TechnicalDetails
        items={[
          { label: 'Homepage URL', value: appOrigin(), copy: true },
          { label: 'Callback URL', value: callbackUrl, copy: true },
        ]}
        defaultOpen={!configured}
      />
    </>
  ) : null;

  const dirty =
    editing &&
    (clientId.trim() !== '' || clientSecret.trim() !== '' || (needsTenant && tenant.trim() !== ''));
  useUnsavedChangesGuard(dirty, { guardSearchParams: ['tab'] });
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
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save credentials');
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-sm">
            {justRotated ? (
              <>
                <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-agent-success-fg" />
                <span className="text-agent-success-fg">Credentials updated</span>
              </>
            ) : (
              <>
                <ShieldCheck aria-hidden="true" className="h-4 w-4 text-agent-success-fg" />
                Credentials stored securely
              </>
            )}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
            <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" /> Rotate
          </Button>
        </div>
        {technicalDetails}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {needsTenant && (
        <div className="space-y-1.5">
          <Label htmlFor={`${providerId}-tenant`} className="text-xs">
            Directory (tenant) ID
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
            Client ID
          </Label>
          <Input
            id={`${providerId}-client-id`}
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder={configured ? 'New Client ID' : 'Paste from your OAuth app'}
            className="font-mono text-sm h-9"
            autoComplete="off"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${providerId}-client-secret`} className="text-xs">
            Client Secret
          </Label>
          <Input
            id={`${providerId}-client-secret`}
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            placeholder={configured ? 'New Client Secret' : 'Paste from your OAuth app'}
            className="font-mono text-sm h-9"
            autoComplete="off"
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SaveStatusButton
          onClick={handleSave}
          disabled={!canSave}
          saving={saving}
          label="Save credentials"
          result={saveResult}
          errorMessage={errorMessage}
        />
        {configured && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-1 text-muted-foreground"
            onClick={() => {
              setEditing(false);
              setClientId('');
              setClientSecret('');
              setTenant('');
              setSaveResult(null);
            }}
          >
            Cancel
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
            Open {guide.label} <ExternalLink aria-hidden="true" className="h-3 w-3" />
          </a>
          <ol className="list-decimal list-inside space-y-1 leading-relaxed">
            {guide.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
          {guide.scopeNote && <p className="text-2xs text-warning-fg">Note: {guide.scopeNote}</p>}
          <p className="text-2xs">
            The URLs below use this deployment’s canonical hostname (the Terraform{' '}
            <code className="font-mono">app_domain</code>); changing it requires a redeploy and
            updating the provider.
          </p>
        </SetupGuideToggle>
      )}

      {technicalDetails}
    </div>
  );
}
