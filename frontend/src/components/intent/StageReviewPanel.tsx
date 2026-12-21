import { getStatus } from '@/lib/statusModel';
import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useGateAttachments } from '@/hooks/useGateAttachments';
import { GateAttachments, GateAttachmentHistory } from './GateAttachments';
import { useCollaborativeReviewFeedback } from '@/hooks/useCollaborativeReviewFeedback';
import { StagePermissionNotice } from './StagePermissionNotice';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useState } from 'react';
import { artifactReference } from '@/contexts/artifactContent';
import type {
  GateAnswer,
  IntentDetail,
  IntentGate,
  IntentGraphNode,
  IntentSensorRun,
} from '@/services/intents';
import { useIntent } from '@/contexts/IntentContext';
import { useIntentGraph } from '@/hooks/useIntentGraph';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { ArtifactViewer } from '@/components/intent/ArtifactViewer';
import { DerivedItemRow } from '@/components/intent/DerivedItemRow';
import { useScrollAndFlash } from '@/components/intent/workProductsFocus';
import {
  crossUnitFindingsNote,
  CrossUnitFindingsReport,
  crossUnitFindingEntries,
  orderReviewerRuns,
} from '@/components/intent/CrossUnitFindings';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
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
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/lib/utils';
import { displayStageName } from '@/lib/displayNames';
import { useReturnFocus } from '@/components/intent/useReturnFocus';
import { formatTimelineTimestamp } from '@/lib/timeAgo';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Ban,
  ChevronRight,
  FileText,
  Inbox,
  Layers,
  SearchAlert,
  SearchCheck,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';

// Identified-items grouping for the review gate. Mirrors the workbench's
// DerivedItemsSection ordering: canonical types first, unknowns alphabetical
// after; StoryMapEntry hidden (a slug-only view of Stories).
const REVIEW_ITEM_TYPE_ORDER = [
  'Requirement',
  'Story',
  'Persona',
  'Component',
  'Decision',
  'Contract',
];
const REVIEW_ITEM_HIDDEN_TYPES = new Set(['StoryMapEntry']);
const REVIEW_ITEM_GROUP_LABELS: Record<string, string> = {
  get Requirement() {
    return uiI18n.t('stageReviewPanel.requirements');
  },
  get Story() {
    return uiI18n.t('stageReviewPanel.stories');
  },
  get Persona() {
    return uiI18n.t('stageReviewPanel.personas');
  },
  get Component() {
    return uiI18n.t('stageReviewPanel.components');
  },
  get Decision() {
    return uiI18n.t('stageReviewPanel.decisions');
  },
  get Contract() {
    return uiI18n.t('stageReviewPanel.contracts');
  },
};

function reviewItemGroupLabel(type: string): string {
  return REVIEW_ITEM_GROUP_LABELS[type] ?? type;
}

function groupReviewItemsByType(items: IntentGraphNode[]): [string, IntentGraphNode[]][] {
  const byType = new Map<string, IntentGraphNode[]>();
  for (const item of items) {
    if (REVIEW_ITEM_HIDDEN_TYPES.has(item.type)) continue;
    if (!byType.has(item.type)) byType.set(item.type, []);
    byType.get(item.type)!.push(item);
  }
  return [...byType.entries()].toSorted(([a], [b]) => {
    const ia = REVIEW_ITEM_TYPE_ORDER.indexOf(a);
    const ib = REVIEW_ITEM_TYPE_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

// Reviewer-run presentation helpers. Pure and exported so ordering and verdict
// extraction are unit-testable without rendering the (Yjs-bound) panel. The
// ordering and cross-unit helpers live in CrossUnitFindings, which the stage
// details and timeline share; they are re-exported here for existing callers.
export { orderReviewerRuns, reviewerRunCrossUnitFindings } from './CrossUnitFindings';

// The reviewer verdict: the structured detail.verdict when present
// (stringified), else the run result — matching the existing fallback.
export function reviewerRunVerdict(run: IntentSensorRun): string {
  return run.detail?.verdict != null ? String(run.detail.verdict) : run.result;
}

function ReviewStat({
  label,
  value,
  tone,
  onClick,
}: {
  label: string;
  value: string | number;
  tone?: 'ok' | 'warn';
  onClick?: () => void;
}) {
  const className = cn(
    'rounded-md border bg-background px-3 py-2',
    tone === 'ok' && 'border-agent-success/30 bg-agent-success/5',
    tone === 'warn' && 'border-agent-waiting/30 bg-agent-waiting/5',
    onClick &&
      'w-full text-left cursor-pointer transition-colors hover:border-primary/40 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
  );
  const body = (
    <>
      <div className="text-2xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-sm font-semibold">{value}</div>
    </>
  );
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={className}>
        {body}
      </button>
    );
  }
  return <div className={className}>{body}</div>;
}

export interface StageReviewPanelProps {
  gate: IntentGate;
  detail: IntentDetail;
  projectId: string;
  intentId: string;
  userName: string;
  onAnswer: (gate: IntentGate, input: GateAnswer) => Promise<void>;
  onBack: () => void;
}

// Bounds the free text a gate answer carries. The override reason matches the
// engine's own cap; the learnings cap keeps one guardrail readable.
const OVERRIDE_REASON_MAX_LENGTH = 300;
const LEARNINGS_MAX_LENGTH = 4000;

export function StageReviewPanel({
  gate,
  detail,
  projectId,
  intentId,
  userName,
  onAnswer,
  onBack,
}: StageReviewPanelProps) {
  const { t } = useTranslation();
  const { readOnly: spaceReadOnly, role } = useSpacePermissions();
  const { openItemPreview, reload, gateAccess, attachmentVersion } = useIntent();
  const [sending, setSubmitting] = useState(false);
  const supportsAttachments = detail.intent?.gateAttachmentsSupported === true;
  const upload = useGateAttachments(
    projectId,
    intentId,
    gate.humanTaskId,
    supportsAttachments && gate.status === 'pending',
    attachmentVersion,
  );
  const submitting = sending || (supportsAttachments && upload.busy);
  const hasAttachments = supportsAttachments && upload.files.length > 0;
  const permission = gateAccess(gate);
  const readOnly = spaceReadOnly || !permission.access?.decide;
  const cannotEdit = spaceReadOnly || !permission.access?.edit;
  // Gate-time "skip to stage X" (stage-skip.js): the backend computed the
  // valid forward targets (every intermediate is CONDITIONAL); '' = none.
  // Rides the approve answer as { decision: 'approve', skipTo } and is
  // re-validated server-side.
  const [skipTo, setSkipTo] = useState('');
  const skipTargets = gate.skipTargets ?? [];
  // The learnings ritual rides this gate rather than adding a second turn: the
  // field appears ONLY when the engine says the scope runs it, and an empty answer
  // is a valid, recorded "nothing to add".
  const [learnings, setLearnings] = useState('');
  const learningsRitual = gate.learningsRitual === true;
  // Why the human accepts the blocking findings: persisted on the override
  // receipt and the v2.gate.override event, so the waiver says why, not just who.
  const [overrideReason, setOverrideReason] = useState('');
  const graph = useIntentGraph(projectId, intentId);
  const stage = detail.stages.find((s) => s.stageInstanceId === gate.stageInstanceId) ?? null;
  const artifacts = detail.artifacts.filter(
    (a) => a.createdByStageInstanceId === gate.stageInstanceId,
  );
  const sensors = detail.sensorRuns.filter((s) => s.stageInstanceId === gate.stageInstanceId);
  const reviewerRuns = sensors.filter((s) => s.sensorId.startsWith('reviewer:'));
  const orderedReviewerRuns = orderReviewerRuns(reviewerRuns);
  const latestReviewerRun = orderedReviewerRuns[0] ?? null;
  const latestReviewerVerdict = latestReviewerRun ? reviewerRunVerdict(latestReviewerRun) : null;
  const latestReviewerNeedsAttention =
    latestReviewerRun !== null &&
    latestReviewerRun.result !== 'PASS' &&
    latestReviewerRun.detail?.verdict !== 'READY';
  // Findings the lane's reviewer recorded for other units or a shared contract,
  // newest first. Advisory: not part of the verdict and not sent to the author,
  // but work only the human can route, so the section opens by default.
  const crossUnitRuns = crossUnitFindingEntries(orderedReviewerRuns);
  // Open "At a glance" always, "Findings for other units" whenever recorded, and
  // "Reviewer Agent findings" too when the latest reviewer run flagged issues —
  // surface the decision-relevant evidence.
  const [openSections, setOpenSections] = useState<string[]>(() => [
    'summary',
    ...(latestReviewerNeedsAttention ? ['reviewer-findings'] : []),
    ...(crossUnitRuns.length > 0 ? ['cross-unit-findings'] : []),
  ]);
  const scrollAndFlash = useScrollAndFlash();
  const revealSection = (value: string) => {
    setOpenSections((prev) => (prev.includes(value) ? prev : [...prev, value]));
    scrollAndFlash(`review-section-${value}`);
  };
  const derivedItems = artifacts.flatMap(
    (artifact) => graph.itemsByArtifact.get(artifact.id) ?? [],
  );
  // Items shown in the "Identified items" section (StoryMapEntry hidden — a
  // slug-only view of Stories). Count and chips use the same list so they agree.
  const visibleDerivedItems = derivedItems.filter(
    (item) => !REVIEW_ITEM_HIDDEN_TYPES.has(item.type),
  );
  const artifactSummaries = artifacts.filter(
    (artifact) => artifact.summaryGist || (artifact.summaryClaims?.length ?? 0) > 0,
  );
  const pending = gate.status === 'pending';
  const {
    feedback,
    feedbackText,
    setFeedback,
    getFeedback,
    synced,
    awareness,
    remoteUsers,
    documentReadOnly,
  } = useCollaborativeReviewFeedback({
    projectId,
    intentId,
    humanTaskId: gate.humanTaskId,
    userName,
    enabled: pending,
  });
  // The gate offers `override-and-approve` only when it carries a blocking
  // finding a human may accept responsibility for, and withholds plain `approve`
  // when a block cannot be overridden at all — so the buttons are driven by the
  // engine's option list rather than assumed.
  const gateOptions = Array.isArray(gate.options)
    ? gate.options.filter((option): option is string => typeof option === 'string')
    : [];
  const canOverride = role === 'owner' && gateOptions.includes('override-and-approve');
  // The build-and-test loop-back: offered only when the engine named the
  // code-generation stage it goes back to. Like request-changes it records as
  // rejected, with the reviewer's feedback, so the re-run is told why.
  const loopBackTarget = gateOptions.includes('loop-back') ? (gate.loopBackTarget ?? null) : null;
  // The agent's own words, and the engine's verdict on them. Shown whenever the
  // agent recommended a loop-back: when the option is offered the reason is what
  // the reviewer is deciding on, and when it is withheld the note is the only
  // explanation they get — the recommendation is cleared off the stage row as soon
  // as this gate opens.
  const loopBackReason = gate.loopBackReason ?? null;
  const loopBackWithheld = Boolean(
    gate.loopBackStatus && gate.loopBackStatus !== 'offered' && !loopBackTarget,
  );
  const loopBackNote = gate.loopBackNote ?? null;
  const gateFindings = gate.findings ?? [];
  const blockingFindingCount = gateFindings.filter((item) => item.severity === 'blocking').length;
  const canApprove = gateOptions.length === 0 || gateOptions.includes('approve');
  // The autonomy escalation. Offered by the engine only at the one construction
  // gate that always stays human, and only while the intent is still gated — so,
  // like every other button here, it is driven by the option list, never assumed.
  const canGrantAutonomy = role === 'owner' && gateOptions.includes('grant-autonomy');
  // Decisions confirmed in the AlertDialog (never a browser confirm); only the
  // dialog's action submits.
  const [confirming, setConfirming] = useState<
    'loop-back' | 'grant-autonomy' | 'override-and-approve' | null
  >(null);
  const returnFocusAfterConfirm = useReturnFocus(confirming !== null);
  // Zero artifacts and zero items: one sentence replaces the zero tiles, and
  // approving stays possible but is no longer the call to action.
  const nothingToReview = artifacts.length === 0 && visibleDerivedItems.length === 0;
  const stageDisplayName = displayStageName(stage?.stageId ?? gate.humanTaskId);
  const reviewTitle = t('stageReviewPanel.reviewStageDisplayName', { stageDisplayName });
  const submit = async (
    decision:
      | 'approve'
      | 'request-changes'
      | 'override-and-approve'
      | 'loop-back'
      | 'grant-autonomy',
  ) => {
    if (submitting) return;
    const sendsBack = decision === 'request-changes' || decision === 'loop-back';
    setSubmitting(true);
    try {
      const currentFeedback = getFeedback();
      await onAnswer(gate, {
        status: sendsBack ? 'rejected' : 'approved',
        ...(supportsAttachments && upload.attachmentIds.length
          ? { attachmentIds: upload.attachmentIds }
          : {}),
        answer: sendsBack
          ? { decision, feedback: currentFeedback }
          : {
              decision,
              ...(currentFeedback.trim() ? { feedback: currentFeedback } : {}),
              ...(decision === 'override-and-approve' && overrideReason.trim()
                ? { reason: overrideReason.trim() }
                : {}),
              ...(skipTo ? { skipTo } : {}),
              ...(learningsRitual && learnings.trim() ? { learnings: learnings.trim() } : {}),
            },
      });
      onBack();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className="border-agent-waiting/30">
      <CardHeader className="space-y-3">
        <div>
          <CardTitle className="text-base">
            {t('stageReviewPanel.review')} {stageDisplayName}
          </CardTitle>
          <StagePermissionNotice {...permission} review />
          <p className="mt-1 text-sm text-muted-foreground">
            {t('stageReviewPanel.reviewWhatTheAgentProducedAndApprove')}
          </p>
        </div>
        {nothingToReview ? (
          <EmptyState
            size="section"
            icon={Inbox}
            title={t('stageReviewPanel.nothingToReview')}
            description={t('stageReviewPanel.noDocumentsOrExtractedItemsToReview', {
              stageDisplayName,
            })}
          />
        ) : (
          <div className="grid gap-2 sm:grid-cols-4">
            <ReviewStat
              label={t('stageReviewPanel.artifacts')}
              value={artifacts.length}
              onClick={artifacts.length > 0 ? () => revealSection('full-artifacts') : undefined}
            />
            <ReviewStat
              label={t('stageReviewPanel.identifiedItems')}
              value={visibleDerivedItems.length}
              onClick={
                visibleDerivedItems.length > 0 ? () => revealSection('identified-items') : undefined
              }
            />
            <ReviewStat
              label={t('stageReviewPanel.reviewerVerdict')}
              value={latestReviewerVerdict ?? t('stageReviewPanel.notReviewedYet')}
              tone={latestReviewerNeedsAttention ? 'warn' : 'ok'}
              onClick={
                reviewerRuns.length > 0 ? () => revealSection('reviewer-findings') : undefined
              }
            />
            <ReviewStat
              label={t('aidlcReleasesTab.status')}
              value={
                pending
                  ? t('intent.waitingForReview')
                  : gate.status === 'approved'
                    ? t('status.approved')
                    : uiI18n.language === 'ja'
                      ? getStatus('gate', gate.status).label
                      : gate.status
              }
              tone={pending ? 'warn' : 'ok'}
            />
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <Accordion
          type="multiple"
          value={openSections}
          onValueChange={setOpenSections}
          className="space-y-2"
        >
          <AccordionItem value="summary" className="rounded-lg border px-4">
            <AccordionTrigger className="py-3 hover:no-underline">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-agent-running" />
                <span>{t('stageReviewPanel.atAGlance')}</span>
                {artifactSummaries.length > 0 && (
                  <Badge variant="secondary" className="h-5 px-1.5 text-2xs">
                    {t('stageReviewPanel.agentSummary')}
                  </Badge>
                )}
              </div>
            </AccordionTrigger>
            <AccordionContent className="space-y-3">
              {artifactSummaries.length > 0 ? (
                <div className="grid gap-3 md:grid-cols-2">
                  {artifactSummaries.map((artifact) => (
                    <div
                      key={artifactReference(artifact)}
                      className="rounded-md border bg-background p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">
                            {artifact.title || artifact.id}
                          </p>
                        </div>
                      </div>
                      {artifact.summaryGist && (
                        <p className="mt-2 text-sm text-muted-foreground">{artifact.summaryGist}</p>
                      )}
                      {artifact.summaryClaims && artifact.summaryClaims.length > 0 && (
                        <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                          {artifact.summaryClaims.slice(0, 5).map((claim, idx) => (
                            <li key={`${artifact.id}-claim-${idx}`} className="flex gap-1.5">
                              <ChevronRight
                                className="mt-0.5 h-3 w-3 shrink-0 text-agent-running"
                                strokeWidth={3}
                              />
                              <span>{claim}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t('stageReviewPanel.noAgentSummaryIsAvailableForThis')}
                </p>
              )}
            </AccordionContent>
          </AccordionItem>

          {reviewerRuns.length > 0 && (
            <AccordionItem
              value="reviewer-findings"
              id="review-section-reviewer-findings"
              className="rounded-lg border px-4"
            >
              <AccordionTrigger className="py-3 hover:no-underline">
                <div className="flex items-center gap-2">
                  {latestReviewerNeedsAttention ? (
                    <SearchAlert className="h-4 w-4 text-destructive" />
                  ) : (
                    <SearchCheck className="h-4 w-4 text-muted-foreground" />
                  )}
                  <span>{t('stageReviewPanel.reviewerAgentFindings')}</span>
                  <Badge
                    variant={latestReviewerNeedsAttention ? 'outline' : 'secondary'}
                    className={cn(
                      'h-5 px-1.5 text-2xs',
                      latestReviewerNeedsAttention && 'text-destructive',
                    )}
                  >
                    {latestReviewerVerdict}
                  </Badge>
                </div>
              </AccordionTrigger>
              <AccordionContent className="space-y-3">
                <div className="space-y-2 text-sm">
                  {orderedReviewerRuns.map((run, index) => {
                    // Most-recent iteration open, older ones collapsed
                    const parsedTime = Date.parse(run.timestamp);
                    const timeLabel = Number.isFinite(parsedTime)
                      ? formatTimelineTimestamp(run.timestamp)
                      : null;
                    return (
                      <Collapsible
                        key={run.sensorRunId}
                        defaultOpen={index === 0}
                        className="rounded-md border p-2"
                        data-testid={`reviewer-run-${run.sensorRunId}`}
                      >
                        <CollapsibleTrigger
                          className="group flex w-full flex-wrap items-center gap-2 text-left"
                          data-testid={`reviewer-run-trigger-${run.sensorRunId}`}
                        >
                          {timeLabel && (
                            <span className="text-xs text-muted-foreground">{timeLabel}</span>
                          )}
                          <Badge
                            variant={run.result === 'PASS' ? 'default' : 'outline'}
                            className={run.result === 'PASS' ? undefined : 'text-destructive'}
                          >
                            {reviewerRunVerdict(run)}
                          </Badge>
                          <ChevronRight
                            aria-hidden
                            className="ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90"
                          />
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-2">
                          {typeof run.detail?.findings === 'string' && run.detail.findings ? (
                            // The findings markdown already carries the reviewer
                            // name and verdict (## Verdict, **Reviewer:**), so
                            // render it as the single source of truth — no
                            // duplicate badge/id row.
                            <div className="prose prose-sm max-w-none dark:prose-invert">
                              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                                {run.detail.findings}
                              </ReactMarkdown>
                            </div>
                          ) : (
                            // No prose body — show the verdict + reviewer id so
                            // the run isn't blank.
                            <div className="flex items-center gap-2">
                              <Badge
                                variant={run.result === 'PASS' ? 'default' : 'outline'}
                                className={run.result === 'PASS' ? undefined : 'text-destructive'}
                              >
                                {String(run.detail?.verdict ?? run.result)}
                              </Badge>
                              <span className="text-xs text-muted-foreground">{run.sensorId}</span>
                            </div>
                          )}
                        </CollapsibleContent>
                      </Collapsible>
                    );
                  })}
                </div>
              </AccordionContent>
            </AccordionItem>
          )}

          {crossUnitRuns.length > 0 && (
            <AccordionItem
              value="cross-unit-findings"
              id="review-section-cross-unit-findings"
              className="rounded-lg border border-agent-waiting/30 px-4"
            >
              <AccordionTrigger className="py-3 hover:no-underline">
                <div className="flex items-center gap-2">
                  <TriangleAlert className="h-4 w-4 text-agent-waiting" />
                  <span>{t('stageDetail.findingsForOtherUnits')}</span>
                  <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
                    {t('stageDetail.advisory')}
                  </Badge>
                </div>
              </AccordionTrigger>
              <AccordionContent className="space-y-3">
                <p className="text-xs text-muted-foreground">{crossUnitFindingsNote()}</p>
                <CrossUnitFindingsReport entries={crossUnitRuns} />
              </AccordionContent>
            </AccordionItem>
          )}

          {artifacts.length > 0 && (
            <AccordionItem
              value="full-artifacts"
              id="review-section-full-artifacts"
              className="rounded-lg border px-4"
            >
              <AccordionTrigger className="py-3 hover:no-underline">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-muted-foreground" />
                  <span>{t('stageReviewPanel.artifacts')}</span>
                </div>
              </AccordionTrigger>
              <AccordionContent className="space-y-3">
                {artifacts.map((artifact) => (
                  <ArtifactViewer
                    key={artifactReference(artifact)}
                    artifact={artifact}
                    onRetryContent={reload ? () => void reload() : undefined}
                  />
                ))}
              </AccordionContent>
            </AccordionItem>
          )}

          {visibleDerivedItems.length > 0 && (
            <AccordionItem
              value="identified-items"
              id="review-section-identified-items"
              className="rounded-lg border px-4"
            >
              <AccordionTrigger className="py-3 hover:no-underline">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-muted-foreground" />
                  <span>{t('stageReviewPanel.identifiedItems')}</span>
                </div>
              </AccordionTrigger>
              <AccordionContent className="space-y-3">
                {groupReviewItemsByType(visibleDerivedItems).map(([type, items]) => (
                  <div key={type} className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      {reviewItemGroupLabel(type)}
                      <span className="ml-1.5 font-normal">({items.length})</span>
                    </div>
                    <div className="space-y-0.5">
                      {items.map((item) => (
                        <DerivedItemRow
                          key={item.id}
                          item={item}
                          getNeighbors={graph.getNeighbors}
                          onPreview={() => openItemPreview(item.id)}
                          showGraph={false}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </AccordionContent>
            </AccordionItem>
          )}
        </Accordion>

        <section className="space-y-3 rounded-lg border border-agent-waiting/30 bg-agent-waiting/5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t('graphTypes.decision')}</h2>
            <DiscussButton
              entityType="review"
              entityId={gate.humanTaskId}
              entityTitle={reviewTitle}
            />
          </div>
          {gateFindings.length > 0 && (
            <div className="space-y-2 rounded-md border border-agent-waiting/40 bg-agent-waiting/5 px-3 py-2">
              <p className="text-xs font-medium">{t('stageReviewPanel.findingsForYourDecision')}</p>
              <ul className="space-y-1.5">
                {gateFindings.map((item) => (
                  <li key={`${item.code}-${item.title}`} className="flex gap-2 text-xs">
                    {item.severity === 'blocking' ? (
                      <Ban className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                    ) : (
                      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-agent-waiting" />
                    )}
                    <span className="min-w-0">
                      <span className="font-medium">{item.title}</span>
                      {item.remediation && (
                        <span className="text-muted-foreground"> &mdash; {item.remediation}</span>
                      )}
                      {item.quote && (
                        <blockquote className="mt-1 whitespace-pre-wrap border-l-2 border-muted-foreground/40 pl-2 italic text-muted-foreground">
                          {item.quote}
                        </blockquote>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {pending ? (
            <div className="space-y-3">
              <Label htmlFor="review-feedback">
                {t('stageReviewPanel.feedbackForApprovalOrChanges')}
              </Label>
              <CollaborativeTextarea
                id="review-feedback"
                yText={feedbackText}
                awareness={awareness}
                value={feedback}
                onChange={setFeedback}
                rows={4}
                placeholder={t('stageReviewPanel.guidanceForTheNextStagesOrChanges')}
                className="flex min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                disabled={documentReadOnly || cannotEdit || submitting || !synced}
              />
              {supportsAttachments && (
                <GateAttachments upload={upload} disabled={readOnly || sending} />
              )}
              {remoteUsers.size > 0 && (
                <div className="flex items-center gap-1">
                  {Array.from(remoteUsers.values()).map((u, i) => (
                    <div
                      key={i}
                      className="flex h-5 w-5 items-center justify-center rounded-full text-2xs text-white"
                      style={{ backgroundColor: u.color }}
                    >
                      {u.name?.charAt(0)}
                    </div>
                  ))}
                  <span className="text-xs text-primary">{t('reviewEditor.collaborating')}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-lg border bg-background p-3 text-sm text-muted-foreground">
              {t('stageReviewPanel.answeredBy')}{' '}
              {gate.answeredByName || gate.answeredBy || t('timelineEvents.someone')}
              {gate.answeredAt
                ? uiI18n.t('intentOutcomeCallout.atValue', {
                    value: new Date(gate.answeredAt).toLocaleString(),
                  })
                : ''}
              .
            </div>
          )}
          {!pending && (
            <GateAttachmentHistory
              files={gate.attachments}
              projectId={projectId}
              intentId={intentId}
            />
          )}
          {pending && learningsRitual && (
            <div className="space-y-2">
              <Label htmlFor="review-learnings">
                {t('stageReviewPanel.anythingToAddForNextTimeOptional')}
              </Label>
              <textarea
                id="review-learnings"
                value={learnings}
                onChange={(e) => setLearnings(e.target.value)}
                maxLength={LEARNINGS_MAX_LENGTH}
                rows={2}
                placeholder={t('stageReviewPanel.aConventionConstraintOrGotchaThatShould')}
                className="flex min-h-[44px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                disabled={readOnly || submitting}
              />
              <p className="flex justify-between gap-2 text-xs text-muted-foreground">
                <span>{t('stageReviewPanel.recordedAsAProjectGuardrailWhenYou')}</span>
                <span aria-live="polite" data-testid="review-learnings-count">
                  {learnings.length}/{LEARNINGS_MAX_LENGTH}
                </span>
              </p>
            </div>
          )}
          {pending && canOverride && (
            <div className="space-y-2">
              <Label htmlFor="override-reason">
                {t('stageReviewPanel.whyAreYouAcceptingTheBlockingFinding')}
              </Label>
              <textarea
                id="override-reason"
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                maxLength={OVERRIDE_REASON_MAX_LENGTH}
                rows={2}
                placeholder={t('stageReviewPanel.recordedWithYourNameOnTheApproval')}
                className="flex min-h-[44px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                disabled={spaceReadOnly || submitting}
              />
              <p className="text-right text-xs text-muted-foreground" aria-live="polite">
                {overrideReason.length}/{OVERRIDE_REASON_MAX_LENGTH}
              </p>
            </div>
          )}
          {pending && skipTargets.length > 0 && (
            <div>
              <Label htmlFor="skip-to-select" className="sr-only">
                {t('stageReviewPanel.afterApproval')}
              </Label>
              <Select
                value={skipTo || 'next'}
                onValueChange={(v) => setSkipTo(v === 'next' ? '' : v)}
                disabled={readOnly || submitting}
              >
                <SelectTrigger id="skip-to-select" className="h-9 w-full text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {/* Name the COMPUTED next stage verbatim (upstream
                      2.2.6) — "Complete workflow" when this is the last
                      stage; the generic label only on legacy gates that
                      never carried the field. */}
                  <SelectItem value="next">
                    {gate.nextStageId !== undefined
                      ? gate.nextStageId
                        ? t('stageReviewPanel.continueToNextStageId', {
                            nextStageId: gate.nextStageId,
                          })
                        : t('stageReviewPanel.completeWorkflow')
                      : t('stageReviewPanel.continueToTheNextStage')}
                  </SelectItem>
                  {skipTargets.map((target) => (
                    <SelectItem key={target} value={target}>
                      {t('stageReviewPanel.skipAheadTo')} {target}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button variant="outline" className="mr-auto" onClick={onBack}>
              {t('gate.backToIntent')}
            </Button>
            {pending && (
              <>
                <Button
                  variant="outline"
                  disabled={
                    readOnly || submitting || !synced || (!feedback.trim() && !hasAttachments)
                  }
                  onClick={() => submit('request-changes')}
                >
                  {t('gate.requestChanges')}
                </Button>
                {loopBackTarget && (
                  <Button
                    variant="outline"
                    disabled={readOnly || submitting || !synced}
                    onClick={() => setConfirming('loop-back')}
                  >
                    {t('stageReviewPanel.sendBackTo')} {loopBackTarget}
                  </Button>
                )}
                {canGrantAutonomy && (
                  <Button
                    variant="outline"
                    disabled={spaceReadOnly || submitting || !synced}
                    onClick={() => setConfirming('grant-autonomy')}
                  >
                    {t('gate.approveContinueAutonomously')}
                  </Button>
                )}
                {canOverride && (
                  <Button
                    variant="outline"
                    disabled={spaceReadOnly || submitting || !overrideReason.trim()}
                    onClick={() => setConfirming('override-and-approve')}
                  >
                    {t('stageReviewPanel.accept')} {blockingFindingCount}{' '}
                    {t('stageReviewPanel.blockingFindingSApprove')}
                  </Button>
                )}
                {canApprove && (
                  <Button
                    variant={nothingToReview ? 'outline' : 'default'}
                    disabled={readOnly || submitting}
                    loading={submitting}
                    onClick={() => submit('approve')}
                  >
                    {skipTo
                      ? t('gate.approveSkipTo', { stage: displayStageName(skipTo) })
                      : gate.nextStageId !== undefined
                        ? gate.nextStageId
                          ? t('gate.approveContinueTo', {
                              stage: displayStageName(gate.nextStageId),
                            })
                          : t('gate.approveCompleteWorkflow')
                        : t('gate.approveStage')}
                  </Button>
                )}
              </>
            )}
          </div>
          {pending && loopBackTarget && (
            <p className="text-xs text-warning-fg">
              {t('stageReviewPanel.theAgentRecommendsRevisingTheGeneratedCode')}
              {loopBackReason ? `: ${loopBackReason}` : ''}
              {uiI18n.t('stageReviewPanel.sendingThisBackReRuns')} {loopBackTarget}{' '}
              {t('stageReviewPanel.andThisStageFromScratchWithYour')}
            </p>
          )}
          {pending && loopBackWithheld && (
            <p className="text-xs text-warning-fg">
              {t('stageReviewPanel.theAgentRecommendsRevisingTheGeneratedCode')}
              {loopBackReason ? `: ${loopBackReason}` : ''}.{loopBackNote ? ` ${loopBackNote}` : ''}
            </p>
          )}
          {pending && skipTo && (
            <p className="text-xs text-warning-fg">
              {t('stageReviewPanel.everyCONDITIONALStageBetweenThisOneAnd')} {skipTo}{' '}
              {t('stageReviewPanel.willBeMarkedSkippedDownstreamStagesTreat')} {skipTo}{' '}
              {t('stageReviewPanel.itselfRunsInFullYouCanRe')}
            </p>
          )}
        </section>
      </CardContent>
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocusAfterConfirm}>
          {confirming === 'loop-back' && loopBackTarget && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('stageReviewPanel.sendThisWorkBackTo')} {loopBackTarget}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {loopBackTarget} {t('stageReviewPanel.andThisStageReRunFromScratch')}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => {
                    setConfirming(null);
                    void submit('loop-back');
                  }}
                >
                  {t('stageReviewPanel.sendBackAndReRun')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {confirming === 'grant-autonomy' && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('stageReviewPanel.approveThisStageAndRunTheRemaining')}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('stageReviewPanel.laterConstructionStagesWillBeApprovedAutomatically')}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    setConfirming(null);
                    void submit('grant-autonomy');
                  }}
                >
                  {t('gate.approveRunAutonomously')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {confirming === 'override-and-approve' && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('stageReviewPanel.accept')} {blockingFindingCount}{' '}
                  {t('stageReviewPanel.blocking')}{' '}
                  {uiI18n.t('quantities.findingLabel', { count: blockingFindingCount })}{' '}
                  {t('stageReviewPanel.andApprove')}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('stageReviewPanel.yourNameAndTheFindingCodesAre')}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    setConfirming(null);
                    void submit('override-and-approve');
                  }}
                >
                  {t('stageReviewPanel.acceptFindingsAndApprove')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
