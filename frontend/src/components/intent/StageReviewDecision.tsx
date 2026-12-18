import { useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useGateAttachments } from '@/hooks/useGateAttachments';
import { useCollaborativeReviewFeedback } from '@/hooks/useCollaborativeReviewFeedback';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useIntent } from '@/contexts/IntentContext';
import type { GateAnswer, IntentGate } from '@/services/intents';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { GateAttachments } from '@/components/intent/GateAttachments';
import { StagePermissionNotice } from '@/components/intent/StagePermissionNotice';
import { gateOptionList, loopBackOffer } from '@/components/intent/stageReviewModel';
import { useReturnFocus } from '@/components/intent/useReturnFocus';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Label } from '@/components/ui/label';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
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
import { displayStageName } from '@/lib/displayNames';
import { cn } from '@/lib/utils';

// The decision on a stage review. Two answers cover almost every review and
// are always in view: approve, or request changes with feedback. Every other
// answer is offered only when the engine lists it for this gate: a loop-back
// the agent recommended gets its own button; the rarer ways to approve (skip
// ahead, leave out upcoming stages, continue autonomously, accept blocking
// findings) sit in the menu on the approve button. Each of those states its
// consequence in a dialog, and only the dialog's action submits.

// Bounds the free text an answer carries. The override reason matches the
// engine's own cap; the learnings cap keeps one guardrail readable.
const OVERRIDE_REASON_MAX_LENGTH = 300;
const LEARNINGS_MAX_LENGTH = 4000;

// A decision button names what it does ("Approve — continue to Functional
// Design"), so on a phone its label may need a second line.
const LONG_LABEL = 'h-auto min-h-9 max-w-full whitespace-normal';

const FIELD_CLASS =
  'flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

type Decision =
  | 'approve'
  | 'request-changes'
  | 'override-and-approve'
  | 'loop-back'
  | 'grant-autonomy';

type Confirmation =
  | { kind: 'loop-back' }
  | { kind: 'grant-autonomy' }
  | { kind: 'override-and-approve' }
  | { kind: 'skip'; target: string }
  | { kind: 'reshape' };

/** What an approval may carry besides the decision. */
interface ApprovalExtras {
  /** Jump to this stage; every conditional stage in between is skipped. */
  skipTo?: string;
  /** Upcoming optional stages to leave out (the engine's recompose delta). */
  dropStages?: string[];
}

export interface StageReviewDecisionProps {
  gate: IntentGate;
  projectId: string;
  intentId: string;
  userName: string;
  /** The intent accepts files with a decision. */
  attachmentsSupported: boolean;
  /** Nothing was produced: approving stays possible but is not the call to action. */
  nothingToReview: boolean;
  onAnswer: (gate: IntentGate, input: GateAnswer) => Promise<void>;
  /** Called once the decision is recorded. */
  onDecided: () => void;
}

export function StageReviewDecision({
  gate,
  projectId,
  intentId,
  userName,
  attachmentsSupported,
  nothingToReview,
  onAnswer,
  onDecided,
}: StageReviewDecisionProps) {
  const headingId = useId();
  const { readOnly: spaceReadOnly, role } = useSpacePermissions();
  const { gateAccess, attachmentVersion } = useIntent();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const upload = useGateAttachments(
    projectId,
    intentId,
    gate.humanTaskId,
    attachmentsSupported,
    attachmentVersion,
  );
  const submitting = sending || (attachmentsSupported && upload.busy);
  const hasAttachments = attachmentsSupported && upload.files.length > 0;
  const permission = gateAccess(gate);
  const readOnly = spaceReadOnly || !permission.access?.decide;
  const cannotEdit = spaceReadOnly || !permission.access?.edit;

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
    enabled: true,
  });
  const hasReviewFeedback = Boolean(feedback.trim()) || hasAttachments;

  // The learnings ritual rides this gate rather than adding a second turn: the
  // field appears only when the engine says the scope runs it, and an empty
  // answer is a valid, recorded "nothing to add".
  const [learnings, setLearnings] = useState('');
  const learningsRitual = gate.learningsRitual === true;
  // Why the human accepts the blocking findings: persisted on the override
  // receipt and the v2.gate.override event, so the waiver says why, not just who.
  const [overrideReason, setOverrideReason] = useState('');

  // The buttons are driven by the engine's option list, never assumed. It
  // offers `override-and-approve` only when the gate carries a blocking finding
  // a human may accept responsibility for, and withholds plain `approve` when a
  // block is open. `grant-autonomy` is offered only at the one construction
  // gate that always stays human, and only while the intent is still gated.
  const gateOptions = gateOptionList(gate);
  const canApprove = gateOptions.length === 0 || gateOptions.includes('approve');
  const overrideOffered = gateOptions.includes('override-and-approve');
  const canOverride = role === 'owner' && overrideOffered;
  const canGrantAutonomy = role === 'owner' && gateOptions.includes('grant-autonomy');
  // Gate-time "skip to stage X" (stage-skip.js): the backend computed the valid
  // forward targets (every intermediate is CONDITIONAL). Rides the approve
  // answer as { decision: 'approve', skipTo } and is re-validated server-side.
  const skipTargets = canApprove ? (gate.skipTargets ?? []) : [];
  // Reshape at the gate (stage-skip.js `resolveRecomposeSkips`): the later
  // optional stages this approval may leave out, in any selection. Rides the
  // approve answer as { recompose: { skip: [...] } }; the engine validates each
  // entry again and reports a refused one on the timeline.
  const reshapeTargets = canApprove ? (gate.recomposeTargets ?? []) : [];
  const [droppedStages, setDroppedStages] = useState<string[]>([]);
  const toggleDroppedStage = (stageId: string) =>
    setDroppedStages((current) =>
      current.includes(stageId) ? current.filter((id) => id !== stageId) : [...current, stageId],
    );
  const loopBackTarget = loopBackOffer(gate)?.target ?? null;
  const blockingFindings = (gate.findings ?? []).filter((item) => item.severity === 'blocking');
  const blockingLabel =
    blockingFindings.length === 1
      ? 'the blocking finding'
      : `${blockingFindings.length} blocking findings`;

  const [confirming, setConfirming] = useState<Confirmation | null>(null);
  const returnFocusAfterConfirm = useReturnFocus(confirming !== null);
  // A menu item opens its dialog once the menu has unmounted and focus is back
  // on the trigger: a dialog opened from a still-mounted item has no element
  // to return focus to (see IntentActionsMenu).
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const pendingMenuAction = useRef<(() => void) | null>(null);
  const afterMenuCloses = (action: () => void) => () => {
    pendingMenuAction.current = action;
  };
  const runPendingMenuAction = (event: Event) => {
    event.preventDefault();
    menuTrigger.current?.focus();
    const action = pendingMenuAction.current;
    pendingMenuAction.current = null;
    action?.();
  };

  const submit = async (decision: Decision, { skipTo, dropStages }: ApprovalExtras = {}) => {
    if (submitting) return;
    const sendsBack = decision === 'request-changes' || decision === 'loop-back';
    setSending(true);
    setError(null);
    try {
      const currentFeedback = getFeedback();
      await onAnswer(gate, {
        status: sendsBack ? 'rejected' : 'approved',
        ...(attachmentsSupported && upload.attachmentIds.length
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
              ...(dropStages?.length ? { recompose: { skip: dropStages } } : {}),
              ...(learningsRitual && learnings.trim() ? { learnings: learnings.trim() } : {}),
            },
      });
      onDecided();
    } catch (err) {
      setError(
        err instanceof Error && err.message ? err.message : 'The decision could not be recorded.',
      );
    } finally {
      setSending(false);
    }
  };
  const confirm = (decision: Decision, extras?: ApprovalExtras) => {
    setConfirming(null);
    void submit(decision, extras);
  };

  const approveLabel =
    gate.nextStageId !== undefined
      ? gate.nextStageId
        ? `Approve — continue to ${displayStageName(gate.nextStageId)}`
        : 'Approve — complete workflow'
      : 'Approve stage';
  // Feedback or a file makes "Request changes" the likely answer; a review
  // with nothing to look at has no obvious one.
  const approveVariant = nothingToReview || hasReviewFeedback ? 'outline' : 'default';
  const overrideAction = `Accept ${blockingLabel} and approve…`;
  // Rarer ways to approve. With plain approve on offer they fold into its
  // menu; without it each is a button of its own.
  const approveVariants = [
    ...skipTargets.map((target) => ({
      key: `skip-${target}`,
      label: `Approve and skip ahead to ${displayStageName(target)}…`,
      disabled: readOnly || submitting,
      open: () => setConfirming({ kind: 'skip', target }),
    })),
    ...(reshapeTargets.length > 0
      ? [
          {
            key: 'reshape',
            label: 'Approve and reshape upcoming stages…',
            disabled: readOnly || submitting,
            open: () => {
              // Nothing is preselected: every stage left out is a choice.
              setDroppedStages([]);
              setConfirming({ kind: 'reshape' });
            },
          },
        ]
      : []),
    ...(canGrantAutonomy
      ? [
          {
            key: 'grant-autonomy',
            label: 'Approve and continue autonomously…',
            disabled: spaceReadOnly || submitting || !synced,
            open: () => setConfirming({ kind: 'grant-autonomy' }),
          },
        ]
      : []),
    ...(canOverride
      ? [
          {
            key: 'override-and-approve',
            label: overrideAction,
            disabled: spaceReadOnly || submitting,
            open: () => setConfirming({ kind: 'override-and-approve' }),
          },
        ]
      : []),
  ];

  return (
    <section
      aria-labelledby={headingId}
      className="space-y-4 rounded-lg border border-agent-waiting/30 bg-agent-waiting/5 p-4"
    >
      <div className="space-y-1">
        <h2 id={headingId} className="text-sm font-semibold">
          Decision
        </h2>
        <StagePermissionNotice {...permission} review />
      </div>

      <div className="space-y-2">
        <Label htmlFor="review-feedback">Feedback for the agent</Label>
        <CollaborativeTextarea
          id="review-feedback"
          yText={feedbackText}
          awareness={awareness}
          value={feedback}
          onChange={setFeedback}
          // Four rows: from there the editor shows who else is writing, and where.
          rows={4}
          // Long feedback is written in a full-size editor (#1235).
          fullSizeTitle="Feedback for the agent"
          placeholder="Guidance for the next stages, or what has to change before you approve"
          className={cn(FIELD_CLASS, 'min-h-[60px]')}
          disabled={documentReadOnly || cannotEdit || submitting || !synced}
        />
        <p className="text-xs text-muted-foreground">
          Optional when you approve. Needed to request changes
          {attachmentsSupported ? ', unless you attach a file.' : '.'}
        </p>
        {remoteUsers.size > 0 && (
          <div className="flex items-center gap-1">
            {Array.from(remoteUsers.values()).map((user, index) => (
              <div
                key={index}
                className="flex h-5 w-5 items-center justify-center rounded-full text-2xs text-white"
                style={{ backgroundColor: user.color }}
              >
                {user.name?.charAt(0)}
              </div>
            ))}
            <span className="text-xs text-primary">collaborating</span>
          </div>
        )}
      </div>

      {attachmentsSupported && <GateAttachments upload={upload} disabled={readOnly || sending} />}

      {learningsRitual && (
        <Disclosure
          variant="inline"
          className="block"
          title="Anything to add for next time? (optional)"
          summary={learnings.trim() ? 'Added' : undefined}
          // The text lives in this component: folding the field keeps it.
          contentClassName="space-y-2"
        >
          <textarea
            id="review-learnings"
            aria-label="Anything to add for next time? (optional)"
            value={learnings}
            onChange={(event) => setLearnings(event.target.value)}
            maxLength={LEARNINGS_MAX_LENGTH}
            rows={2}
            placeholder="A convention, constraint or gotcha that should steer future work in this project."
            className={cn(FIELD_CLASS, 'min-h-[44px]')}
            disabled={readOnly || submitting}
          />
          <p className="flex justify-between gap-2 text-xs text-muted-foreground">
            <span>
              Recorded as a project guardrail when you approve. Leaving it empty records that there
              was nothing to add.
            </span>
            <span aria-live="polite" data-testid="review-learnings-count">
              {learnings.length}/{LEARNINGS_MAX_LENGTH}
            </span>
          </p>
        </Disclosure>
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          Your decision was not recorded: {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant={hasReviewFeedback ? 'default' : 'outline'}
          disabled={readOnly || submitting || !synced || !hasReviewFeedback}
          onClick={() => void submit('request-changes')}
        >
          Request changes
        </Button>
        {loopBackTarget && (
          <Button
            variant="outline"
            className={LONG_LABEL}
            disabled={readOnly || submitting || !synced}
            onClick={() => setConfirming({ kind: 'loop-back' })}
          >
            Send back to {displayStageName(loopBackTarget)}…
          </Button>
        )}
        {!canApprove &&
          approveVariants.map((variant) => (
            <Button
              key={variant.key}
              variant="outline"
              className={LONG_LABEL}
              disabled={variant.disabled}
              onClick={variant.open}
            >
              {variant.label}
            </Button>
          ))}
        {canApprove && (
          <div className="inline-flex max-w-full">
            <Button
              variant={approveVariant}
              className={cn(LONG_LABEL, 'min-w-0', approveVariants.length > 0 && 'rounded-r-none')}
              disabled={readOnly || submitting}
              loading={submitting}
              onClick={() => void submit('approve')}
            >
              {approveLabel}
            </Button>
            {approveVariants.length > 0 && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button
                    ref={menuTrigger}
                    type="button"
                    variant={approveVariant}
                    size="icon"
                    aria-label="More ways to approve"
                    className={cn(
                      'h-auto min-h-9 shrink-0 rounded-l-none',
                      approveVariant === 'default'
                        ? 'border-l border-primary-foreground/25'
                        : '-ml-px',
                    )}
                    disabled={submitting}
                  >
                    <ChevronDown aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="min-w-64"
                  onCloseAutoFocus={runPendingMenuAction}
                >
                  {approveVariants.map((variant) => (
                    <DropdownMenuItem
                      key={variant.key}
                      disabled={variant.disabled}
                      onSelect={afterMenuCloses(variant.open)}
                    >
                      {variant.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </div>

      {!canApprove && blockingFindings.length > 0 && (
        <p className="text-xs text-muted-foreground sm:text-right">
          Approving is not offered while a blocking finding is open. Request changes to have it
          resolved
          {canOverride
            ? ', or accept it on the record.'
            : overrideOffered
              ? ', or ask a space owner to accept it on the record.'
              : '.'}
        </p>
      )}

      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocusAfterConfirm}>
          {confirming?.kind === 'loop-back' && loopBackTarget && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Send this work back to {displayStageName(loopBackTarget)}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {displayStageName(loopBackTarget)} and this stage re-run from scratch with your
                  feedback. Their earlier plan approvals and reviews will be invalidated.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep reviewing</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => confirm('loop-back')}>
                  Send back and re-run
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {confirming?.kind === 'skip' && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Approve and skip ahead to {displayStageName(confirming.target)}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Every conditional stage between this one and {displayStageName(confirming.target)}{' '}
                  is marked skipped, and later stages treat their outputs as absent.{' '}
                  {displayStageName(confirming.target)} itself runs in full. A skipped stage can be
                  brought back later by rewinding to it.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep reviewing</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => confirm('approve', { skipTo: confirming.target })}
                >
                  Approve and skip ahead
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {confirming?.kind === 'reshape' && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Approve and reshape upcoming stages?</AlertDialogTitle>
                <AlertDialogDescription>
                  Choose the optional stages this run no longer needs. They are marked skipped when
                  you approve, the run continues, and later stages treat their outputs as absent. A
                  skipped stage can be brought back later by rewinding to it.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <fieldset className="space-y-1">
                <legend className="mb-1 text-sm font-medium">Stages to leave out</legend>
                {reshapeTargets.map((stageId) => (
                  <label
                    key={stageId}
                    className="flex min-h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-sm hover:bg-accent/40"
                    data-testid={`review-reshape-${stageId}`}
                  >
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 accent-primary"
                      checked={droppedStages.includes(stageId)}
                      onChange={() => toggleDroppedStage(stageId)}
                    />
                    <span className="min-w-0 break-words">{displayStageName(stageId)}</span>
                  </label>
                ))}
              </fieldset>
              <p className="text-xs text-muted-foreground">
                To bring a stage back or change more of the plan, use Reshape remaining stages on
                the intent page.
              </p>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep reviewing</AlertDialogCancel>
                <AlertDialogAction
                  disabled={droppedStages.length === 0}
                  // In the order of the plan, whatever the order of the clicks.
                  onClick={() =>
                    confirm('approve', {
                      dropStages: reshapeTargets.filter((id) => droppedStages.includes(id)),
                    })
                  }
                >
                  {droppedStages.length === 0
                    ? 'Approve and skip stages'
                    : droppedStages.length === 1
                      ? 'Approve and skip 1 stage'
                      : `Approve and skip ${droppedStages.length} stages`}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {confirming?.kind === 'grant-autonomy' && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Approve this stage and run the remaining construction stages without stopping?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Later construction stages will be approved automatically while their checks are
                  clean. A failure, a plan approval, a blocking finding, or a reviewer that is not
                  ready still stops and asks you. This applies for the rest of the intent, rewinds
                  included, until the intent is cancelled.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep reviewing</AlertDialogCancel>
                <AlertDialogAction onClick={() => confirm('grant-autonomy')}>
                  Approve and run autonomously
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
          {confirming?.kind === 'override-and-approve' && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Accept {blockingLabel} and approve?</AlertDialogTitle>
                <AlertDialogDescription>
                  Your name and the finding codes are recorded with this approval, together with the
                  reason you give.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {blockingFindings.map((item) => (
                  <li key={`${item.code}-${item.title}`}>{item.title}</li>
                ))}
              </ul>
              <div className="space-y-1.5">
                <Label htmlFor="override-reason">
                  Why are you accepting {blockingFindings.length === 1 ? 'it' : 'them'}?
                </Label>
                <textarea
                  id="override-reason"
                  value={overrideReason}
                  onChange={(event) => setOverrideReason(event.target.value)}
                  maxLength={OVERRIDE_REASON_MAX_LENGTH}
                  rows={2}
                  placeholder="For example: the claim is sourced in the linked ADR."
                  className={cn(FIELD_CLASS, 'min-h-[44px]')}
                />
                <p className="text-right text-xs text-muted-foreground" aria-live="polite">
                  {overrideReason.length}/{OVERRIDE_REASON_MAX_LENGTH}
                </p>
              </div>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep reviewing</AlertDialogCancel>
                <AlertDialogAction
                  disabled={!overrideReason.trim()}
                  onClick={() => confirm('override-and-approve')}
                >
                  Accept and approve
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
