import { useId, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Ban,
  CircleCheck,
  FileClock,
  History,
  SearchAlert,
  SearchCheck,
  TriangleAlert,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import type { IntentArtifact, IntentGate, IntentSensorRun } from '@/services/intents';
import {
  CROSS_UNIT_FINDINGS_NOTE,
  CrossUnitFindingsReport,
  crossUnitFindingEntries,
} from '@/components/intent/CrossUnitFindings';
import {
  loopBackOffer,
  reviewerName,
  reviewerRunReady,
  reviewerVerdictLabel,
  type PreviousRound,
} from '@/components/intent/stageReviewModel';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Disclosure } from '@/components/ui/disclosure';
import { RelativeTime } from '@/components/ui/relative-time';
import { displayStageName } from '@/lib/displayNames';
import { formatRelative } from '@/lib/timeAgo';
import { cn } from '@/lib/utils';

// The first thing a reviewer reads: whether anything was flagged, worst first.
// A point that needs attention shows its substance (the finding, the
// reviewer's report); a check that passed is one line with its report folded
// away. Nothing here is a control: decisions live in the Decision section.

type Tone = 'danger' | 'warning' | 'success' | 'neutral';

const TONE_TEXT: Record<Tone, string> = {
  danger: 'text-destructive',
  warning: 'text-warning-fg',
  success: 'text-agent-success-fg',
  neutral: 'text-muted-foreground',
};

function CheckRow({
  tone,
  icon: Icon,
  title,
  label,
  meta,
  children,
  testId,
}: {
  tone: Tone;
  icon: LucideIcon;
  title: ReactNode;
  /** "Blocking" / "Advisory": how much the point weighs on the decision. */
  label?: string;
  meta?: ReactNode;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <li className="flex gap-3 px-4 py-3" data-testid={testId}>
      <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', TONE_TEXT[tone])} />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 text-sm font-medium">{title}</p>
          {label && (
            <Badge
              variant="outline"
              size="sm"
              className={cn(
                'font-normal',
                tone === 'danger' && 'border-destructive/40',
                TONE_TEXT[tone],
              )}
            >
              {label}
            </Badge>
          )}
          {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
        </div>
        {children}
      </div>
    </li>
  );
}

// A report is part of its row. Its own headings ("Verdict", "Findings") stay
// below the page's sections, to the eye and in the outline.
function ReportHeading({ children }: { children?: ReactNode }) {
  return <h3>{children}</h3>;
}
const REPORT_COMPONENTS = {
  h1: ReportHeading,
  h2: ReportHeading,
  h3: ReportHeading,
  h4: ReportHeading,
};

function Report({ markdown }: { markdown: string }) {
  return (
    <div className="prose prose-sm max-w-none dark:prose-invert prose-headings:mb-1 prose-headings:mt-3 prose-headings:text-sm prose-headings:font-semibold">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={REPORT_COMPONENTS}>
        {markdown}
      </ReactMarkdown>
    </div>
  );
}

function reviewerReport(run: IntentSensorRun): ReactNode {
  return typeof run.detail?.findings === 'string' && run.detail.findings ? (
    // The report already carries the reviewer's name and verdict.
    <Report markdown={run.detail.findings} />
  ) : (
    <p className="text-sm text-muted-foreground">The reviewer left no written report.</p>
  );
}

/** The feedback the stage was last sent back with, so a second round can be judged against it. */
export function PreviousRoundNote({ round }: { round: PreviousRound }) {
  return (
    <Alert
      tone="neutral"
      icon={<History />}
      title="Changes were requested in the previous round"
      data-testid="previous-round"
    >
      <AlertDescription className="space-y-2">
        <p className="text-xs">
          {round.by ? `${round.by} · ` : ''}
          <RelativeTime value={round.at} />
        </p>
        {round.feedback && (
          <blockquote className="whitespace-pre-wrap border-l-2 border-muted-foreground/40 pl-3 text-foreground">
            {round.feedback}
          </blockquote>
        )}
      </AlertDescription>
    </Alert>
  );
}

export interface StageReviewChecksProps {
  gate: IntentGate;
  /** The stage's reviewer runs, newest first. */
  reviewerRuns: IntentSensorRun[];
  /** The documents this stage produced. */
  artifacts: IntentArtifact[];
}

export function StageReviewChecks({ gate, reviewerRuns, artifacts }: StageReviewChecksProps) {
  const headingId = useId();
  const findings = gate.findings ?? [];
  const blocking = findings.filter((item) => item.severity === 'blocking');
  const advisory = findings.filter((item) => item.severity !== 'blocking');
  const latest = reviewerRuns[0] ?? null;
  const earlier = reviewerRuns.slice(1);
  const reviewerReady = latest ? reviewerRunReady(latest) : null;
  const loopBack = loopBackOffer(gate);
  const crossUnit = crossUnitFindingEntries(reviewerRuns);
  const stale = artifacts.filter((artifact) => artifact.staleSince && !artifact.supersededAt);

  const attention =
    findings.length +
    (latest && !reviewerReady ? 1 : 0) +
    (loopBack ? 1 : 0) +
    (crossUnit.length > 0 ? 1 : 0) +
    (stale.length > 0 ? 1 : 0);
  const headline =
    attention > 0
      ? {
          tone: blocking.length > 0 ? ('danger' as const) : ('warning' as const),
          Icon: blocking.length > 0 ? Ban : TriangleAlert,
          text: `${attention} ${attention === 1 ? 'point needs' : 'points need'} your attention before you decide`,
        }
      : latest
        ? {
            tone: 'success' as const,
            Icon: CircleCheck,
            text: 'The reviewer agent found this stage ready, and nothing else was flagged.',
          }
        : {
            tone: 'neutral' as const,
            Icon: CircleCheck,
            text: 'Nothing was flagged for this stage. No reviewer agent reviewed it.',
          };

  const reviewerRow = latest && (
    <CheckRow
      key="reviewer"
      tone={reviewerReady ? 'success' : 'warning'}
      icon={reviewerReady ? SearchCheck : SearchAlert}
      title={`Reviewer agent: ${reviewerVerdictLabel(latest)}`}
      meta={
        <>
          {reviewerName(latest)} · <RelativeTime value={latest.timestamp} />
        </>
      }
      testId="reviewer-check"
    >
      <div data-testid={`reviewer-run-${latest.sensorRunId}`}>
        <Disclosure
          variant="inline"
          className="block"
          title="Reviewer's report"
          defaultOpen={!reviewerReady}
        >
          {reviewerReport(latest)}
        </Disclosure>
      </div>
      {earlier.length > 0 && (
        <Disclosure
          variant="inline"
          className="block"
          title="Earlier reviews"
          count={earlier.length}
        >
          <div className="space-y-2">
            {earlier.map((run) => (
              <div
                key={run.sensorRunId}
                className="rounded-md border px-3 py-2"
                data-testid={`reviewer-run-${run.sensorRunId}`}
              >
                <Disclosure
                  variant="inline"
                  className="block"
                  title={`${reviewerVerdictLabel(run)} · ${formatRelative(run.timestamp)}`}
                >
                  {reviewerReport(run)}
                </Disclosure>
              </div>
            ))}
          </div>
        </Disclosure>
      )}
    </CheckRow>
  );

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h2 id={headingId} className="text-sm font-semibold">
        Checks
      </h2>
      <div className="rounded-lg border bg-card">
        <p
          role="status"
          data-tone={headline.tone}
          className={cn(
            'flex items-start gap-3 px-4 py-3 text-sm font-medium',
            TONE_TEXT[headline.tone],
          )}
        >
          <headline.Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {headline.text}
        </p>
        {(attention > 0 || latest) && (
          <ul className="divide-y border-t">
            {blocking.map((item) => (
              <FindingRow key={`${item.code}-${item.title}`} item={item} />
            ))}
            {!reviewerReady && reviewerRow}
            {loopBack && (
              <CheckRow
                tone="warning"
                icon={Undo2}
                title="The agent recommends revising the generated code"
                testId="loop-back-check"
              >
                {loopBack.reason && (
                  <p className="text-sm text-muted-foreground">
                    The agent's reason: {loopBack.reason}
                  </p>
                )}
                <p className="text-sm text-muted-foreground">
                  {loopBack.target
                    ? `Sending this back re-runs ${displayStageName(loopBack.target)} and this stage from scratch, with your feedback, and their earlier plan approvals and reviews stop counting.`
                    : loopBack.note}
                </p>
              </CheckRow>
            )}
            {advisory.map((item) => (
              <FindingRow key={`${item.code}-${item.title}`} item={item} />
            ))}
            {crossUnit.length > 0 && (
              <CheckRow
                tone="warning"
                icon={TriangleAlert}
                title="Findings for other units"
                label="Advisory"
                testId="cross-unit-check"
              >
                <p className="text-xs text-muted-foreground">{CROSS_UNIT_FINDINGS_NOTE}</p>
                <CrossUnitFindingsReport entries={crossUnit} />
              </CheckRow>
            )}
            {stale.length > 0 && (
              <CheckRow
                tone="warning"
                icon={FileClock}
                title={
                  stale.length === 1
                    ? 'One document may be out of date'
                    : `${stale.length} documents may be out of date`
                }
                testId="stale-check"
              >
                <p className="text-sm text-muted-foreground">
                  {stale.length === 1
                    ? `${stale[0].title || stale[0].id} was built from a document that was edited afterwards. Open it below to check, then mark it verified.`
                    : `Built from a document that was edited afterwards: ${stale.map((artifact) => artifact.title || artifact.id).join(', ')}. Open them below to check, then mark them verified.`}
                </p>
              </CheckRow>
            )}
            {reviewerReady && reviewerRow}
          </ul>
        )}
      </div>
    </section>
  );
}

function FindingRow({ item }: { item: NonNullable<IntentGate['findings']>[number] }) {
  const blocking = item.severity === 'blocking';
  return (
    <CheckRow
      tone={blocking ? 'danger' : 'warning'}
      icon={blocking ? Ban : TriangleAlert}
      title={item.title}
      label={blocking ? 'Blocking' : 'Advisory'}
    >
      {item.remediation && <p className="text-sm text-muted-foreground">{item.remediation}</p>}
      {item.quote && (
        <blockquote className="whitespace-pre-wrap border-l-2 border-muted-foreground/40 pl-3 text-sm italic text-muted-foreground">
          {item.quote}
        </blockquote>
      )}
    </CheckRow>
  );
}
