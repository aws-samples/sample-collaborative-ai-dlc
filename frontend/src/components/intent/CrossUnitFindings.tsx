import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { formatTimelineTimestamp } from '@/lib/timeAgo';
import { cn } from '@/lib/utils';
import type { IntentActivityEvent, IntentSensorRun } from '@/services/intents';

// Findings a unit lane's reviewer recorded for other units or a shared contract.
// The sensor run holds the complete report; the timeline event carries only a
// bounded excerpt. Shown wherever the lane's review is read: the stage review
// (when the stage has a validation gate), the stage details and the timeline.

// Most-recent-first, stable. A run whose timestamp is missing or unparseable
// (Date.parse → NaN) is treated as older than any parseable run and sinks to
// the bottom; equal times (or two unparseable runs) keep their input order via
// an index tie-break. Returns a new array; never mutates the input; never
// throws. (FR1.1, FR1.2, NFR3 / R-01)
export function orderReviewerRuns(runs: IntentSensorRun[]): IntentSensorRun[] {
  return runs
    .map((run, index) => ({ run, index, parsed: Date.parse(run.timestamp) }))
    .toSorted((a, b) => {
      const aNaN = Number.isNaN(a.parsed);
      const bNaN = Number.isNaN(b.parsed);
      if (aNaN && bNaN) return a.index - b.index;
      if (aNaN) return 1;
      if (bNaN) return -1;
      if (a.parsed !== b.parsed) return b.parsed - a.parsed;
      return a.index - b.index;
    })
    .map((entry) => entry.run);
}

// A unit-lane reviewer's findings owned by other units or a shared contract,
// trimmed; null when the run recorded none.
export function reviewerRunCrossUnitFindings(run: IntentSensorRun): string | null {
  const value = run.detail?.crossUnitFindings;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export interface CrossUnitFindingsEntry {
  run: IntentSensorRun;
  findings: string;
}

// The reviewer runs among `runs` that recorded findings for other units, newest
// first, with their complete report.
export function crossUnitFindingEntries(runs: IntentSensorRun[]): CrossUnitFindingsEntry[] {
  return orderReviewerRuns(runs.filter((run) => run.sensorId.startsWith('reviewer:'))).flatMap(
    (run) => {
      const findings = reviewerRunCrossUnitFindings(run);
      return findings ? [{ run, findings }] : [];
    },
  );
}

// The complete report behind a `v2.review.cross_unit` timeline event: the same
// stage instance (and lane), the event's reviewer when it names one, and the
// newest such run recorded no later than the event (the run is written first).
// Falls back to the newest matching run when no timestamp places it; null when
// the event is of another type or no run recorded findings.
export function crossUnitReportForEvent(
  event: IntentActivityEvent,
  runs: IntentSensorRun[],
): string | null {
  if (event.type !== 'v2.review.cross_unit' || !event.stageInstanceId) return null;
  const entries = crossUnitFindingEntries(
    runs.filter(
      (run) =>
        run.stageInstanceId === event.stageInstanceId &&
        (!event.unitSlug || !run.unitSlug || run.unitSlug === event.unitSlug) &&
        (!event.actor || run.sensorId === `reviewer:${event.actor}`),
    ),
  );
  if (entries.length === 0) return null;
  const eventTime = Date.parse(event.timestamp);
  const placed = Number.isNaN(eventTime)
    ? undefined
    : entries.find(({ run }) => {
        const runTime = Date.parse(run.timestamp);
        return !Number.isNaN(runTime) && runTime <= eventTime;
      });
  return (placed ?? entries[0]).findings;
}

// The complete report of each run, newest first.
export function CrossUnitFindingsReport({
  entries,
  className,
}: {
  entries: CrossUnitFindingsEntry[];
  className?: string;
}) {
  return (
    <div className={cn('space-y-2 text-sm', className)}>
      {entries.map(({ run, findings }) => {
        const timeLabel = Number.isFinite(Date.parse(run.timestamp))
          ? formatTimelineTimestamp(run.timestamp)
          : null;
        return (
          <div
            key={run.sensorRunId}
            className="rounded-md border p-2"
            data-testid={`cross-unit-run-${run.sensorRunId}`}
          >
            <div className="flex flex-wrap items-center gap-2 pb-2">
              {timeLabel && <span className="text-xs text-muted-foreground">{timeLabel}</span>}
              <span className="text-xs text-muted-foreground">{run.sensorId}</span>
            </div>
            <div className="prose prose-sm max-w-none dark:prose-invert">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{findings}</ReactMarkdown>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export const CROSS_UNIT_FINDINGS_NOTE =
  'The reviewer judged this unit only on what its author may change. These findings belong to other units or a shared contract: they are not counted towards the verdict and were not sent to the author.';
