import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useIntent } from '@/contexts/IntentContext';
import {
  intentsService,
  type Intent,
  type IntentDetail,
  type IntentGate,
} from '@/services/intents';
import { aidlcReleasesService } from '@/services/aidlcReleases';
import { aggregateMetrics, summarizeCost } from '@/lib/metricAggregation';
import { totalTokens } from '@/lib/format';
import { displayStageName } from '@/lib/displayNames';
import { formatDuration } from '@/components/intent/stageStyle';
import { deriveIntentStatus } from '@/lib/statusModel';
import { UsageMetrics } from '@/components/intent/UsageMetrics';
import { IntentStageList } from '@/components/intent/IntentStageList';
import { IntentOutcomeCallout } from '@/components/intent/IntentOutcomeCallout';
import { IntentPageHeader } from '@/components/intent/IntentPageHeader';
import {
  nativeResumeAvailable,
  reshapeDisabledReason,
  resumeOrExplain,
  VIEW_ONLY_REASON,
  type ResumeNotice,
} from '@/lib/intentActions';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { IntentActionsMenu } from '@/components/intent/IntentActionsMenu';
import { IntentConfigurationDialog } from '@/components/intent/IntentConfigurationDialog';
import { RecomposePanel } from '@/components/intent/RecomposePanel';
import { useWorkspaceExport } from '@/components/intent/useWorkspaceExport';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { getCachedIntentSummary, useProjectCache } from '@/hooks/useProjectsCache';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { EmptyState, ErrorState } from '@/components/ui/empty-state';
import { IntentNotFoundState } from '@/components/intent/IntentNotFoundState';
import { NativeFailureDetails } from '@/components/intent/NativeFailureDetails';
import { isNativeIntent, showsStageViews } from '@/lib/nativeIntent';
import { Skeleton } from '@/components/ui/skeleton';

// Display-only rewrite of `prompt`: the Overview announces the decision, the
// review screen carries the gate's full text and artifact list.
function summarizeReviewGates(detail: IntentDetail, gates: IntentGate[]): IntentGate[] {
  let changed = false;
  const next = gates.map((gate) => {
    if (gate.kind !== 'validation' || gate.status !== 'pending') return gate;
    const stage = detail.stages.find((s) => s.stageInstanceId === gate.stageInstanceId);
    const artifacts = gate.stageInstanceId
      ? detail.artifacts.filter(
          (a) => a.createdByStageInstanceId === gate.stageInstanceId && !a.supersededAt,
        ).length
      : 0;
    const summary = [
      stage?.stageId ? `Review ${displayStageName(stage.stageId)}` : 'Review required',
      artifacts > 0 ? `${artifacts} artifact${artifacts === 1 ? '' : 's'}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    changed = true;
    return { ...gate, prompt: summary };
  });
  return changed ? next : gates;
}

// Legacy `failureReason` ("stage_failed: <stage>: <code>: <detail>") is the only
// place some runs name the failed stage; `failure.message` alone loses it.
function withStageFailure(detail: IntentDetail): IntentDetail {
  const { failure, failureReason } = detail.intent;
  if (!failureReason?.startsWith('stage_failed: ')) return detail;
  if (failure?.message?.startsWith('stage_failed: ')) return detail;
  return {
    ...detail,
    intent: {
      ...detail.intent,
      failure: { code: failure?.code ?? 'stage_failed', message: failureReason },
    },
  };
}

const TERMINAL: ReadonlySet<Intent['status']> = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

// The actions of the page that start a run again; one runs at a time.
type RunActionKind = 'restart' | 'resume' | 'startOver';

function BodySkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton label="Loading intent" className="h-28 rounded-lg" />
      <Skeleton className="h-16 rounded-lg" />
      <Skeleton className="h-64 rounded-lg" />
    </div>
  );
}

// The route element survives a switch to another intent: keyed by intentId, the
// page starts clean, and a pending action or error of the previous intent never
// lands on the next one.
export default function IntentObservabilityPage() {
  const { intentId } = useIntent();
  return <IntentOverview key={intentId} />;
}

// Whether Overview offers to start the intent again. A platform intent
// replays its workflow when it failed before a stage did, or when its hand-off
// was never picked up; a stage that failed is restarted from instead. A native
// intent has no workflow to replay: its run is resumed.
function startAgainAvailable(intent: Intent, stalled: boolean, hasFailedStage: boolean): boolean {
  if (isNativeIntent(intent)) return nativeResumeAvailable(intent, stalled);
  return (
    (intent.status === 'FAILED' && !hasFailedStage) || (intent.status === 'CREATED' && stalled)
  );
}

function IntentOverview() {
  const {
    projectId,
    intentId,
    detail,
    stageRows,
    gates,
    loading,
    error,
    notFound,
    reload,
    cancelIntent,
    deleteIntent,
    rewindIntent,
    resumeIntent,
    lastActivityAt,
    initializationPhasePaths,
    gateAccess,
    mayControlStage,
    firstNonAutomaticStageId,
  } = useIntent();
  const navigate = useNavigate();
  const [retryingLoad, setRetryingLoad] = useState(false);
  const { project } = useProjectCache(projectId);
  const { readOnly, canManage } = useSpacePermissions();

  const canDelete = canManage ?? project?.userRole === 'owner';
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [reshapeOpen, setReshapeOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<RunActionKind | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resumeNotice, setResumeNotice] = useState<ResumeNotice | null>(null);

  const spacePath = `/space/${projectId}`;
  const workPath = `/space/${projectId}/intent/${intentId}`;
  const newVersionPath = `/space/${projectId}/intent/new?fromIntent=${encodeURIComponent(intentId)}`;
  const [pinningEnabled, setPinningEnabled] = useState(false);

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

  const workspaceExport = useWorkspaceExport({
    projectId,
    intentId,
    intent: detail?.intent ?? { status: 'CREATED', agentCli: null },
    projectName: project?.name,
    onError: setActionError,
  });

  const retryLoad = async () => {
    setRetryingLoad(true);
    try {
      await reload();
    } finally {
      setRetryingLoad(false);
    }
  };

  const reportFailure = (err: unknown, fallback: string) => {
    setActionError(err instanceof Error ? err.message : fallback);
  };

  const handleCancel = async () => {
    setActionError(null);
    try {
      await cancelIntent();
    } catch (err) {
      reportFailure(err, 'Failed to cancel intent');
      throw err;
    }
  };

  const handleDelete = async () => {
    setActionError(null);
    try {
      await deleteIntent();
      navigate(spacePath);
    } catch (err) {
      reportFailure(err, 'Failed to delete intent');
      throw err;
    }
  };

  const runAction = async (
    kind: RunActionKind,
    action: () => Promise<void>,
    fallback = kind === 'resume' ? 'Failed to resume the run' : 'Failed to restart',
  ) => {
    setPendingAction(kind);
    setActionError(null);
    setResumeNotice(null);
    try {
      await action();
    } catch (err) {
      reportFailure(err, fallback);
    } finally {
      setPendingAction(null);
    }
  };

  // A native intent that failed or was cancelled: its workspace is emptied and
  // set up again. Confirmed by the dialog of the menu or of the failure line.
  const handleStartOver = () =>
    runAction(
      'startOver',
      async () => {
        await intentsService.start(projectId, intentId, { startOver: true });
        await reload();
      },
      'Failed to start the intent over',
    );

  const failedStage = useMemo(
    () =>
      detail?.intent.status === 'FAILED'
        ? (stageRows.find((row) => row.planned && row.state === 'FAILED') ?? null)
        : null,
    [detail?.intent.status, stageRows],
  );

  const calloutDetail = useMemo(() => {
    if (!detail) return null;
    const shown = summarizeReviewGates(detail, gates);
    const base = shown === detail.gates ? detail : { ...detail, gates: shown };
    return detail.intent.status === 'FAILED' ? withStageFailure(base) : base;
  }, [detail, gates]);

  const { totals, cost, stageTokens } = useMemo(() => {
    if (!detail || detail.metrics.length === 0) {
      return { totals: {}, cost: null, stageTokens: null };
    }
    const attributed = detail.metrics.filter((m) => m.stageInstanceId);
    const perStage = aggregateMetrics(attributed);
    return {
      totals: aggregateMetrics(detail.metrics),
      cost: summarizeCost(detail.metrics),
      stageTokens: attributed.some((m) => m.incomplete)
        ? null
        : totalTokens({ input: perStage.tokensInput, output: perStage.tokensOutput }),
    };
  }, [detail]);

  const wallTime = useMemo(() => {
    if (!detail) return null;
    const started = detail.intent.orchestratorStartedAt ?? detail.stages[0]?.startedAt ?? null;
    const ended = TERMINAL.has(detail.intent.status) ? detail.intent.completedAt : null;
    return formatDuration(started, ended);
  }, [detail]);

  const stagesRun = useMemo(() => {
    // A skipped stage did not run: it counts in neither figure.
    const planned = stageRows.filter(
      (row) =>
        row.planned && row.state !== 'SKIPPED' && !initializationPhasePaths.has(row.phase ?? ''),
    );
    if (planned.length === 0) return null;
    const done = planned.filter((row) => row.state === 'SUCCEEDED');
    return { done: done.length, total: planned.length };
  }, [initializationPhasePaths, stageRows]);

  if (loading && !detail) {
    const cached = getCachedIntentSummary(projectId, intentId);
    return (
      <div className="relative h-full overflow-y-auto">
        <div className="flex flex-col gap-6">
          {cached ? (
            <IntentPageHeader intent={cached} />
          ) : (
            <Skeleton label="Loading intent" className="h-9 w-72 rounded-md" />
          )}
          <BodySkeleton />
        </div>
      </div>
    );
  }

  if (notFound && !detail) {
    return <IntentNotFoundState spacePath={spacePath} />;
  }

  const backToSpace = (
    <Button asChild variant="outline" size="sm">
      <Link to={spacePath}>Back to space</Link>
    </Button>
  );

  if (error && !detail) {
    return (
      <ErrorState
        headingLevel={1}
        className="mx-auto mt-8 w-full max-w-lg"
        title="Couldn't load this intent"
        description="The intent could not be retrieved. Check your connection and try again."
        onRetry={() => void retryLoad()}
        retrying={retryingLoad}
        secondaryAction={backToSpace}
      />
    );
  }

  if (!detail || !calloutDetail) {
    return (
      <EmptyState
        headingLevel={1}
        className="mx-auto mt-8 w-full max-w-lg"
        title="Intent not found"
        description="This intent may have been removed, or you may no longer have access to it."
        action={backToSpace}
      />
    );
  }

  const intent = detail.intent;
  // A native intent has no workflow. Its plan and its stage rows are what its
  // run reported: without a plan the views of stages are left out, and nothing
  // waits for one. The action that looks for a delivery it does not make yet
  // is left out too, and where a platform intent is restarted, its run is
  // resumed.
  const native = isNativeIntent(intent);
  const stageViews = showsStageViews(detail);
  const derived = deriveIntentStatus(intent, { lastActivityAt, gates });
  const mayStartAgain = startAgainAvailable(intent, derived.stalled, Boolean(failedStage));
  const viewOnlyReason = readOnly ? VIEW_ONLY_REASON : undefined;
  const reshapeBlockedReason = viewOnlyReason ?? reshapeDisabledReason(intent);
  const canReshape = reshapeBlockedReason === undefined;

  // Recovery replays saved work for any writer. Undoing a human abort and
  // cancelling a run are decisions, so they still require stage permission.
  const recoveryStageId = failedStage?.stageId ?? intent.currentStage;
  const mayRecover =
    intent.failure?.code !== 'section_aborted' ||
    !recoveryStageId ||
    mayControlStage(recoveryStageId);
  const activeStages = detail.stages.filter((stage) =>
    ['RUNNING', 'WAITING_FOR_HUMAN'].includes(stage.state),
  );
  const canCancel =
    !readOnly &&
    (activeStages.length
      ? activeStages.every((stage) => mayControlStage(stage.stageId))
      : mayControlStage(intent.currentStage ?? firstNonAutomaticStageId));
  // One action of the line runs at a time, and a viewer starts none.
  const actionsDisabled = readOnly || pendingAction !== null;
  const recoveryDisabled = actionsDisabled || !mayRecover;
  const outcomeActions = {
    restartFromStage: failedStage
      ? {
          stageId: failedStage.stageId,
          pending: pendingAction === 'restart',
          disabled: recoveryDisabled,
          onClick: () => void runAction('restart', () => rewindIntent(failedStage.stageId)),
        }
      : undefined,
    // The same request for both: it restarts the workflow of a platform intent
    // and resumes the run of a native one.
    startAgain: mayStartAgain
      ? {
          pending: pendingAction === 'restart',
          disabled: recoveryDisabled,
          onClick: () =>
            void runAction(
              'restart',
              async () => {
                await intentsService.start(projectId, intentId);
                await reload();
              },
              native ? 'Failed to resume the run' : undefined,
            ),
        }
      : undefined,
    // The line shows it in the place of "Resume" where a resume fails again.
    startOver: {
      pending: pendingAction === 'startOver',
      disabled: recoveryDisabled,
      onClick: () => void handleStartOver(),
    },
    resume: {
      pending: pendingAction === 'resume',
      disabled: actionsDisabled,
      onClick: () =>
        void runAction('resume', async () =>
          setResumeNotice(await resumeOrExplain(resumeIntent, reload)),
        ),
    },
    checkDelivery: native ? undefined : { onClick: () => navigate(workPath) },
  };

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="flex flex-col gap-6">
        {error && (
          <Alert
            tone="danger"
            live
            title="Couldn't refresh this intent"
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => void retryLoad()}
                loading={retryingLoad}
              >
                Retry
              </Button>
            }
          >
            <AlertDescription>The information shown may be out of date.</AlertDescription>
          </Alert>
        )}

        <IntentPageHeader
          intent={intent}
          lastActivityAt={lastActivityAt}
          gates={gates}
          stages={detail.stages}
          actions={
            // Same arrangement and items as the Work header.
            <>
              <DiscussButton entityType="intent" entityTitle={intent.title || 'Intent'} />
              <IntentActionsMenu
                intent={intent}
                onConfiguration={() => setConfigurationOpen(true)}
                onReshape={() => setReshapeOpen(true)}
                reshapeDisabledReason={reshapeBlockedReason}
                onExport={workspaceExport.open}
                exportDisabledReason={workspaceExport.disabledReason}
                onAudit={() => navigate(`${workPath}/audit`)}
                onNewVersion={pinningEnabled ? () => navigate(newVersionPath) : undefined}
                onCancel={canCancel ? handleCancel : undefined}
                onDelete={canDelete ? handleDelete : undefined}
                onStartOver={handleStartOver}
                startOverDisabledReason={viewOnlyReason}
                metrics={detail.metrics}
              />
            </>
          }
        />

        {actionError && <Alert tone="danger" live title={actionError} />}
        {resumeNotice && (
          <Alert
            tone={resumeNotice.kind === 'expired' ? 'danger' : 'warning'}
            live
            title={resumeNotice.title}
          >
            <AlertDescription>{resumeNotice.message}</AlertDescription>
          </Alert>
        )}

        <IntentOutcomeCallout
          detail={calloutDetail}
          lastActivityAt={lastActivityAt}
          links={{
            details: workPath,
            compose: `${workPath}/compose`,
            // The Work page's review route shows this very gate, whatever its kind.
            gate: (gate) => `${workPath}/review/${encodeURIComponent(gate.humanTaskId)}`,
          }}
          // GateCard's rule: a viewer or a member without the decision cannot answer.
          canAnswer={(gate) => !readOnly && gateAccess(gate).access?.decide === true}
          actions={outcomeActions}
        />

        {/* The stage list holds the recorded reason of a failed stage. A stage
            of a native intent records none, so its reason goes below the line
            above. */}
        <NativeFailureDetails intent={intent} />

        {stageViews && (
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">Execution progress</CardTitle>
            </CardHeader>
            <CardContent>
              <IntentStageList />
            </CardContent>
          </Card>
        )}

        {detail.metrics.length > 0 && (
          <Card className="w-full">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Run cost and usage</CardTitle>
            </CardHeader>
            <CardContent className="w-full">
              <UsageMetrics
                key={intentId}
                metrics={totals}
                cost={cost}
                wallTime={wallTime}
                stagesRun={stageViews ? stagesRun : undefined}
                stageTokens={stageTokens}
                incomplete={detail.metrics.some((metric) => metric.incomplete)}
                compact
              />
            </CardContent>
          </Card>
        )}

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
        {workspaceExport.dialogs}
      </div>
    </div>
  );
}
