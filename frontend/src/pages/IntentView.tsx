import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { intentsService, type IntentDetail, type IntentGate } from '@/services/intents';
import { useIntent } from '@/contexts/IntentContext';
import { useAuth } from '@/contexts/AuthContext';
import { getCachedIntentSummary, useProjectCache } from '@/hooks/useProjectsCache';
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
  nativeResumeAvailable,
  reshapeDisabledReason,
  resumeOrExplain,
  VIEW_ONLY_REASON,
  type ResumeNotice,
} from '@/lib/intentActions';
import {
  PendingQuestionsTabs,
  PENDING_GATES_ANCHOR_ID,
  gateQuestionCount,
} from '@/components/intent/PendingQuestionsTabs';
import { IntentPhaseBreadcrumb } from '@/components/layout/IntentPipelineBar';
import { QuorumEditPanel } from '@/components/intent/QuorumEditPanel';
import { UnitLaneBoard, isFanoutActive } from '@/components/intent/UnitLaneBoard';
import { AgentProgressCard } from '@/components/intent/AgentProgressCard';
import { IntentOutcomeCallout } from '@/components/intent/IntentOutcomeCallout';
import { IntentPageHeader } from '@/components/intent/IntentPageHeader';
import { NativeFailureDetails } from '@/components/intent/NativeFailureDetails';
import { isNativeIntent } from '@/lib/nativeIntent';
import { aidlcReleasesService } from '@/services/aidlcReleases';
import { GateCard } from '@/components/intent/GateCard';
import { StageReviewPanel } from '@/components/intent/StageReviewPanel';
import { WorkProductsSection } from '@/components/intent/WorkProductsSection';
import { useWorkspaceExport } from '@/components/intent/useWorkspaceExport';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/empty-state';
import { IntentNotFoundState } from '@/components/intent/IntentNotFoundState';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { TechnicalDetails } from '@/components/ui/technical-details';
import { displayStageName } from '@/lib/displayNames';
import { useReturnFocus } from '@/components/intent/useReturnFocus';
import { cn } from '@/lib/utils';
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
import { KeyRound, Loader2, Play, TriangleAlert, Wrench, X, XCircle } from 'lucide-react';

// The v2 intent page — main-pane content only. All fetch/realtime/output state
// lives in IntentProvider (mounted by AppShell, shared with the right-hand
// IntentActivityPanel where output/timeline/discussions render).

const CREDENTIAL_FAILURE_CODES = new Set([
  'credential_unavailable',
  'credential_invalid',
  'credential_quota_exhausted',
]);

// Review-route title ("Feasibility — questions") and the one-line reason. No
// count: the card below numbers its questions ("Q1 / 2").
const GATE_REVIEW_INTRO: Record<string, { noun: (count: number) => string; needs: string }> = {
  question: {
    noun: (count) => (count === 1 ? 'question' : 'questions'),
    needs: 'The agent needs an answer before this stage can continue.',
  },
  approval: { noun: () => 'approval', needs: 'This stage needs your approval to continue.' },
  'review-verdict': {
    noun: () => 'reviewer verdict',
    needs: 'A reviewer verdict is needed before this stage can continue.',
  },
};

// A gate of a native intent has no stage, and it is always a question: the
// title is the noun alone and the reason speaks of the run.
const NATIVE_GATE_REVIEW_INTRO = {
  title: (count: number) => (count === 1 ? 'Question' : 'Questions'),
  needs: 'The agent needs an answer before the run can continue.',
};

function GateReviewIntro({
  gate,
  native,
  stageName,
}: {
  gate: IntentGate;
  native: boolean;
  stageName: string;
}) {
  const intro = GATE_REVIEW_INTRO[gate.kind] ?? GATE_REVIEW_INTRO.question;
  const count = gateQuestionCount(gate);
  return (
    <div>
      {/* The question text itself belongs to the card below, once. */}
      <h2 className="text-base font-semibold">
        {native ? (
          NATIVE_GATE_REVIEW_INTRO.title(count)
        ) : (
          <>
            {stageName}
            {gate.unitSlug ? ` · ${gate.unitSlug}` : ''} — {intro.noun(count)}
          </>
        )}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {native ? NATIVE_GATE_REVIEW_INTRO.needs : intro.needs}
      </p>
    </div>
  );
}

// When Work shows the card of the running agent. A platform intent gets it
// with its first stage row. A native intent has no stage row to wait for: the
// card shows from the start of the run, also while its workspace is prepared,
// which takes a minute or two and has nothing else on the page.
function showsAgentProgress(intent: IntentDetail['intent'], hasStageRows: boolean): boolean {
  if (isNativeIntent(intent)) return ['CREATED', 'RUNNING', 'WAITING'].includes(intent.status);
  return hasStageRows && (intent.status === 'RUNNING' || intent.status === 'WAITING');
}

const COMPLETION_NOTICE = {
  incomplete: {
    title: 'Incomplete work',
    body: 'The recorded success has unfinished current-plan work. Review the remaining units before publishing.',
  },
  unknown: {
    title: 'Completion unverified',
    body: 'Completion could not be verified. Review the recorded work and available evidence before publishing.',
  },
  partial: {
    title: 'Partial delivery',
    body: 'Partial delivery was explicitly accepted. Integrated work and the recorded omissions are preserved.',
  },
} as const;

const completionNotice = (state: string) =>
  state === 'unknown' || state === 'partial'
    ? COMPLETION_NOTICE[state]
    : COMPLETION_NOTICE.incomplete;

// Legacy `failureReason` ("stage_failed: <stage>: <code>: <detail>") is the only
// place some runs name the failed stage; `failure.message` alone loses it. A
// message that says more than the reason is kept after it for the details.
function withStageFailure(detail: IntentDetail): IntentDetail {
  const { failure, failureReason } = detail.intent;
  if (detail.intent.status !== 'FAILED') return detail;
  if (!failureReason?.startsWith('stage_failed: ')) return detail;
  const message = failure?.message?.trim();
  if (message?.startsWith('stage_failed: ')) return detail;
  const merged =
    message && !failureReason.includes(message) ? `${failureReason} — ${message}` : failureReason;
  return {
    ...detail,
    intent: {
      ...detail.intent,
      failure: { code: failure?.code ?? 'stage_failed', message: merged },
    },
  };
}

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
    notFound,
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
    lastActivityAt,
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
  const [startingOver, setStartingOver] = useState(false);
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeNotice, setResumeNotice] = useState<ResumeNotice | null>(null);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [reshapeOpen, setReshapeOpen] = useState(false);
  const returnFocusAfterRepair = useReturnFocus(confirmRepair);
  const [focusedGateId, setFocusedGateId] = useState<string | null>(null);
  // A newly opened question link takes precedence over the previous tab choice.
  useEffect(() => {
    setFocusedGateId(null);
  }, [projectId, intentId, requestedGateId]);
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
  const recover = async (
    action: () => Promise<void>,
    fallback = 'Failed to recover intent',
    setBusy = setStarting,
  ) => {
    if (!projectId || !intentId) return;
    setBusy(true);
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setDismissedError(null);
      setActionError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  };
  const handleRestartFromStage = () =>
    failedStage ? recover(() => rewindIntent(failedStage.stageId)) : Promise.resolve();
  // The same request for both: it restarts the workflow of a platform intent
  // and resumes the run of a native one, which says so when it is refused.
  const handleStartAgain = (fallback?: string) =>
    recover(async () => {
      await intentsService.start(projectId, intentId);
      await reload();
    }, fallback);
  // A native intent that failed or was cancelled: its workspace is emptied and
  // set up again. Confirmed by the dialog of the menu or of the failure line;
  // a refusal is reported where the refusal of a resume is.
  const handleStartOver = () =>
    recover(
      async () => {
        await intentsService.start(projectId, intentId, { startOver: true });
        await reload();
      },
      'Failed to start the intent over',
      setStartingOver,
    );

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

  // Confirmed by IntentActionsMenu's AlertDialog; rethrow so the dialog
  // knows the action failed while this page reports the error.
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
  // the API while RUNNING — the menu hides it for that status.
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

  if (!projectId || !intentId) return <IntentNotFoundState spacePath="/dashboard" />;
  const spacePath = `/space/${projectId}`;
  if (loading && !detail) {
    const cached = getCachedIntentSummary(projectId, intentId);
    return (
      <div className="space-y-6">
        {cached ? (
          <IntentPageHeader intent={cached} />
        ) : (
          <Skeleton label="Loading intent" className="h-9 w-72 rounded-md" />
        )}
        <Skeleton label={cached ? 'Loading intent' : 'Loading work'} className="h-28 rounded-lg" />
        <Skeleton className="h-16 rounded-lg" />
        <Skeleton className="h-64 rounded-lg" />
      </div>
    );
  }
  if (!detail && notFound) {
    return <IntentNotFoundState spacePath={spacePath} />;
  }
  if (!detail) {
    return (
      <ErrorState
        className="mx-auto mt-8 w-full max-w-lg"
        title="Couldn't load this intent"
        description="The intent could not be retrieved. Check your connection and try again."
        headingLevel={1}
        onRetry={() => void reload()}
        secondaryAction={
          <Button variant="outline" size="sm" onClick={() => navigate(`/space/${projectId}`)}>
            Back to space
          </Button>
        }
      />
    );
  }

  const intent = detail.intent;
  // A native intent has no workflow and, until its stages are synced, no stage
  // rows. What needs either is left out for it, and nothing waits for a plan.
  const native = isNativeIntent(intent);
  const completion = detail.unitCompletion;
  const terminalCompletion = intent.status === 'SUCCEEDED' ? completion?.state : null;
  const laneWaits = deriveLaneWaits(detail.stages, gates);
  const recoveryWaits = Object.values(laneWaits).filter((wait) => wait.kind === 'recovery');
  // Repair stops the run, which would also cancel a sibling lane's resume, so
  // the server refuses it until every resuming lane has restarted.
  const lanesResuming = Object.values(laneWaits).some((wait) => wait.kind === 'resuming');
  // A native intent has no stage engine to repair a unit lane with.
  const needsLaneRepair =
    !native && recoveryWaits.length > 0 && ['RUNNING', 'WAITING', 'FAILED'].includes(intent.status);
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
  const viewOnlyReason = readOnly ? VIEW_ONLY_REASON : undefined;
  const reshapeBlockedReason = viewOnlyReason ?? reshapeDisabledReason(intent);
  const canReshape = reshapeBlockedReason === undefined;
  const mayRecover =
    intent.failure?.code !== 'section_aborted' ||
    !(failedStage?.stageId ?? intent.currentStage) ||
    mayControlStage(failedStage?.stageId ?? intent.currentStage);
  // Pre-stage progress: before any stage row exists, init-ws lifecycle events
  // are the only signal the run is doing something (they stream into the
  // sidebar Timeline); this strip keeps the main pane from looking dead.
  const noStageRowsYet = detail.stages.length === 0;
  // While parallel unit lanes are live, the units board owns the "what's
  // building" view — suppress the single-stage Running card (it would just echo
  // one lane's stream). The Running card returns after fan-in.
  const fanoutActive = isFanoutActive(detail);
  const reviewGate = reviewGateId ? gates.find((g) => g.humanTaskId === reviewGateId) : null;
  // One stall rule for every surface (statusModel): a CREATED hand-off nobody
  // picked up gets "Restart workflow", or "Resume" on a native intent; a stalled
  // RUNNING run cannot be restarted or cancelled until the engine parks or fails
  // it, so the page offers nothing. A native intent is the exception for
  // Cancel, which stops its running agent.
  const derived = deriveIntentStatus(intent, { lastActivityAt, gates });
  // The only runs this page puts a recovery line above the work for: a failed
  // one and a hand-off that never started.
  const needsRecovery = isFailed || (intent.status === 'CREATED' && derived.stalled);
  const isCredentialFailure =
    isFailed && Boolean(intent.failure?.code && CREDENTIAL_FAILURE_CODES.has(intent.failure.code));
  const credentialSettingsPath = isCredentialFailure
    ? intent.credentialSource === 'user'
      ? '/account/settings'
      : intent.credentialSource === 'space'
        ? `/space/${projectId}/settings?tab=agent`
        : null
    : null;
  const workPath = `/space/${projectId}/intent/${intentId}`;
  // One action of the line runs at a time, and a viewer starts none.
  const recoveryDisabled = readOnly || starting || startingOver || !mayRecover;
  const recoveryActions = {
    restartFromStage: failedStage
      ? {
          stageId: failedStage.stageId,
          pending: starting,
          disabled: recoveryDisabled,
          onClick: () => void handleRestartFromStage(),
        }
      : undefined,
    // Starting again replays the workflow of a platform intent. A native
    // intent has none: its run is resumed, in the states where that is possible.
    startAgain:
      !native || nativeResumeAvailable(intent, derived.stalled)
        ? {
            pending: starting,
            disabled: recoveryDisabled,
            onClick: () => void handleStartAgain(native ? 'Failed to resume the run' : undefined),
          }
        : undefined,
    // The line shows it in the place of "Resume" where a resume fails again.
    startOver: {
      pending: startingOver,
      disabled: recoveryDisabled,
      onClick: () => void handleStartOver(),
    },
  };

  return (
    <div className="flex flex-col gap-6">
      <IntentPageHeader
        intent={intent}
        lastActivityAt={lastActivityAt}
        gates={gates}
        stages={detail.stages}
        actions={
          <>
            {!reviewGateId && pendingGates.some((gate) => gate.kind === 'validation') && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="waiting-for-review-badge"
                onClick={() => {
                  setRevealValidationSignal((signal) => signal + 1);
                  document
                    .getElementById(PENDING_GATES_ANCHOR_ID)
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
              >
                Waiting for review
              </Button>
            )}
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
              onStartOver={handleStartOver}
              startOverDisabledReason={viewOnlyReason}
              metrics={detail.metrics}
            />
          </>
        }
      />

      {/* No outcome block on this page: the header pill says where the run
          stands, and the questions, the progress card and the work products are
          the page. Only a run that needs restarting gets one line and its
          Restart, or its Resume or Start over on a native intent, as the
          failure box always did. */}
      {!reviewGateId && needsRecovery && (
        <IntentOutcomeCallout
          detail={withStageFailure(detail)}
          lastActivityAt={lastActivityAt}
          actions={recoveryActions}
        />
      )}

      {!reviewGateId && <NativeFailureDetails intent={intent} />}

      {!reviewGateId && isCredentialFailure && credentialSettingsPath && (
        <Alert
          tone="neutral"
          icon={<KeyRound />}
          // A native intent is resumed where a platform intent is restarted.
          title={
            native
              ? 'Fix the agent credential before resuming'
              : 'Fix the agent credential before restarting'
          }
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => navigate(credentialSettingsPath)}
            >
              Credential settings
            </Button>
          }
        >
          <AlertDescription>
            {intent.credentialSource === 'user'
              ? 'This run used your personal credential.'
              : 'This run used the credential configured for this space.'}
          </AlertDescription>
        </Alert>
      )}

      {/* On a phone an open question outranks the pipeline: the bar moves below the work. */}
      <div className={cn('empty:hidden', pendingGates.length > 0 && 'max-md:order-last')}>
        <IntentPhaseBreadcrumb
          onOpenScopeDefinition={canReshape ? () => setReshapeOpen(true) : undefined}
        />
      </div>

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

      {terminalCompletion && terminalCompletion !== 'complete' && (
        <Alert tone="warning" title={completionNotice(terminalCompletion).title}>
          <AlertDescription>
            <p>
              {terminalCompletion === 'unknown'
                ? completionExplanation(completion?.reason)
                : terminalCompletion === 'incomplete'
                  ? `Unfinished units: ${completion?.unresolved.map((unit) => unit.slug).join(', ') || 'details unavailable'}.`
                  : completionNotice(terminalCompletion).body}
            </p>
            {terminalCompletion !== 'partial' && (
              <p>
                Automatic continuation of finished incomplete intents is not supported. Ordinary
                rewind reruns the affected work.
              </p>
            )}
          </AlertDescription>
        </Alert>
      )}

      {/* A native intent delivers nothing yet, so there is no pull request to report. */}
      {intent.status === 'SUCCEEDED' && intent.repos?.length !== 0 && !native && (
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
                {recoveryWaits.length === 1
                  ? 'One parallel unit is stuck'
                  : `${recoveryWaits.length} parallel units are stuck`}
              </div>
              <p className="mt-1 text-[12px] text-muted-foreground">
                {recoveryWaits.length === 1
                  ? 'It stopped without a question you could answer. '
                  : 'They stopped without a question you could answer. '}
                Repairing keeps the units that already finished, discards the draft pull requests of
                the unfinished ones and restarts them.
                {lanesResuming &&
                  ' Another unit is restarting after an answer; repair is available once it is running again.'}
              </p>
              <TechnicalDetails
                className="mt-2"
                items={[
                  {
                    label: 'Engine state',
                    value: `${recoveryWaits.length} lane${recoveryWaits.length === 1 ? ' is' : 's are'} parked without an answerable question. Merged units are safe; active lanes must be replayed from the section boundary.`,
                  },
                  {
                    label: 'Units',
                    value: Object.entries(laneWaits)
                      .filter(([, wait]) => wait.kind === 'recovery')
                      .map(([slug]) => slug)
                      .join(', '),
                    copy: true,
                  },
                ]}
              />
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
                Repair units
              </Button>
            )}
          </div>
        </div>
      )}

      {/* A recorded answer whose callback failed: parked intent, lane question
          of a running intent, or an answered review page alike. */}
      {resumeRequired && (
        <Alert
          tone="warning"
          title="Your answer was saved but the run did not continue"
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={resuming}
              disabled={readOnly || !canResume}
              onClick={() => void handleResume()}
            >
              <Play aria-hidden="true" />
              Resume run
            </Button>
          }
        >
          <AlertDescription>
            Resume re-sends the recorded answer. No decision is asked again.
          </AlertDescription>
        </Alert>
      )}

      {resumeNotice && (
        <Alert
          tone={resumeNotice.kind === 'expired' ? 'danger' : 'warning'}
          icon={resumeNotice.kind === 'expired' ? <XCircle /> : <TriangleAlert />}
          title={resumeNotice.title}
          action={
            <Button type="button" size="sm" variant="ghost" onClick={() => setResumeNotice(null)}>
              Dismiss
            </Button>
          }
        >
          <AlertDescription>{resumeNotice.message}</AlertDescription>
        </Alert>
      )}

      {/* DRAFT never renders here — it redirects to the compose page above. */}
      {reviewGate && reviewGate.status === 'pending' && reviewGate.kind !== 'validation' ? (
        // A question (or approval) gate reached through a /review link: the
        // stage is parked on a question, not on an approval, so it gets the
        // same gate card as the Work page — never the approve form.
        <Card className="border-agent-waiting/30">
          <CardContent className="space-y-3 py-4">
            <GateReviewIntro
              gate={reviewGate}
              native={native}
              stageName={displayStageName(
                reviewGate.stageInstanceId
                  ? stageNameOf(reviewGate.stageInstanceId)
                  : reviewGate.humanTaskId,
              )}
            />
            <GateCard
              gate={reviewGate}
              projectId={projectId}
              intentId={intentId}
              userName={userName}
              // Once answered, the gate is no longer this page's: back to the
              // intent, as StageReviewPanel does after a decision.
              onAnswer={async (gate, input) => {
                await answerGate(gate, input);
                navigate(workPath);
              }}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/space/${projectId}/intent/${intentId}`)}
            >
              Back to intent
            </Button>
          </CardContent>
        </Card>
      ) : reviewGate && reviewGate.status === 'pending' ? (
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
        // A warning, not an error: nothing failed. Somebody else answered, or
        // the run moved on, and a notification of the gate still leads here.
        <Alert
          tone="warning"
          title="This review is no longer pending"
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/space/${projectId}/intent/${intentId}`)}
            >
              Back to intent
            </Button>
          }
        >
          <AlertDescription>
            {reviewGate?.status === 'superseded'
              ? 'It was retired without an answer when the run was cancelled or rewound. The intent page shows where the work stands now.'
              : reviewGate
                ? `It was answered${reviewGate.answeredByName || reviewGate.answeredBy ? ` by ${reviewGate.answeredByName || reviewGate.answeredBy}` : ''}. The intent page shows where the work stands now.`
                : 'It may have been retired by a cancel or rewind, or it belongs to another intent run.'}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          {/* Pending human gates — tabs: one GateCard at a time */}
          {pendingGates.length > 0 && (
            <div id="pending-human-gates">
              <PendingQuestionsTabs
                gates={pendingGates}
                activeGateId={focusedGateId ?? requestedGateId ?? intent.pendingHumanTaskId}
                onSelectGate={setFocusedGateId}
                revealValidationSignal={revealValidationSignal}
                gateStageName={(gate) => {
                  // stageNameOf falls back to the raw instance id when the stage
                  // row is unknown — keep opaque ids out of the tab and tooltip.
                  const resolved = gate.stageInstanceId ? stageNameOf(gate.stageInstanceId) : null;
                  return resolved && resolved !== gate.stageInstanceId
                    ? humanizeStageId(resolved)
                    : null;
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
            </div>
          )}

          {/* A stalled run must not look live: the header pill says it stalled,
              so the pulsing progress card stays out. */}
          {pendingGates.length === 0 &&
            showsAgentProgress(intent, !noStageRowsYet) &&
            !fanoutActive &&
            !derived.stalled && <AgentProgressCard />}

          {/* Workspace setup indicator — init-ws creates no stage row, so without
              this the screen looks idle while repos clone + the anchor is created. */}
          {noStageRowsYet && isActive && !native && !derived.stalled && (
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

          <div id="intent-work-products">
            <WorkProductsSection detail={detail} gates={gates} />
          </div>
        </>
      )}

      {workspaceExport.dialogs}

      <AlertDialog
        open={confirmRepair}
        onOpenChange={(open) => !repairing && setConfirmRepair(open)}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocusAfterRepair}>
          <AlertDialogHeader>
            <AlertDialogTitle>Repair the stuck units?</AlertDialogTitle>
            <AlertDialogDescription>
              Finished units are kept. The unfinished units stop, their draft pull requests and
              in-progress documents are discarded, and they start again from the beginning of this
              round.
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
              {repairing ? 'Repairing…' : 'Repair units'}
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
