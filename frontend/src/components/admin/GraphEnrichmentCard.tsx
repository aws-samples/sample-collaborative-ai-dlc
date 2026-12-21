import { useTranslation } from 'react-i18next';
// Graph enrichment card — the derive-time LLM summary toggle. When enabled,
// each approved artifact gets ONE bounded one-shot summary call through the
// already-configured agent CLI (same credentials/model selection as stage
// runs — no separate inference path). Deterministic graph topology is
// unaffected either way; the toggle only adds/withholds summary metadata.
//
// The value is snapshotted onto each intent at create, so a flip applies to
// the NEXT intent — never a run mid-flight. Usefulness is measurable in the
// intent Audit view (enrichment token spend vs. compact-read adoption).

import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { agentsService } from '@/services/agents';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';

type Mode = 'off' | 'llm';

export function GraphEnrichmentCard() {
  const { t } = useTranslation();
  const [savedMode, setSavedMode] = useState<Mode>('off');
  const [mode, setMode] = useState<Mode>('off');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);

  useEffect(() => {
    agentsService
      .getSettings()
      .then((s) => {
        const value: Mode = s.deriveEnrichment === 'llm' ? 'llm' : 'off';
        setSavedMode(value);
        setMode(value);
      })
      .catch((e) => console.error('Failed to load agent settings:', e))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    setSaving(true);
    setSaveResult(null);
    try {
      await agentsService.updateSettings({ deriveEnrichment: mode });
      setSavedMode(mode);
      setSaveResult('saved');
    } catch (e) {
      console.error('Failed to save graph enrichment mode:', e);
      setSaveResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setSaveResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <SettingsCard
      icon={<Sparkles />}
      title={t('graphEnrichmentCard.graphEnrichment')}
      description={t('graphEnrichmentCard.optionalLLMSummariesGistKeyClaimsOn')}
    >
      {loading ? (
        <Skeleton className="h-9 w-full" />
      ) : (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <label htmlFor="graph-enrichment-switch" className="text-xs font-medium">
                {t('graphEnrichmentCard.llmSummariesOnDerivedArtifacts')}
              </label>
              <p className="text-[11px] text-muted-foreground">
                {t('graphEnrichmentCard.oneBoundedCallPerApprovedArtifactVia')}
              </p>
            </div>
            <Switch
              id="graph-enrichment-switch"
              checked={mode === 'llm'}
              onCheckedChange={(checked) => setMode(checked ? 'llm' : 'off')}
            />
          </div>
          <SaveStatusButton
            onClick={save}
            disabled={mode === savedMode}
            saving={saving}
            label={t('graphEnrichmentCard.saveEnrichment')}
            result={saveResult}
          />
        </div>
      )}
    </SettingsCard>
  );
}
