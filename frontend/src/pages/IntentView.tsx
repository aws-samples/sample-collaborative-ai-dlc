import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { intentsService } from '@/services/intents';
import { useIntent } from '@/contexts/IntentContext';
import { useAuth } from '@/contexts/AuthContext';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { DeliveryStatus } from '@/components/intent/DeliveryStatus';
import { RecomposePanel } from '@/components/intent/RecomposePanel';
import { IntentConfigurationDialog } from '@/components/intent/IntentConfigurationDialog';
import { IntentActionsMenu } from '@/components/intent/IntentActionsMenu';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { humanizeStageId } from '@/components/intent/documentHelpers';
import { deriveLaneWaits } from '@/lib/intentRecovery';
import { completionExplanation } from '@/lib/completionExplanation';
import { deriveIntentStatus } from '@/lib/statusModel';
import {
  reshapeDisabledReason,
  resumeOrExplain,
  VIEW_ONLY_REASON,
  type ResumeNotice,
} from '@/lib/intentActions';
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
import { useWorkspaceExport } from '@/components/intent/useWorkspaceExport';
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
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  KeyRound,
  Loader2,
  Play,
  RotateCcw,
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
  const [searchParams] = useSearchParams();
  const requestedGateId = searchParams.get('gate');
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
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeNotice, setResumeNotice] = useState<ResumeNotice | null>(null);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [reshapeOpen, setReshapeOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [pinningEnabled, setPinningEnabled] = useState(false);
  const [revealValidationSignal, setRevealValidationSignal] = useState(0);
  const workspaceExport = useWorkspaceExport({
    projectId,
    intentId,
    intent: detail?.intent ?? { status: 'CREATED', agentCli: null },
    projectName: project?.name,
    onError: (message) => {
      setDismissedError(null);
      setActionError(message);
    },
  });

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

  // Resume's expired (409) and retryable (503) outcomes: resumeOrExplain.
  const handleResume = async () => {
    setResuming(true);
    setActionError(null);
    setResumeNotice(null);
    try {
      const notice = await resumeOrExplain(resumeIntent, reload);
      if (notice) {
        setDismissedError(null);
        setResumeNotice(notice);
      }
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to resume intent');
    } finally {
      setResuming(false);
    }
  };

  const handleCancel = async () => {
    setActionError(null);
    try {
      await cancelIntent();
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to cancel intent');
      throw err;
    }
  };

  // Permanent delete (owner): removes the intent's graph data, run
  // history and realtime docs, then returns to the project page. Refused by
  // the API while RUNNING — the button hides for it.
  const handleDelete = async () => {
    setActionError(null);
    try {
      await deleteIntent();
      navigate(`/space/${projectId}`);
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : 'Failed to delete intent');
      throw err;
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
  const canCancel =
    !readOnly &&
    (activeStages.length
      ? activeStages.every((r) => mayControlStage(r.stageId))
      : mayControlStage(intent.currentStage ?? firstNonAutomaticStageId));
  const reshapeBlockedReason = readOnly ? VIEW_ONLY_REASON : reshapeDisabledReason(intent);
  const canReshape = reshapeBlockedReason === undefined;
  // Pre-stage progress: before any stage row exists, init-ws lifecycle events
  // are the only signal the run is doing something (they stream into the
  // sidebar Timeline); this strip keeps the main pane from looking dead.
  const noStageRowsYet = detail.stages.length === 0;
  // While parallel unit lanes are live, the units board owns the "what's
  // building" view — suppress the single-stage Running card (it would just echo
  // one lane's stream). The Running card returns after fan-in.
  const fanoutActive = isFanoutActive(detail);
  const reviewGate = reviewGateId ? gates.find((g) => g.humanTaskId === reviewGateId) : null;
  const isStalled = intent.status === 'CREATED' && deriveIntentStatus(intent).stalled;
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
          <IntentActionsMenu
            intent={intent}
            onConfiguration={() => setConfigurationOpen(true)}
            onReshape={() => setReshapeOpen(true)}
            reshapeDisabledReason={reshapeBlockedReason}
            onExport={() => {
              setActionError(null);
              workspaceExport.open();
            }}
            exportDisabledReason={workspaceExport.disabledReason}
            onAudit={() => navigate(`/space/${projectId}/intent/${intentId}/audit`)}
            onNewVersion={
              pinningEnabled
                ? () =>
                    navigate(
                      `/space/${projectId}/intent/new?fromIntent=${encodeURIComponent(intentId)}`,
                    )
                : undefined
            }
            onCancel={canCancel ? handleCancel : undefined}
            onDelete={canDelete ? handleDelete : undefined}
          />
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
                {resumeNotice.title}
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
              key={requestedGateId}
              gates={pendingGates}
              activeGateId={requestedGateId ?? intent.pendingHumanTaskId}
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

      {workspaceExport.dialogs}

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
