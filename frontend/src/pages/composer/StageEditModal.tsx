import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Loader2, Lock, Library, Package } from 'lucide-react';
import { blocksService, type Block } from '@/services/blocks';
import { aidlcReleasesService } from '@/services/aidlcReleases';
import {
  StageEditor,
  type StageForm,
  type StageReferenceOptions,
} from '@/components/blocks/StageEditor';
import { loadStageReferenceOptions } from '@/components/blocks/stageReferenceOptions';
import type { BusinessRole } from '@/services/projects';
import type { StagePermissions } from '@/services/workflows';
import { StageResponsibilitiesFields } from '@/components/blocks/StageResponsibilitiesFields';

// A release-origin stage is the release's immutable copy, which the live
// library may not have or may hold differently under the same id.
const loadStage = (stageId: string, stageReleaseId: string | null): Promise<Block> =>
  stageReleaseId
    ? aidlcReleasesService.block(stageReleaseId, 'stage', stageId).then((detail) => detail.block)
    : blocksService.get('stage', stageId);

interface StageEditModalProps {
  stageId: string | null;
  // The release the composer resolved this stage from; null for a library stage.
  stageReleaseId?: string | null;
  libraryReleaseId?: string | null;
  onClose: () => void;
  onSaved: () => void;
  responsibilities?: {
    permissions: StagePermissions | null;
    roles: BusinessRole[];
    readOnly: boolean;
    onSave: (permissions: StagePermissions | null) => Promise<void>;
  };
}

export function StageEditModal({
  stageId,
  stageReleaseId = null,
  libraryReleaseId = null,
  onClose,
  onSaved,
  responsibilities,
}: StageEditModalProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [form, setForm] = useState<StageForm>({});
  const [stageName, setStageName] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [referenceOptions, setReferenceOptions] = useState<StageReferenceOptions>({});
  const [referenceOptionsLoading, setReferenceOptionsLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // A stage or reference catalog that could not be loaded blocks editing; a
  // failed save does not, so the member can correct the form and retry.
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<StagePermissions | null>(null);
  // The block as loaded: saving it creates a new version shared by every
  // workflow, so it is only saved when one of its own fields changed.
  const [loadedBlock, setLoadedBlock] = useState<{ name: string; form: StageForm } | null>(null);

  useEffect(() => {
    if (!stageId) return;
    setLoading(true);
    setError(null);
    setSaveError(null);
    loadStage(stageId, stageReleaseId)
      .then((block) => {
        setReadOnly(Boolean(stageReleaseId) || block.readOnly);
        setStageName(block.name);
        const {
          id: _,
          blockId: _b,
          blockType: _t,
          tenantId: _tn,
          version: _v,
          readOnly: _r,
          hasBody: _h,
          bodyBytes: _bb,
          createdAt: _c,
          updatedAt: _u,
          name: _n,
          description: _d,
          source: _s,
          releaseId: _rel,
          ...rest
        } = block;
        setForm(rest as StageForm);
        setLoadedBlock({ name: block.name, form: rest as StageForm });
      })
      .catch((e) =>
        setError(e instanceof Error ? e.message : uiI18n.t('stageEditModal.failedToLoadStage')),
      )
      .finally(() => setLoading(false));
  }, [stageId, stageReleaseId]);

  useEffect(() => {
    setPermissions(responsibilities?.permissions ?? null);
  }, [stageId, responsibilities?.permissions]);

  useEffect(() => {
    if (!stageId) return;
    setError(null);
    setReferenceOptionsLoading(Boolean(libraryReleaseId));
    loadStageReferenceOptions(stageId, libraryReleaseId)
      .then(({ options }) => setReferenceOptions(options))
      .catch((e) => {
        setReferenceOptions({});
        // Without a selected version the pickers only offer suggestions; they
        // stay empty and typed ids still save.
        if (!libraryReleaseId) return;
        setError(
          e instanceof Error
            ? uiI18n.t('stageEditModal.theSelectedAIDLCVersionCouldNot', { message: e.message })
            : uiI18n.t('composer.versionError'),
        );
      })
      .finally(() => setReferenceOptionsLoading(false));
  }, [stageId, libraryReleaseId]);

  const handleSave = async () => {
    if (!stageId || readOnly || referenceOptionsLoading || error) return;
    setSaving(true);
    setSaveError(null);
    try {
      const responsibilitiesChanged =
        responsibilities &&
        !responsibilities.readOnly &&
        permissions !== responsibilities.permissions;
      const blockChanged =
        !loadedBlock ||
        stageName !== loadedBlock.name ||
        JSON.stringify(form) !== JSON.stringify(loadedBlock.form);
      if (blockChanged) {
        await blocksService.update('stage', stageId, {
          name: stageName,
          ...form,
        });
        // A retry after a failed placement save compares against what the
        // block now holds, not what the dialog first loaded.
        setLoadedBlock({ name: stageName, form });
      }
      if (responsibilitiesChanged) await responsibilities.onSave(permissions);
      onSaved();
      onClose();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : t('artifactContentEditor.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={stageId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-2xl h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {stageName || t('stageResponsibilitiesTable.stage')}
            {stageReleaseId ? (
              <Badge variant="outline" className="gap-1 text-[10px]">
                <Package className="h-2.5 w-2.5" />
                {t('stageEditModal.release')}
              </Badge>
            ) : (
              readOnly && (
                <Badge variant="outline" className="gap-1 text-[10px]">
                  <Lock className="h-2.5 w-2.5" />
                  {t('blockLibrary.system')}
                </Badge>
              )
            )}
          </DialogTitle>
        </DialogHeader>

        {loading && (
          <div className="flex-1 flex items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        )}

        {!loading && readOnly && (
          <div className="bg-muted/50 border rounded-md px-3 py-2 text-xs text-muted-foreground flex items-center gap-2 mb-2">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>
              {stageReleaseId
                ? t('stageEditModal.thisStageIsPartOfTheSelected')
                : t('stageEditModal.thisIsASystemStageReadOnly')}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-6 gap-1 text-[10px] ml-auto shrink-0"
              onClick={() => {
                navigate(
                  `/blocks/stage${libraryReleaseId ? `?libraryRelease=${encodeURIComponent(libraryReleaseId)}` : ''}`,
                );
                onClose();
              }}
            >
              <Library className="h-3 w-3" />
              {t('navigation.blockLibrary')}
            </Button>
          </div>
        )}

        {(error ?? saveError) && <p className="text-xs text-destructive">{error ?? saveError}</p>}

        {!loading && (
          <div className="flex-1 overflow-y-auto pr-1">
            <StageEditor
              key={stageId}
              value={form}
              onChange={setForm}
              disabled={readOnly || referenceOptionsLoading || Boolean(error)}
              referenceOptions={referenceOptions}
              responsibilities={
                responsibilities && (
                  <StageResponsibilitiesFields
                    value={permissions}
                    roles={responsibilities.roles}
                    readOnly={readOnly || responsibilities.readOnly}
                    disabled={saving || referenceOptionsLoading || Boolean(error)}
                    onChange={setPermissions}
                  />
                )
              }
            />
          </div>
        )}

        {!loading && !readOnly && (
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              disabled={saving || referenceOptionsLoading || Boolean(error)}
              onClick={handleSave}
            >
              {saving && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
              {t('artifactCard.save')}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
