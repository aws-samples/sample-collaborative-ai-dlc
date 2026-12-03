import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router';
import {
  intentsService,
  type NativeExportHarness,
  type NativeWorkflowExport,
} from '@/services/intents';
import { useIntent } from '@/contexts/IntentContext';
import { useAuth } from '@/contexts/AuthContext';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { DeliveryStatus } from '@/components/intent/DeliveryStatus';
import { RecomposePanel } from '@/components/intent/RecomposePanel';
import { IntentConfigurationDialog } from '@/components/intent/IntentConfigurationDialog';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { humanizeStageId } from '@/components/intent/documentHelpers';
import { deriveLaneWaits } from '@/lib/intentRecovery';
import { completionExplanation } from '@/lib/completionExplanation';
import { ApiError } from '@/services/api';
import {
  PendingQuestionsTabs,
  PENDING_GATES_ANCHOR_ID,
} from '@/components/intent/PendingQuestionsTabs';
import { IntentPhaseBreadcrumb } from '@/components/layout/IntentPipelineBar';
import { QuorumEditPanel } from '@/components/intent/QuorumEditPanel';
import { UnitLaneBoard, isFanoutActive } from '@/components/intent/UnitLaneBoard';
import { AgentProgressCard } from '@/components/intent/AgentProgressCard';
import { MethodologyReleaseBadge } from '@/components/intent/MethodologyReleaseBadge';
import { aidlcReleasesService } from '@/services/aidlcReleases';
import { GateCard } from '@/components/intent/GateCard';
import { StageReviewPanel } from '@/components/intent/StageReviewPanel';
import { WorkProductsSection } from '@/components/intent/WorkProductsSection';
import { NativeExportSetupDialog } from '@/components/intent/NativeExportSetupDialog';
import { nativeExportErrorMessage } from '@/components/intent/nativeExportError';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  Check,
  ChevronDown,
  Download,
  GitBranch,
  KeyRound,
  Loader2,
  Milestone,
  MoreHorizontal,
  Play,
  RotateCcw,
  Settings2,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';

// The v2 intent page — main-pane content only. All fetch/realtime/output state
// lives in IntentProvider (mounted by AppShell, shared with the right-hand
// IntentActivityPanel where output/timeline/discussions render).

const TERMINAL_STATUSES = new Set(['FAILED', 'CANCELLED', 'SUCCEEDED']);
const CREDENTIAL_FAILURE_CODES = new Set([
  'credential_unavailable',
  'credential_invalid',
  'credential_quota_exhausted',
]);
const NON_EXPORTABLE_STATUSES = new Set(['DRAFT', 'CREATED']);
// A CREATED run no orchestrator has claimed should leave CREATED within
// seconds of the hand-off.
const UNCLAIMED_STALL_AFTER_MS = 2 * 60_000;
// A claimed run in CREATED is initializing its workspace. The orchestrator's
// init callback times out after 2 h (v2-orchestrator INIT_WS_CALLBACK_TIMEOUT)
// and fails the run; the slack covers that failure write.
const CLAIMED_INIT_STALL_AFTER_MS = 2 * 60 * 60_000 + 10 * 60_000;
const EXPORT_HARNESSES: Array<{ value: NativeExportHarness; label: string }> = [
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'kiro', label: 'Kiro CLI' },
  { value: 'kiro-ide', label: 'Kiro IDE' },
  { value: 'opencode', label: 'OpenCode' },
];

const errorMessage = (value: string) => {
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object') {
      if ('message' in parsed && typeof parsed.message === 'string') return parsed.message;
      if ('error' in parsed && typeof parsed.error === 'string') return parsed.error;
    }
  } catch {
    // Plain-text errors are already display-ready.
  }
  return value;
};

export default function IntentView() {
  const {
    projectId,
    intentId,
    detail,
    loading,
    error: loadError,
    gates,
    pendingGates,
    reload,
    answerGate,
    cancelIntent,
    deleteIntent,
    rewindIntent,
    resumeIntent,
    focusOutput,
    stageRows,
    mayControlStage,
    firstNonAutomaticStageId,
    stageNameOf,
  } = useIntent();
  const navigate = useNavigate();
  const { humanTaskId: reviewGateId } = useParams<{ humanTaskId?: string }>();
  const { user } = useAuth();
  const userName = user?.displayName || user?.email || '';
  // Role gate for the destructive delete (owner — the API enforces it
  // too; hiding the button just avoids a guaranteed 403).
  const { project } = useProjectCache(projectId ?? null);
  const { readOnly, canManage } = useSpacePermissions();
  const canDelete = canManage ?? project?.userRole === 'owner';
  // Recovery (repair, delivery retry, resume, failed-run retry) is open to
  // every writer; the server still decides whether anything needs recovering.
  const canRepair = !readOnly;

  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeNotice, setResumeNotice] = useState<{
    kind: 'expired' | 'retryable';
    message: string;
  } | null>(null);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [reshapeOpen, setReshapeOpen] = useState(false);
  const [confirmExport, setConfirmExport] = useState(false);
  const [selectedExportHarness, setSelectedExportHarness] = useState<
    NativeExportHarness | undefined
  >();
  const [requestedExportHarness, setRequestedExportHarness] = useState<
    NativeExportHarness | undefined
  >();
  const [exporting, setExporting] = useState(false);
  const [constructionExport, setConstructionExport] = useState<NativeWorkflowExport | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [pinningEnabled, setPinningEnabled] = useState(false);
  const [revealValidationSignal, setRevealValidationSignal] = useState(0);

  useEffect(() => {
    let cancelled = false;
    aidlcReleasesService
      .sharedChannels()
      .then((channels) => {
        if (!cancelled) setPinningEnabled(channels.pinningEnabled === true);
      })
      .catch(() => {
        if (!cancelled) setPinningEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A stage failure retries from the earliest failed stage, preserving all
  // completed upstream work. Failures before any stage row exists (init-ws,
  // plan setup, or a stranded CREATED hand-off) still require a full start.
  const failedStage =
    detail?.intent.status === 'FAILED'
      ? (stageRows.find((stage) => stage.planned && stage.state === 'FAILED') ?? null)
      : null;
  const handleRecovery = async () => {
    if (!projectId || !intentId) return;
    setStarting(true);
    setActionError(null);
    try {
      if (failedStage) {
        await rewindIntent(failedStage.stageId);
      } else {
        await intentsService.start(projectId, intentId);
        await reload();
      }
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to recover intent');
    } finally {
      setStarting(false);
    }
  };

  // Cancel (steering): retire a parked (WAITING), stranded (CREATED) or FAILED
  // run — supersedes pending gates and flips the run to CANCELLED. RUNNING
  // cannot be cancelled mid-turn (the API 409s); the button hides for it.
  // The resume endpoint has three outcomes, and collapsing them into one error
  // toast offered the human a button that could never work. 409
  // `durable_execution_expired` is TERMINAL: the durable execution is gone, the
  // API already failed the run and cleared the marker, so the affordance must
  // disappear and the human be told to rewind. 503 is retryable and the button
  // must stay. Anything else is an ordinary error.
  const handleResume = async () => {
    setResuming(true);
    setActionError(null);
    setResumeNotice(null);
    try {
      await resumeIntent();
    } catch (err) {
      setDismissedError(null);
      if (err instanceof ApiError && err.status === 409) {
        setResumeNotice({
          kind: 'expired',
          message:
            'The durable execution expired before your answer could resume the run. The run is now failed — rewind to the stage you want to re-run; your answer is still on the record.',
        });
        // Re-read the intent: the API already wrote FAILED and cleared
        // `resumeRequired`, which is what drops the resume affordance.
        await reload();
        return;
      }
      if (err instanceof ApiError && err.status === 503) {
        setResumeNotice({
          kind: 'retryable',
          message:
            'The durable callback could not be reached just now. Nothing was lost — try Resume again in a moment.',
        });
        return;
      }
      setActionError(err instanceof Error ? err.message : 'Failed to resume intent');
    } finally {
      setResuming(false);
    }
  };

  const handleCancel = async () => {
    if (!window.confirm('Cancel this run? Pending questions are retired and the run stops.')) {
      return;
    }
    setCancelling(true);
    setActionError(null);
    try {
      await cancelIntent();
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to cancel intent');
    } finally {
      setCancelling(false);
    }
  };

  // Permanent delete (owner): removes the intent's graph data, run
  // history and realtime docs, then returns to the project page. Refused by
  // the API while RUNNING — the button hides for it.
  const handleDelete = async () => {
    setDeleting(true);
    setActionError(null);
    try {
      await deleteIntent();
      navigate(`/space/${projectId}`);
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to delete intent');
      setConfirmDelete(false);
      setDeleting(false);
    }
  };

  const handleRepair = async () => {
    setRepairing(true);
    setActionError(null);
    try {
      await intentsService.repair(projectId, intentId);
      setConfirmRepair(false);
      await reload();
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to repair intent');
    } finally {
      setRepairing(false);
    }
  };

  const handleExport = async (harness?: NativeExportHarness) => {
    setConfirmExport(false);
    setExporting(true);
    setActionError(null);
    try {
      const result = await intentsService.exportWorkflow(projectId, intentId, harness);
      const download = document.createElement('a');
      download.href = result.downloadUrl;
      download.download = result.filename;
      download.rel = 'noopener';
      document.body.append(download);
      download.click();
      download.remove();
      if (result.setup.showWorkspaceSetup || result.warnings.length > 0) {
        setConstructionExport(result);
      }
    } catch (err) {
      setDismissedError(null);
      setActionError(nativeExportErrorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const requestExport = (harness?: NativeExportHarness) => {
    setRequestedExportHarness(harness);
    setConfirmExport(true);
  };

  if (!projectId || !intentId) return <div className="p-6">Intent not found</div>;
  if (loading && !detail) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-40 rounded-lg" />
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="p-6 space-y-3">
        <p className="text-sm text-muted-foreground">
          {loadError ?? 'Intent not found — it may have been deleted.'}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => reload()}>
            Retry
          </Button>
          <Button variant="ghost" size="sm" onClick={() => navigate(`/space/${projectId}`)}>
            Back to space
          </Button>
        </div>
      </div>
    );
  }

  const intent = detail.intent;
  const completion = detail.unitCompletion;
  const terminalCompletion = intent.status === 'SUCCEEDED' ? completion?.state : null;
  const laneWaits = deriveLaneWaits(detail.stages, gates);
  const recoveryWaits = Object.values(laneWaits).filter((wait) => wait.kind === 'recovery');
  // Repair stops the run, which would also cancel a sibling lane's resume, so
  // the server refuses it until every resuming lane has restarted.
  const lanesResuming = Object.values(laneWaits).some((wait) => wait.kind === 'resuming');
  const needsLaneRepair =
    recoveryWaits.length > 0 && ['RUNNING', 'WAITING', 'FAILED'].includes(intent.status);
  const error = actionError ?? loadError;
  const visibleError = error && error !== dismissedError ? errorMessage(error) : null;
  const isDraft = intent.status === 'DRAFT';
  // A DRAFT belongs on the collaborative compose page — one canonical draft
  // experience (shared prompt + projection selection) instead of two UIs.
  if (isDraft) {
    return <Navigate to={`/space/${projectId}/intent/${intentId}/compose`} replace />;
  }
  const isActive = intent.status === 'RUNNING' || intent.status === 'WAITING';
  const isFailed = intent.status === 'FAILED';
  // The server decides whether a recorded answer still needs its callback
  // re-sent (`resumeAvailable`): the run is live and still parked on that gate,
  // through META for an engine gate or through the asking stage for a question,
  // which covers a unit lane while the intent keeps running.
  const resumeRequired = gates.some((gate) => gate.resumeAvailable === true);
  const canResume = !readOnly;
  const activeStages = detail.stages.filter((r) =>
    ['RUNNING', 'WAITING_FOR_HUMAN'].includes(r.state),
  );
  const canCancel = activeStages.length
    ? activeStages.every((r) => mayControlStage(r.stageId))
    : mayControlStage(intent.currentStage ?? firstNonAutomaticStageId);
  const canReshape =
    !readOnly &&
    (intent.status === 'WAITING' || isFailed) &&
    intent.constructionAutonomyMode !== 'autonomous';
  // Cancellable (steering): parked, stranded, or failed — never mid-RUNNING.
  const isCancellable =
    canCancel && !readOnly && ['WAITING', 'CREATED', 'FAILED'].includes(intent.status);
  // Deletable (destructive): owner, any status except mid-RUNNING.
  const isDeletable = canDelete && intent.status !== 'RUNNING';
  const isExportable = !NON_EXPORTABLE_STATUSES.has(intent.status);
  const exportUnavailableReason = 'Not available before the workflow starts';
  const exportDisabled = readOnly || exporting || !isExportable;
  const defaultExportHarness = intent.agentCli ?? undefined;
  const activeExportHarness = selectedExportHarness ?? defaultExportHarness;
  const exportCli =
    EXPORT_HARNESSES.find((option) => option.value === activeExportHarness)?.label ??
    'native AI-DLC';
  const exportButtonLabel =
    intent.status === 'RUNNING'
      ? `Download ${exportCli} workspace from latest completed checkpoint`
      : `Download ${exportCli} workspace`;
  // Pre-stage progress: before any stage row exists, init-ws lifecycle events
  // are the only signal the run is doing something (they stream into the
  // sidebar Timeline); this strip keeps the main pane from looking dead.
  const noStageRowsYet = detail.stages.length === 0;
  // While parallel unit lanes are live, the units board owns the "what's
  // building" view — suppress the single-stage Running card (it would just echo
  // one lane's stream). The Running card returns after fan-in.
  const fanoutActive = isFanoutActive(detail);
  const reviewGate = reviewGateId ? gates.find((g) => g.humanTaskId === reviewGateId) : null;
  // Stalled detection: a CREATED run whose hand-off never reached a live
  // orchestrator strands here. After >2 min untouched, offer a restart instead
  // of spinning. Once an orchestrator has claimed the run, CREATED means the
  // workspace is still initializing — a large clone legitimately takes many
  // minutes, and the orchestrator fails the run itself if the init job dies —
  // so only flag it after the init callback window has clearly passed.
  const lastTouch = intent.updatedAt ?? intent.createdAt;
  const stallAfterMs = intent.orchestratorStartedAt
    ? CLAIMED_INIT_STALL_AFTER_MS
    : UNCLAIMED_STALL_AFTER_MS;
  const isStalled =
    intent.status === 'CREATED' &&
    !!lastTouch &&
    Date.now() - new Date(lastTouch).getTime() > stallAfterMs;
  const isCredentialFailure =
    isFailed && Boolean(intent.failure?.code && CREDENTIAL_FAILURE_CODES.has(intent.failure.code));
  const credentialSettingsPath = isCredentialFailure
    ? intent.credentialSource === 'user'
      ? '/account/settings'
      : intent.credentialSource === 'space'
        ? `/space/${projectId}/settings?tab=agent`
        : null
    : null;
  const failureMessage = intent.failure?.message ?? intent.failureReason;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <h1 className="text-lg font-bold tracking-tight truncate min-w-0">
            {intent.title || 'Intent'}
          </h1>
          {TERMINAL_STATUSES.has(intent.status) &&
            (terminalCompletion === 'unknown' || terminalCompletion === 'incomplete' ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className="rounded-full border border-amber-400/50 bg-amber-400/10 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                    >
                      {terminalCompletion === 'unknown'
                        ? 'Completion unverified'
                        : 'Incomplete work'}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {terminalCompletion === 'unknown'
                      ? completionExplanation(completion?.reason)
                      : `Unfinished units: ${completion?.unresolved.map((unit) => unit.slug).join(', ') || 'details unavailable'}.`}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : (
              <Badge variant="outline" className="text-[10px] shrink-0">
                {terminalCompletion === 'partial' ? 'Partial delivery' : intent.status}
              </Badge>
            ))}
          <MethodologyReleaseBadge release={intent.methodologyRelease ?? null} />
          {intent.constructionGateAutonomy === 'autonomous' && (
            <Badge
              variant="outline"
              className="text-[10px] shrink-0"
              data-testid="construction-autonomy-badge"
            >
              Autonomous construction
            </Badge>
          )}
          {!reviewGateId && pendingGates.some((g) => g.kind === 'validation') && (
            <button
              type="button"
              data-testid="waiting-for-review-badge"
              className="shrink-0 rounded-full border border-primary/50 bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary"
              onClick={() => {
                // Select a validation gate first: with parallel lanes the open tab may be a question.
                setRevealValidationSignal((n) => n + 1);
                document
                  .getElementById(PENDING_GATES_ANCHOR_ID)
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              Waiting for review
            </button>
          )}
          {isActive && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-agent-running animate-pulse shrink-0"
              aria-label="live"
            />
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <DiscussButton entityType="intent" entityTitle={intent.title || 'Intent'} />
          <div className="inline-flex h-7 shrink-0 overflow-hidden rounded-md border border-border/60">
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex" data-testid="workspace-export-harness">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-7 w-5 rounded-none border-r border-border/60 px-0"
                          disabled={exportDisabled}
                          aria-label="Choose workspace harness"
                        >
                          <ChevronDown className="h-3 w-3" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        {EXPORT_HARNESSES.map((option) => (
                          <DropdownMenuItem
                            key={option.value}
                            disabled={exporting}
                            onClick={() => setSelectedExportHarness(option.value)}
                          >
                            <span>{option.label}</span>
                            {option.value === activeExportHarness && (
                              <Check className="ml-auto h-4 w-4" aria-label="Current harness" />
                            )}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {exporting
                    ? 'Preparing workspace…'
                    : isExportable
                      ? 'Choose workspace harness'
                      : exportUnavailableReason}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex" data-testid="workspace-export-download">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 rounded-none"
                      disabled={exportDisabled}
                      onClick={() => requestExport(activeExportHarness)}
                      aria-label={exportButtonLabel}
                    >
                      {exporting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Download className="h-4 w-4" />
                      )}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {exporting
                    ? 'Preparing workspace…'
                    : isExportable
                      ? exportButtonLabel
                      : exportUnavailableReason}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Intent actions">
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setConfigurationOpen(true)}>
                <Settings2 className="mr-2 h-4 w-4" />
                Intent configuration
              </DropdownMenuItem>
              {canReshape && (
                <DropdownMenuItem onSelect={() => setReshapeOpen(true)}>
                  <GitBranch className="mr-2 h-4 w-4" />
                  Reshape remaining stages
                </DropdownMenuItem>
              )}
              {/* Opt-in migration (issue #482): never migrates this intent —
                  it opens the create page prefilled from it, and the new
                  intent recomputes its plan on the version chosen there. */}
              {pinningEnabled && (
                <DropdownMenuItem
                  onSelect={() =>
                    navigate(
                      `/space/${projectId}/intent/new?fromIntent=${encodeURIComponent(intentId)}`,
                    )
                  }
                >
                  <Milestone className="mr-2 h-4 w-4" />
                  Start a new intent on another AI-DLC version
                </DropdownMenuItem>
              )}
              {(isCancellable || isDeletable) && <DropdownMenuSeparator />}
              {isCancellable && (
                <DropdownMenuItem disabled={cancelling} onClick={handleCancel}>
                  <XCircle className="mr-2 h-4 w-4" />
                  {cancelling ? 'Cancelling…' : 'Cancel run'}
                </DropdownMenuItem>
              )}
              {isDeletable && (
                <DropdownMenuItem
                  disabled={deleting}
                  onClick={() => setConfirmDelete(true)}
                  className="text-destructive"
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {deleting ? 'Deleting…' : 'Delete'}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <IntentPhaseBreadcrumb
        onOpenScopeDefinition={canReshape ? () => setReshapeOpen(true) : undefined}
      />

      {visibleError && (
        <div
          className="flex items-center gap-2 rounded border border-destructive/20 bg-destructive/10 py-2 pl-3 pr-1 text-sm text-destructive"
          role="alert"
        >
          <span className="min-w-0 flex-1 break-words">{visibleError}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 text-destructive hover:text-destructive"
            aria-label="Dismiss error"
            onClick={() => setDismissedError(error)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}

      {intent.status === 'SUCCEEDED' && intent.repos?.length !== 0 && (
        <DeliveryStatus
          key={intentId}
          projectId={projectId}
          intentId={intentId}
          delivery={detail.delivery}
          canRetry={canRepair}
          reload={reload}
        />
      )}

      {needsLaneRepair && (
        <div className="rounded border border-agent-error/30 bg-agent-error/[0.06] px-3 py-3 text-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium text-agent-error">
                <TriangleAlert className="h-4 w-4" />
                Parallel execution needs recovery
              </div>
              <p className="mt-1 text-[12px] text-muted-foreground">
                {recoveryWaits.length} lane
                {recoveryWaits.length === 1 ? ' is' : 's are'} parked without an answerable
                question. Merged units are safe; active lanes must be replayed from the section
                boundary.
                {lanesResuming &&
                  ' Another lane is resuming after an answer; repair is available once it restarts.'}
              </p>
            </div>
            {canRepair && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0 gap-1.5"
                disabled={repairing || lanesResuming}
                onClick={() => setConfirmRepair(true)}
              >
                {repairing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wrench className="h-3.5 w-3.5" />
                )}
                Repair execution
              </Button>
            )}
          </div>
        </div>
      )}

      {/* The answer is already recorded; only its durable callback failed, so one
          click re-sends it. Shown until the resume succeeds or the callback
          expires (which fails the run, recoverable by rewind). */}
      {resumeRequired && (
        <div className="rounded border border-agent-waiting/40 bg-agent-waiting/10 px-3 py-3 text-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium">
                <TriangleAlert className="h-4 w-4 text-agent-waiting" />
                Your answer was saved but the run did not continue
              </div>
              <p className="mt-1 text-[12px] text-muted-foreground">
                Resume re-sends the recorded answer. No decision is asked again.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0 gap-1.5"
              disabled={readOnly || !canResume || resuming}
              onClick={handleResume}
            >
              {resuming ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {resuming ? 'Resuming…' : 'Resume run'}
            </Button>
          </div>
        </div>
      )}

      {resumeNotice && (
        <div
          className={
            resumeNotice.kind === 'expired'
              ? 'rounded border border-agent-error/30 bg-agent-error/10 px-3 py-3 text-sm'
              : 'rounded border border-agent-waiting/40 bg-agent-waiting/10 px-3 py-3 text-sm'
          }
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium">
                {resumeNotice.kind === 'expired' ? (
                  <XCircle className="h-4 w-4 text-agent-error" />
                ) : (
                  <TriangleAlert className="h-4 w-4 text-agent-waiting" />
                )}
                {resumeNotice.kind === 'expired'
                  ? 'This run can no longer be resumed'
                  : 'Resume did not go through'}
              </div>
              <p className="mt-1 text-[12px] text-muted-foreground">{resumeNotice.message}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="shrink-0"
              onClick={() => setResumeNotice(null)}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}

      {/* Stage failures resume from the first failed stage. Pre-stage failures and
          stalled CREATED hand-offs have no rewind target and restart the plan. */}
      {(isFailed || isStalled) && (
        <div className="rounded border border-agent-error/30 bg-agent-error/10 px-3 py-3 text-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 font-medium text-agent-error">
                <XCircle className="h-4 w-4" />
                {isFailed ? 'Run failed' : 'Run stalled — never started'}
              </div>
              {isFailed && failureMessage && (
                <p className="mt-1 break-words text-[12px] text-agent-error/90">{failureMessage}</p>
              )}
              {isStalled && (
                <p className="mt-1 text-[12px] text-agent-error/90">
                  Workspace setup never completed. Restart to re-run it.
                </p>
              )}
            </div>
            <div className="flex shrink-0 gap-2">
              {credentialSettingsPath && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="gap-1.5"
                  onClick={() => navigate(credentialSettingsPath)}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Credential settings
                </Button>
              )}
              <Button
                onClick={handleRecovery}
                disabled={
                  readOnly ||
                  starting ||
                  // Undoing a human Abort is a decision, not recovery.
                  (intent.failure?.code === 'section_aborted' &&
                    !!(failedStage?.stageId ?? intent.currentStage) &&
                    !mayControlStage(failedStage?.stageId ?? intent.currentStage))
                }
                size="sm"
                variant="outline"
                className="shrink-0 gap-1.5"
              >
                {starting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : failedStage ? (
                  <RotateCcw className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                {starting
                  ? failedStage
                    ? 'Retrying…'
                    : 'Restarting…'
                  : failedStage
                    ? `Retry ${humanizeStageId(failedStage.stageId)}`
                    : 'Restart workflow'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* DRAFT never renders here — it redirects to the compose page above. */}
      {reviewGate ? (
        <StageReviewPanel
          gate={reviewGate}
          detail={detail}
          projectId={projectId}
          intentId={intentId}
          userName={userName}
          onAnswer={answerGate}
          onBack={() => navigate(`/space/${projectId}/intent/${intentId}`)}
        />
      ) : reviewGateId ? (
        <Card>
          <CardContent className="space-y-3 py-4">
            <p className="text-sm font-medium">Review gate not found</p>
            <p className="text-sm text-muted-foreground">
              This review may have been retired or belongs to another intent run.
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/space/${projectId}/intent/${intentId}`)}
            >
              Back to intent
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Pending human gates — tabs: one GateCard at a time */}
          {pendingGates.length > 0 && (
            <PendingQuestionsTabs
              gates={pendingGates}
              activeGateId={intent.pendingHumanTaskId}
              revealValidationSignal={revealValidationSignal}
              gateContext={(gate) => {
                // stageNameOf falls back to the raw instance id when the stage
                // row is unknown — no prefix beats an opaque id on the tab.
                const resolved = gate.stageInstanceId ? stageNameOf(gate.stageInstanceId) : null;
                const stagePart =
                  resolved && resolved !== gate.stageInstanceId ? humanizeStageId(resolved) : null;
                return [stagePart, gate.unitSlug ?? null].filter(Boolean).join(' · ') || null;
              }}
              renderGateCard={(gate) => (
                <GateCard
                  gate={gate}
                  projectId={projectId}
                  intentId={intentId}
                  userName={userName}
                  onAnswer={answerGate}
                />
              )}
            />
          )}

          {pendingGates.length === 0 && !noStageRowsYet && isActive && !fanoutActive && (
            <AgentProgressCard />
          )}

          {/* Workspace setup indicator — init-ws creates no stage row, so without
              this the screen looks idle while repos clone + the anchor is created. */}
          {noStageRowsYet && isActive && (
            <div className="flex items-center gap-2 rounded-md border border-agent-running/30 bg-agent-running/[0.06] px-3 py-2 text-sm text-agent-running">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Setting up workspace (cloning repositories, preparing the run)…
            </div>
          )}

          {/* Units lane board — parallel unit work after fan-out. Renders null
              until fan-out is approved; hides again after fan-in. Owns the
              "View live output" affordance while it replaces the Running card. */}
          <UnitLaneBoard onViewLiveOutput={(stageInstanceId) => focusOutput(stageInstanceId)} />

          <QuorumEditPanel />

          <WorkProductsSection detail={detail} gates={gates} />
        </>
      )}

      <AlertDialog
        open={confirmExport}
        onOpenChange={(open) => {
          if (exporting) return;
          setConfirmExport(open);
          if (!open) setRequestedExportHarness(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Continue outside Collaborative AI-DLC?</AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {intent.status === 'RUNNING'
                ? 'This download uses the latest completed workflow checkpoint and excludes the stage currently in progress. '
                : 'This download creates a point-in-time workspace. '}
              Work completed locally, including decisions, approvals, artifacts, and code changes,
              will not be synchronized back to this intent or included in its traceability history.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={exporting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={exporting}
              onClick={(event) => {
                event.preventDefault();
                void handleExport(requestedExportHarness);
              }}
            >
              {exporting ? 'Preparing workspace…' : 'Download workspace'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <NativeExportSetupDialog
        exportResult={constructionExport}
        projectName={project?.name}
        onClose={() => setConstructionExport(null)}
      />

      {/* Delete confirmation */}
      <AlertDialog
        open={confirmDelete}
        onOpenChange={(open) => !deleting && setConfirmDelete(open)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Intent</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "{intent.title || 'this intent'}"? All of its
              artifacts, questions, discussions and run history will be permanently removed. This
              action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleDelete();
              }}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? (
                <span className="flex items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Deleting…
                </span>
              ) : (
                'Delete Intent'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirmRepair}
        onOpenChange={(open) => !repairing && setConfirmRepair(open)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Repair parallel execution</AlertDialogTitle>
            <AlertDialogDescription>
              This stops the orphaned execution, preserves merged units, archives active lane
              artifacts, resets active lanes and their draft pull requests, then relaunches the
              affected section.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={repairing}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={repairing}
              onClick={(event) => {
                event.preventDefault();
                void handleRepair();
              }}
            >
              {repairing ? 'Repairing…' : 'Repair execution'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <IntentConfigurationDialog
        open={configurationOpen}
        onOpenChange={setConfigurationOpen}
        onOpenReshape={canReshape ? () => setReshapeOpen(true) : undefined}
      />

      {canReshape && (
        <RecomposePanel
          mayControlStage={mayControlStage}
          open={reshapeOpen}
          onOpenChange={setReshapeOpen}
          projectId={projectId}
          intentId={intentId}
          intent={intent}
          stageRows={detail.stages}
          workflowVersion={intent.workflowVersion ?? undefined}
          onRelaunched={reload}
        />
      )}
    </div>
  );
}
