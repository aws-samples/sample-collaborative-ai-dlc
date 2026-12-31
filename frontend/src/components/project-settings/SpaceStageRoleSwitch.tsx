import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { projectsService, type SpaceStageRoleEnforcement } from '@/services/projects';

export function SpaceStageRoleSwitch({
  projectId,
  canManage,
}: {
  projectId: string;
  canManage: boolean;
}) {
  const { t } = useTranslation();
  const [setting, setSetting] = useState<SpaceStageRoleEnforcement | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    projectsService.getStageRoleEnforcement(projectId).then(
      (value) => {
        if (active) setSetting(value);
      },
      () => {
        if (active) setError(uiI18n.t('spaceStageRoleSwitch.couldNotLoadBusinessRoleEnforcement'));
      },
    );
    return () => {
      active = false;
    };
  }, [projectId]);

  const save = async (override: boolean | null) => {
    setSaving(true);
    setError('');
    try {
      setSetting(await projectsService.setStageRoleEnforcement(projectId, override));
    } catch {
      setError(t('spaceStageRoleSwitch.couldNotSaveBusinessRoleEnforcement'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-4 space-y-2">
      {setting ? (
        <>
          <div className="flex items-start justify-between gap-4">
            <div>
              <label htmlFor="space-enforce-stage-roles" className="text-sm font-medium">
                {t('stageRoleEnforcementSwitch.enforceBusinessRoles')}
              </label>
              <p id="space-stage-roles-description" className="text-xs text-muted-foreground">
                {setting.enforceStageRoles
                  ? t('spaceStageRoleSwitch.stageResponsibilitiesDetermineWhoCanEditAnd')
                  : t('spaceStageRoleSwitch.spaceOwnersAndMembersCanAnswerAnd')}
              </p>
            </div>
            <Switch
              id="space-enforce-stage-roles"
              aria-describedby="space-stage-roles-description"
              checked={setting.enforceStageRoles}
              disabled={!canManage || saving}
              onCheckedChange={save}
            />
          </div>
          {canManage && setting.override !== null && (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0"
              disabled={saving}
              onClick={() => save(null)}
            >
              {t('spaceStageRoleSwitch.usePlatformDefault')}
            </Button>
          )}
        </>
      ) : (
        !error && <Skeleton className="h-6 w-full" />
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
