import { useTranslation } from 'react-i18next';
// Stage Skipping card — the platform-wide toggle for MID-RUN stage skipping:
// the "skip to stage X" option on validation gates and the recompose delta a
// gate answer may carry. Disabled by default — skipping bypasses parts of the
// methodology, so an operator must opt in.
//
// Only CONDITIONAL stages are ever skippable (upstream rule — the same one
// the construction fan-out's per-unit skip matrix enforces); ALWAYS and
// initialization stages always run. Projects can override this platform
// value in their own settings. The effective value is snapshotted onto each
// intent at create, so a flip applies to the NEXT intent — never a run
// mid-flight. Shaping the run BEFORE it starts (which stages execute at all)
// is the compose page's stage grid and is not gated here.

import { useEffect, useState } from 'react';
import { SkipForward } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { agentsService } from '@/services/agents';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';

type Mode = 'enabled' | 'disabled';

export function StageSkippingCard() {
  const { t } = useTranslation();
  const [savedMode, setSavedMode] = useState<Mode>('disabled');
  const [mode, setMode] = useState<Mode>('disabled');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);

  useEffect(() => {
    agentsService
      .getSettings()
      .then((s) => {
        const value: Mode = s.stageSkipping === 'enabled' ? 'enabled' : 'disabled';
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
      await agentsService.updateSettings({ stageSkipping: mode });
      setSavedMode(mode);
      setSaveResult('saved');
    } catch (e) {
      console.error('Failed to save stage skipping mode:', e);
      setSaveResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setSaveResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <SettingsCard
      icon={<SkipForward />}
      title={t('stageSkippingCard.stageSkipping')}
      description={t('stageSkippingCard.letUsersJumpAheadMidRunSkip')}
    >
      {loading ? (
        <Skeleton className="h-9 w-full" />
      ) : (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <label htmlFor="stage-skipping-switch" className="text-xs font-medium">
                {t('stageSkippingCard.allowMidRunStageSkipping')}
              </label>
              <p className="text-[11px] text-muted-foreground">
                {t('stageSkippingCard.addsSkipToStageXToApproval')}
              </p>
            </div>
            <Switch
              id="stage-skipping-switch"
              checked={mode === 'enabled'}
              onCheckedChange={(checked) => setMode(checked ? 'enabled' : 'disabled')}
            />
          </div>
          <SaveStatusButton
            onClick={save}
            disabled={mode === savedMode}
            saving={saving}
            label={t('stageSkippingCard.saveStageSkipping')}
            result={saveResult}
          />
        </div>
      )}
    </SettingsCard>
  );
}
