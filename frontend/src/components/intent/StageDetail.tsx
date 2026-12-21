import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { artifactReference } from '@/contexts/artifactContent';
import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { StatusPill } from '@/components/ui/status-pill';
import { TechnicalDetails } from '@/components/ui/technical-details';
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
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { useIntent, stageRowKey, type IntentStageRow } from '@/contexts/IntentContext';
import { stageDurations, useTick } from '@/components/intent/stageStyle';
import {
  SensorChips,
  latestSensorRuns,
  sensorNeedsAttention,
  summarizeSensorDetail,
} from '@/components/intent/SensorChips';
import { SensorDiagnostics } from '@/components/intent/SensorDiagnostics';
import {
  crossUnitFindingsNote,
  CrossUnitFindingsReport,
  crossUnitFindingEntries,
} from '@/components/intent/CrossUnitFindings';
import {
  ArrowDownRight,
  ArrowUpRight,
  FileText,
  Loader2,
  MessageCircleQuestion,
  RotateCcw,
  ScrollText,
  TriangleAlert,
} from 'lucide-react';
import { aggregateMetrics, summarizeCost, type CostSummary } from '@/lib/metricAggregation';
import { displayCli, displayStageName, humanizeSlug, stripCommonSuffix } from '@/lib/displayNames';
import { StageUsage } from '@/components/intent/UsageMetrics';
import { useReturnFocus } from '@/components/intent/useReturnFocus';
import { GATE_NOUN, GATE_VERB } from '@/components/intent/IntentOutcomeCallout';
import { ageLabel, deriveSensorStatus, getStatus } from '@/lib/statusModel';
import { describeFailure } from '@/lib/failureReasons';
import type { IntentArtifact, IntentGate, IntentMetric } from '@/services/intents';

const PRIMARY_ARTIFACT_COUNT = 6;

// Steering (docs/v2-steering.md): the run states a rewind may start from. A
// RUNNING stage cannot be interrupted — the API 409s; the button hides.
const REWINDABLE_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'WAITING', 'CANCELLED']);

export interface StageExecution {
  runtimeSamples: IntentMetric[];
  stageMetrics: Record<string, number>;
  stageCost: CostSummary | null;
  usedModels: string[];
  artifacts: IntentArtifact[];
  currentArtifacts: IntentArtifact[];
  supersededArtifacts: IntentArtifact[];
}

// What one stage instance recorded: its metric samples (tokens sum, gauges
// peak — see metricAggregation), the cost verdict, the models that actually
// ran (falling back to the planned one) and the documents it produced.
export function useStageExecution(row: IntentStageRow): StageExecution {
  const { detail, artifactsByStage } = useIntent();
  const instanceId = row.stageInstanceId;
  const runtimeSamples = useMemo(
    () =>
      instanceId
        ? (detail?.metrics ?? []).filter((sample) => sample.stageInstanceId === instanceId)
        : [],
    [detail?.metrics, instanceId],
  );
  const { stageMetrics, stageCost } = useMemo(
    () => ({
      stageMetrics: aggregateMetrics(runtimeSamples),
      stageCost: summarizeCost(runtimeSamples),
    }),
    [runtimeSamples],
  );
  const usedModels = useMemo(() => {
    const sampled = [
      ...new Set(
        runtimeSamples
          .map((sample) => sample.model ?? sample.cost?.model)
          .filter((model): model is string => !!model),
      ),
    ];
    return sampled.length > 0 ? sampled : row.resolvedModel ? [row.resolvedModel] : [];
  }, [row.resolvedModel, runtimeSamples]);
  const artifacts = useMemo(
    () => (instanceId ? (artifactsByStage.get(instanceId) ?? []) : []),
    [artifactsByStage, instanceId],
  );
  return {
    runtimeSamples,
    stageMetrics,
    stageCost,
    usedModels,
    artifacts,
    currentArtifacts: artifacts.filter((artifact) => !artifact.supersededAt),
    supersededArtifacts: artifacts.filter((artifact) => artifact.supersededAt),
  };
}

// What a stage's open gates ask for, as one noun: "question", "review", or
// "decision" when they differ.
function gateNoun(gates: IntentGate[]): 'question' | 'review' | 'decision' {
  const nouns = new Set(gates.map((gate) => GATE_NOUN[gate.kind]));
  return nouns.size === 1 ? [...nouns][0] : 'decision';
}

/**
 * "1 question waiting for you" — the one line a stage shows about its open
 * gates; "… waiting for an answer" for a reader who cannot answer them.
 */
export function openGateLine(gates: IntentGate[], canAnswer = true): string {
  return uiI18n.t('stageDetail.valueWaitingForValueNext', {
    value: uiI18n.t(`quantities.${gateNoun(gates)}`, { count: gates.length }),
    valueNext: canAnswer ? uiI18n.t('stageDetail.waitYou') : uiI18n.t('stageDetail.anAnswer'),
  });
}

// Closed gates are history: a count per outcome ("2 answered · 1 withdrawn"),
// never one pill per gate.
function closedGateLine(gates: IntentGate[]): string {
  const counts = new Map<string, number>();
  for (const gate of gates) {
    const label = getStatus('gate', gate.status).label.toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => `${count} ${label}`).join(' · ');
}

function artifactLabel(artifact: IntentArtifact): string {
  return artifact.title || humanizeSlug(artifact.artifactType ?? '') || artifact.id;
}

function DocumentList({
  artifacts,
  labels,
  onOpen,
  superseded = false,
}: {
  artifacts: IntentArtifact[];
  labels: string[];
  onOpen: (id: string) => void;
  superseded?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
      {artifacts.map((artifact, index) => (
        <li key={artifactReference(artifact)} className="min-w-0">
          <button
            type="button"
            onClick={() => onOpen(artifactReference(artifact))}
            className={cn(
              'flex min-h-8 w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs hover:bg-accent',
              superseded
                ? 'border-dashed bg-muted/30 text-muted-foreground'
                : 'bg-background/70 font-medium',
            )}
          >
            <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{labels[index]}</span>
            {superseded && (
              <span className="shrink-0 text-2xs font-normal text-muted-foreground">
                {t('artifactViewer.superseded')}
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

function RestartDialog({
  row,
  open,
  onOpenChange,
}: {
  row: IntentStageRow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { rewindIntent } = useIntent();
  const [guidance, setGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const returnFocus = useReturnFocus(open);
  const [error, setError] = useState<string | null>(null);
  const stageName = displayStageName(row.stageId);

  const close = (next: boolean) => {
    if (busy) return;
    if (!next) {
      setGuidance('');
      setError(null);
    }
    onOpenChange(next);
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await rewindIntent(row.stageId, guidance.trim() || undefined);
      setGuidance('');
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('stageDetail.theRestartWasRefused'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('intentOutcomeCallout.restartFrom')} {stageName}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {stageName} {t('stageDetail.andEveryStageAfterItWillRun')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor={`restart-guidance-${row.stageId}`} className="text-xs">
            {t('stageDetail.whatShouldChangeThisTimeOptional')}
          </Label>
          <Textarea
            id={`restart-guidance-${row.stageId}`}
            value={guidance}
            onChange={(e) => setGuidance(e.target.value)}
            placeholder={t('stageDetail.eGTheDesignTookAREST')}
            rows={3}
            className="text-sm"
            disabled={busy}
          />
          <p className="text-xs text-muted-foreground">
            {t('stageDetail.withoutANoteTheStageSimplyRuns')}
          </p>
        </div>
        {error && (
          <p role="alert" className="text-xs text-agent-error-fg">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('stageDetail.keepCurrentRun')}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              void confirm();
            }}
          >
            {busy ? (
              <span className="flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('stageDetail.restarting')}
              </span>
            ) : (
              t('stageDetail.restart')
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// Drill-down for one stage, shared by the list (inline expansion) and the
// graph (below-canvas panel). By default only what matters now: the open
// question with its action, the failure, recorded documents, execution usage,
// checks needing attention and the stage actions (output, retry, restart).
// One action away, under Details: the active/waiting time split, earlier
// questions as a count, runtime, planned wiring and the full check history.
export function StageDetail({
  row,
  durationInHeading = false,
}: {
  row: IntentStageRow;
  durationInHeading?: boolean;
}) {
  const { t } = useTranslation();
  const {
    projectId,
    intentId,
    detail,
    stageEdges,
    stageRows,
    gates,
    sensorsByStage,
    outputBuffers,
    setSelectedStageId,
    stageDetailsRequest,
    focusOutput,
    openArtifactPreview,
    rewindIntent,
    mayControlStage,
    gateAccess,
  } = useIntent();
  const { readOnly } = useSpacePermissions();
  useTick(row.state === 'RUNNING' || row.state === 'WAITING_FOR_HUMAN');

  const [restartOpen, setRestartOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [expandedArtifactInstance, setExpandedArtifactInstance] = useState<string | null>(null);
  const detailsRequestSeq =
    stageDetailsRequest?.rowKey === stageRowKey(row) ? stageDetailsRequest.seq : undefined;
  const canRewind =
    mayControlStage(row.stageId) &&
    row.planned &&
    REWINDABLE_STATUSES.has(detail?.intent.status ?? '') &&
    row.state !== 'PENDING' &&
    row.state !== 'SKIPPED';
  // One-click retry for a FAILED stage: same reset + relaunch as a rewind,
  // no guidance — the fastest path out of a transient failure.
  // Any writer may retry a FAILED run (recovery); otherwise retry is a
  // stage decision.
  const canRetry =
    row.state === 'FAILED' &&
    (canRewind ||
      (!readOnly &&
        row.planned &&
        detail?.intent.status === 'FAILED' &&
        detail.intent.failure?.code !== 'section_aborted' &&
        REWINDABLE_STATUSES.has(detail.intent.status)));

  const handleRetry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      await rewindIntent(row.stageId);
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : t('stageDetail.failedToRetry'));
    } finally {
      setRetrying(false);
    }
  };

  const dependsOn = useMemo(
    () => stageEdges.filter((e) => e.to === row.stageId),
    [stageEdges, row.stageId],
  );
  const produces = useMemo(
    () => [
      ...new Set(
        stageEdges
          .filter((e) => e.from === row.stageId && e.kind === 'data' && e.artifact)
          .map((e) => e.artifact as string),
      ),
    ],
    [stageEdges, row.stageId],
  );
  const groupedDeps = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const e of dependsOn) {
      if (!map.has(e.from)) map.set(e.from, []);
      if (e.kind === 'data' && e.artifact) map.get(e.from)!.push(e.artifact);
    }
    return map;
  }, [dependsOn]);

  const instanceId = row.stageInstanceId;
  const sensors = instanceId ? (sensorsByStage.get(instanceId) ?? []) : [];
  // Non-PASS latest verdicts with a terse explanation — surfaced inline (not
  // just in the chip tooltip) so an advisory miss like an intent-statement
  // "missing" is visible without hovering.
  const sensorFlags = latestSensorRuns(sensors)
    .filter(sensorNeedsAttention)
    .map((r) => ({ run: r, explain: summarizeSensorDetail(r.detail, r.result) }));
  // A unit lane's reviewer findings for other units, in full. Most lanes have no
  // validation gate, so the stage review never opens for them: this is where
  // the complete report is read (the timeline shows an excerpt).
  const crossUnitEntries = crossUnitFindingEntries(sensors);
  const {
    runtimeSamples,
    stageMetrics,
    stageCost,
    usedModels,
    currentArtifacts,
    supersededArtifacts,
  } = useStageExecution(row);
  const currentLabels = useMemo(
    () => stripCommonSuffix(currentArtifacts.map(artifactLabel)),
    [currentArtifacts],
  );
  const commonSuffixNote = useMemo(() => {
    const raw = currentArtifacts.map(artifactLabel);
    const stripped = raw.findIndex((label, index) => label !== currentLabels[index]);
    if (stripped < 0) return null;
    return raw[stripped].slice(currentLabels[stripped].length).replace(/^\s*[—–:-]\s*/, '');
  }, [currentArtifacts, currentLabels]);
  const artifactsExpanded = expandedArtifactInstance === instanceId;
  const visibleCount = artifactsExpanded
    ? currentArtifacts.length
    : Math.min(currentArtifacts.length, PRIMARY_ARTIFACT_COUNT);
  const hiddenArtifactCount = Math.max(0, currentArtifacts.length - PRIMARY_ARTIFACT_COUNT);
  const stageGates = instanceId ? gates.filter((g) => g.stageInstanceId === instanceId) : [];
  // Only an open gate is shown by default, as one line with its action; the
  // answered and withdrawn ones are history, counted under Details.
  const openGates = stageGates.filter((g) => g.status === 'pending');
  const closedGates = stageGates.filter((g) => g.status !== 'pending');
  const answerableGates = openGates.filter(
    (gate) => !readOnly && gateAccess(gate).access?.decide === true,
  );
  const nextGate = answerableGates[0] ?? openGates[0] ?? null;
  const canAnswer = answerableGates.length > 0;
  const workPath = `/space/${projectId}/intent/${intentId}`;
  const hasOutput = !!instanceId && !!outputBuffers.get(instanceId)?.trim();
  const durations = stageDurations(row);
  // One human duration, and only where the row heading does not already carry
  // it; the active/waiting split is under Details.
  const waitedFor = ageLabel(row.parkedAt ?? row.startedAt) || durations?.total;
  const waitingOn = nextGate
    ? {
        question: uiI18n.t('stageDetail.anAnswer'),
        review: uiI18n.t('stageDetail.aReview'),
        decision: uiI18n.t('stageDetail.aDecision'),
      }[gateNoun(openGates)]
    : null;
  const timing = !durations
    ? null
    : row.state === 'RUNNING'
      ? t('stageDetail.runningForTotal', { total: durations.total })
      : row.state === 'WAITING_FOR_HUMAN'
        ? uiI18n.t('stageDetail.waitingValueForWaitedFor', {
            value: waitingOn ? uiI18n.t('stageDetail.forValue', { value: waitingOn }) : '',
            waitedFor,
          })
        : t('stageDetail.tookTotal', { total: durations.total });
  const timeSplit = durations?.waiting
    ? uiI18n.t('stageDetail.totalInTotalActiveActiveWaitingWaiting', {
        total: durations.total,
        active: durations.active,
        waiting: durations.waiting,
      })
    : null;
  const hasPlan = groupedDeps.size > 0 || produces.length > 0;
  // Model, tokens and cost are history, not what the stage needs now.
  const hasUsage = runtimeSamples.length > 0 || usedModels.length > 0;
  const hasDetails =
    !!timeSplit ||
    closedGates.length > 0 ||
    hasUsage ||
    hasPlan ||
    sensors.length > 0 ||
    !!row.cli ||
    supersededArtifacts.length > 0;
  // Names what is inside, without counts: the numbers are one click away.
  const detailsSummary = [
    timeSplit ? t('stageDetail.timing') : null,
    closedGates.length > 0
      ? t('stageDetail.earlierValueS', {
          value: uiI18n.t(`quantities.${gateNoun(closedGates)}Label`, { count: 1 }),
        })
      : null,
    hasUsage ? t('stageDetail.usage') : null,
    row.cli ? t('settings.runtime') : null,
    hasPlan ? t('stageDetail.plannedInputsAndOutputs') : null,
    sensors.length > 0 ? t('stageDetail.checkHistory') : null,
    supersededArtifacts.length > 0 ? t('stageDetail.earlierVersions') : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const failure = row.runtimeError ? describeFailure(undefined, row.runtimeError) : null;
  const attemptRan = row.attempt > 1 && (row.startedAt !== null || row.state !== 'PENDING');

  return (
    <div className="space-y-3 rounded-b-md border border-t-0 bg-muted/20 px-3 py-3 text-sm">
      {nextGate && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-agent-waiting/30 bg-agent-waiting/[0.05] px-2.5 py-2">
          <p className="flex min-w-0 items-center gap-2 text-xs font-medium text-agent-waiting-fg">
            <MessageCircleQuestion aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            {openGateLine(canAnswer ? answerableGates : openGates, canAnswer)}
          </p>
          <Button asChild size="xs" variant={canAnswer ? 'default' : 'outline'}>
            {/* This stage's own gate: with two lanes waiting, the bare Work
                page would open whichever question it selects first. */}
            <Link to={`${workPath}/review/${encodeURIComponent(nextGate.humanTaskId)}`}>
              {canAnswer ? GATE_VERB[nextGate.kind] : t('intentOutcomeCallout.view')}
            </Link>
          </Button>
        </div>
      )}

      {((timing && !durationInHeading) || attemptRan || !row.planned) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {timing && !durationInHeading && <span>{timing}</span>}
          {attemptRan && (
            <span>
              {t('stageDetail.attempt')} {row.attempt}
            </span>
          )}
          {!row.planned && <span className="italic">{t('stageDetail.notInTheCompiledPlan')}</span>}
        </div>
      )}

      {failure && (
        <div className="space-y-1 rounded border border-agent-error/30 bg-agent-error/10 px-2.5 py-2 text-xs">
          <p className="font-medium text-agent-error-fg">{failure.sentence}</p>
          <TechnicalDetails
            items={[
              { label: t('nativeFailureDetails.error'), value: failure.technical, copy: true },
              ...(failure.code ? [{ label: t('graphTypes.code'), value: failure.code }] : []),
            ]}
          />
        </div>
      )}

      {currentArtifacts.length > 0 && (
        <section aria-label={t('stageDetail.recordedDocuments')} className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            {t('stageDetail.recordedDocuments')}
            {commonSuffixNote && (
              <span className="font-normal">
                {' '}
                {t('stageDetail.allAbout')} {commonSuffixNote}
              </span>
            )}
          </p>
          <DocumentList
            artifacts={currentArtifacts.slice(0, visibleCount)}
            labels={currentLabels.slice(0, visibleCount)}
            onOpen={openArtifactPreview}
          />
          {hiddenArtifactCount > 0 && (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-0 text-xs"
              aria-expanded={artifactsExpanded}
              onClick={() => setExpandedArtifactInstance(artifactsExpanded ? null : instanceId)}
            >
              {artifactsExpanded
                ? t('stageDetail.showFewerDocuments')
                : uiI18n.t('quantities.showMoreDocs', { count: hiddenArtifactCount })}
            </Button>
          )}
        </section>
      )}

      {sensorFlags.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            {t('stageDetail.checksNeedingAttention')}
          </p>
          <ul className="space-y-1 pt-0.5">
            {sensorFlags.map(({ run, explain }) => {
              const entry = getStatus('sensor', deriveSensorStatus(run));
              return (
                <li
                  key={run.sensorRunId}
                  className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs"
                >
                  <span className="font-medium">{humanizeSlug(run.sensorId)}</span>
                  <StatusPill kind="sensor" status={deriveSensorStatus(run)} hint />
                  {explain ? (
                    <span className="text-muted-foreground">{explain}</span>
                  ) : (
                    <span className="text-muted-foreground">{entry.help}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {(hasOutput || canRetry || canRewind) && (
        <div className="flex flex-wrap items-center gap-2">
          {hasOutput && (
            <Button size="xs" variant="outline" onClick={() => focusOutput(instanceId)}>
              <ScrollText aria-hidden="true" />
              {t('stageDetail.viewOutput')}
            </Button>
          )}
          {canRetry && (
            <Button
              size="xs"
              variant="outline"
              disabled={retrying}
              loading={retrying}
              onClick={handleRetry}
            >
              {!retrying && <RotateCcw aria-hidden="true" />}
              {retrying ? t('stageDetail.retrying') : t('stageDetail.retryStage')}
            </Button>
          )}
          {canRewind && (
            <Button
              size="xs"
              variant={canRetry ? 'ghost' : 'outline'}
              disabled={retrying}
              onClick={() => setRestartOpen(true)}
            >
              <RotateCcw aria-hidden="true" />
              {t('intentOutcomeCallout.restartFromThisStage')}
            </Button>
          )}
        </div>
      )}

      {retryError && (
        <p role="alert" className="text-xs text-agent-error-fg">
          {retryError}
        </p>
      )}

      {canRewind && <RestartDialog row={row} open={restartOpen} onOpenChange={setRestartOpen} />}

      {hasDetails && (
        <Disclosure
          key={detailsRequestSeq}
          title={t('wizard.details')}
          defaultOpen={detailsRequestSeq !== undefined}
          summary={<span className="hidden sm:inline">{detailsSummary}</span>}
          variant="row"
          className="rounded-md border"
          contentClassName="space-y-3"
        >
          {timeSplit && (
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('stageDetail.timing')}</p>
              <p className="text-xs">{timeSplit}</p>
            </div>
          )}

          {closedGates.length > 0 && (
            <div>
              <p className="text-xs font-medium text-muted-foreground">
                {t('stageDetail.earlierValueS', {
                  value: uiI18n.t(`quantities.${gateNoun(closedGates)}Label`, { count: 1 }),
                })}
              </p>
              <p className="text-xs">{closedGateLine(closedGates)}</p>
            </div>
          )}

          {hasUsage && (
            <section aria-label={t('stageDetail.recordedExecution')} className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                {t('stageDetail.recordedExecution')}
              </p>
              <StageUsage models={usedModels} metrics={stageMetrics} cost={stageCost} />
            </section>
          )}

          {row.cli && (
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t('settings.runtime')}</p>
              <p className="break-words text-xs">{displayCli(row.cli)}</p>
            </div>
          )}

          {hasPlan && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {groupedDeps.size > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
                    <ArrowDownRight aria-hidden="true" className="h-3 w-3" />
                    {t('stageDetail.plannedInputs')}
                  </div>
                  <ul className="space-y-1.5">
                    {[...groupedDeps.entries()].map(([stageFrom, artifactNames]) => (
                      <li key={stageFrom} className="text-xs">
                        <button
                          type="button"
                          onClick={() => {
                            const matchingRow = stageRows.find((r) => r.stageId === stageFrom);
                            setSelectedStageId(matchingRow ? stageRowKey(matchingRow) : stageFrom);
                          }}
                          className="font-medium text-foreground underline-offset-4 hover:underline"
                        >
                          {displayStageName(stageFrom)}
                        </button>
                        {artifactNames.length > 0 && (
                          <span className="text-muted-foreground">
                            {' — '}
                            {artifactNames.map(humanizeSlug).join(', ')}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {produces.length > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
                    <ArrowUpRight aria-hidden="true" className="h-3 w-3" />
                    {t('stageDetail.plannedOutputs')}
                  </div>
                  <ul className="space-y-1">
                    {produces.map((artifactName) => (
                      <li key={artifactName} className="text-xs text-muted-foreground">
                        {humanizeSlug(artifactName)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {sensors.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {t('stageDetail.checkHistoryRecordedSensorRuns')}
              </p>
              <SensorChips runs={sensors} />
              {sensors.map((run) => (
                <SensorDiagnostics
                  key={run.sensorRunId}
                  detail={run.detail}
                  sensorId={run.sensorId}
                />
              ))}
            </div>
          )}

          {supersededArtifacts.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {t('stageDetail.supersededDocumentHistory')}
              </p>
              <DocumentList
                artifacts={supersededArtifacts}
                labels={stripCommonSuffix(supersededArtifacts.map(artifactLabel))}
                onOpen={openArtifactPreview}
                superseded
              />
            </div>
          )}
        </Disclosure>
      )}

      {crossUnitEntries.length > 0 && (
        <section
          aria-label={t('stageDetail.findingsForOtherUnits')}
          className="space-y-1.5 rounded-md border border-agent-waiting/30 p-2"
        >
          <div className="flex items-center gap-2">
            <TriangleAlert className="h-3.5 w-3.5 text-agent-waiting" />
            <p className="text-xs font-medium">{t('stageDetail.findingsForOtherUnits')}</p>
            <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
              {t('stageDetail.advisory')}
            </Badge>
          </div>
          <p className="text-[11px] text-muted-foreground">{crossUnitFindingsNote()}</p>
          <CrossUnitFindingsReport entries={crossUnitEntries} />
        </section>
      )}
    </div>
  );
}
