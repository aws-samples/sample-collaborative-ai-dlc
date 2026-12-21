import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Building2, Pencil, Plus, X, XCircle } from 'lucide-react';
import { ApiError } from '@/services/api';
import {
  ssoRoleMappingsService,
  type SsoMappingProvider,
  type SsoMappingsResponse,
} from '@/services/ssoRoleMappings';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { StageRoleEnforcementSwitch } from './StageRoleEnforcementSwitch';
import { businessRoleIcon } from '@/components/project-settings/businessRoleIcons';
import { isImeComposing } from '@/lib/ime';

const BusinessRoleIcon = ({ id }: { id: string }) => {
  const Icon = businessRoleIcon(id);
  return <Icon aria-hidden="true" className="h-3 w-3 shrink-0 text-muted-foreground" />;
};

export function BusinessRolesCard() {
  const { t } = useTranslation();
  const [data, setData] = useState<SsoMappingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);

  // Mapping modal
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [draftValues, setDraftValues] = useState<string[]>([]);
  const [newValue, setNewValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const response = await ssoRoleMappingsService.get();
      setData(response);
      setSelectedProviderId((current) =>
        current && response.providers.some((p) => p.providerId === current)
          ? current
          : (response.providers[0]?.providerId ?? null),
      );
    } catch (e) {
      setLoadError(
        e instanceof Error ? e.message : uiI18n.t('businessRolesCard.failedToLoadMappings'),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const provider: SsoMappingProvider | undefined = data?.providers.find(
    (p) => p.providerId === selectedProviderId,
  );
  const canEdit = !!provider && provider.sourceAttribute !== '';

  const openEditor = (roleId: string) => {
    if (!provider || !canEdit) return;
    setEditingRoleId(roleId);
    setDraftValues([...(provider.roleMappings[roleId] || [])]);
    setNewValue('');
    setSaveError(null);
  };

  const addValue = () => {
    const value = newValue.trim();
    if (!value) return;
    setDraftValues((current) => (current.includes(value) ? current : [...current, value]));
    setNewValue('');
  };

  const handleSave = async () => {
    if (!provider || !editingRoleId || saving) return;
    setSaving(true);
    setSaveError(null);
    const roleMappings = { ...provider.roleMappings };
    if (draftValues.length) roleMappings[editingRoleId] = draftValues;
    else delete roleMappings[editingRoleId];
    try {
      // The loaded revision rides along so a save over someone else's newer
      // edit is rejected (409) instead of silently restoring old values.
      const saved = await ssoRoleMappingsService.save(
        provider.providerId,
        roleMappings,
        provider.revision,
      );
      setData((current) =>
        current
          ? {
              ...current,
              providers: current.providers.map((p) =>
                p.providerId === saved.providerId ? { ...p, ...saved } : p,
              ),
            }
          : current,
      );
      setEditingRoleId(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setSaveError(t('businessRolesCard.thisMappingChangedSinceYouLoadedIt'));
      } else {
        setSaveError(e instanceof Error ? e.message : t('businessRolesCard.failedToSaveMapping'));
      }
    } finally {
      setSaving(false);
    }
  };

  const roleName = (id: string) => data?.businessRoles.find((role) => role.id === id)?.name || id;

  return (
    <SettingsCard
      icon={<Building2 />}
      title={t('businessRolesCard.businessRoles')}
      description={t('businessRolesCard.businessRolesDescribeWhoContributesToEach')}
    >
      <StageRoleEnforcementSwitch />
      <div className="mt-4">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : loadError ? (
          <p className="text-xs text-destructive flex items-center gap-1">
            <XCircle className="h-3.5 w-3.5 shrink-0" /> {loadError}
          </p>
        ) : !data || data.providers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('businessRolesCard.spaceOwnersCanAssignBusinessRolesIn')}
          </p>
        ) : (
          <section aria-labelledby="sso-mappings-heading" className="space-y-3 border-t pt-4">
            <div>
              <h4 id="sso-mappings-heading" className="text-sm font-semibold">
                {t('businessRolesCard.ssoMappings')}
              </h4>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('businessRolesCard.mapGroupsOrRolesFromYourIdentity')}
              </p>
            </div>
            {data.providers.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor="sso-mapping-provider">{t('businessRolesCard.ssoConnection')}</Label>
                <Select
                  value={selectedProviderId ?? undefined}
                  onValueChange={(value) => setSelectedProviderId(value)}
                >
                  <SelectTrigger
                    id="sso-mapping-provider"
                    className="h-8 w-64 bg-background text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {data.providers.map((p) => (
                      <SelectItem key={p.providerId} value={p.providerId}>
                        {p.displayName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <p className="text-sm font-medium">{provider?.displayName}</p>
            )}

            {provider && (
              <p className="text-xs text-muted-foreground">
                {canEdit ? (
                  <>
                    {t('businessRolesCard.valuesAreReadFromTheConnectionS')}{' '}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
                      {provider.sourceAttribute}
                    </code>{' '}
                    {t('businessRolesCard.attributeEnterTheExactValuesReceivedFrom')}
                  </>
                ) : (
                  t('businessRolesCard.thisConnectionHasNoSourceAttributeClaims')
                )}
              </p>
            )}

            {provider && (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full min-w-[480px] text-left">
                  <thead className="bg-muted/40 text-[13px] text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-3.5 py-2 font-medium">
                        {t('businessRolesCard.businessRole')}
                      </th>
                      <th scope="col" className="px-3.5 py-2 font-medium">
                        {t('businessRolesCard.idpValues')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {data.businessRoles.map((role) => {
                      const values = provider.effectiveRoleMappings[role.id] || [];
                      const chips = values.length ? (
                        values.map((value) => (
                          <Badge
                            key={value}
                            variant="outline"
                            className="gap-1 bg-background font-mono text-[11px] font-normal"
                          >
                            {value}
                            {provider.terraformRoleMappings[role.id]?.includes(value) && (
                              <span className="font-sans text-muted-foreground">
                                {t('businessRolesCard.readOnly')}
                              </span>
                            )}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {t('businessRolesCard.noValuesMapped')}
                        </span>
                      );
                      return (
                        <tr key={role.id}>
                          <td className="px-3.5 py-2.5">
                            <span className="flex items-center gap-2 text-sm">
                              <BusinessRoleIcon id={role.id} />
                              {role.name}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5">
                            {canEdit ? (
                              <button
                                type="button"
                                aria-label={t('businessRolesCard.editIdPValuesForName', {
                                  name: role.name,
                                })}
                                className="group flex w-full items-center gap-2 rounded-md bg-muted/50 p-2 text-left hover:bg-muted focus-visible:outline-ring"
                                onClick={() => openEditor(role.id)}
                              >
                                <span className="flex flex-1 flex-wrap gap-1">{chips}</span>
                                <Pencil className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
                              </button>
                            ) : (
                              <div className="flex flex-wrap gap-1 rounded-md bg-muted/50 p-2">
                                {chips}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>

      <Dialog
        open={!!editingRoleId}
        onOpenChange={(open) => {
          if (!open && !saving) setEditingRoleId(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {t('businessRolesCard.mapIdPValuesTo')} {editingRoleId ? roleName(editingRoleId) : ''}
            </DialogTitle>
            <DialogDescription>
              {t('businessRolesCard.anyoneReceivingOneOfTheseValuesThrough')}{' '}
              {provider?.displayName} {t('businessRolesCard.getsThe')}{' '}
              {editingRoleId ? roleName(editingRoleId) : ''}{' '}
              {t('businessRolesCard.roleTheSameValueMayAlsoMap')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            {!!editingRoleId && !!provider?.terraformRoleMappings[editingRoleId]?.length && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  {t('businessRolesCard.readOnlyValuesChangeTheseInThe')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {provider.terraformRoleMappings[editingRoleId].map((value) => (
                    <Badge
                      key={value}
                      variant="outline"
                      className="font-mono text-[11px] font-normal"
                    >
                      {value}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {t('businessRolesCard.additionalValuesRemovingAnAdditionLeavesAny')}
            </p>
            <div className="flex gap-2">
              <Input
                value={newValue}
                aria-label={t('businessRolesCard.idpValue')}
                placeholder={t('businessRolesCard.exactGroupRoleOrIDFromThe')}
                disabled={saving}
                onChange={(e) => setNewValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    addValue();
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                className="gap-1.5"
                disabled={saving || !newValue.trim()}
                onClick={addValue}
              >
                <Plus className="h-3.5 w-3.5" /> {t('jira.addAction')}
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              {draftValues.length ? (
                draftValues.map((value) => (
                  <Badge
                    key={value}
                    variant="outline"
                    className="gap-1 bg-muted/50 font-mono text-[11px] font-normal"
                  >
                    {value}
                    <button
                      type="button"
                      aria-label={t('businessRolesCard.removeValue', { value })}
                      className="rounded-sm p-1 hover:bg-muted"
                      disabled={saving}
                      onClick={() =>
                        setDraftValues((current) => current.filter((v) => v !== value))
                      }
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('businessRolesCard.noAdditionalValuesSavingKeepsAnyRead')}
                </p>
              )}
            </div>
            {saveError && (
              <p role="alert" className="text-sm text-destructive">
                {saveError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={saving} onClick={() => setEditingRoleId(null)}>
              {t('common.cancel')}
            </Button>
            <Button disabled={saving} onClick={handleSave}>
              {saving ? t('common.saving') : t('businessRolesCard.saveChanges')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsCard>
  );
}
