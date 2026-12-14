import { INTENT_OUTPUT_KEY, useIntent, useVisibleOutputPanes } from '@/contexts/IntentContext';
import { formatDuration, useTick } from '@/components/intent/stageStyle';
import { WaitingCard } from '@/components/intent/WaitingCard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { latestProgressLine } from '@/components/agent-output/AgentOutputTranscript';
import { displayStageName } from '@/lib/displayNames';
import { isNativeIntent } from '@/lib/nativeIntent';
import { statusLabel as registryStatusLabel } from '@/lib/statusModel';
import type { Intent, IntentActivityEvent, IntentDetail } from '@/services/intents';

// What the engine records while it prepares the workspace of a native intent:
// the checkout of its repositories, and the install of its methodology.
const isPrepareEvent = (event: IntentActivityEvent) =>
  event.type.startsWith('v2.workspace.') || event.type === 'v2.native.installed';

// A native intent prepares its workspace before its agent runs, which takes a
// minute or two, and Work shows the card meanwhile. The card then uses the
// word of the header pill, and quotes the newest step of the preparation as
// the engine recorded it. Null in every other state.
function preparingWorkspace(detail: IntentDetail | null): { label: string; line: string } | null {
  if (!isNativeIntent(detail?.intent) || detail?.intent.status !== 'CREATED') return null;
  return {
    label: registryStatusLabel('intent', 'CREATED'),
    line: detail.events.findLast(isPrepareEvent)?.summary ?? 'Preparing the workspace…',
  };
}

// The stage instance whose output the card quotes and opens, null for the
// output of the run. A platform intent prints into the pane of the stage that
// runs. A native intent prints into one pane whatever stage runs: its stage
// rows hold no output.
function outputInstanceOf(
  intent: Pick<Intent, 'engine'> | undefined,
  runningRow: { stageInstanceId: string | null } | undefined,
): string | null {
  return isNativeIntent(intent) ? null : (runningRow?.stageInstanceId ?? null);
}

// ---------------------------------------------------------------------------
// Live progress card — calm "agent working" presence while running with no
// pending questions. Replaces itself when questions arrive (mutually exclusive).
// ---------------------------------------------------------------------------

export function AgentProgressCard() {
  const {
    detail,
    stageRows,
    stageNameOf,
    phaseNameOf,
    gates,
    outputRows,
    outputVersion,
    focusOutput,
    rewindIntent,
    mayControlStage,
  } = useIntent();
  const intent = detail?.intent;
  const isRunning = intent?.status === 'RUNNING';
  const isWaiting = intent?.status === 'WAITING';
  const preparing = preparingWorkspace(detail);

  const runningRow = stageRows.findLast((s) => s.state === 'RUNNING' && s.stageInstanceId);
  const parkedRow = stageRows.findLast((s) => s.state === 'WAITING_FOR_HUMAN' && s.stageInstanceId);
  const activePendingGate =
    gates.find((g) => g.status === 'pending' && g.humanTaskId === intent?.pendingHumanTaskId) ??
    gates.findLast((g) => g.status === 'pending') ??
    null;
  const lifecycleStageInstanceId =
    runningRow?.stageInstanceId ?? parkedRow?.stageInstanceId ?? null;
  const lifecycleEvent =
    detail?.events
      .toReversed()
      .find(
        (ev) =>
          [
            'v2.stage.resuming',
            'v2.workspace.restoring',
            'v2.workspace.restored',
            'v2.stage.resumed',
            'v2.stage.running',
          ].includes(ev.type) &&
          (!lifecycleStageInstanceId ||
            !ev.stageInstanceId ||
            ev.stageInstanceId === lifecycleStageInstanceId),
      ) ?? null;
  // Engine summaries name the stage by id ("Stage requirements-analysis running").
  const lifecycleSummary =
    lifecycleEvent?.summary?.replace(
      /^Stage ([\w.-]+)/,
      (_match, stageId: string) => `Stage ${displayStageName(stageId)}`,
    ) ?? null;
  const outputInstanceId = outputInstanceOf(intent, runningRow);
  const bufferKey = outputInstanceId ?? INTENT_OUTPUT_KEY;

  useTick(isRunning ?? false);

  useVisibleOutputPanes(isRunning ? [bufferKey] : []);

  void outputVersion;

  // Nothing a run printed belongs to the preparation of its workspace.
  const lastLine = preparing ? null : latestProgressLine(outputRows.get(bufferKey) ?? []);

  const elapsed = runningRow?.startedAt ? formatDuration(runningRow.startedAt) : null;
  const stageName = runningRow?.stageInstanceId
    ? displayStageName(stageNameOf(runningRow.stageInstanceId))
    : null;
  const phaseName = runningRow?.phase ? phaseNameOf(runningRow.phase) : null;
  const statusLabel =
    preparing?.label ?? (isWaiting && !activePendingGate ? 'Resuming' : 'Running');
  // A native run records no stage event to quote. Until its agent prints, its
  // workspace is being prepared or the agent is starting.
  const statusSummary =
    preparing?.line ??
    lifecycleSummary ??
    (isWaiting && !activePendingGate
      ? 'Resuming agent session...'
      : isRunning && isNativeIntent(intent)
        ? 'Starting the agent…'
        : null);

  if (isWaiting && activePendingGate) {
    return (
      <WaitingCard
        intent={intent}
        gates={gates}
        stageRows={stageRows}
        stageNameOf={stageNameOf}
        mayControlStage={mayControlStage}
        rewindIntent={rewindIntent}
      />
    );
  }

  return (
    <div className="relative overflow-hidden rounded-lg border border-agent-running/30 bg-agent-running/[0.04]">
      <div className="absolute inset-x-0 top-0 h-0.5 overflow-hidden">
        <div className="h-full w-1/2 bg-gradient-to-r from-transparent via-agent-running/60 to-transparent animate-shimmer" />
      </div>
      <div className="flex items-start gap-3 border-l-2 border-agent-running px-4 py-3">
        <span className="relative mt-1 flex h-2 w-2 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-agent-running opacity-75" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-agent-running" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{statusLabel}</span>
            {stageName && <span className="text-xs text-muted-foreground">{stageName}</span>}
            {phaseName && (
              <Badge variant="outline" size="sm">
                {phaseName}
              </Badge>
            )}
            {elapsed && <span className="text-xs text-muted-foreground/70">{elapsed}</span>}
          </div>
          {lastLine && (
            <p className="mt-1 line-clamp-2 break-words text-xs text-muted-foreground">
              {lastLine}
            </p>
          )}
          {!lastLine && statusSummary && (
            <p className="mt-1 text-xs text-muted-foreground">{statusSummary}</p>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 text-xs"
          onClick={() => focusOutput(outputInstanceId)}
        >
          View live output
        </Button>
      </div>
    </div>
  );
}
