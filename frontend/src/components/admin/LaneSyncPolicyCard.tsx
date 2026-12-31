import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { GitMerge } from 'lucide-react';
import { agentsService, type AgentSettings } from '@/services/agents';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { Skeleton } from '@/components/ui/skeleton';

type PlatformLaneSyncPolicy = NonNullable<AgentSettings['laneSyncPolicy']>;

export function LaneSyncPolicyCard() {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<PlatformLaneSyncPolicy>('none');
  const [value, setValue] = useState<PlatformLaneSyncPolicy>('none');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    agentsService
      .getSettings()
      .then((settings) => {
        const policy = settings.laneSyncPolicy === 'before-stage' ? 'before-stage' : 'none';
        setSaved(policy);
        setValue(policy);
      })
      .catch((err) =>
        setError(
          err instanceof Error ? err.message : uiI18n.t('laneSyncPolicyCard.failedToLoadSetting'),
        ),
      )
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    setSaving(true);
    setResult(null);
    setError(null);
    try {
      await agentsService.updateSettings({ laneSyncPolicy: value });
      setSaved(value);
      setResult('saved');
    } catch (err) {
      setResult('error');
      setError(err instanceof Error ? err.message : t('laneSyncPolicyCard.failedToSaveSetting'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard
      icon={<GitMerge />}
      title={t('settings.sync')}
      description={t('laneSyncPolicyCard.whetherAUnitLaneTakesTheIntent')}
    >
      {loading ? (
        <Skeleton className="h-9 w-full" />
      ) : (
        <div className="space-y-3">
          <Select
            value={value}
            onValueChange={(next) => setValue(next as PlatformLaneSyncPolicy)}
            disabled={saving}
          >
            <SelectTrigger
              aria-label={t('laneSyncPolicyCard.platformLaneSync')}
              className="h-9 text-sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{t('settings.mergeOnly')}</SelectItem>
              <SelectItem value="before-stage">{t('settings.eachStage')}</SelectItem>
            </SelectContent>
          </Select>
          <SaveStatusButton
            onClick={save}
            disabled={value === saved}
            saving={saving}
            label={t('laneSyncPolicyCard.saveDefault')}
            result={result}
            errorMessage={error}
          />
        </div>
      )}
    </SettingsCard>
  );
}
