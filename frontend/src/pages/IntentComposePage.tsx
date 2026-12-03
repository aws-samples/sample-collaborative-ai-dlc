import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useState, useEffect, useMemo, useRef } from 'react';
import { Link, useParams, useNavigate, useLocation } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { VIEW_ONLY_REASON } from '@/lib/intentActions';
import { useIntent } from '@/contexts/IntentContext';
import { errorHttpStatus, isNotFoundStatus } from '@/lib/httpStatus';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { useQuery } from '@tanstack/react-query';
import { useCollaborativeIntentDraft } from '@/hooks/useCollaborativeIntentDraft';
import {
  composeSessionsQuery,
  intentAttachmentsQuery,
  intentCompiledQuery,
  intentDetailQuery,
} from '@/lib/intentEntry';
import { queryClient } from '@/lib/queryClient';
import { humanizeSlug } from '@/lib/displayNames';
import { isUntitledIntent } from '@/components/space/intentGrouping';
import { intentsService, type ComposeSession, type IntentAttachment } from '@/services/intents';
import { workflowsService, type PhaseNode } from '@/services/workflows';
import { agentsService, type AgentCapabilities, type AgentModel } from '@/services/agents';
import type { AgentCli } from '@/services/projects';
import {
  AGENT_CLIS,
  AGENT_CLI_METADATA,
  AGENT_CREDENTIAL_SOURCE_LABELS,
  modelListSources,
} from '@/lib/agentCli';
import { BEDROCK_GATEWAY_UNAVAILABLE } from '@/lib/bedrockGateway';
import { useDiscussions } from '@/components/discussion/DiscussionProvider';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { CollaborationStatusAlert } from '@/components/collab/CollaborationStatusAlert';
import { ComposePanel } from '@/components/intent/ComposePanel';
import { AidlcSettingsPanel } from '@/components/AidlcSettingsPanel';
import { ConversationLanguageField } from '@/components/ConversationLanguageField';
import {
  aidlcSettingsFromComposeProposal,
  AIDLC_SETTING_LABELS,
  normalizeAidlcSettings,
  type AidlcSettingValue,
} from '@/lib/aidlcSettings';
import { TrackerAttachmentImport } from '@/components/intent/TrackerAttachmentImport';
import { StageGridEditor } from '@/components/intent/StageGridEditor';
import { CachedModelListNote } from '@/components/settings/CachedModelListNote';
import { UnpricedModelNote } from '@/components/settings/UnpricedModelNote';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/empty-state';
import { IntentNotFoundState } from '@/components/intent/IntentNotFoundState';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  KeyRound,
  Loader2,
  MousePointerClick,
  Paperclip,
  Sparkles,
  Trash2,
  Users,
  X,
} from 'lucide-react';

type ScopeSummary = {
  executedStages: number;
  totalStages: number;
  approvalGates: number;
  perUnitStages: number;
  skippedStages: number;
  outOfScopeStages: number;
};

const ATTACHMENT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};
const attachmentType = (file: File) =>
  ATTACHMENT_TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''];
const formatBytes = (bytes: number) =>
  `${(bytes / 1024 / 1024).toFixed(bytes >= 1024 * 1024 ? 1 : 2)} MB`;
const ATTACHMENT_INGEST_POLL_MS = 500;
const ATTACHMENT_INGEST_TIMEOUT_MS = 30_000;
const TITLE_PLACEHOLDER = 'e.g. Add user authentication';
const PROMPT_MIN_ROWS = 4;
const PROMPT_MAX_ROWS = 8;
const promptRows = (prompt: string) =>
  Math.min(PROMPT_MAX_ROWS, Math.max(PROMPT_MIN_ROWS, prompt.split('\n').length + 1));
const isCliAvailable = (cli: AgentCli, capabilities: AgentCapabilities | null) => {
  const runtimeStatus = capabilities?.runtimeClis?.find((status) => status.cli === cli);
  return runtimeStatus?.available ?? capabilities?.available.includes(cli) ?? false;
};
const cliCredentialSource = (cli: AgentCli, capabilities: AgentCapabilities | null) =>
  capabilities?.runtimeClis?.find((status) => status.cli === cli)?.credentialSource ??
  capabilities?.credentialSources?.[AGENT_CLI_METADATA[cli].credentialProvider] ??
  null;
const cliUnavailableReason = (cli: AgentCli, capabilities: AgentCapabilities | null) => {
  const status = capabilities?.runtimeClis?.find((runtime) => runtime.cli === cli);
  if (status?.enabled === false || (capabilities?.disabledClis ?? []).includes(cli)) {
    return 'disabled by admin';
  }
  if (status?.installed === false) return 'not installed';
  if (status?.authed === false || !cliCredentialSource(cli, capabilities)) return 'no credential';
  if (status?.unavailableReason === 'bedrock-gateway') return BEDROCK_GATEWAY_UNAVAILABLE;
  return 'unavailable';
};

// A native draft runs the AI-DLC methodology itself, with Claude Code only for
// now (docs/development/native-execution-plan.md, D8).
const NATIVE_CLI: AgentCli = 'claude';
const NATIVE_CLIS: readonly AgentCli[] = [NATIVE_CLI];
const MODEL_DEFAULT_SENTINEL = '__default__';

const cliAvailableIn = (capabilities: AgentCapabilities | null, cli: AgentCli) =>
  capabilities?.runtimeClis?.find((status) => status.cli === cli)?.available ??
  capabilities?.available.includes(cli) ??
  false;

// The compose step of a DRAFT intent: the shared prompt, the projection
// (scope or composed grid) and the per-intent stage deselection are edited
// COLLABORATIVELY (Yjs doc `intent-draft-{intentId}`; debounced PATCH persists
// to the intent row, which is what Start launches from).
//
// A NATIVE draft has no workflow, scope or stage plan. Its page is the shared
// title and prompt, the attachments, the CLI, the model, the output language
// and Start; nothing of the stage plan is loaded or shown.
function IntentComposePageContent() {
  const navigate = useNavigate();
  const location = useLocation();
  const { projectId, intentId } = useParams<{ projectId: string; intentId: string }>();
  const { user, isPlatformAdmin } = useAuth();
  const { reload, workflowPhases } = useIntent();
  const setAssistAgentCli = useDiscussions()?.setAssistAgentCli;
  const userName = user?.displayName || user?.email || '';
  const { project, loading: projectLoading } = useProjectCache(projectId ?? null);
  const { readOnly } = useSpacePermissions();

  // The detail is the shell IntentProvider's entry (`qk.intentDetail`): one
  // request serves the provider, a hover prefetch and this page.
  const detailQuery = useQuery({
    ...intentDetailQuery(projectId ?? '', intentId ?? ''),
    enabled: Boolean(projectId && intentId),
  });
  const intent = detailQuery.data?.intent ?? null;
  const loadError = detailQuery.error
    ? detailQuery.error instanceof Error
      ? detailQuery.error.message
      : 'Failed to load intent'
    : null;
  const detailErrorStatus = errorHttpStatus(detailQuery.error);
  const native = intent?.engine === 'native';
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [trackerImportBusy, setTrackerImportBusy] = useState(false);
  useEffect(() => setTrackerImportBusy(false), [intentId]);
  const [removingAttachmentId, setRemovingAttachmentId] = useState<string | null>(null);
  const [attachmentsToggled, setAttachmentsToggled] = useState<boolean | null>(null);
  const [agentCapabilities, setAgentCapabilities] = useState<AgentCapabilities | null>(null);
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(true);
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [capabilitiesAttempt, setCapabilitiesAttempt] = useState(0);
  const [selectedCli, setSelectedCli] = useState<AgentCli | null>(null);
  const [cliPickerOpen, setCliPickerOpen] = useState(false);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const releaseSelectionFallback = (location.state as { releaseSelectionFallback?: boolean } | null)
    ?.releaseSelectionFallback;

  useEffect(() => {
    if (!setAssistAgentCli) return;
    setAssistAgentCli(selectedCli);
    return () => setAssistAgentCli(null);
  }, [selectedCli, setAssistAgentCli]);

  const draft = useCollaborativeIntentDraft(projectId ?? '', intentId ?? null, userName);
  const { initFromIntent } = draft;
  const draftReady = draft.synced && draft.hydrated;

  // One capabilities read per space. The member always picks the CLI (and so the
  // credential that pays) explicitly; the project's choice is only marked.
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setCapabilitiesLoading(true);
    setCapabilitiesError(null);
    const retrying = capabilitiesAttempt > 0;
    agentsService
      .getProjectCapabilities(projectId, true, { force: retrying })
      .then((result) => {
        if (!cancelled) setAgentCapabilities(result);
      })
      .catch((cause) => {
        if (!cancelled) {
          setAgentCapabilities(null);
          setCapabilitiesError(cause instanceof Error ? cause.message : 'Unknown error');
        }
      })
      .finally(() => {
        if (!cancelled) setCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, capabilitiesAttempt]);

  // A native draft has one CLI, so there is nothing to choose: it is selected
  // as soon as the runtime reports it available.
  useEffect(() => {
    if (native && !selectedCli && cliAvailableIn(agentCapabilities, NATIVE_CLI)) {
      setSelectedCli(NATIVE_CLI);
    }
  }, [native, selectedCli, agentCapabilities]);

  // Load the intent; non-DRAFT intents have left the compose step — show them
  // in the regular intent view instead.
  useEffect(() => {
    if (!projectId || !intentId || !intent || starting) return;
    if (intent.status !== 'DRAFT') {
      navigate(`/space/${projectId}/intent/${intentId}`, { replace: true });
    }
  }, [projectId, intentId, intent, starting, navigate]);

  // The durable attachment set starts from the detail; afterwards the
  // attachment endpoints own it. Attachments intentionally stay out of the Yjs
  // document: a periodic REST refresh makes the set converge for collaborators
  // even if a websocket reload hint is missed while a browser reconnects. A
  // response older than one already shown (lower revision) is ignored.
  const attachmentsOptions = intentAttachmentsQuery(projectId ?? '', intentId ?? '');
  type AttachmentSet = Awaited<ReturnType<typeof intentsService.attachments>>;
  const newest = (previous: unknown, next: unknown) =>
    previous &&
    (previous as AttachmentSet).attachmentRevision > (next as AttachmentSet).attachmentRevision
      ? previous
      : next;
  const attachmentRead = useQuery({
    ...attachmentsOptions,
    enabled: Boolean(intent),
    initialData: intent
      ? {
          attachments: intent.attachments ?? [],
          attachmentRevision: intent.attachmentRevision ?? 0,
        }
      : undefined,
    initialDataUpdatedAt: detailQuery.dataUpdatedAt,
    structuralSharing: newest,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
  const attachments: IntentAttachment[] = attachmentRead.data?.attachments ?? [];
  const attachmentRevision = attachmentRead.data?.attachmentRevision ?? 0;
  const commitAttachments = (value: AttachmentSet) => {
    void queryClient.cancelQueries({ queryKey: attachmentsOptions.queryKey, exact: true });
    queryClient.setQueryData(
      attachmentsOptions.queryKey,
      (previous) => newest(previous, value) as AttachmentSet,
    );
  };

  const uploadFile = (upload: { url: string; fields: Record<string, string> }, file: File) =>
    new Promise<void>((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open('POST', upload.url);
      request.upload.onprogress = (event) => {
        if (event.lengthComputable)
          setUploadProgress(Math.round((event.loaded / event.total) * 100));
      };
      request.onerror = () => reject(new Error(`Failed to upload ${file.name}`));
      request.onload = () =>
        request.status >= 200 && request.status < 300
          ? resolve()
          : reject(new Error(`Failed to upload ${file.name}`));
      const form = new FormData();
      for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
      form.append('file', file);
      request.send(form);
    });

  const handleAttachmentPick = async (files: FileList | null) => {
    if (!projectId || !intentId || !draftReady || !files?.length) return;
    setAttachmentError(null);
    const selected = [...files];
    if (attachments.length + selected.length > 50) {
      setAttachmentError('Attach up to 50 files.');
      return;
    }
    const invalid = selected.find(
      (file) => !attachmentType(file) || file.size < 1 || file.size > 5 * 1024 * 1024,
    );
    if (invalid) {
      setAttachmentError(`${invalid.name} is unsupported or larger than 5 MB.`);
      return;
    }
    if (
      attachments.reduce((sum, attachment) => sum + attachment.size, 0) +
        selected.reduce((sum, file) => sum + file.size, 0) >
      25 * 1024 * 1024
    ) {
      setAttachmentError('Attachments cannot exceed 25 MB in total.');
      return;
    }
    setUploadProgress(0);
    try {
      const descriptors = selected.map((file) => ({
        filename: file.name,
        mimeType: attachmentType(file),
        size: file.size,
      }));
      const { uploads } = await intentsService.attachmentUploadUrls(
        projectId,
        intentId,
        descriptors,
      );
      await Promise.all(uploads.map((upload, index) => uploadFile(upload, selected[index])));
      const expectedIds = new Set(uploads.map((upload) => upload.attachmentId));
      const deadline = Date.now() + ATTACHMENT_INGEST_TIMEOUT_MS;
      for (;;) {
        const refreshed = await intentsService.attachments(projectId, intentId);
        commitAttachments(refreshed);
        const committedIds = new Set(
          refreshed.attachments.map((attachment) => attachment.attachmentId),
        );
        if ([...expectedIds].every((attachmentId) => committedIds.has(attachmentId))) break;
        if (Date.now() >= deadline) {
          throw new Error('Upload is still being processed; refresh and retry.');
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, ATTACHMENT_INGEST_POLL_MS));
      }
      setUploadProgress(null);
    } catch (e) {
      setUploadProgress(null);
      setAttachmentError(e instanceof Error ? e.message : 'Failed to upload attachments');
    } finally {
      if (attachmentInput.current) attachmentInput.current.value = '';
    }
  };

  const removeAttachment = async (attachmentId: string) => {
    if (!projectId || !intentId || !draftReady) return;
    setAttachmentError(null);
    setRemovingAttachmentId(attachmentId);
    try {
      await intentsService.deleteAttachment(projectId, intentId, attachmentId, attachmentRevision);
      // DELETE currently returns no parsed body through the shared API helper;
      // reload the durable list to get the bumped optimistic-concurrency revision.
      const refreshed = await intentsService.attachments(projectId, intentId);
      commitAttachments(refreshed);
    } catch (e) {
      setAttachmentError(e instanceof Error ? e.message : 'Failed to remove attachment');
    } finally {
      setRemovingAttachmentId(null);
    }
  };

  // Seed the CRDT from the persisted row once synced (no-op if peers already
  // populated it).
  useEffect(() => {
    if (intent && draft.synced) initFromIntent(intent);
  }, [intent, draft.synced, initFromIntent]);

  const workflowId = native ? null : (intent?.workflowId ?? null);
  const workflowVersion = intent?.workflowVersion ?? undefined;
  // A release-pinned intent runs its immutable closure, so every compiled view
  // on this page must be resolved from that release rather than from the live
  // SYSTEM rows — otherwise the scope options and the stage grid describe
  // methodology this intent will never execute. Null for unpinned intents, which
  // keeps their behaviour unchanged.
  const releaseId = intent?.methodologyRelease?.releaseId ?? null;
  // The pin's own importer revision: after an admin upgrades the release's
  // closure, this intent still runs the closure it was created on.
  const releaseImporterRevision = intent?.methodologyRelease?.importerRevision ?? null;
  const intentReady = intent !== null;

  // Compiled views: the scope grid (options + per-scope projections for the
  // grid editor's baseline) and the stage-node list (phase grouping). Unpinned
  // intents share the IntentProvider's `qk.compiled` entry and its phase tree;
  // a pinned compile carries the closure's own phases. Waits for the intent:
  // compiling the live workflow first and correcting it afterwards would let a
  // user pick a scope the release does not offer.
  const compiledQuery = useQuery({
    ...intentCompiledQuery(detailQuery.data),
    enabled: Boolean(workflowId && intentReady),
  });
  const compiled = compiledQuery.data ?? null;
  const compiledLoading = Boolean(workflowId && intentReady) && compiledQuery.isPending;
  // A pinned intent whose release-backed compile fails must SAY so. Falling back
  // to the live SYSTEM rows would render a preview of methodology this intent
  // will never execute, which is worse than rendering nothing.
  const releaseViewUnavailable = Boolean(releaseId) && compiledQuery.status === 'error';
  const compiledError =
    !releaseId && compiledQuery.status === 'error'
      ? compiledQuery.error instanceof Error
        ? compiledQuery.error.message
        : 'Failed to load scopes'
      : null;
  const phases: PhaseNode[] = useMemo(
    () => (releaseId ? (compiled?.phases ?? []) : (workflowPhases ?? [])),
    [releaseId, compiled, workflowPhases],
  );
  const scopeOptions = useMemo(() => Object.keys(compiled?.scopeGrid ?? {}), [compiled]);

  const scope = draft.scope ?? intent?.scope ?? null;
  // Legacy deselections (the per-intent skip overlay, e.g. on drafts created
  // through the API): rendered as SKIP in the grid editor and ABSORBED into
  // the composed grid on the first edit — the grid is the ONLY stage-selection
  // surface on this page. The overlay itself remains a runtime mechanism
  // (gate-time "skip to stage X", rewind un-skip).
  const skipSelections = useMemo(() => new Set(draft.skipStageIds ?? []), [draft.skipStageIds]);

  // Grid editor plumbing: nodes/phase names from the compiled workflow; the
  // initialization phase's stages are locked EXECUTE (the resolver rejects
  // grids without them). The editor's effective grid is the composed grid, or
  // the selected scope's projection as a read-through baseline.
  const phaseNames = useMemo(
    () => Object.fromEntries(phases.map((p) => [p.path, p.name || p.phaseId])),
    [phases],
  );
  const initPhasePath = useMemo(
    () => phases.find((p) => p.phaseId === 'initialization')?.path ?? null,
    [phases],
  );
  const gridStages = useMemo(
    () =>
      (compiled?.graph.nodes ?? []).map((n) => ({
        stageId: n.stageId,
        phasePath: n.phasePath,
        order: n.order,
      })),
    [compiled],
  );
  const lockedStageIds = useMemo(
    () =>
      new Set(
        (compiled?.graph.nodes ?? [])
          .filter((n) => initPhasePath != null && n.phasePath === initPhasePath)
          .map((n) => n.stageId),
      ),
    [compiled, initPhasePath],
  );
  const scopeBaselineGrid = useMemo(
    () => (scope && compiled?.scopeGrid?.[scope]) || null,
    [scope, compiled],
  );
  // What the editor shows: the composed grid (or the scope's projection),
  // with any legacy deselections rendered as SKIP on top.
  const effectiveGrid = useMemo(() => {
    const base: Record<string, 'EXECUTE' | 'SKIP'> = {
      ...(draft.composedGrid ?? scopeBaselineGrid),
    };
    for (const id of skipSelections) base[id] = 'SKIP';
    return base;
  }, [draft.composedGrid, scopeBaselineGrid, skipSelections]);
  // The stage grid is a collapsible, optional refinement — collapsed by default
  // (the selected scope already fully describes the run).
  const [showGridEditor, setShowGridEditor] = useState(false);
  const [runOptionsToggled, setRunOptionsToggled] = useState<boolean | null>(null);
  // Whether Run options starts open, decided once when the draft opens.
  const [runOptionsAutoOpen, setRunOptionsAutoOpen] = useState<boolean | null>(null);
  // Compose with AI folds until the draft has a compose session (read here so
  // the section can open on it; the panel shares the entry).
  const [composeToggled, setComposeToggled] = useState<boolean | null>(null);
  const hasComposeSession =
    useQuery({
      ...composeSessionsQuery(projectId ?? '', intentId ?? ''),
      enabled: Boolean(projectId && intentId && intent && !native),
      select: (sessions) => sessions.length > 0,
    }).data ?? false;

  // The AI-DLC settings the previewed scope AUTHORS. Null for an unpinned intent
  // and for every release before 2.11, which is what keeps the chooser hidden
  // for them rather than showing an empty box. Declared here because the
  // selection handlers below read it.
  const [authoredSettings, setAuthoredSettings] = useState<Record<
    string,
    AidlcSettingValue
  > | null>(null);
  // Whether the pinned catalog authors the per-intent settings at all, which is
  // also the only case in which a base scope resolves a policy.
  //
  // This is the PREVIEWED SELECTION's answer, so it is null while a preview is
  // in flight, after a preview error, and for any stock scope whose plan
  // authors nothing. It may therefore gate what the page SHOWS, but never what
  // it RECORDS: the server and the compose job answer the same question from
  // the catalog, so a selection-shaped answer would drop a base — and with it
  // the whole policy — in exactly those three windows.
  const settingsAware = authoredSettings !== null;

  // The base scope a customization of the CURRENT selection runs on.
  //
  // A selection that already has a grid keeps the base recorded with it: the
  // base belongs to the grid, and reading `policyScope` without one would adopt
  // a value an older bundle left in the shared document after clearing the grid
  // — a feature-derived grid would then run Classic's policy.
  //
  // A stock selection records its own scope, on EVERY release: the plan,
  // validate-grid and the save all ignore a base on a catalog that authors no
  // scope policy, so there is nothing to lose by recording it and a whole
  // policy to lose by waiting for a preview to say whether it matters. A
  // selection that is already a customization has a display LABEL for a scope,
  // not a scope, and recording that would record a base no catalog can resolve.
  const customizationBaseScope =
    (draft.composedGrid
      ? draft.policyScope
      : scope && scopeOptions.includes(scope)
        ? scope
        : null) ?? null;

  const toggleGridStage = (stageId: string) => {
    if (!draftReady || lockedStageIds.has(stageId)) return;
    // First customization materializes the scope's projection into a composed
    // grid (initialization pinned EXECUTE) so the flip has a total baseline.
    // Legacy deselections are folded into the grid at the same moment — after
    // this, the grid alone describes the run.
    const base: Record<string, 'EXECUTE' | 'SKIP'> = { ...effectiveGrid };
    for (const id of lockedStageIds) base[id] = 'EXECUTE';
    base[stageId] = base[stageId] === 'EXECUTE' ? 'SKIP' : 'EXECUTE';
    // Customizing the stages does not change the methodology the run follows,
    // so the scope the grid was built from stays its policy context — the
    // display label alone names no scope block, which would withdraw the whole
    // policy and every settable switch on the first stage toggle.
    draft.setComposedGrid(base, customizationBaseScope);
    if (skipSelections.size) draft.setSkipStageIds(null);
    if (!draft.composedGrid && scope) {
      // Label the customization after its origin so provenance stays readable.
      draft.setScope(`${scope}-custom`);
    }
  };

  const resetGridToScope = (nextScope: string) => {
    if (!draftReady) return;
    draft.setScope(nextScope);
    draft.setComposedGrid(null);
    draft.setSkipStageIds(null);
  };

  // Accepting a composed plan is ONE local transaction: the scope, the grid,
  // the base scope its policy comes from and the settings it proposed all land
  // together, and the whole selection reaches the server in one body under one
  // CAS. There is no asynchronous result to inspect and nothing partial to
  // recover from.
  const applyProposal = (
    proposal: NonNullable<ComposeSession['proposal']>,
    settingsScope: string | null,
    settingsAuthored: Record<string, AidlcSettingValue> | null,
  ) => {
    if (!draftReady) return;
    // Only a catalog that authors these settings can store one, so a value a
    // model volunteered on an older pin is not written into the selection — it
    // would be dropped by the save and would change the request shape of a
    // draft that has no settings at all.
    //
    // A settings scope on the proposal PROVES the catalog is settings-aware:
    // the compose job records one only there. That is the catalog's own answer,
    // so it stands in for a preview that has not landed, failed, or described a
    // scope that authors nothing — without it, accepting a proposal in any of
    // those windows dropped every value the job had already validated.
    const catalogSettingsAware = settingsAware || settingsScope !== null;
    const proposed = catalogSettingsAware ? aidlcSettingsFromComposeProposal(proposal) : {};
    // Only overrides are stored. The proposal was validated against the
    // authored defaults of its settings scope, recorded beside it, so its
    // values are normalized against exactly those before they enter the shared
    // document: a value equal to that scope's default is not kept as a choice
    // that would become an override of a later scope's own default, and a real
    // override of it is kept whatever selection the page is previewing, or
    // whether a preview has landed at all.
    //
    // A proposal recorded before those defaults were carries only its settings
    // scope. For it, the current preview's defaults are used when they describe
    // the same selection and base scope; otherwise its values are written as
    // proposed and the preview of the new selection prunes them.
    const selectionUnchanged =
      proposal.mode === 'matched'
        ? proposal.scope === scope && !draft.composedGrid
        : proposal.scope === scope &&
          (settingsScope ?? proposal.baseScope ?? customizationBaseScope) === draft.policyScope &&
          JSON.stringify(proposal.grid ?? null) === JSON.stringify(draft.composedGrid ?? null);
    const authoredForApply = settingsAuthored ?? (selectionUnchanged ? authoredSettings : null);
    const aidlcSettings = authoredForApply
      ? normalizeAidlcSettings({ settings: proposed, authored: authoredForApply }).value
      : Object.keys(proposed).length > 0
        ? proposed
        : null;
    if (proposal.mode === 'matched') {
      draft.applyComposedSelection({ scope: proposal.scope, aidlcSettings });
      return;
    }
    if (!proposal.grid) return;
    // The composer names the stock scope its grid runs on and the proposal was
    // validated against it. A proposal that omits the optional member keeps the
    // base scope this selection ALREADY runs on, or the stock scope it is
    // replacing — never a display label, which names no scope block and would
    // resolve nothing.
    draft.applyComposedSelection({
      scope: proposal.scope,
      composedGrid: proposal.grid,
      policyScope: catalogSettingsAware
        ? (settingsScope ?? proposal.baseScope ?? customizationBaseScope)
        : null,
      aidlcSettings,
    });
    setShowGridEditor(true);
  };

  // Run-shape preview: authoritative counts for the current selection,
  // re-fetched whenever the shared selection changes (keyed on the serialized
  // selection so a peer's grid edit re-previews too).
  const [summary, setSummary] = useState<ScopeSummary | null>(null);
  // The settings the new selection does not offer, named so the team is told
  // which choice it withdrew rather than seeing a control quietly disappear.
  const [withdrawnSettings, setWithdrawnSettings] = useState<string[]>([]);
  const [previewErrors, setPreviewErrors] = useState<string[]>([]);
  const gridKey = JSON.stringify([draft.composedGrid ?? null, draft.policyScope ?? null]);
  const skipsKey = JSON.stringify([...skipSelections].toSorted());
  useEffect(() => {
    if (!workflowId || !scope || !intentReady) return;
    let cancelled = false;
    const skips = [...skipSelections];
    const request = draft.composedGrid
      ? workflowsService.validateGrid(workflowId, {
          composedGrid: draft.composedGrid,
          scope,
          ...(draft.policyScope ? { policyScope: draft.policyScope } : {}),
          skipStageIds: skips.length ? skips : undefined,
          version: workflowVersion,
          release: releaseId,
          releaseImporterRevision,
          ...(releaseId && projectId && intentId ? { projectId, intentId } : {}),
        })
      : workflowsService.executionPreview(
          workflowId,
          scope,
          workflowVersion,
          skips.length ? skips : undefined,
          releaseId,
          releaseImporterRevision,
          releaseId && projectId && intentId ? { projectId, intentId } : undefined,
        );
    request
      .then((preview) => {
        if (cancelled) return;
        setSummary(preview.plan?.summary ?? null);
        const authored = preview.plan?.aidlcSettingsAuthored ?? null;
        setAuthoredSettings(authored);
        // The selection decides which settings EXIST, so the overrides are
        // pruned against the authored map of the selection now in force,
        // through the same rule the API runs on the saved payload. Done here
        // because this is where the authored map for the current selection
        // arrives; a selection that authors the same settings prunes nothing
        // and writes nothing to the document.
        if (draftReady) {
          const dropped = draft.pruneAidlcSettings(authored);
          setWithdrawnSettings(dropped.map((key) => AIDLC_SETTING_LABELS[key] ?? key));
        }
        setPreviewErrors(
          preview.valid ? [] : (preview.errors ?? []).map((e) => e.message).slice(0, 6),
        );
      })
      .catch(() => {
        if (!cancelled) {
          setSummary(null);
          setAuthoredSettings(null);
          setPreviewErrors([]);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the serialized selection
  }, [
    workflowId,
    workflowVersion,
    scope,
    gridKey,
    skipsKey,
    releaseId,
    releaseImporterRevision,
    intentReady,
    projectId,
    intentId,
  ]);

  const validationStartBlocked = Boolean(intent?.methodologyReleaseTest && !isPlatformAdmin);
  const handleStart = async () => {
    if (validationStartBlocked) return;
    if (!projectId || !intentId || !draftReady || uploadProgress !== null || trackerImportBusy)
      return;
    setStarting(true);
    setError(null);
    try {
      // Persist the last shared edits BEFORE launching — Start reads the
      // intent row, not the Yjs doc.
      await draft.flushDraft();
      if (draft.isConversationLanguageRejected()) {
        setError('Choose the output language again: the server did not accept the last one.');
        return;
      }
      if (!selectedCli) return;
      await intentsService.start(projectId, intentId, { agentCli: selectedCli });
      // IntentProvider stays mounted across /compose -> /intent and is keyed
      // by the same ids. Refresh it before navigation so IntentView never sees
      // the cached DRAFT and redirects back to compose.
      await reload();
      navigate(`/space/${projectId}/intent/${intentId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start intent');
    } finally {
      setStarting(false);
    }
  };

  if (projectLoading || (!intent && !loadError)) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-[400px] rounded-lg" />
      </div>
    );
  }

  const spacePath = `/space/${projectId}`;
  if (isNotFoundStatus(detailErrorStatus)) {
    return <IntentNotFoundState spacePath={spacePath} />;
  }
  // A failed background refetch keeps the loaded draft on screen.
  if (loadError && !intent) {
    return (
      <ErrorState
        headingLevel={1}
        className="mx-auto mt-8 w-full max-w-lg"
        title="Couldn't load this intent"
        description="The intent could not be retrieved. Check your connection and try again."
        onRetry={() => void detailQuery.refetch()}
        retrying={detailQuery.isFetching}
        secondaryAction={
          <Button asChild variant="outline" size="sm">
            <Link to={spacePath}>Back to space</Link>
          </Button>
        }
      />
    );
  }
  if (!project) {
    return (
      <EmptyState
        headingLevel={1}
        className="mx-auto mt-8 w-full max-w-lg"
        title="Space not found"
        description="It may have been deleted, or you may no longer have access to it."
        action={
          <Button asChild variant="outline" size="sm">
            <Link to="/dashboard">Back to spaces</Link>
          </Button>
        }
      />
    );
  }

  const remoteCount = draft.remoteUsers.size;
  const cliAvailable = (cli: AgentCli) => isCliAvailable(cli, agentCapabilities);
  const offeredClis = native ? NATIVE_CLIS : AGENT_CLIS;
  const availableClis = offeredClis.filter(cliAvailable);
  const unavailableClis = offeredClis.filter((cli) => !cliAvailable(cli));
  const hasEffectiveCredential = offeredClis.some((cli) =>
    Boolean(cliCredentialSource(cli, agentCapabilities)),
  );
  // The model of a native draft: the shared draft's own value, picked from the
  // list the runtime reports. A model the list does not hold (a custom id set
  // on the space) stays selectable, so opening the page never changes it.
  const nativeModel = draft.cliModels[NATIVE_CLI] ?? '';
  const nativeModelOptions: AgentModel[] = agentCapabilities?.models?.[NATIVE_CLI] ?? [];
  const nativeModelChoices: AgentModel[] =
    nativeModel && !nativeModelOptions.some((option) => option.id === nativeModel)
      ? [{ id: nativeModel, name: `${nativeModel} (custom)` }, ...nativeModelOptions]
      : nativeModelOptions;
  // Answer first: the chosen agent alone, the alternatives behind one action.
  const showAllClis = cliPickerOpen || !selectedCli;
  const shownClis = showAllClis ? availableClis : [selectedCli];
  const canChangeCli =
    !showAllClis && (availableClis.length > 1 || unavailableClis.length > 0) && !starting;
  const chooseCli = (cli: AgentCli) => {
    setSelectedCli(cli);
    setCliPickerOpen(false);
  };
  const draftTitle = (draft.hydrated ? draft.title : intent?.title) ?? '';
  const untitled = isUntitledIntent(draftTitle);
  const headerTitle = untitled ? 'Untitled draft' : draftTitle.trim();
  const promptText = draft.prompt.trim();
  // The draft snapshots the space's output language, so only a different one
  // is this intent's own choice.
  const runOptionsChanged =
    Object.keys(draft.aidlcSettings ?? {}).length > 0 ||
    (draft.conversationLanguage ?? null) !== (project.conversationLanguage?.tag ?? null);
  // Latched so the section never folds under the user when the draft returns
  // to the defaults (this user clearing the field, or a teammate).
  if (draftReady && runOptionsAutoOpen === null) setRunOptionsAutoOpen(runOptionsChanged);
  const attachFilesReason = (() => {
    if (readOnly) return VIEW_ONLY_REASON;
    if (!draftReady) {
      return draft.connection === 'unavailable'
        ? 'Available once live collaboration reconnects'
        : 'Available once the shared draft opens';
    }
    if (uploadProgress !== null) return 'Uploading…';
    if (trackerImportBusy) return 'Importing files from the source issue…';
    if (attachments.length >= 50) return 'Limit of 50 files reached';
    return null;
  })();
  const attachFilesDisabled = Boolean(attachFilesReason) || starting;
  const attachmentsOpen =
    uploadProgress !== null ||
    Boolean(attachmentError) ||
    (attachmentsToggled ?? (attachments.length > 0 || Boolean(intent?.source)));
  const startReason = (() => {
    if (readOnly) return VIEW_ONLY_REASON;
    if (starting) return 'Saving the draft and starting the run…';
    if (draft.connection === 'unavailable') return 'Reconnect live collaboration to start';
    if (!draftReady) return null;
    if (validationStartBlocked) return 'Only a platform administrator can start this test';
    if (uploadProgress !== null) return 'Wait for the upload to finish';
    if (trackerImportBusy) return 'Wait for the issue files to finish importing';
    if (!promptText) return 'Write a prompt to continue';
    if (!native && !scope) return 'Pick a scope to continue';
    if (!selectedCli) {
      if (capabilitiesLoading) return 'Checking agent CLIs…';
      if (capabilitiesError) return 'Agent CLIs couldn’t be loaded — retry to continue';
      return 'Select an agent CLI to continue';
    }
    if (previewErrors.length > 0) return 'Fix the stage selection to continue';
    if (draft.conversationLanguageRejection) return 'Choose the output language again to continue';
    return null;
  })();

  return (
    <div className="min-h-full">
      <div className="mx-auto max-w-3xl space-y-6">
        <PageHeader
          title={headerTitle}
          className={
            untitled ? '[&_h1]:italic [&_h1]:font-normal [&_h1]:text-muted-foreground' : undefined
          }
          eyebrow={native ? 'Native AI-DLC Intent' : 'Compose intent'}
          meta={
            remoteCount > 0 ? (
              <span
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                data-testid="draft-collaborators"
              >
                <Users aria-hidden="true" className="h-3.5 w-3.5" />
                {remoteCount} other{remoteCount === 1 ? '' : 's'} editing
              </span>
            ) : null
          }
        />

        {intent?.methodologyReleaseTest && (
          <Alert tone="info">
            <AlertDescription>
              Version validation intent: shared with this space. Only a platform administrator can
              start or retry this test.
            </AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert
            tone="danger"
            live
            action={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label="Dismiss"
                onClick={() => setError(null)}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            }
          >
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {compiledError && (
          <Alert
            tone="danger"
            live
            title="The scopes for this workflow could not be loaded"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                loading={compiledQuery.isFetching}
                onClick={() => void compiledQuery.refetch()}
              >
                Retry
              </Button>
            }
          >
            <AlertDescription>{compiledError}</AlertDescription>
          </Alert>
        )}

        {releaseSelectionFallback && (
          <Alert tone="warning">
            <AlertDescription>
              AI-DLC version selection was disabled while this page was open. This intent will use
              the platform default.
            </AlertDescription>
          </Alert>
        )}

        {releaseViewUnavailable && (
          <Alert tone="warning" data-testid="release-view-unavailable">
            <AlertDescription>
              This intent&apos;s AI-DLC version is no longer offered; the compose preview is
              unavailable — the intent itself still runs on its pinned version.
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-4">
          <CollaborationStatusAlert
            connection={draft.connection}
            onRetry={draft.retryNow}
            context="draft"
          />
          <div>
            <Label htmlFor="draft-title">Title</Label>
            <CollaborativeTextarea
              id="draft-title"
              yText={draft.hydrated ? draft.titleText : undefined}
              awareness={draft.awareness}
              value={draft.hydrated ? draft.title : (intent?.title ?? '')}
              placeholder={TITLE_PLACEHOLDER}
              className="mt-1.5 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm"
              singleLine
              disabled={readOnly || !draftReady}
            />
          </div>

          <div>
            <Label htmlFor="draft-prompt">Prompt</Label>
            <CollaborativeTextarea
              id="draft-prompt"
              yText={draft.hydrated ? draft.promptText : undefined}
              awareness={draft.awareness}
              value={draft.hydrated ? draft.prompt : (intent?.prompt ?? '')}
              rows={promptRows(draft.hydrated ? draft.prompt : (intent?.prompt ?? ''))}
              placeholder="Describe the intent in detail…"
              className="mt-1.5 rounded-md border bg-background px-3 py-2 text-sm"
              disabled={readOnly || !draftReady}
            />
          </div>

          <Disclosure
            variant="row"
            title="Attachments"
            open={attachmentsOpen}
            onOpenChange={setAttachmentsToggled}
            forceMount
            className="rounded-md border"
            contentClassName="space-y-2 px-3 pb-3 pt-0"
            description={
              attachFilesReason ? (
                <span id="attach-files-reason">{attachFilesReason}</span>
              ) : undefined
            }
            actions={
              <>
                <input
                  ref={attachmentInput}
                  type="file"
                  className="hidden"
                  data-testid="attachment-picker"
                  accept=".txt,.md,.csv,.html,.pdf,.docx,.xlsx,.png,.jpg,.jpeg,.webp,.svg"
                  multiple
                  disabled={attachFilesDisabled}
                  onChange={(event) => handleAttachmentPick(event.target.files)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={attachFilesDisabled}
                  aria-describedby={attachFilesReason ? 'attach-files-reason' : undefined}
                  onClick={() => attachmentInput.current?.click()}
                >
                  <Paperclip className="mr-1.5 h-3.5 w-3.5" />
                  Attach files
                </Button>
              </>
            }
          >
            <p className="text-xs text-muted-foreground">
              PDF, DOCX, XLSX, text, Markdown, CSV, HTML, or images (PNG, JPEG, WebP, SVG). Up to 50
              files, 5 MB each, 25 MB total.
            </p>
            {uploadProgress !== null && (
              <div
                className="h-1.5 overflow-hidden rounded bg-muted"
                data-testid="attachment-progress"
              >
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            )}
            {attachmentError && <p className="text-xs text-destructive">{attachmentError}</p>}
            {intent?.source && projectId && intentId && (
              <TrackerAttachmentImport
                key={intentId}
                projectId={projectId}
                intentId={intentId}
                autoImport={Boolean(
                  (location.state as { importTrackerAttachments?: boolean } | null)
                    ?.importTrackerAttachments,
                )}
                disabled={readOnly || starting || uploadProgress !== null}
                onAutoImportStarted={() => {
                  const state = { ...location.state };
                  delete state.importTrackerAttachments;
                  void navigate(`${location.pathname}${location.search}${location.hash}`, {
                    replace: true,
                    state,
                  });
                }}
                onBusyChange={setTrackerImportBusy}
                onImported={() => {
                  void intentsService
                    .attachments(projectId, intentId)
                    .then((result) => {
                      commitAttachments(result);
                    })
                    .catch(() => {});
                }}
              />
            )}
            {attachments.length > 0 && (
              <ul className="divide-y rounded-md border" data-testid="attachment-list">
                {attachments.map((attachment) => (
                  <li
                    key={attachment.attachmentId}
                    className="flex items-center gap-3 px-3 py-2 text-sm"
                  >
                    <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">
                      {attachment.filename}
                      {attachment.source && (
                        <span className="ml-2 text-xs text-muted-foreground">
                          From source issue
                        </span>
                      )}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {formatBytes(attachment.size)}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      disabled={
                        readOnly ||
                        !draftReady ||
                        starting ||
                        uploadProgress !== null ||
                        trackerImportBusy ||
                        removingAttachmentId === attachment.attachmentId
                      }
                      onClick={() => removeAttachment(attachment.attachmentId)}
                      aria-label={`Remove ${attachment.filename}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Disclosure>

          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Bot aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
              <Label className="text-sm font-medium">Agent CLI</Label>
              {capabilitiesLoading && (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin text-muted-foreground"
                  role="status"
                  aria-label="Loading agent CLIs"
                  data-testid="agent-cli-loader"
                />
              )}
              {canChangeCli && (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="ml-1 px-1"
                  disabled={!draftReady}
                  onClick={() => setCliPickerOpen(true)}
                >
                  Change agent
                </Button>
              )}
            </div>
            {capabilitiesLoading ? (
              <div
                className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
                data-testid="agent-cli-placeholders"
              >
                {offeredClis.map((cli) => (
                  <Skeleton key={cli} className="min-h-20 rounded-md" />
                ))}
              </div>
            ) : (
              <>
                {shownClis.length > 0 && (
                  <div
                    className={
                      showAllClis ? 'grid gap-2 sm:grid-cols-2 xl:grid-cols-4' : 'grid sm:max-w-xs'
                    }
                  >
                    {shownClis.map((cli) => {
                      const selected = selectedCli === cli;
                      const source = cliCredentialSource(cli, agentCapabilities);
                      return (
                        <button
                          key={cli}
                          type="button"
                          aria-pressed={selected}
                          disabled={readOnly || !draftReady || starting}
                          onClick={() => chooseCli(cli)}
                          className={`relative min-h-20 rounded-md border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                            selected
                              ? 'border-primary bg-primary/[0.04] ring-1 ring-primary'
                              : 'hover:border-primary/40 hover:bg-muted/30'
                          }`}
                          data-testid={`agent-cli-${cli}`}
                        >
                          {selected && (
                            <CheckCircle2
                              aria-hidden="true"
                              className="absolute right-2.5 top-2.5 h-4 w-4 text-primary"
                            />
                          )}
                          <span className="block pr-5 text-sm font-semibold">
                            {AGENT_CLI_METADATA[cli].label}
                          </span>
                          <span className="mt-2 flex flex-wrap gap-1">
                            {showAllClis && project.agentCli === cli && (
                              <Badge size="sm" variant="secondary">
                                Recommended
                              </Badge>
                            )}
                            {source && (
                              <Badge size="sm" variant="outline" className="font-normal">
                                {AGENT_CREDENTIAL_SOURCE_LABELS[source]} key
                              </Badge>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {showAllClis && !capabilitiesError && unavailableClis.length > 0 && (
                  <Disclosure title="Unavailable" count={unavailableClis.length} variant="inline">
                    <ul className="space-y-1.5">
                      {unavailableClis.map((cli) => (
                        <li
                          key={cli}
                          data-testid={`agent-cli-${cli}`}
                          className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground"
                        >
                          <span className="font-medium text-foreground">
                            {AGENT_CLI_METADATA[cli].label}
                          </span>
                          <span>{cliUnavailableReason(cli, agentCapabilities)}</span>
                        </li>
                      ))}
                    </ul>
                  </Disclosure>
                )}
                {capabilitiesError ? (
                  <Alert
                    tone="danger"
                    live
                    title="Agent CLIs couldn't be loaded"
                    action={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setCapabilitiesAttempt((attempt) => attempt + 1)}
                      >
                        Retry
                      </Button>
                    }
                  >
                    <AlertDescription className="text-muted-foreground-on-tint">
                      {capabilitiesError}
                    </AlertDescription>
                  </Alert>
                ) : (
                  availableClis.length === 0 && (
                    <Alert
                      tone="warning"
                      action={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => navigate('/account/settings')}
                        >
                          <KeyRound className="mr-1.5 h-3.5 w-3.5" />
                          Add credential
                        </Button>
                      }
                    >
                      <AlertDescription>
                        {hasEffectiveCredential
                          ? 'No configured agent CLI is currently available.'
                          : 'No agent credential is currently available. Add one before starting this draft.'}
                      </AlertDescription>
                    </Alert>
                  )
                )}
              </>
            )}
          </div>

          {native && (
            <div className="space-y-1.5" data-testid="native-model">
              <Label htmlFor="draft-model" className="text-sm font-medium">
                Model
              </Label>
              <Select
                value={nativeModel || MODEL_DEFAULT_SENTINEL}
                onValueChange={(value) =>
                  draft.setCliModel(NATIVE_CLI, value === MODEL_DEFAULT_SENTINEL ? null : value)
                }
                disabled={
                  readOnly ||
                  !draftReady ||
                  starting ||
                  capabilitiesLoading ||
                  agentCapabilities?.runtimeModelOverride?.[NATIVE_CLI] === false
                }
              >
                <SelectTrigger id="draft-model">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={MODEL_DEFAULT_SENTINEL}>Default — runtime</SelectItem>
                  {nativeModelChoices.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      <span className="font-mono text-xs">{model.name}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                The model {AGENT_CLI_METADATA[NATIVE_CLI].label} runs this intent with. It starts as
                the model of this space.
              </p>
              <UnpricedModelNote
                options={nativeModelOptions}
                selected={nativeModel}
                data-testid="native-model-unpriced"
              />
              <CachedModelListNote
                source={modelListSources(agentCapabilities?.models)[NATIVE_CLI]}
                data-testid="native-model-source"
              />
            </div>
          )}

          {!native && (
            <div className="space-y-2">
              <Label className="text-sm font-medium">Scope</Label>
              <div className="space-y-3">
                <div className="border rounded-md p-3 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <MousePointerClick className="h-4 w-4 text-muted-foreground" />
                    <Label htmlFor="draft-scope" className="text-sm font-medium">
                      Predefined
                    </Label>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Built-in stage sets for common work
                  </p>
                  <Select
                    value={draft.composedGrid ? '' : (scope ?? '')}
                    onValueChange={(v) => {
                      // Picking a stock scope leaves any composed grid behind.
                      if (v) resetGridToScope(v);
                    }}
                    disabled={readOnly || !draftReady || scopeOptions.length === 0}
                  >
                    <SelectTrigger id="draft-scope">
                      <SelectValue
                        placeholder={
                          draft.composedGrid && scope
                            ? `Customized (${humanizeSlug(scope)})`
                            : 'Select a scope'
                        }
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {scopeOptions.map((s) => (
                        <SelectItem key={s} value={s}>
                          {humanizeSlug(s)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {projectId && intentId && (
                  <Disclosure
                    variant="row"
                    icon={<Sparkles aria-hidden="true" />}
                    title="Compose with AI"
                    description="The agent reviews this intent and proposes the stages it needs"
                    open={composeToggled ?? hasComposeSession}
                    onOpenChange={setComposeToggled}
                    className="rounded-md border"
                    contentClassName="px-3 pb-3 pt-0"
                  >
                    <ComposePanel
                      projectId={projectId}
                      intentId={intentId}
                      agentCli={selectedCli}
                      disabled={readOnly || starting || !draftReady}
                      onApply={applyProposal}
                    />
                  </Disclosure>
                )}
              </div>
            </div>
          )}

          {/* Folded unless this intent already departs from the defaults or the
              server rejected its output language. */}
          <Disclosure
            variant="row"
            title="Run options"
            summary={runOptionsChanged ? 'Changed for this intent' : 'Defaults'}
            open={
              Boolean(draft.conversationLanguageRejection) ||
              (runOptionsToggled ?? runOptionsAutoOpen ?? false)
            }
            onOpenChange={setRunOptionsToggled}
            className="rounded-md border"
            contentClassName="space-y-4 px-3 pb-3 pt-0"
          >
            <AidlcSettingsPanel
              authored={authoredSettings}
              chosen={draft.aidlcSettings}
              disabled={readOnly || starting || !draftReady}
              onChange={draft.setAidlcSetting}
            />
            <ConversationLanguageField
              value={draft.conversationLanguage}
              disabled={readOnly || starting || !draftReady}
              onChange={draft.setConversationLanguage}
            />
            {draft.conversationLanguageRejection && (
              <p className="text-xs text-destructive" data-testid="conversation-language-rejected">
                The server did not accept the output language
                {` "${draft.conversationLanguageRejection.tag}"`} (
                {draft.conversationLanguageRejection.reason}), so the intent keeps{' '}
                {draft.conversationLanguage ? `"${draft.conversationLanguage}"` : 'no language'}.
                Choose the output language again before starting.
              </p>
            )}
          </Disclosure>
          {withdrawnSettings.length > 0 && (
            <p className="text-xs text-warning-fg" data-testid="aidlc-settings-dropped">
              This selection does not offer {withdrawnSettings.join(', ')}, so the choice recorded
              for it was removed and the run follows the scope&rsquo;s defaults.
            </p>
          )}

          {!native && compiledLoading && gridStages.length === 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Label className="text-sm font-medium">Stages</Label>
                <Loader2
                  className="h-3.5 w-3.5 animate-spin text-muted-foreground"
                  role="status"
                  aria-label="Loading stages"
                  data-testid="stages-loader"
                />
              </div>
              <Skeleton className="h-24 rounded-md" data-testid="stages-placeholders" />
            </div>
          )}

          {gridStages.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Label className="text-sm font-medium">Stages</Label>
                {draft.composedGrid && scope && (
                  <button
                    type="button"
                    className="ml-auto text-xs underline text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    data-testid="grid-reset"
                    disabled={readOnly || starting || !draftReady}
                    onClick={() => {
                      const back = scopeOptions.includes(scope.replace(/-custom$/, ''))
                        ? scope.replace(/-custom$/, '')
                        : (scopeOptions[0] ?? scope);
                      resetGridToScope(back);
                    }}
                  >
                    reset to scope
                  </button>
                )}
              </div>

              {/* Run-shape summary for the current selection: the one place the
                  stage count is stated. */}
              {scope && summary && (
                <p className="text-xs text-foreground" data-testid="scope-summary">
                  {(() => {
                    const label = draft.composedGrid
                      ? 'Customized scope'
                      : `${humanizeSlug(scope)} scope`;
                    const parts = [
                      `Runs ${summary.executedStages} of ${summary.totalStages} stages`,
                      `${summary.approvalGates} approval gate${summary.approvalGates === 1 ? '' : 's'}`,
                    ];
                    if (summary.perUnitStages > 0) {
                      parts.push(
                        `${summary.perUnitStages} stage${summary.perUnitStages === 1 ? '' : 's'} fan${summary.perUnitStages === 1 ? 's' : ''} out per unit of work`,
                      );
                    }
                    if (summary.skippedStages > 0)
                      parts.push(`${summary.skippedStages} deselected`);
                    return `${label}: ${parts.join(' · ')}`;
                  })()}
                </p>
              )}
              {previewErrors.length > 0 && (
                <div className="space-y-0.5" data-testid="grid-errors">
                  {previewErrors.map((msg, i) => (
                    <p key={i} className="flex items-start gap-1.5 text-xs text-destructive">
                      <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                      {msg}
                    </p>
                  ))}
                </div>
              )}

              {/* Optional stage refinement — collapsed by default */}
              <Disclosure
                variant="row"
                title="Customize stages"
                summary="Optional"
                open={showGridEditor}
                onOpenChange={setShowGridEditor}
                className="rounded-md border"
                contentClassName="space-y-2 px-3 pb-3 pt-0"
              >
                <p className="text-xs text-muted-foreground">
                  Every stage this workflow can run, grouped by phase. Checked stages execute;
                  unchecked ones are skipped, and downstream stages treat their outputs as absent by
                  design. Initialization always runs.
                </p>
                <StageGridEditor
                  stages={gridStages}
                  phaseNames={phaseNames}
                  grid={effectiveGrid}
                  lockedStageIds={lockedStageIds}
                  lockedReason="Initialization always runs"
                  disabled={readOnly || starting || !draftReady}
                  onToggle={toggleGridStage}
                />
              </Disclosure>
            </div>
          )}
        </div>
      </div>

      <div
        data-testid="compose-action-bar"
        className="sticky -bottom-6 z-20 -mx-6 -mb-6 mt-6 border-t bg-background/95 px-6 py-3 backdrop-blur supports-[backdrop-filter]:bg-background/80"
      >
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-3 gap-y-1">
          <Button
            type="button"
            onClick={handleStart}
            disabled={
              readOnly ||
              starting ||
              validationStartBlocked ||
              !draftReady ||
              uploadProgress !== null ||
              trackerImportBusy ||
              !promptText ||
              (!native && !scope) ||
              !selectedCli ||
              previewErrors.length > 0 ||
              Boolean(draft.conversationLanguageRejection)
            }
            data-testid="start-intent"
          >
            {starting && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
            {starting ? 'Starting…' : 'Start intent'}
          </Button>
          {startReason && <span className="text-xs text-muted-foreground">{startReason}</span>}
        </div>
      </div>
    </div>
  );
}

export default function IntentComposePage() {
  const { projectId, intentId } = useParams<{ projectId: string; intentId: string }>();
  return <IntentComposePageContent key={`${projectId ?? ''}\0${intentId ?? ''}`} />;
}
