import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useIntentScope } from '@/hooks/useIntentScope';
import { IntentDraftSource } from '@/components/intent/IntentDraftSource';
import { IntentWizardNavigation } from '@/components/intent/IntentWizardNavigation';
import { IntentScopeConfiguration } from '@/components/intent/IntentScopeConfiguration';
import {
  IntentAgentPicker,
  IntentNativeModelPicker,
  NATIVE_CLI,
  cliAvailableIn,
} from '@/components/intent/IntentAgentPicker';
import { IntentWizardProgress } from '@/components/intent/IntentWizardProgress';
import type { SelectedSourceIssue } from '@/components/intent/TrackerSourceLabel';
import { IntentInitialConfiguration } from '@/components/intent/IntentInitialConfiguration';
import {
  IntentGitConfiguration,
  normalizedGitSelection,
  type IntentGitSelection,
} from '@/components/intent/IntentGitConfiguration';
import { ApiError } from '@/services/api';
import { uploadAttachment } from '@/services/attachment-upload';
import {
  attachmentType,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_TOTAL_BYTES,
  validateAttachmentFile,
} from '@/lib/attachment-policy';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import type { TrackerIssue } from '@/services/trackers';
import { importTrackerIssue } from '@/services/trackerIssueImport';
import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { useIntent } from '@/contexts/IntentContext';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { useCollaborativeIntentDraft } from '@/hooks/useCollaborativeIntentDraft';
import { useProjectCapabilities } from '@/hooks/useProjectCapabilities';
import { intentsService, type Intent, type IntentAttachment } from '@/services/intents';
import type { AgentCapabilities } from '@/services/agents';
import type { AgentCli, TrackerBinding } from '@/services/projects';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { useDiscussions } from '@/components/discussion/DiscussionProvider';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { AidlcSettingsPanel } from '@/components/AidlcSettingsPanel';
import { ConversationLanguageField } from '@/components/ConversationLanguageField';
import { TrackerAttachmentImport } from '@/components/intent/TrackerAttachmentImport';
import { AttachmentPicker } from '@/components/intent/AttachmentPicker';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Disclosure } from '@/components/ui/disclosure';
import { PageHeader } from '@/components/ui/page-header';
import { AlertCircle, Loader2, Pencil, TriangleAlert, Users, X } from 'lucide-react';

const ATTACHMENT_INGEST_POLL_MS = 500;
const ATTACHMENT_INGEST_TIMEOUT_MS = 30_000;

// The compose step of a DRAFT intent: the shared prompt, the projection
// (scope or composed grid) and the per-intent stage deselection are edited
// COLLABORATIVELY (Yjs doc `intent-draft-{intentId}`; debounced PATCH persists
// to the intent row, which is what Start launches from).
//
// A NATIVE draft has no workflow, scope or stage plan. Its page is the shared
// title and prompt, the attachments, the CLI, the model, the output language
// and Start; nothing of the stage plan is loaded or shown.
function IntentComposePageContent() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { projectId, intentId } = useParams<{
    projectId: string;
    intentId: string;
  }>();
  const { user, isPlatformAdmin } = useAuth();
  const { reload } = useIntent();
  const setAssistAgentCli = useDiscussions()?.setAssistAgentCli;
  const userName = user?.displayName || user?.email || '';
  const { project, loading: projectLoading } = useProjectCache(projectId ?? null);
  const { readOnly: spaceReadOnly, role } = useSpacePermissions();
  const [advancing, setAdvancing] = useState(false);
  const [changingSource, setChangingSource] = useState(false);
  const readOnly = spaceReadOnly || advancing || changingSource;

  const [intent, setIntent] = useState<Intent | null>(null);
  const routeState = location.state as {
    wizardStep?: number;
    requestedReleaseId?: string | null;
    testReleaseMode?: boolean;
    fromIntentId?: string;
    importWarning?: string;
    incomingFiles?: File[];
    sourceIssue?: SelectedSourceIssue;
    createdIntent?: Intent;
  } | null;
  // The create response is only a display handoff. Loading and hydrating the
  // collaborative draft still use the authoritative read below.
  const createdIntent =
    routeState?.createdIntent &&
    routeState.createdIntent.id === intentId &&
    routeState.createdIntent.projectId === projectId &&
    routeState.createdIntent.status === 'DRAFT'
      ? routeState.createdIntent
      : null;
  const displayedIntent = intent ?? createdIntent;
  const [wizardStep, setWizardStep] = useState(routeState?.wizardStep === 1 ? 1 : 2);
  const [editingVersion, setEditingVersion] = useState(false);
  const [runOptionsToggled, setRunOptionsToggled] = useState<boolean | null>(null);
  const [runOptionsAutoOpen, setRunOptionsAutoOpen] = useState<boolean | null>(null);
  const [gitEdit, setGitEdit] = useState<{
    selection: IntentGitSelection;
    base: IntentGitSelection;
  } | null>(null);
  const savedGitSelection = normalizedGitSelection({
    baseBranches: displayedIntent?.baseBranches ?? {},
    sparseCheckout: displayedIntent?.sparseCheckout ?? {},
  });
  const gitSelection = gitEdit?.selection ?? savedGitSelection;
  const gitDirty = gitEdit !== null;
  const incomingFilesStarted = useRef(false);
  const [savingGit, setSavingGit] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [showIssuePicker, setShowIssuePicker] = useState(false);
  const configurationPending = displayedIntent?.configurationPending === true;
  const native = displayedIntent?.engine === 'native';
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [attachments, setAttachments] = useState<IntentAttachment[]>([]);
  const [attachmentRevision, setAttachmentRevision] = useState(0);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [trackerImportBusy, setTrackerImportBusy] = useState(false);
  useEffect(() => setTrackerImportBusy(false), [intentId]);
  const [removingAttachmentId, setRemovingAttachmentId] = useState<string | null>(null);
  // The shared capability read; the New Intent page usually started it already.
  const capabilities = useProjectCapabilities(projectId);
  const agentCapabilities: AgentCapabilities | null = capabilities.data ?? null;
  // "No answer yet" — a re-read in the background keeps showing the last one.
  const capabilitiesLoading = capabilities.isPending;
  // An error is shown only in place of an answer. A re-read that fails keeps
  // the last answer on screen, and what that answer says still holds.
  const capabilitiesError =
    !agentCapabilities && capabilities.error
      ? capabilities.error instanceof Error
        ? capabilities.error.message
        : t('intentComposePage.failedToLoadAgentCLIs')
      : null;
  const [chosenCli, setSelectedCli] = useState<AgentCli | null>(null);
  // The choice counts while the current answer offers that CLI. A later read
  // (the re-read while `refreshing`, or the one after a save dropped the
  // answer) can report a CLI unavailable that an earlier one offered, and a
  // start with it would be refused by the server.
  const selectedCli = chosenCli && cliAvailableIn(agentCapabilities, chosenCli) ? chosenCli : null;
  const [releaseSelectionFallback, setReleaseSelectionFallback] = useState(
    Boolean(
      (location.state as { releaseSelectionFallback?: boolean } | null)?.releaseSelectionFallback,
    ),
  );
  const [importWarning, setImportWarning] = useState(routeState?.importWarning);
  const draftSetup = displayedIntent?.draftSetup ?? routeState;

  useEffect(() => {
    if (!setAssistAgentCli) return;
    setAssistAgentCli(selectedCli);
    return () => setAssistAgentCli(null);
  }, [selectedCli, setAssistAgentCli]);

  const draft = useCollaborativeIntentDraft(projectId ?? '', intentId ?? null, userName);
  const { initFromIntent } = draft;
  const draftReady = intent !== null && draft.synced && draft.hydrated;
  const draftDisabled = readOnly || !draftReady;
  const configurationDisabled = draftDisabled || starting || savingGit;
  const displayedTitle = draft.hydrated ? draft.title : (displayedIntent?.title ?? '');
  const displayedPrompt = draft.hydrated ? draft.prompt : (displayedIntent?.prompt ?? '');
  const validateDefinition = () => {
    // A collaborator can change these while a save is in flight. Read the
    // shared text again before advancing instead of using the render snapshot.
    const title = draft.titleText?.toString() ?? displayedTitle;
    const prompt = draft.promptText?.toString() ?? displayedPrompt;
    if (title.trim() && prompt.trim()) return true;
    setError(t('intentComposePage.writeATitleAndDescriptionToContinue'));
    return false;
  };
  const changeSource = async (issue: TrackerIssue, binding: TrackerBinding) => {
    if (
      !projectId ||
      !intentId ||
      readOnly ||
      !draftReady ||
      trackerImportBusy ||
      uploadProgress !== null ||
      removingAttachmentId !== null
    )
      return;
    if (
      !importWarning &&
      intent?.source?.bindingId === binding.id &&
      intent.source.resourceId === issue.resourceId
    ) {
      setShowIssuePicker(false);
      setShowSource(false);
      return;
    }
    setChangingSource(true);
    setError(null);
    try {
      const {
        issue: fullIssue,
        prompt,
        warning,
      } = await importTrackerIssue(projectId, binding, issue);
      await draft.flushDraft();
      const { draftRevision } = await intentsService.draftEditState(projectId, intentId);
      const updated = await intentsService.update(projectId, intentId, {
        ifDraftRevision: draftRevision,
        title: fullIssue.title,
        prompt,
        source: {
          bindingId: binding.id,
          resourceId: fullIssue.resourceId,
          resourceType: fullIssue.resourceType,
          resourceUrl: fullIssue.resourceUrl,
        },
      });
      draft.setTitle(fullIssue.title);
      draft.setPrompt(prompt);
      setIntent(updated);
      setImportWarning(warning);
      setShowIssuePicker(false);
      setShowSource(false);
      void navigate(`${location.pathname}${location.search}${location.hash}`, {
        replace: true,
        state: {
          ...location.state,
          importWarning: warning,
          sourceIssue: {
            bindingId: binding.id,
            resourceId: fullIssue.resourceId,
            entityType: fullIssue.entityType ?? null,
            title: fullIssue.title,
          },
          importTrackerAttachments: true,
        },
      });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t('intentComposePage.couldNotChangeSourceIssue'),
      );
    } finally {
      setChangingSource(false);
    }
  };
  const runOptionsChanged =
    Object.keys(draft.aidlcSettings ?? {}).length > 0 ||
    (draft.conversationLanguage ?? null) !== (project?.conversationLanguage?.tag ?? null);
  const runOptionsOpen =
    Boolean(draft.conversationLanguageRejection) ||
    (runOptionsToggled ?? runOptionsAutoOpen ?? false);
  if (draftReady && project && runOptionsAutoOpen === null)
    setRunOptionsAutoOpen(runOptionsChanged);

  // A CLI selection belongs to one space's capabilities.
  useEffect(() => setSelectedCli(null), [projectId]);

  // A native draft has one CLI, so there is nothing to choose: it is selected
  // as soon as the runtime reports it available.
  useEffect(() => {
    if (native && selectedCli !== NATIVE_CLI && cliAvailableIn(agentCapabilities, NATIVE_CLI)) {
      setSelectedCli(NATIVE_CLI);
    }
  }, [native, selectedCli, agentCapabilities]);

  // Load the intent; non-DRAFT intents have left the compose step — show them
  // in the regular intent view instead.
  useEffect(() => {
    if (!projectId || !intentId) return;
    let cancelled = false;
    intentsService
      .get(projectId, intentId)
      .then((detail) => {
        if (cancelled) return;
        if (detail.intent.status !== 'DRAFT') {
          navigate(`/space/${projectId}/intent/${intentId}`, { replace: true });
          return;
        }
        setIntent(detail.intent);
        setAttachments(detail.intent.attachments ?? []);
        setAttachmentRevision(detail.intent.attachmentRevision ?? 0);
      })
      .catch((e) => {
        if (!cancelled)
          setLoadError(
            e instanceof Error ? e.message : uiI18n.t('intentContext.failedToLoadIntent'),
          );
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, intentId, navigate]);

  // Configuration is shared, including version changes made by another member.
  // Refresh after a lost response or when returning to this browser tab.
  const loadedIntentId = intent?.id;
  const intentDraftRevision = intent?.draftRevision ?? 0;
  useEffect(() => {
    if (!projectId || !intentId || !loadedIntentId) return;
    let cancelled = false;
    const refresh = () => {
      void intentsService
        .draftEditState(projectId, intentId)
        .then(async (state) => {
          if (cancelled) return;
          if (state.status === 'DRAFT' && state.draftRevision <= intentDraftRevision) return;
          if (state.status !== 'DRAFT') {
            void navigate(`/space/${projectId}/intent/${intentId}`, { replace: true });
            return;
          }
          const { intent: latest } = await intentsService.get(projectId, intentId);
          if (cancelled) return;
          if (latest.status !== 'DRAFT') {
            void navigate(`/space/${projectId}/intent/${intentId}`, {
              replace: true,
            });
            return;
          }
          setIntent((current) =>
            (latest.draftRevision ?? 0) > (current?.draftRevision ?? 0) ? latest : current,
          );
        })
        .catch(() => {});
    };
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [projectId, intentId, loadedIntentId, intentDraftRevision, navigate]);

  // Attachments intentionally stay out of the Yjs document. Periodic REST
  // refresh makes the durable set converge for collaborators even if a
  // websocket reload hint is missed while a browser is reconnecting.
  useEffect(() => {
    if (!projectId || !intentId || !loadedIntentId) return;
    let cancelled = false;
    const refresh = () =>
      intentsService
        .attachments(projectId, intentId)
        .then((result) => {
          if (cancelled) return;
          setAttachments(result.attachments);
          setAttachmentRevision(result.attachmentRevision);
        })
        .catch(() => {});
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, intentId, loadedIntentId]);

  const uploadFile = (upload: { url: string; fields: Record<string, string> }, file: File) =>
    uploadAttachment(upload, file, new AbortController().signal, setUploadProgress).catch(
      (cause) => {
        throw new Error(t('intentComposePage.failedToUploadName', { name: file.name }), { cause });
      },
    );

  const handleAttachmentPick = async (selected: File[]) => {
    if (!projectId || !intentId || !draftReady || !selected.length) return;
    setAttachmentError(null);
    if (attachments.length + selected.length > MAX_ATTACHMENTS) {
      setAttachmentError(t('intent.fileLimit'));
      return;
    }
    try {
      selected.forEach(validateAttachmentFile);
    } catch (cause) {
      setAttachmentError(cause instanceof Error ? cause.message : t('intent.attachError'));
      return;
    }
    if (
      attachments.reduce((sum, attachment) => sum + attachment.size, 0) +
        selected.reduce((sum, file) => sum + file.size, 0) >
      MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      setAttachmentError(t('intent.sizeLimit'));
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
      const results = await Promise.allSettled(
        uploads.map((upload, index) => uploadFile(upload, selected[index])),
      );
      const failed = uploads.filter((_, index) => results[index].status === 'rejected');
      if (failed.length) {
        // Release the failed uploads' reservations so they don't block Start.
        // One at a time: each release rewrites the same attachment record.
        let unreleased = 0;
        for (const upload of failed) {
          try {
            await intentsService.deleteAttachment(
              projectId,
              intentId,
              upload.attachmentId,
              attachmentRevision,
            );
          } catch (releaseError) {
            // 404: nothing left to release.
            if (!(releaseError instanceof ApiError && releaseError.status === 404)) unreleased += 1;
          }
        }
        const rejected = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        const message =
          rejected?.reason instanceof Error
            ? rejected.reason.message
            : t('intentComposePage.failedToUploadAttachments');
        throw new Error(
          unreleased
            ? uiI18n.t('intentComposePage.messageStartMayBeRefusedForUp', { message })
            : message,
        );
      }
      const expectedIds = new Set(uploads.map((upload) => upload.attachmentId));
      const deadline = Date.now() + ATTACHMENT_INGEST_TIMEOUT_MS;
      for (;;) {
        const refreshed = await intentsService.attachments(projectId, intentId);
        setAttachments(refreshed.attachments);
        setAttachmentRevision(refreshed.attachmentRevision);
        const committedIds = new Set(
          refreshed.attachments.map((attachment) => attachment.attachmentId),
        );
        if ([...expectedIds].every((attachmentId) => committedIds.has(attachmentId))) break;
        if (Date.now() >= deadline) {
          throw new Error(t('intentComposePage.uploadIsStillBeingProcessedRefreshAnd'));
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, ATTACHMENT_INGEST_POLL_MS));
      }
      setUploadProgress(null);
    } catch (e) {
      setUploadProgress(null);
      setAttachmentError(
        e instanceof Error ? e.message : t('intentComposePage.failedToUploadAttachments'),
      );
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
      setAttachments(refreshed.attachments);
      setAttachmentRevision(refreshed.attachmentRevision);
    } catch (e) {
      setAttachmentError(
        e instanceof Error ? e.message : t('intentComposePage.failedToRemoveAttachment'),
      );
    } finally {
      setRemovingAttachmentId(null);
    }
  };

  useEffect(() => {
    const files = routeState?.incomingFiles;
    if (!draftReady || !intent || incomingFilesStarted.current || !files?.length) return;
    incomingFilesStarted.current = true;
    const state = { ...location.state };
    delete state.incomingFiles;
    void navigate(`${location.pathname}${location.search}`, {
      replace: true,
      state,
    });
    void handleAttachmentPick(files);
    // The handler uses the current draft and attachment revision at the first ready render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftReady, intent]);

  // Seed the CRDT from the persisted row once synced (no-op if peers already
  // populated it).
  useEffect(() => {
    if (intent && draft.synced) initFromIntent(intent);
  }, [intent, draft.synced, initFromIntent]);

  const {
    scope,
    scopeOptions,
    compiledLoading,
    releaseViewUnavailable,
    gridStages,
    phaseNames,
    effectiveGrid,
    lockedStageIds,
    showGridEditor,
    setShowGridEditor,
    authoredSettings,
    resetGridToScope,
    toggleGridStage,
    applyProposal,
    summary,
    withdrawnSettings,
    previewNote,
    previewErrors,
  } = useIntentScope({ projectId, intentId, project, intent, draft, draftReady, setError });

  const validationStartBlocked = Boolean(intent?.methodologyReleaseTest && !isPlatformAdmin);
  const saveGit = async () => {
    if (!projectId || !intentId || !intent || !draftReady || savingGit) return false;
    if (!gitEdit) return true;
    setSavingGit(true);
    setError(null);
    try {
      await draft.flushDraft();
      const { intent: latest } = await intentsService.get(projectId, intentId);
      const latestSelection = normalizedGitSelection({
        baseBranches: latest.baseBranches ?? {},
        sparseCheckout: latest.sparseCheckout ?? {},
      });
      setIntent(latest);
      if (JSON.stringify(latestSelection) !== JSON.stringify(gitEdit.base)) {
        setGitEdit({ selection: gitEdit.selection, base: latestSelection });
        throw new Error(t('intentComposePage.repositorySettingsChangedInAnotherSessionReview'));
      }
      const selection = normalizedGitSelection(gitSelection);
      const updated = await intentsService.configure(
        projectId,
        intentId,
        latest.draftRevision ?? 0,
        {
          kind: 'git',
          baseBranches: selection.baseBranches,
          ...(!native ? { sparseCheckout: selection.sparseCheckout } : {}),
        },
      );
      setIntent(updated);
      setGitEdit(null);
      return true;
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t('intentComposePage.couldNotSaveRepositorySettings'),
      );
      return false;
    } finally {
      setSavingGit(false);
    }
  };
  const handleStart = async () => {
    if (!validateDefinition()) return;
    if (validationStartBlocked || gitDirty || savingGit) return;
    if (!projectId || !intentId || !draftReady || uploadProgress !== null || trackerImportBusy)
      return;
    setStarting(true);
    setError(null);
    try {
      // Persist the last shared edits BEFORE launching — Start reads the
      // intent row, not the Yjs doc.
      await draft.flushDraft();
      if (!validateDefinition()) return;
      if (draft.isConversationLanguageRejected()) {
        setError(t('intentComposePage.chooseTheOutputLanguageAgainTheServer'));
        return;
      }
      if (!selectedCli) return;
      await intentsService.start(projectId, intentId, {
        agentCli: selectedCli,
      });
      // IntentProvider stays mounted across /compose -> /intent and is keyed
      // by the same ids. Refresh it before navigation so IntentView never sees
      // the cached DRAFT and redirects back to compose.
      await reload();
      navigate(`/space/${projectId}/intent/${intentId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('intentComposePage.failedToStartIntent'));
    } finally {
      setStarting(false);
    }
  };

  if ((projectLoading && !project) || (!displayedIntent && !loadError)) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-[400px] rounded-lg" />
      </div>
    );
  }

  if (!project || loadError) {
    return <div className="text-sm text-destructive">{loadError ?? t('space.notFound')}</div>;
  }

  const remoteCount = draft.remoteUsers.size;

  return (
    <div className="min-h-full">
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <PageHeader
          title={t('intent.newHeading')}
          meta={
            remoteCount > 0 && (
              <span
                className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground"
                data-testid="draft-collaborators"
              >
                <Users className="h-3.5 w-3.5" />
                {remoteCount} {uiI18n.t('quantities.otherLabel', { count: remoteCount })}{' '}
                {t('artifactContentEditor.editing')}
              </span>
            )
          }
        />

        <IntentWizardProgress
          step={wizardStep}
          focusOnMount={routeState?.wizardStep === 1 || routeState?.wizardStep === 2}
          onStepClick={setWizardStep}
          disabled={starting || advancing || savingGit}
        />

        {(intent?.methodologyReleaseTest ||
          (configurationPending && draftSetup?.testReleaseMode)) && (
          <p role="status" className="rounded-md border bg-muted p-3 text-sm">
            {t('intentComposePage.versionValidationIntentSharedWithThisSpace')}
          </p>
        )}
        {configurationPending && draftSetup?.fromIntentId && (
          <p role="status" className="rounded-md border bg-muted p-3 text-sm">
            {t('intentComposePage.thisIsANewIntentCopiedFrom')}
          </p>
        )}
        {error && (
          <div
            role="alert"
            className="bg-destructive/5 border border-destructive/20 text-destructive px-4 py-3 rounded-md flex items-start justify-between gap-3 text-sm"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-destructive hover:text-destructive"
              onClick={() => setError(null)}
              aria-label={t('common.dismissError')}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}

        {releaseSelectionFallback && (
          <div
            className="rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm"
            role="status"
          >
            {t('intentComposePage.aiDLCVersionSelectionWasDisabledWhile')}
          </div>
        )}
        {importWarning && (
          <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
            {importWarning}
          </p>
        )}

        {releaseViewUnavailable && (
          <div
            className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-400"
            role="status"
            data-testid="release-view-unavailable"
          >
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{t('intentComposePage.thisIntentSAIDLCVersionIs')}</span>
          </div>
        )}

        <div className="space-y-4">
          <div className="space-y-5" hidden={wizardStep !== 1}>
            {displayedIntent?.source && (
              <IntentDraftSource
                projectId={projectId!}
                intentId={intentId!}
                project={project}
                source={displayedIntent.source}
                selectedIssue={routeState?.sourceIssue}
                open={showSource}
                onOpenChange={setShowSource}
                editing={showIssuePicker}
                onEditingChange={setShowIssuePicker}
                disabled={
                  readOnly ||
                  trackerImportBusy ||
                  uploadProgress !== null ||
                  removingAttachmentId !== null
                }
                draftReady={draftReady}
                onSelect={changeSource}
              />
            )}
            <div>
              <div className="flex items-center gap-1">
                <Label htmlFor="draft-title">{t('common.title')}</Label>
                <span className="text-destructive" title={t('common.required')} aria-hidden="true">
                  *
                </span>
              </div>
              <CollaborativeTextarea
                id="draft-title"
                aria-label={t('common.title')}
                required
                yText={draft.hydrated ? draft.titleText : undefined}
                awareness={draft.awareness}
                value={displayedTitle}
                placeholder={t('intent.titlePlaceholder')}
                className="mt-1.5 rounded-md border border-input bg-card px-3 py-1 text-sm shadow-sm"
                singleLine
                disabled={draftDisabled}
              />
            </div>

            <div>
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor="draft-prompt">{t('common.description')}</Label>
                  <span
                    className="text-destructive"
                    title={t('common.required')}
                    aria-hidden="true"
                  >
                    *
                  </span>
                </div>
                <DiscussButton
                  entityType="intent"
                  entityTitle={displayedTitle || t('intent.singular')}
                />
                {changingSource && (
                  <span
                    role="status"
                    className="flex items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    {t('intent.importingIssue')}
                  </span>
                )}
              </div>
              <CollaborativeTextarea
                id="draft-prompt"
                aria-label={t('common.description')}
                required
                yText={draft.hydrated ? draft.promptText : undefined}
                awareness={draft.awareness}
                value={displayedPrompt}
                rows={10}
                placeholder={t('intent.promptPlaceholder')}
                className="mt-1.5 min-h-24 resize-y rounded-md border bg-card px-3 py-2 text-sm"
                disabled={draftDisabled}
              />
            </div>

            <AttachmentPicker
              files={attachments.map((attachment) => ({
                ...attachment,
                description: attachment.source ? t('intentComposePage.fromSourceIssue') : undefined,
              }))}
              disabled={configurationDisabled || trackerImportBusy}
              busy={uploadProgress !== null}
              progress={uploadProgress}
              removingId={removingAttachmentId}
              error={attachmentError}
              onPick={handleAttachmentPick}
              getFileUrl={(attachmentId, preview) =>
                intentsService.attachmentDownload(projectId!, intentId!, attachmentId, preview)
              }
              onRemove={removeAttachment}
            >
              {intent?.source && projectId && intentId && (
                <TrackerAttachmentImport
                  key={`${intentId}:${intent.source.bindingId}:${intent.source.resourceId}`}
                  projectId={projectId}
                  intentId={intentId}
                  autoImport={Boolean(
                    (
                      location.state as {
                        importTrackerAttachments?: boolean;
                      } | null
                    )?.importTrackerAttachments,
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
                        setAttachments(result.attachments);
                        setAttachmentRevision(result.attachmentRevision);
                      })
                      .catch(() => {});
                  }}
                />
              )}
            </AttachmentPicker>
          </div>

          <div className="space-y-4" hidden={wizardStep !== 2}>
            <IntentAgentPicker
              agentCapabilities={agentCapabilities}
              capabilitiesLoading={capabilitiesLoading}
              capabilitiesError={capabilitiesError}
              native={native}
              selectedCli={selectedCli}
              recommendedCli={project.agentCli}
              disabled={configurationDisabled}
              onSelect={setSelectedCli}
              onAddCredential={() => navigate('/account/settings')}
            />

            {(configurationPending || editingVersion) && intent && (
              <IntentInitialConfiguration
                key={intent.methodologyRelease?.releaseId ?? 'initial'}
                project={project}
                intent={intent}
                disabled={configurationDisabled}
                requestedReleaseId={
                  configurationPending ? draftSetup?.requestedReleaseId : undefined
                }
                testReleaseMode={
                  configurationPending ? draftSetup?.testReleaseMode : intent.methodologyReleaseTest
                }
                fromIntentId={configurationPending ? draftSetup?.fromIntentId : undefined}
                beforeSave={draft.flushDraft}
                onCancel={editingVersion ? () => setEditingVersion(false) : undefined}
                onConfigured={(updated, result) => {
                  setIntent(updated);
                  setReleaseSelectionFallback(result?.releaseSelectionFallback ?? false);
                  setEditingVersion(false);
                }}
              />
            )}
            {!configurationPending && !editingVersion && (
              <div className="space-y-4">
                {!native && (
                  <div className="flex items-center gap-2 text-sm">
                    <p>
                      <span className="font-medium">
                        {t('intentInitialConfiguration.aiDLCVersion')}{' '}
                        <span
                          className="text-destructive"
                          title={t('common.required')}
                          aria-hidden="true"
                        >
                          *
                        </span>
                        :{' '}
                      </span>
                      {intent?.methodologyRelease?.upstreamVersion ??
                        intent?.methodologyRelease?.releaseId ??
                        t('wizard.default')}
                    </p>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={t('intent.editVersion')}
                      title={t('intent.editVersion')}
                      disabled={configurationDisabled}
                      onClick={() => setEditingVersion(true)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                )}
                {native && (
                  <IntentNativeModelPicker
                    agentCapabilities={agentCapabilities}
                    capabilitiesLoading={capabilitiesLoading}
                    nativeModel={draft.cliModels[NATIVE_CLI] ?? ''}
                    disabled={configurationDisabled}
                    onChange={(model) => draft.setCliModel(NATIVE_CLI, model)}
                  />
                )}

                {!native && (
                  <IntentScopeConfiguration
                    scope={scope}
                    scopeOptions={scopeOptions}
                    customized={Boolean(draft.composedGrid)}
                    summary={summary}
                    loading={compiledLoading}
                    previewNote={previewNote}
                    previewErrors={previewErrors}
                    predefinedDisabled={draftDisabled}
                    onSelectScope={resetGridToScope}
                    expanded={showGridEditor}
                    onExpandedChange={setShowGridEditor}
                    composer={
                      projectId && intentId
                        ? {
                            projectId,
                            intentId,
                            agentCli: selectedCli,
                            disabled: configurationDisabled,
                            onApply: applyProposal,
                          }
                        : null
                    }
                    stageEditor={{
                      stages: gridStages,
                      phaseNames,
                      grid: effectiveGrid,
                      lockedStageIds,
                      disabled: configurationDisabled,
                      onToggle: toggleGridStage,
                    }}
                  />
                )}

                <Disclosure
                  variant="row"
                  title={t('intentComposePage.aiDLCOptions')}
                  headingLevel={2}
                  summary={
                    runOptionsChanged
                      ? t('intentComposePage.changedForThisIntent')
                      : t('intentComposePage.defaults')
                  }
                  open={runOptionsOpen}
                  onOpenChange={setRunOptionsToggled}
                  className={`rounded-md border ${
                    runOptionsOpen
                      ? '[&>[data-slot=disclosure-header]]:rounded-b-none [&>[data-slot=disclosure-header]]:bg-accent/60 [&>[data-slot=disclosure-header]:hover]:bg-accent/60'
                      : ''
                  }`}
                  contentClassName="space-y-4 px-3 pb-3 pt-0"
                >
                  <AidlcSettingsPanel
                    authored={authoredSettings}
                    chosen={draft.aidlcSettings}
                    disabled={configurationDisabled}
                    onChange={draft.setAidlcSetting}
                  />
                  <ConversationLanguageField
                    value={draft.conversationLanguage}
                    disabled={configurationDisabled}
                    onChange={draft.setConversationLanguage}
                  />
                  {draft.conversationLanguageRejection && (
                    <p
                      className="text-xs text-destructive"
                      data-testid="conversation-language-rejected"
                    >
                      {t('intentComposePage.theServerDidNotAcceptTheOutput')}
                      {` "${draft.conversationLanguageRejection.tag}"`} (
                      {draft.conversationLanguageRejection.reason}
                      {t('intentComposePage.soTheIntentKeeps')}{' '}
                      {draft.conversationLanguage
                        ? `"${draft.conversationLanguage}"`
                        : uiI18n.t('intentComposePage.noLanguage')}
                      {uiI18n.t('intentComposePage.chooseTheOutputLanguageAgainBeforeStarting')}
                    </p>
                  )}
                </Disclosure>
                {withdrawnSettings.length > 0 && (
                  <p className="text-xs text-amber-600" data-testid="aidlc-settings-dropped">
                    {t('intentComposePage.thisSelectionDoesNotOffer')}{' '}
                    {withdrawnSettings.join(', ')}
                    {t('intentComposePage.soTheChoiceRecordedForItWas')}
                  </p>
                )}
              </div>
            )}
          </div>
          {wizardStep === 3 && intent && (
            <IntentGitConfiguration
              project={project}
              intent={intent}
              value={gitSelection}
              onChange={(selection) => {
                setGitEdit((current) => ({
                  selection,
                  base: current?.base ?? savedGitSelection,
                }));
              }}
              onSave={saveGit}
              disabled={readOnly || starting || savingGit}
            />
          )}
          <IntentWizardNavigation
            wizardStep={wizardStep}
            readOnly={readOnly}
            advancing={advancing}
            changingSource={changingSource}
            starting={starting}
            uploadBusy={uploadProgress !== null}
            trackerImportBusy={trackerImportBusy}
            removingAttachment={removingAttachmentId !== null}
            draftReady={draftReady}
            draftSynced={draft.synced}
            hasTitle={Boolean(displayedTitle.trim())}
            hasDescription={Boolean(displayedPrompt.trim())}
            configurationPending={configurationPending}
            editingVersion={editingVersion}
            selectedCli={selectedCli}
            native={native}
            scope={scope}
            previewErrors={previewErrors}
            validationStartBlocked={validationStartBlocked}
            languageRejected={Boolean(draft.conversationLanguageRejection)}
            gitDirty={gitDirty}
            savingGit={savingGit}
            onCancel={() => {
              if (
                displayedIntent?.status === 'DRAFT' &&
                user?.userId &&
                displayedIntent.draftCreatorId === user.userId &&
                role === 'owner' &&
                !spaceReadOnly
              ) {
                // Leave immediately; listWrite refreshes the space when deletion finishes.
                void intentsService.delete(projectId!, intentId!).catch(() => {});
              }
              void navigate(`/space/${projectId}`, { replace: true });
            }}
            onPrevious={() => setWizardStep(wizardStep - 1)}
            onNext={async () => {
              setError(null);
              setAdvancing(true);
              try {
                await draft.flushDraft();
                if (!validateDefinition()) return;
                setWizardStep(wizardStep + 1);
              } catch (cause) {
                setError(
                  cause instanceof Error ? cause.message : t('intentComposePage.couldNotSaveDraft'),
                );
              } finally {
                setAdvancing(false);
              }
            }}
            onStart={handleStart}
          />
        </div>
      </div>
    </div>
  );
}

export default function IntentComposePage() {
  const { projectId, intentId } = useParams<{
    projectId: string;
    intentId: string;
  }>();
  return <IntentComposePageContent key={`${projectId ?? ''}\0${intentId ?? ''}`} />;
}
