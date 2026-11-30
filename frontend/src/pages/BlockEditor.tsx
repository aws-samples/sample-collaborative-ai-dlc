import { useState, useEffect, useCallback, useRef, useId, useMemo } from 'react';
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  blocksService,
  BLOCK_TYPES,
  BLOCK_TYPE_LABELS,
  type Block,
  type BlockInput,
  type BlockType,
} from '@/services/blocks';
import { aidlcReleasesService, releaseDisplayLabel } from '@/services/aidlcReleases';
import {
  SIMPLE_BLOCK_FORMS,
  booleanFieldText,
  isFieldVisible,
  type BlockField,
} from '@/components/blocks/blockFields';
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
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Disclosure } from '@/components/ui/disclosure';
import { ErrorState, LoadingState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { KeyValueList, type KeyValueItem } from '@/components/ui/key-value-list';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { TechnicalDetails } from '@/components/ui/technical-details';
import { Textarea } from '@/components/ui/textarea';
import { displayBlockLabel, humanizeSlug } from '@/lib/displayNames';
import { Check, Copy, Lock, Package, X } from 'lucide-react';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { blockBodyQuery, blockQuery, blockScriptQuery } from '@/lib/authoringQueries';
import { useQuery } from '@tanstack/react-query';

const isBlockType = (v: string | undefined): v is BlockType =>
  !!v && (BLOCK_TYPES as readonly string[]).includes(v);

const GUARD_SETTLE_MS = 50;

// kebab-case, matching the backend's id rule.
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const slugifyBlockId = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

// Server-managed fields never travel back in a save or a copy.
const SERVER_FIELDS = new Set([
  'id',
  'blockId',
  'blockType',
  'tenantId',
  'version',
  'readOnly',
  'hasBody',
  'bodyBytes',
  'hasScript',
  'scriptBytes',
  'createdAt',
  'updatedAt',
  'source',
  'releaseId',
  'notInRelease',
]);

const intrinsicAttributes = (form: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(form).filter(([key]) => !SERVER_FIELDS.has(key)));

interface CopySeed {
  form: Record<string, unknown>;
  body: string;
  script: string;
  sourceName: string;
  sourceLabel: string;
}

const isCopySeed = (value: unknown): value is CopySeed =>
  typeof value === 'object' &&
  value !== null &&
  'form' in value &&
  typeof (value as CopySeed).sourceName === 'string';

const EMPTY_SNAPSHOT = JSON.stringify({ form: {}, body: '', script: '' });

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Failed to load block';

const releaseFallbackLabel = (releaseId: string) => {
  const version = /^aidlc:(\d+\.\d+[\w.-]*)$/.exec(releaseId);
  return version ? `AI-DLC ${version[1]}` : 'an AI-DLC release';
};

function StagePickerNotice({
  pickerRelease,
  libraryReleaseId,
}: {
  pickerRelease: StageReferenceRelease;
  libraryReleaseId: string | null;
}) {
  return (
    <Disclosure variant="inline" title="Where the pickers’ choices come from">
      <p className="text-xs text-muted-foreground" data-testid="picker-release-note">
        The pickers include {pickerRelease.label}
        {pickerRelease.releaseId === libraryReleaseId
          ? ', the selected version.'
          : ', the stable release new intents pin.'}{' '}
        A library block with the same id replaces the release&apos;s in those intents.
      </p>
    </Disclosure>
  );
}

function CopyTextButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      onClick={() => void copy()}
      aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied ? 'Copied' : 'Copy'}
    </Button>
  );
}

function ReadOnlyText({
  text,
  label,
  markdown,
}: {
  text: string;
  label: string;
  markdown: boolean;
}) {
  if (!text.trim()) {
    return <p className="text-sm text-muted-foreground">No {label.toLowerCase()} in this block.</p>;
  }
  if (!markdown) {
    return (
      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed">
        {text}
      </pre>
    );
  }
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none break-words prose-headings:font-semibold prose-h1:mt-0 prose-h1:text-xl prose-h2:text-lg prose-h3:text-base prose-code:before:content-none prose-code:after:content-none">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

const fieldValueText = (field: BlockField, form: Record<string, unknown>) => {
  const raw = form[field.key];
  if (field.kind === 'csv') return Array.isArray(raw) ? (raw as string[]).join(', ') : '';
  if (field.kind === 'boolean') return booleanFieldText(raw);
  if (field.kind === 'select' && typeof raw === 'string' && raw) return humanizeSlug(raw);
  return typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
};

export default function BlockEditor() {
  const navigate = useNavigate();
  const location = useLocation();
  const { type: typeParam, id } = useParams<{ type: string; id: string }>();
  // `?release=<id>` opens a block from that AI-DLC release's closure instead
  // of the mutable library (issue #607). Release blocks are always read-only.
  const [searchParams, setSearchParams] = useSearchParams();
  const releaseId = searchParams.get('release') || null;
  const libraryReleaseId = searchParams.get('libraryRelease') || null;
  const blockType: BlockType = isBlockType(typeParam) ? typeParam : 'stage';
  const isNew = !releaseId && (id === 'new' || id === undefined);
  const labels = BLOCK_TYPE_LABELS[blockType];
  const isStage = blockType === 'stage';
  const typeForm = SIMPLE_BLOCK_FORMS[blockType];
  const copySeed = isNew && isCopySeed(location.state?.copyOf) ? location.state.copyOf : null;

  // A library block is read through the cache (block, body and script keys).
  // When the block's hasBody/hasScript is already known (a cached block or the
  // library row), its body and script are read in parallel with it.
  const libraryRead = !releaseId && !isNew && Boolean(id);
  const routeKey = `${blockType}/${id ?? ''}`;
  const listed = libraryRead
    ? queryClient
        .getQueryState<Block[]>(qk.blocks(blockType))
        ?.data?.find((block) => block.id === id)
    : undefined;
  const blockRead = useQuery({ ...blockQuery(blockType, id ?? ''), enabled: libraryRead });
  const known = blockRead.data ?? listed;
  const bodyRead = useQuery({
    ...blockBodyQuery(blockType, id ?? ''),
    enabled: libraryRead && known?.hasBody === true,
  });
  const scriptRead = useQuery({
    ...blockScriptQuery(blockType, id ?? ''),
    enabled: libraryRead && known?.hasScript === true,
  });
  const serverBlock = libraryRead ? blockRead.data : undefined;
  const serverBody = serverBlock?.hasBody ? bodyRead.data : '';
  const serverScript = serverBlock?.hasScript ? scriptRead.data : '';
  const server =
    serverBlock && serverBody !== undefined && serverScript !== undefined
      ? { form: serverBlock as Record<string, unknown>, body: serverBody, script: serverScript }
      : null;
  const serverJson = server ? JSON.stringify(server) : null;
  const libraryError = !libraryRead
    ? null
    : serverBlock === undefined
      ? blockRead.error
      : serverBody === undefined
        ? bodyRead.error
        : serverScript === undefined
          ? scriptRead.error
          : null;
  const libraryLoading = libraryRead && server === null && !libraryError;

  // The whole editable block as a flat form object; type-specific attributes
  // (leadAgent, produces, sensors, reviewer, …) ride along untyped and are sent
  // back verbatim. A cached block seeds the form in the first render.
  const [form, setForm] = useState<Record<string, unknown>>(() => server?.form ?? {});
  const [body, setBody] = useState(() => server?.body ?? '');
  const [script, setScript] = useState(() => server?.script ?? '');
  const [readOnly, setReadOnly] = useState(
    () => Boolean(releaseId) || Boolean(server?.form.readOnly),
  );
  const [idEdited, setIdEdited] = useState(false);
  const [editingId, setEditingId] = useState(false);
  const [referenceOptions, setReferenceOptions] = useState<StageReferenceOptions>({});
  const [pickerReleaseError, setPickerReleaseError] = useState<string | null>(null);
  const [pickerReleaseLoading, setPickerReleaseLoading] = useState(false);
  const [pickerRelease, setPickerRelease] = useState<StageReferenceRelease | null>(null);
  const [businessRoles, setBusinessRoles] = useState<BusinessRole[]>([]);
  const [releaseLabel, setReleaseLabel] = useState<string | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pendingNavigation, setPendingNavigation] = useState<string | null>(null);
  const formId = useId();
  const savedSnapshot = useRef(serverJson ?? EMPTY_SNAPSHOT);
  // The library block the form was last seeded from (route identity).
  const seededFor = useRef<string | null>(server ? routeKey : null);

  const str = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : '');
  const setField = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));
  const currentSnapshot = JSON.stringify({ form, body, script });
  const dirty = !readOnly && currentSnapshot !== savedSnapshot.current;
  useUnsavedChangesGuard(dirty);
  const fieldId = (key: string) => `${formId}-${key}`;
  const draftId = isNew ? (idEdited ? str('id') : slugifyBlockId(str('name'))) : str('id');

  // After a create the draft is clean, but the route guard learns that through
  // its own effects a couple of scheduler tasks later; navigating earlier would
  // show "Discard unsaved changes?" for work that was just saved.
  useEffect(() => {
    if (!pendingNavigation || dirty) return;
    const handle = setTimeout(() => navigate(pendingNavigation), GUARD_SETTLE_MS);
    return () => clearTimeout(handle);
  }, [pendingNavigation, dirty, navigate]);

  useEffect(() => {
    if (!dirty) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [dirty]);

  const loadGeneration = useRef(0);
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    setError(null);
    setLoadError(null);
    setIdEdited(false);
    setEditingId(false);
    if (libraryRead) {
      // The cached reads own the content; only another block starts blank.
      if (seededFor.current !== routeKey) {
        setReadOnly(false);
        setForm({});
        setBody('');
        setScript('');
        savedSnapshot.current = EMPTY_SNAPSHOT;
      }
      setLoading(false);
      return;
    }
    seededFor.current = null;
    setReadOnly(Boolean(releaseId));
    // A new stage has no role mapping until roles are chosen: empty role lists
    // would be a configured mapping that makes Space Owners decide.
    const initialForm = isNew && blockType === 'stage' ? { permissions: null } : {};
    setForm(initialForm);
    setBody('');
    setScript('');
    savedSnapshot.current = JSON.stringify({ form: initialForm, body: '', script: '' });
    if (!releaseId || !id) {
      if (copySeed) {
        // A copy keeps the source id: a library block with the same id is what
        // replaces the release's block in pinned intents.
        setForm({ ...copySeed.form, id: copySeed.form.id });
        setBody(copySeed.body);
        setScript(copySeed.script);
        setIdEdited(true);
      }
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const detail = await aidlcReleasesService.block(releaseId, blockType, id);
      if (generation !== loadGeneration.current) return;
      setReadOnly(true);
      setForm(detail.block);
      setBody(detail.body);
      setScript(detail.script);
      savedSnapshot.current = JSON.stringify({
        form: detail.block,
        body: detail.body,
        script: detail.script,
      });
    } catch (err) {
      if (generation === loadGeneration.current) setLoadError(errorMessage(err));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [blockType, id, releaseId, copySeed, libraryRead, routeKey]);

  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current += 1;
    };
  }, [load]);

  // A library block (re)seeds the form when it first arrives for this route
  // and on every background refresh while the form is pristine. A dirty draft
  // keeps the user's edits; the guard still protects them.
  useEffect(() => {
    if (!server || serverJson === null) return;
    const fresh = seededFor.current !== routeKey;
    const pristine = currentSnapshot === savedSnapshot.current;
    if (!fresh && (!pristine || serverJson === savedSnapshot.current)) return;
    seededFor.current = routeKey;
    setReadOnly(Boolean(server.form.readOnly));
    setForm(server.form);
    setBody(server.body);
    setScript(server.script);
    savedSnapshot.current = serverJson;
    // `server` is described by serverJson; the draft is read, not tracked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKey, serverJson]);

  const retryLoad = () => {
    if (!libraryRead) return void load();
    void blockRead.refetch();
    if (known?.hasBody) void bodyRead.refetch();
    if (known?.hasScript) void scriptRead.refetch();
  };
  const contentLoading = libraryRead ? libraryLoading : loading;
  const contentError = libraryRead ? (libraryError ? errorMessage(libraryError) : null) : loadError;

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
          err instanceof Error ? err.message : 'The selected AI-DLC version could not be loaded.',
        );
      })
      .finally(() => {
        if (!cancelled) setPickerReleaseLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, isStage, libraryReleaseId, releaseId]);

  useEffect(() => {
    let cancelled = false;
    setReleaseLabel(null);
    if (!releaseId) return;
    Promise.resolve()
      .then(() => aidlcReleasesService.contents(releaseId, [blockType]))
      .then((contents) => {
        if (!cancelled && contents?.release) setReleaseLabel(releaseDisplayLabel(contents.release));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [releaseId, blockType]);

  const authoringQuery = libraryReleaseId
    ? `?libraryRelease=${encodeURIComponent(libraryReleaseId)}`
    : '';
  const backTo = releaseId
    ? `/blocks/${blockType}?release=${encodeURIComponent(releaseId)}`
    : `/blocks/${blockType}${authoringQuery}`;
  const hasConfiguration = isStage || (typeForm?.fields.length ?? 0) > 0;
  const hasContent = isStage || Boolean(typeForm?.bodyLabel);
  const allowedTabs = [
    'overview',
    ...(hasConfiguration ? ['configuration'] : []),
    ...(isStage ? ['responsibilities'] : []),
    ...(hasContent ? ['content'] : []),
    ...(typeForm?.scriptLabel ? ['script'] : []),
  ];
  const requestedTab = searchParams.get('tab') ?? 'overview';
  const activeTab = allowedTabs.includes(requestedTab) ? requestedTab : 'overview';
  const changeTab = (tab: string) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (tab === 'overview') next.delete('tab');
        else next.set('tab', tab);
        return next;
      },
      // A copied draft travels in location.state; a tab switch must keep it.
      { state: location.state },
    );
  };

  const buildPayload = (): BlockInput => {
    const payload = { ...intrinsicAttributes(form), name: str('name'), body } as BlockInput;
    // Only send a script for types that carry one (avoids clobbering with '').
    if (typeForm?.scriptLabel) payload.script = script;
    return payload;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    const name = str('name').trim();
    if (!name) return setError('Name is required.');

    const payload = buildPayload();

    if (isNew) {
      const newId = draftId.trim();
      if (!ID_RE.test(newId)) {
        setEditingId(true);
        return setError('Id must be kebab-case (lowercase letters, digits, hyphens).');
      }
      payload.id = newId;
    }

    setSaving(true);
    try {
      if (isNew) {
        await blocksService.create(blockType, payload);
        savedSnapshot.current = JSON.stringify({ form, body, script });
        setPendingNavigation(`/blocks/${blockType}/${payload.id}${authoringQuery}`);
      } else {
        const updated = await blocksService.update(blockType, id!, payload);
        // The write refreshes the block, body and script reads one by one; the
        // cache holds what was saved meanwhile, so no partial mix of the old
        // and new reads re-seeds the form.
        queryClient.setQueryData(qk.block(blockType, id!), updated);
        queryClient.setQueryData(qk.blockBody(blockType, id!), body);
        if (typeForm?.scriptLabel) queryClient.setQueryData(qk.blockScript(blockType, id!), script);
        setForm(updated);
        savedSnapshot.current = JSON.stringify({ form: updated, body, script });
        setSuccess('Changes saved.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save block');
    } finally {
      setSaving(false);
    }
  };

  const customizeCopy = () => {
    const seed: CopySeed = {
      form: { ...intrinsicAttributes(form), id: str('id') },
      body,
      script,
      sourceName: str('name') || str('id'),
      sourceLabel: releaseId
        ? (releaseLabel ?? releaseFallbackLabel(releaseId))
        : 'the system baseline',
    };
    const copyQuery = releaseId
      ? `?libraryRelease=${encodeURIComponent(releaseId)}`
      : authoringQuery;
    navigate(`/blocks/${blockType}/new${copyQuery}`, { state: { copyOf: seed } });
  };

  const sourceLabel = releaseId ? (releaseLabel ?? releaseFallbackLabel(releaseId)) : null;
  const blockLabel = isNew ? null : displayBlockLabel(str('id'), str('name'));
  const title = isNew
    ? `New ${labels.singular.toLowerCase()}`
    : blockLabel?.name || str('id') || labels.singular;
  const sourceBadge = releaseId ? (
    <Badge variant="outline" size="sm">
      <Package aria-hidden="true" />
      Release · read-only
    </Badge>
  ) : readOnly ? (
    <Badge variant="outline" size="sm">
      <Lock aria-hidden="true" />
      System · read-only
    </Badge>
  ) : null;
  const headerMeta = (
    <>
      {blockLabel?.variant ? (
        <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
          {blockLabel.variant}
        </Badge>
      ) : null}
      {sourceBadge}
    </>
  );
  const subtitle = releaseId
    ? `From ${sourceLabel}. Intents pinned to that version run this ${labels.singular.toLowerCase()} exactly as shown; it cannot be edited here.`
    : readOnly
      ? `Shipped baseline ${labels.singular.toLowerCase()}. It cannot be edited; a library ${labels.singular.toLowerCase()} with the same id takes its place.`
      : undefined;

  const header = (
    <PageHeader
      backTo={{ href: backTo, label: labels.plural }}
      eyebrow={labels.singular}
      title={title}
      meta={headerMeta}
      subtitle={subtitle}
      primaryAction={
        readOnly && !contentLoading && !contentError ? (
          <Button type="button" onClick={customizeCopy}>
            <Copy aria-hidden="true" />
            Customize a copy
          </Button>
        ) : undefined
      }
    />
  );

  const visibleFields = useMemo(
    () => (typeForm?.fields ?? []).filter((field) => isFieldVisible(field, form)),
    [typeForm, form],
  );
  const mainFields = visibleFields.filter((field) => field.group !== 'legacy');
  const legacyFields = visibleFields.filter((field) => field.group === 'legacy');
  const legacySet = legacyFields.filter((field) => fieldValueText(field, form) !== '');

  const renderField = (field: BlockField) => {
    const raw = fieldValueText(field, form);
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
    const current = typeof form[field.key] === 'string' ? (form[field.key] as string) : '';
    const selectOptions =
      field.kind === 'select'
        ? [
            ...(field.options ?? []),
            ...(current && !field.options?.includes(current) ? [current] : []),
          ]
        : [];
    return (
      <div key={field.key} className="grid gap-2">
        <Label htmlFor={fieldId(field.key)}>{field.label}</Label>
        {field.kind === 'textarea' ? (
          <Textarea
            id={fieldId(field.key)}
            value={raw}
            onChange={(e) => onChange(e.target.value)}
            placeholder={field.placeholder}
          />
        ) : field.kind === 'boolean' ? (
          <Select
            value={raw === 'Yes' ? 'true' : raw === 'No' ? 'false' : undefined}
            onValueChange={(next) => setField(field.key, next === 'true')}
          >
            <SelectTrigger id={fieldId(field.key)} aria-label={field.label} className="max-w-xs">
              <SelectValue placeholder="Choose…" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="true">Yes</SelectItem>
              <SelectItem value="false">No</SelectItem>
            </SelectContent>
          </Select>
        ) : field.kind === 'select' ? (
          <Select value={current || undefined} onValueChange={(next) => setField(field.key, next)}>
            <SelectTrigger id={fieldId(field.key)} aria-label={field.label} className="max-w-xs">
              <SelectValue placeholder="Choose…" />
            </SelectTrigger>
            <SelectContent>
              {selectOptions.map((option) => (
                <SelectItem key={option} value={option}>
                  {humanizeSlug(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            id={fieldId(field.key)}
            value={raw}
            onChange={(e) => onChange(e.target.value)}
            placeholder={field.placeholder}
          />
        )}
        {field.help && <p className="text-xs text-muted-foreground">{field.help}</p>}
      </div>
    );
  };

  const readItems = (fields: BlockField[]): KeyValueItem[] =>
    fields.map((field) => {
      const text = fieldValueText(field, form);
      const value =
        field.kind === 'boolean' && text && field.help ? (
          <>
            {text}
            <span className="block text-xs text-muted-foreground">{field.help}</span>
          </>
        ) : (
          text
        );
      return { label: field.label, value };
    });

  const technicalItems = [
    { label: 'Block id', value: str('id'), copy: true },
    ...(releaseId ? [{ label: 'Release id', value: releaseId, copy: true }] : []),
    ...(typeof form.version === 'number' && !releaseId
      ? [{ label: 'Version', value: String(form.version) }]
      : []),
  ];

  // The header stays mounted across loading, error and loaded states.
  const content = contentLoading ? (
    <LoadingState label={`Loading ${labels.singular.toLowerCase()}`} lines={4} />
  ) : contentError ? (
    <ErrorState
      title={`This ${labels.singular.toLowerCase()} could not be loaded`}
      description={contentError}
      onRetry={retryLoad}
    />
  ) : (
    <>
      {copySeed && (
        <Alert tone="info" title={`Copy of ${copySeed.sourceName}`} aria-label="Copy of a block">
          <p>
            Taken from {copySeed.sourceLabel}. Saving creates a library{' '}
            {labels.singular.toLowerCase()}; with the same id it replaces the original in intents
            that use that version.
          </p>
        </Alert>
      )}
      {error && (
        <Alert
          tone="danger"
          live
          title="Not saved"
          action={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              aria-label="Dismiss error"
              onClick={() => setError(null)}
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          }
        >
          <p>{error}</p>
        </Alert>
      )}
      {pickerReleaseError && (
        <Alert tone="danger" live title="Stage references unavailable">
          <p>
            The selected AI-DLC version could not be loaded for stage references. Reload or choose
            another version before saving this stage. {pickerReleaseError}
          </p>
        </Alert>
      )}
      {success && (
        <Alert tone="success" aria-label="Saved">
          <p>{success}</p>
        </Alert>
      )}

      <Tabs value={activeTab} onValueChange={changeTab} className="space-y-4">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          {hasConfiguration && <TabsTrigger value="configuration">Configuration</TabsTrigger>}
          {isStage && <TabsTrigger value="responsibilities">Responsibilities</TabsTrigger>}
          {hasContent && <TabsTrigger value="content">Content</TabsTrigger>}
          {typeForm?.scriptLabel && <TabsTrigger value="script">Script</TabsTrigger>}
        </TabsList>

        <TabsContent value="overview">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">
                <h2 className="text-sm font-semibold">Basics</h2>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {readOnly ? (
                <>
                  <KeyValueList
                    items={[
                      { label: 'Name', value: str('name') },
                      { label: 'Description', value: str('description') },
                    ]}
                  />
                  <TechnicalDetails items={technicalItems} />
                </>
              ) : (
                <>
                  <div className="grid gap-2">
                    <Label htmlFor={fieldId('name')}>Name</Label>
                    <Input
                      id={fieldId('name')}
                      value={str('name')}
                      onChange={(e) => setField('name', e.target.value)}
                      placeholder={`${labels.singular} name`}
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor={fieldId('description')}>Description</Label>
                    <Input
                      id={fieldId('description')}
                      value={str('description')}
                      onChange={(e) => setField('description', e.target.value)}
                      placeholder="One-line summary"
                    />
                  </div>
                  {isNew ? (
                    (draftId || editingId) && (
                      <div className="grid gap-2">
                        <div className="flex items-center justify-between gap-3">
                          {editingId ? (
                            <Label htmlFor={fieldId('id')}>Id</Label>
                          ) : (
                            <span
                              id={fieldId('id-term')}
                              className="text-sm font-medium leading-none"
                            >
                              Id
                            </span>
                          )}
                          {!editingId && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => {
                                setField('id', draftId);
                                setIdEdited(true);
                                setEditingId(true);
                              }}
                            >
                              Edit id
                            </Button>
                          )}
                        </div>
                        {editingId ? (
                          <Input
                            id={fieldId('id')}
                            value={str('id')}
                            onChange={(e) => {
                              setIdEdited(true);
                              setField('id', e.target.value);
                            }}
                            placeholder="kebab-case-id"
                            className="max-w-sm font-mono"
                            autoFocus
                          />
                        ) : (
                          <code
                            data-testid="derived-id"
                            aria-labelledby={fieldId('id-term')}
                            className="inline-block w-fit rounded bg-muted px-2 py-1 font-mono text-xs"
                          >
                            {draftId || '—'}
                          </code>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {editingId
                            ? 'Permanent identifier; lowercase letters, digits, hyphens.'
                            : copySeed
                              ? `Kept from the original so this copy replaces it. Change it to create a separate ${labels.singular.toLowerCase()} instead.`
                              : 'Permanent identifier, taken from the name. Lowercase letters, digits, hyphens.'}
                        </p>
                      </div>
                    )
                  ) : (
                    <TechnicalDetails items={technicalItems} />
                  )}
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {hasConfiguration && (
          <TabsContent value="configuration">
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">
                  <h2 className="text-sm font-semibold">Configuration</h2>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {isStage ? (
                  <>
                    {pickerReleaseLoading && !readOnly && (
                      <p role="status" className="text-xs text-muted-foreground">
                        Loading agents, artifacts, sensors and stages for the pickers…
                      </p>
                    )}
                    {pickerRelease && !readOnly && (
                      <StagePickerNotice
                        pickerRelease={pickerRelease}
                        libraryReleaseId={libraryReleaseId}
                      />
                    )}
                    <StageEditor
                      value={form as StageForm}
                      onChange={(next) => setForm(next as Record<string, unknown>)}
                      readOnly={readOnly}
                      disabled={pickerReleaseLoading || Boolean(pickerReleaseError)}
                      referenceOptions={referenceOptions}
                    />
                  </>
                ) : readOnly ? (
                  <>
                    <KeyValueList items={readItems(mainFields)} columns={2} />
                    {legacyFields.length > 0 && (
                      <Disclosure
                        variant="section"
                        title="Legacy"
                        summary={legacySet.length === 0 ? 'Not set' : undefined}
                        defaultOpen={legacySet.length > 0}
                      >
                        <KeyValueList items={readItems(legacyFields)} columns={2} />
                      </Disclosure>
                    )}
                  </>
                ) : (
                  <>
                    {mainFields.map(renderField)}
                    {legacyFields.length > 0 && (
                      <Disclosure
                        variant="section"
                        title="Legacy"
                        summary={
                          legacySet.length === 0
                            ? 'Not set'
                            : legacySet
                                .map((field) => `${field.label} · ${fieldValueText(field, form)}`)
                                .join(' · ')
                        }
                        defaultOpen={legacySet.length > 0}
                      >
                        <div className="space-y-4">{legacyFields.map(renderField)}</div>
                      </Disclosure>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}

        {isStage && (
          <TabsContent value="responsibilities">
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">
                  <h2 className="text-sm font-semibold">Responsibilities</h2>
                </CardTitle>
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

        {hasContent && (
          <TabsContent value="content">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between gap-3">
                <CardTitle className="text-sm">
                  <h2 className="text-sm font-semibold">
                    {isStage ? 'Instructions' : typeForm!.bodyLabel}
                  </h2>
                </CardTitle>
                {readOnly && body.trim() && (
                  <CopyTextButton
                    text={body}
                    label={(isStage ? 'Instructions' : typeForm!.bodyLabel!).toLowerCase()}
                  />
                )}
              </CardHeader>
              <CardContent className="space-y-2">
                {readOnly ? (
                  <ReadOnlyText
                    text={body}
                    label={isStage ? 'Instructions' : typeForm!.bodyLabel!}
                    markdown
                  />
                ) : (
                  <>
                    <Label htmlFor={fieldId('body')} className="sr-only">
                      {isStage ? 'Instructions' : typeForm!.bodyLabel}
                    </Label>
                    <Textarea
                      id={fieldId('body')}
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      placeholder="Markdown..."
                      className="min-h-[320px] font-mono text-xs"
                    />
                  </>
                )}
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
              <CardHeader className="flex flex-row items-center justify-between gap-3">
                <CardTitle className="text-sm">
                  <h2 className="text-sm font-semibold">{typeForm.scriptLabel}</h2>
                </CardTitle>
                {readOnly && script.trim() && (
                  <CopyTextButton text={script} label={typeForm.scriptLabel.toLowerCase()} />
                )}
              </CardHeader>
              <CardContent className="space-y-2">
                {readOnly ? (
                  <ReadOnlyText text={script} label={typeForm.scriptLabel} markdown={false} />
                ) : (
                  <>
                    <Label htmlFor={fieldId('script')} className="sr-only">
                      {typeForm.scriptLabel}
                    </Label>
                    <Textarea
                      id={fieldId('script')}
                      value={script}
                      onChange={(e) => setScript(e.target.value)}
                      placeholder="TypeScript..."
                      className="min-h-[320px] font-mono text-xs"
                    />
                  </>
                )}
                {typeForm.scriptHelp && (
                  <p className="text-xs text-muted-foreground">{typeForm.scriptHelp}</p>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>

      {!readOnly && (
        <section
          aria-label="Save changes"
          className="sticky bottom-0 z-20 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-background/95 px-4 py-3 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/85"
        >
          <p role="status" className="min-w-0 text-xs text-muted-foreground">
            {[
              dirty
                ? 'Unsaved changes'
                : isNew
                  ? `Add a name to create the ${labels.singular.toLowerCase()}.`
                  : 'No unsaved changes',
              isStage && pickerReleaseLoading ? 'Loading stage references before saving…' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => navigate(backTo)}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={saving}
              disabled={
                saving ||
                !dirty ||
                (isStage && (pickerReleaseLoading || Boolean(pickerReleaseError)))
              }
            >
              {isNew ? `Create ${labels.singular.toLowerCase()}` : 'Save'}
            </Button>
          </div>
        </section>
      )}
    </>
  );

  return (
    <div className="h-full overflow-y-auto">
      <form onSubmit={handleSave} className="space-y-6">
        {header}
        {content}
      </form>
    </div>
  );
}
