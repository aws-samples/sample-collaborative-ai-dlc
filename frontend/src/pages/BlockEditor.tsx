import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router';
import {
  blocksService,
  BLOCK_TYPES,
  BLOCK_TYPE_LABELS,
  type BlockInput,
  type BlockType,
} from '@/services/blocks';
import { aidlcReleasesService } from '@/services/aidlcReleases';
import { SIMPLE_BLOCK_FORMS } from '@/components/blocks/blockFields';
import { StageResponsibilitiesFields } from '@/components/blocks/StageResponsibilitiesFields';
import type { BusinessRole } from '@/services/projects';
import type { StagePermissions } from '@/services/workflows';
import {
  StageEditor,
  type StageForm,
  type StageReferenceOptions,
} from '@/components/blocks/StageEditor';
import {
  loadStageReferenceOptions,
  type StageReferenceRelease,
} from '@/components/blocks/stageReferenceOptions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ArrowLeft, AlertCircle, CheckCircle2, X, Lock, Package } from 'lucide-react';

const isBlockType = (v: string | undefined): v is BlockType =>
  !!v && (BLOCK_TYPES as readonly string[]).includes(v);

// kebab-case, matching the backend's id rule.
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function loadBlockContent(blockType: BlockType, id: string, releaseId: string | null) {
  if (releaseId) return aidlcReleasesService.block(releaseId, blockType, id);
  const block = await blocksService.get(blockType, id);
  const [body, script] = await Promise.all([
    block.hasBody ? blocksService.getBody(blockType, id).then((result) => result.body) : '',
    block.hasScript ? blocksService.getScript(blockType, id).then((result) => result.script) : '',
  ]);
  return { block, body, script };
}

function BlockEditorHeading({
  isNew,
  name,
  label,
  releaseId,
  readOnly,
  onBack,
}: {
  isNew: boolean;
  name: string;
  label: string;
  releaseId: string | null;
  readOnly: boolean;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="flex items-center gap-3">
        <Button type="button" variant="ghost" size="sm" className="gap-1.5" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" />
          {t('common.back')}
        </Button>
        <div className="h-5 w-px bg-border" />
        <h1 className="text-xl font-semibold tracking-tight">
          {isNew ? t('blockEditor.newLabel', { label }) : name || label}
        </h1>
        {releaseId ? (
          <Badge variant="outline" className="gap-1 text-[10px] ml-auto">
            <Package className="h-2.5 w-2.5" />
            {t('blockEditor.releaseReadOnly')}
          </Badge>
        ) : (
          readOnly && (
            <Badge variant="outline" className="gap-1 text-[10px] ml-auto">
              <Lock className="h-2.5 w-2.5" />
              {t('composer.system')}
            </Badge>
          )
        )}
      </div>
      {releaseId ? (
        <p className="text-xs text-muted-foreground">
          {t('blockEditor.thisBlockIsPartOfTheImmutable')}{' '}
          <span className="font-mono break-all">{releaseId}</span>
          {t('blockEditor.asIntentsPinnedToItResolveIt')}
        </p>
      ) : (
        readOnly && (
          <p className="text-xs text-muted-foreground">
            {t('blockEditor.thisIsAShippedBaselineBlockAnd')}
          </p>
        )
      )}
    </>
  );
}

function StagePickerNotice({
  pickerRelease,
  libraryReleaseId,
}: {
  pickerRelease: StageReferenceRelease;
  libraryReleaseId: string | null;
}) {
  const { t } = useTranslation();
  return (
    <p className="text-xs text-muted-foreground" data-testid="picker-release-note">
      {t('blockEditor.thePickersInclude')} {pickerRelease.label}
      {pickerRelease.releaseId === libraryReleaseId
        ? uiI18n.t('blockEditor.theSelectedVersion')
        : uiI18n.t('blockEditor.theStableReleaseNewIntentsPin')}
      {t('blockEditor.aLibraryBlockWithTheSameId')}
    </p>
  );
}

export default function BlockEditor() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { type: typeParam, id } = useParams<{ type: string; id: string }>();
  // `?release=<id>` opens a block from that AI-DLC release's closure instead
  // of the mutable library (issue #607). Release blocks are always read-only.
  const [searchParams] = useSearchParams();
  const releaseId = searchParams.get('release') || null;
  const libraryReleaseId = searchParams.get('libraryRelease') || null;
  const blockType: BlockType = isBlockType(typeParam) ? typeParam : 'stage';
  const isNew = !releaseId && (id === 'new' || id === undefined);
  const labels = BLOCK_TYPE_LABELS[blockType];
  const isStage = blockType === 'stage';
  const typeForm = SIMPLE_BLOCK_FORMS[blockType];

  // The whole editable block as a flat form object; type-specific attributes
  // (leadAgent, produces, sensors, reviewer, …) ride along untyped and are sent
  // back verbatim.
  const [form, setForm] = useState<Record<string, unknown>>({});
  const [body, setBody] = useState('');
  const [script, setScript] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [referenceOptions, setReferenceOptions] = useState<StageReferenceOptions>({});
  const [pickerReleaseError, setPickerReleaseError] = useState<string | null>(null);
  const [pickerReleaseLoading, setPickerReleaseLoading] = useState(false);
  const [pickerRelease, setPickerRelease] = useState<StageReferenceRelease | null>(null);
  const [businessRoles, setBusinessRoles] = useState<BusinessRole[]>([]);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const str = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : '');
  const setField = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  const loadGeneration = useRef(0);
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    setError(null);
    setReadOnly(Boolean(releaseId));
    // A new stage has no role mapping until roles are chosen: empty role lists
    // would be a configured mapping that makes Space Owners decide.
    setForm(isNew && blockType === 'stage' ? { permissions: null } : {});
    setBody('');
    setScript('');
    if (isNew || !id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const detail = await loadBlockContent(blockType, id, releaseId);
      if (generation !== loadGeneration.current) return;
      setReadOnly(Boolean(releaseId) || detail.block.readOnly);
      setForm(detail.block);
      setBody(detail.body);
      setScript(detail.script);
    } catch (err) {
      if (generation === loadGeneration.current)
        setError(err instanceof Error ? err.message : uiI18n.t('blockEditor.failedToLoadBlock'));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [blockType, id, isNew, releaseId]);

  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current += 1;
    };
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    if (!isStage) return;
    const requestedPickerRelease = releaseId ?? libraryReleaseId;
    setPickerReleaseError(null);
    setPickerReleaseLoading(true);
    setReferenceOptions({});
    setPickerRelease(null);
    setBusinessRoles([]);
    loadStageReferenceOptions(id, requestedPickerRelease)
      .then(({ options, release, businessRoles: roles }) => {
        if (cancelled) return;
        setReferenceOptions(options);
        setPickerRelease(release);
        setBusinessRoles(roles ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        setReferenceOptions({});
        setPickerRelease(null);
        // Without a selected version the pickers only offer suggestions; they
        // stay empty and typed ids still save.
        if (!requestedPickerRelease) return;
        setPickerReleaseError(
          err instanceof Error ? err.message : uiI18n.t('composer.versionError'),
        );
      })
      .finally(() => {
        if (!cancelled) setPickerReleaseLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, isStage, libraryReleaseId, releaseId]);

  const backTo = releaseId
    ? `/blocks/${blockType}?release=${encodeURIComponent(releaseId)}`
    : `/blocks/${blockType}${libraryReleaseId ? `?libraryRelease=${encodeURIComponent(libraryReleaseId)}` : ''}`;

  const buildPayload = (): BlockInput => {
    // Drop server-managed fields; keep intrinsic attributes + name/description.
    const {
      id: _id,
      blockId,
      blockType: _bt,
      tenantId,
      version,
      readOnly: _ro,
      hasBody,
      bodyBytes,
      hasScript,
      scriptBytes,
      createdAt,
      updatedAt,
      ...attrs
    } = form;
    void _id;
    void blockId;
    void _bt;
    void tenantId;
    void version;
    void _ro;
    void hasBody;
    void bodyBytes;
    void hasScript;
    void scriptBytes;
    void createdAt;
    void updatedAt;
    const payload = { ...attrs, name: str('name'), body } as BlockInput;
    // Only send a script for types that carry one (avoids clobbering with '').
    if (typeForm?.scriptLabel) payload.script = script;
    return payload;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    const name = str('name').trim();
    if (!name) return setError(t('composer.nameError'));

    const payload = buildPayload();

    if (isNew) {
      const newId = str('id').trim();
      if (!ID_RE.test(newId)) {
        return setError(t('blockEditor.idMustBeKebabCaseLowercaseLetters'));
      }
      payload.id = newId;
    }

    setSaving(true);
    try {
      if (isNew) {
        await blocksService.create(blockType, payload);
        navigate(
          `/blocks/${blockType}/${payload.id}${libraryReleaseId ? `?libraryRelease=${encodeURIComponent(libraryReleaseId)}` : ''}`,
        );
      } else {
        await blocksService.update(blockType, id!, payload);
        setSuccess(t('composer.saved'));
        await load();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('blockEditor.failedToSaveBlock'));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="text-sm text-muted-foreground">{t('wizard.loadingOption')}</div>;
  }

  return (
    <div className="relative h-full overflow-y-auto">
      <form onSubmit={handleSave} className="space-y-6">
        {/* Header */}
        <BlockEditorHeading
          isNew={isNew}
          name={str('name')}
          label={labels.singular}
          releaseId={releaseId}
          readOnly={readOnly}
          onBack={() => navigate(backTo)}
        />

        {/* Messages */}
        {error && (
          <div className="bg-destructive/5 border border-destructive/20 text-destructive px-4 py-3 rounded-md flex items-start justify-between gap-3 text-sm">
            <div className="flex items-start gap-2">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-destructive hover:text-destructive"
              onClick={() => setError(null)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
        {pickerReleaseError && (
          <div
            role="alert"
            className="rounded-md border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive"
          >
            {t('blockEditor.theSelectedAIDLCVersionCouldNot')} {pickerReleaseError}
          </div>
        )}
        {success && (
          <div className="bg-emerald-500/10 border border-emerald-500/20 text-emerald-700 dark:text-emerald-400 px-4 py-3 rounded-md flex items-start gap-2 text-sm">
            <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{success}</span>
          </div>
        )}

        <Tabs defaultValue="overview" className="space-y-4">
          <TabsList className="flex h-auto flex-wrap">
            <TabsTrigger value="overview">{t('stageEditor.overview')}</TabsTrigger>
            <TabsTrigger value="configuration">{t('blockEditor.configuration')}</TabsTrigger>
            {isStage && (
              <TabsTrigger value="responsibilities">
                {t('stageEditor.responsibilities')}
              </TabsTrigger>
            )}
            {(isStage || typeForm?.bodyLabel) && (
              <TabsTrigger value="content">{t('graphNodePanel.content')}</TabsTrigger>
            )}
            {typeForm?.scriptLabel && (
              <TabsTrigger value="script">{t('blockFields.script')}</TabsTrigger>
            )}
          </TabsList>

          <TabsContent value="overview">
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">{t('stageEditor.overview')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {isNew && (
                  <div className="grid gap-2">
                    <Label>Id</Label>
                    <Input
                      value={str('id')}
                      onChange={(e) => setField('id', e.target.value)}
                      placeholder="kebab-case-id"
                      disabled={readOnly}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('blockEditor.permanentIdentifierLowercaseLettersDigitsHyphens')}
                    </p>
                  </div>
                )}
                <div className="grid gap-2">
                  <Label>{t('composer.name')}</Label>
                  <Input
                    value={str('name')}
                    onChange={(e) => setField('name', e.target.value)}
                    placeholder={uiI18n.t('blockEditor.blockName', { type: labels.singular })}
                    disabled={readOnly}
                  />
                </div>
                <div className="grid gap-2">
                  <Label>{t('common.description')}</Label>
                  <Input
                    value={str('description')}
                    onChange={(e) => setField('description', e.target.value)}
                    placeholder={t('blockEditor.oneLineSummary')}
                    disabled={readOnly}
                  />
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {isStage && (
            <TabsContent value="responsibilities">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">{t('stageEditor.responsibilities')}</CardTitle>
                </CardHeader>
                <CardContent>
                  {readOnly ? (
                    <StageResponsibilitiesFields
                      value={(form.permissions as StagePermissions | null | undefined) ?? null}
                      roles={businessRoles}
                      readOnly
                    />
                  ) : (
                    <StageResponsibilitiesFields
                      value={(form.permissions as StagePermissions | null | undefined) ?? null}
                      roles={businessRoles}
                      onChange={(value) => setField('permissions', value)}
                      disabled={saving || pickerReleaseLoading || Boolean(pickerReleaseError)}
                    />
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          )}

          <TabsContent value="configuration">
            {isStage ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">{t('blockEditor.configuration')}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  {pickerRelease && !readOnly && (
                    <StagePickerNotice
                      pickerRelease={pickerRelease}
                      libraryReleaseId={libraryReleaseId}
                    />
                  )}
                  <StageEditor
                    value={form as StageForm}
                    onChange={(next) => setForm(next as Record<string, unknown>)}
                    disabled={readOnly || pickerReleaseLoading || Boolean(pickerReleaseError)}
                    referenceOptions={referenceOptions}
                  />
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">{t('blockEditor.configuration')}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {typeForm && typeForm.fields.length > 0 ? (
                    typeForm.fields.map((field) => {
                      const raw =
                        field.kind === 'csv'
                          ? (Array.isArray(form[field.key])
                              ? (form[field.key] as string[])
                              : []
                            ).join(', ')
                          : str(field.key);
                      const onChange = (v: string) =>
                        setField(
                          field.key,
                          field.kind === 'csv'
                            ? v
                                .split(',')
                                .map((x) => x.trim())
                                .filter(Boolean)
                            : v,
                        );
                      return (
                        <div key={field.key} className="grid gap-2">
                          <Label>{field.label}</Label>
                          {field.kind === 'textarea' ? (
                            <Textarea
                              value={raw}
                              onChange={(e) => onChange(e.target.value)}
                              placeholder={field.placeholder}
                              disabled={readOnly}
                            />
                          ) : (
                            <Input
                              value={raw}
                              onChange={(e) => onChange(e.target.value)}
                              placeholder={field.placeholder}
                              disabled={readOnly}
                            />
                          )}
                          {field.help && (
                            <p className="text-xs text-muted-foreground">{field.help}</p>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {t('blockEditor.thisBlockTypeHasNoAdditionalConfiguration')}
                    </p>
                  )}
                </CardContent>
              </Card>
            )}
          </TabsContent>

          {(isStage || typeForm?.bodyLabel) && (
            <TabsContent value="content">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {isStage ? t('blockFields.instructions') : typeForm!.bodyLabel}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  <Textarea
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder="Markdown..."
                    className="min-h-[320px] font-mono text-xs"
                    disabled={readOnly}
                  />
                  {!isStage && typeForm?.bodyHelp && (
                    <p className="text-xs text-muted-foreground">{typeForm.bodyHelp}</p>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          )}

          {typeForm?.scriptLabel && (
            <TabsContent value="script">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">{typeForm.scriptLabel}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  <Textarea
                    value={script}
                    onChange={(e) => setScript(e.target.value)}
                    placeholder="TypeScript..."
                    className="min-h-[320px] font-mono text-xs"
                    disabled={readOnly}
                  />
                  {typeForm.scriptHelp && (
                    <p className="text-xs text-muted-foreground">{typeForm.scriptHelp}</p>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          )}
        </Tabs>

        {/* Actions */}
        {!readOnly && (
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => navigate(backTo)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={
                saving || (isStage && (pickerReleaseLoading || Boolean(pickerReleaseError)))
              }
            >
              {saving
                ? t('jira.saving')
                : isNew
                  ? t('blockEditor.createSingular', { singular: labels.singular })
                  : t('artifactCard.save')}
            </Button>
          </div>
        )}
      </form>
    </div>
  );
}
