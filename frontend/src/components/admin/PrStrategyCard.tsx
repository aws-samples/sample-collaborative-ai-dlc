import { useState } from 'react';
import { CheckCircle2, GitPullRequestArrow } from 'lucide-react';
import { agentsService, type AgentSettings } from '@/services/agents';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { useAgentSettings } from '@/components/settings/useAgentSettings';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { Skeleton } from '@/components/ui/skeleton';

type PlatformPrStrategy = NonNullable<AgentSettings['prStrategy']>;

const strategyOf = (settings: AgentSettings | undefined): PlatformPrStrategy =>
  settings?.prStrategy ?? 'intent-pr';

export function PrStrategyCard() {
  const agentSettings = useAgentSettings();
  const { loading } = agentSettings;
  // What this card just saved, until a later read replaces the record it was
  // read back with.
  const [savedHere, setSavedHere] = useState<{
    value: PlatformPrStrategy;
    basis: AgentSettings | undefined;
  } | null>(null);
  const saved =
    savedHere && savedHere.basis === agentSettings.data
      ? savedHere.value
      : strategyOf(agentSettings.data);
  // null = no edit: the field follows the saved value, including refreshes.
  const [draft, setDraft] = useState<PlatformPrStrategy | null>(null);
  const value = draft ?? saved;
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const loadError =
    agentSettings.data === undefined && agentSettings.error
      ? agentSettings.error instanceof Error
        ? agentSettings.error.message
        : 'Failed to load setting'
      : null;
  const error = saveError ?? loadError;
  const setValue = (next: PlatformPrStrategy) => setDraft(next === saved ? null : next);

  const save = async () => {
    setSaving(true);
    setResult(null);
    setSaveError(null);
    try {
      await agentsService.updateSettings({ prStrategy: value });
      const fresh = await agentSettings.reload();
      setSavedHere({ value, basis: fresh ?? agentSettings.data });
      setDraft(null);
      setResult('saved');
      setTimeout(() => setResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    } catch (err) {
      setResult('error');
      setSaveError(err instanceof Error ? err.message : 'Failed to save setting');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard
      icon={<GitPullRequestArrow />}
      title="Pull request delivery"
      description="Default delivery strategy for spaces that inherit the platform setting."
    >
      {loading ? (
        <Skeleton label="Loading pull request delivery" className="h-9 w-full" />
      ) : (
        <div className="space-y-3">
          <Select
            value={value}
            onValueChange={(next) => setValue(next as PlatformPrStrategy)}
            disabled={saving}
          >
            <SelectTrigger aria-label="Platform PR strategy" className="h-9 text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="intent-pr">Intent PR</SelectItem>
              <SelectItem value="pr-per-unit">PR per unit</SelectItem>
            </SelectContent>
          </Select>
          {value !== saved || saving || result === 'error' ? (
            <SaveStatusButton
              onClick={save}
              saving={saving}
              label="Save default"
              result={result}
              errorMessage={error}
            />
          ) : result === 'saved' ? (
            <p role="status" className="flex items-center gap-1 pt-1 text-xs text-agent-success">
              <CheckCircle2 className="h-3.5 w-3.5" /> Saved
            </p>
          ) : null}
        </div>
      )}
    </SettingsCard>
  );
}
