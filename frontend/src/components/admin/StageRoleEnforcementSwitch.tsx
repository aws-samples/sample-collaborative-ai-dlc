import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { agentsService } from '@/services/agents';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';

export function StageRoleEnforcementSwitch() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    agentsService.getStageRoleEnforcement().then(
      (settings) => {
        if (active) setEnabled(settings.enforceStageRoles);
      },
      () => {
        if (active)
          setError(uiI18n.t('stageRoleEnforcementSwitch.couldNotLoadStageRoleEnforcement'));
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const save = async (checked: boolean) => {
    setSaving(true);
    setError('');
    try {
      await agentsService.updateSettings({ enforceStageRoles: checked });
      setEnabled(checked);
    } catch {
      setError(t('stageRoleEnforcementSwitch.couldNotSaveStageRoleEnforcement'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      {enabled === null ? (
        !error && <Skeleton className="h-6 w-full" />
      ) : (
        <div className="flex items-start justify-between gap-4">
          <div>
            <label htmlFor="enforce-stage-roles" className="text-sm font-medium">
              {t('stageRoleEnforcementSwitch.enforceBusinessRoles')}
            </label>
            <p id="enforce-stage-roles-description" className="mt-1 text-xs text-muted-foreground">
              {t('stageRoleEnforcementSwitch.setThePlatformDefaultForStageEdits')}
            </p>
          </div>
          <Switch
            id="enforce-stage-roles"
            aria-describedby="enforce-stage-roles-description"
            checked={enabled}
            disabled={saving}
            onCheckedChange={save}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
