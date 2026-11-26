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
import { Alert } from '@/components/ui/alert';
import { KeyValueList } from '@/components/ui/key-value-list';
import { Disclosure } from '@/components/ui/disclosure';
import { LoadingState } from '@/components/ui/empty-state';
import { Loader2, Lock, Library, Package } from 'lucide-react';
import { blocksService, type Block } from '@/services/blocks';
import { aidlcReleasesService } from '@/services/aidlcReleases';
import { stageLabel } from './phaseDisplay';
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

const releaseLabel = (releaseId: string) => {
  const version = /^aidlc:(\d+\.\d+[\w.-]*)$/.exec(releaseId);
  return version ? `AI-DLC ${version[1]}` : 'the selected AI-DLC release';
};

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
  const navigate = useNavigate();
  const [form, setForm] = useState<StageForm>({});
  const [stageName, setStageName] = useState('');
  const [description, setDescription] = useState('');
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
        setDescription(block.description ?? '');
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
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load stage'))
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
            ? `The selected AI-DLC version could not be loaded: ${e.message}`
            : 'The selected AI-DLC version could not be loaded.',
        );
      })
      .finally(() => setReferenceOptionsLoading(false));
  }, [stageId, libraryReleaseId]);

  const responsibilitiesChanged = Boolean(
    responsibilities && !responsibilities.readOnly && permissions !== responsibilities.permissions,
  );
  const blockChanged =
    !loadedBlock ||
    stageName !== loadedBlock.name ||
    JSON.stringify(form) !== JSON.stringify(loadedBlock.form);
  // Save stays off until the stage or its responsibilities differ from what was loaded.
  const dirty = loadedBlock !== null && (blockChanged || responsibilitiesChanged);

  const handleSave = async () => {
    if (!stageId || readOnly || referenceOptionsLoading || error || !dirty) return;
    setSaving(true);
    setSaveError(null);
    try {
      if (blockChanged) {
        await blocksService.update('stage', stageId, {
          name: stageName,
          ...form,
        });
        // A retry after a failed placement save compares against what the
        // block now holds, not what the dialog first loaded.
        setLoadedBlock({ name: stageName, form });
      }
      if (responsibilitiesChanged) await responsibilities?.onSave(permissions);
      onSaved();
      onClose();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const openLibrary = () => {
    navigate(
      `/blocks/stage${libraryReleaseId ? `?libraryRelease=${encodeURIComponent(libraryReleaseId)}` : ''}`,
    );
    onClose();
  };

  const title = stageId
    ? stageLabel(stageId, { name: stageName } as Block)
    : { name: 'Stage', variant: null };

  return (
    <Dialog
      open={stageId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {title.name}
            {title.variant && (
              <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
                {title.variant}
              </Badge>
            )}
            {stageReleaseId ? (
              <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
                <Package aria-hidden="true" />
                Release
              </Badge>
            ) : (
              readOnly && (
                <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
                  <Lock aria-hidden="true" />
                  System
                </Badge>
              )
            )}
          </DialogTitle>
        </DialogHeader>

        {loading && <LoadingState label="Loading stage" lines={4} className="border-0" />}

        {!loading && readOnly && (
          <Alert tone="neutral" icon={<Lock aria-hidden="true" />}>
            <p>
              {stageReleaseId
                ? `This stage comes from ${releaseLabel(stageReleaseId)} and cannot be edited here. A stage with the same id in your library takes its place.`
                : 'System stages cannot be edited. A stage with the same id in your library takes its place.'}
            </p>
            <Button variant="outline" size="xs" className="mt-1" onClick={openLibrary}>
              <Library aria-hidden="true" />
              Customize in Block Library
            </Button>
          </Alert>
        )}

        {(error ?? saveError) && <p className="text-xs text-destructive">{error ?? saveError}</p>}

        {!loading && readOnly && (
          <div className="flex-1 space-y-4 overflow-y-auto pr-1">
            <KeyValueList items={[{ label: 'Description', value: description }]} />
            <StageEditor
              readOnly
              value={form}
              onChange={setForm}
              referenceOptions={referenceOptions}
              responsibilities={
                responsibilities && (
                  <Disclosure variant="inline" title="Responsibilities">
                    <StageResponsibilitiesFields
                      value={permissions}
                      roles={responsibilities.roles}
                      readOnly
                    />
                  </Disclosure>
                )
              }
            />
          </div>
        )}

        {!loading && !readOnly && (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
            <StageEditor
              key={stageId}
              value={form}
              onChange={setForm}
              disabled={referenceOptionsLoading || Boolean(error)}
              referenceOptions={referenceOptions}
              responsibilities={
                responsibilities && (
                  <StageResponsibilitiesFields
                    value={permissions}
                    roles={responsibilities.roles}
                    readOnly={responsibilities.readOnly}
                    disabled={saving || referenceOptionsLoading || Boolean(error)}
                    onChange={setPermissions}
                  />
                )
              }
            />
          </div>
        )}

        {!loading && !readOnly && (
          <DialogFooter className="items-center gap-2 sm:justify-between">
            <span className="text-xs text-muted-foreground" aria-live="polite">
              {dirty ? 'Unsaved changes' : 'No changes yet'}
            </span>
            <span className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={saving || referenceOptionsLoading || Boolean(error) || !dirty}
                onClick={handleSave}
              >
                {saving && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                Save
              </Button>
            </span>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
