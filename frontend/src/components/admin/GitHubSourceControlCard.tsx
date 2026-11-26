// GitHub App method of the Source Control tab. The tab owns the config read and
// its status; this component renders one known config as a summary (verified)
// or a form (first setup, incomplete, failed verification, rotate/change).

import { useEffect, useRef, useState } from 'react';
import { CircleCheck, KeyRound } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TechnicalDetails } from '@/components/ui/technical-details';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import {
  githubAdminService,
  type GitHubAdminConfig,
  type GitHubAdminConfigUpdate,
} from '@/services/gitProvider';

interface Props {
  config: GitHubAdminConfig;
  onSaved: (fresh: GitHubAdminConfig) => void;
}

export function GitHubSourceControlCard({ config, onSaved }: Props) {
  const [editing, setEditing] = useState(!config.appConfigured);
  const [appId, setAppId] = useState(config.appId ?? '');
  const [privateKey, setPrivateKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState(false);
  const keyField = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (focusKey && editing) {
      keyField.current?.focus();
      setFocusKey(false);
    }
  }, [editing, focusKey]);

  const storedAppId = config.appId ?? '';
  const hasChanges = appId.trim() !== storedAppId || privateKey.trim() !== '';
  useUnsavedChangesGuard(editing && hasChanges, { guardSearchParams: ['tab'] });

  const handleSave = async () => {
    setSaving(true);
    setSaveResult(null);
    setErrorMessage(null);
    try {
      const update: GitHubAdminConfigUpdate = {};
      if (appId.trim() !== storedAppId) update.appId = appId.trim();
      if (privateKey.trim()) update.privateKey = privateKey;

      const fresh = await githubAdminService.updateConfig(update);
      setAppId(fresh.appId ?? '');
      setPrivateKey('');
      setEditing(!fresh.appConfigured);
      setSaveResult('saved');
      onSaved(fresh);
      setTimeout(() => setSaveResult((previous) => (previous === 'saved' ? null : previous)), 4000);
    } catch (error) {
      setSaveResult('error');
      const body = (error as { body?: { error?: string } })?.body;
      setErrorMessage(
        body?.error || (error instanceof Error ? error.message : 'Failed to save configuration'),
      );
    } finally {
      setSaving(false);
    }
  };

  const cancel = () => {
    setEditing(false);
    setAppId(storedAppId);
    setPrivateKey('');
    setSaveResult(null);
    setErrorMessage(null);
  };

  if (!editing && config.appConfigured) {
    return (
      <div className="space-y-3">
        <p className="flex items-start gap-2 text-sm">
          <CircleCheck
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-agent-success-fg"
          />
          <span>
            App verified as{' '}
            <span className="font-medium">{config.appIdentity || 'the platform GitHub App'}</span>
            {config.privateKeySet ? ' · private key stored' : ''}.
          </span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setEditing(true);
              setFocusKey(true);
            }}
          >
            <KeyRound aria-hidden="true" className="h-3.5 w-3.5" />
            Rotate key
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(true)}>
            Change
          </Button>
          {saveResult === 'saved' ? (
            <span className="text-xs text-agent-success-fg">Saved and verified</span>
          ) : null}
        </div>
        <TechnicalDetails items={[{ label: 'App ID', value: config.appId, copy: true }]} />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {config.appConfigurationError ? (
        <Alert tone="danger" live title="The saved App failed verification">
          <p className="text-xs text-muted-foreground">{config.appConfigurationError}</p>
        </Alert>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="github-app-id" className="text-xs">
          App ID
        </Label>
        <Input
          id="github-app-id"
          value={appId}
          onChange={(event) => setAppId(event.target.value)}
          placeholder="e.g. 123456"
          className="h-9 font-mono text-sm"
          autoComplete="off"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="github-app-private-key" className="flex items-center gap-2 text-xs">
          Private key (PEM)
          {config.privateKeySet && <ConfigStatusBadge status="configured" label="Key stored" />}
        </Label>
        <textarea
          id="github-app-private-key"
          ref={keyField}
          value={privateKey}
          onChange={(event) => setPrivateKey(event.target.value)}
          placeholder={
            config.privateKeySet
              ? 'Paste a new key to rotate, or leave blank'
              : '-----BEGIN RSA PRIVATE KEY-----'
          }
          rows={4}
          className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          autoComplete="off"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SaveStatusButton
          onClick={handleSave}
          disabled={!hasChanges}
          saving={saving}
          label="Save GitHub App settings"
          result={saveResult}
          savedMessage="Saved and verified"
          errorMessage={errorMessage}
        />
        {config.appConfigured ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="mt-1 text-muted-foreground"
            onClick={cancel}
            disabled={saving}
          >
            Cancel
          </Button>
        ) : null}
      </div>
    </div>
  );
}
