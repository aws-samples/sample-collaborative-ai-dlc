import { useGateAttachments } from '@/hooks/useGateAttachments';
import { GateAttachments, GateAttachmentControl, GateAttachmentFiles } from './GateAttachments';
import { useCollaborativeReviewFeedback } from '@/hooks/useCollaborativeReviewFeedback';
import { CollaborativeTextarea } from '@/components/CollaborativeTextarea';
import { StagePermissionNotice } from './StagePermissionNotice';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { intentsService, type GateAnswer, type IntentGate } from '@/services/intents';
import { useIntent } from '@/contexts/IntentContext';
import { isNativeIntent } from '@/lib/nativeIntent';
import QuestionEditor, { type QuestionReferences } from '@/components/QuestionEditor';
import { useIntentGraph } from '@/hooks/useIntentGraph';
import type { Question } from '@/services/questions';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ClipboardCheck, FilePenLine } from 'lucide-react';
import { buildUnitBranchItems, type UnitBranchItem } from '@/components/intent/CodeSection';
import { UnitBranchEntry } from '@/components/intent/UnitBranchEntry';
import type { YjsConnection } from '@/hooks/useYjsDocument';
import { humanizeStageId } from './documentHelpers';

// Map a v2 HUMAN# gate to the right editor, keyed by the intent collaboration
// scope. `question` gates render the structured QuestionEditor; approval and
// review-verdict gates render prompt + options, including engine batch reviews.
// Engine-gate option → answer status (WP5 construction gates): reject-flavored
// options retire the gate as 'rejected'; approve-flavored as 'approved'; the
// rest (retry/skip/abort/autonomous/gated) are plain answers.
const engineGateStatusFor = (opt: string): GateAnswer['status'] =>
  /^(reject|request-changes)/i.test(opt)
    ? 'rejected'
    : // `override-and-approve` IS an approval: the human accepted the blocking
      // findings on the record. Recording it as a plain answer would leave the
      // gate — and the intent badge — reading as undecided.
      /^(approve|accept-as-is|override-and-approve)/i.test(opt)
      ? 'approved'
      : 'answered';

const gateOptionLabel = (option: string) =>
  option.replace(/[-_]/g, ' ').replace(/^./, (first) => first.toUpperCase());

export interface GateCardProps {
  gate: IntentGate;
  projectId: string;
  intentId: string;
  userName: string;
  onAnswer: (gate: IntentGate, input: GateAnswer) => Promise<void>;
  /** Live-collaboration state owned by a parent card (see QuestionEditor). */
  connection?: YjsConnection;
  onRetry?: () => void;
  hideConnectionAlert?: boolean;
}

export function GateCard({
  gate,
  projectId,
  intentId,
  userName,
  onAnswer: answer,
  connection,
  onRetry,
  hideConnectionAlert,
}: GateCardProps) {
  const intentContext = useIntent();
  const supportsAttachments = intentContext.detail?.intent?.gateAttachmentsSupported === true;
  const upload = useGateAttachments(
    projectId,
    intentId,
    gate.humanTaskId,
    supportsAttachments && gate.kind !== 'validation',
    intentContext.attachmentVersion,
  );
  const onAnswer = (target: IntentGate, input: GateAnswer) => {
    if (supportsAttachments && upload.busy) return Promise.resolve();
    return answer(target, {
      ...input,
      ...(supportsAttachments && upload.attachmentIds.length
        ? { attachmentIds: upload.attachmentIds }
        : {}),
    });
  };
  const navigate = useNavigate();
  const { readOnly: spaceReadOnly, role } = useSpacePermissions();
  const {
    gateAccess,
    stageNameOf: gateStageNameOf,
    detail,
    openArtifactPreview,
    openItemPreview,
  } = intentContext;
  const permission = gateAccess(gate);
  // A note rides the answer into the conversation of a stage. A native intent
  // has none, and nothing would deliver the note, so it is not offered. Files
  // with an answer sit in the same block; a native intent takes none either.
  const offersNote = !isNativeIntent(detail?.intent);
  const readOnly =
    spaceReadOnly || !permission.access?.decide || (supportsAttachments && upload.busy);
  const cannotEdit = spaceReadOnly || !permission.access?.edit;
  // Recovery: any writer may choose Retry on the engine's failed-unit
  // questions; every other option keeps its decision permission.
  const recoveryRetry = (option: string) =>
    option === 'retry' && gate.humanTaskId.startsWith('eg-') && !spaceReadOnly;
  const optionDisabled = (option: string) =>
    ['override-and-approve', 'grant-autonomy', 'autonomous'].includes(option)
      ? role !== 'owner'
      : readOnly && !recoveryRetry(option);
  const resolvedStageName = gate.stageInstanceId ? gateStageNameOf(gate.stageInstanceId) : null;
  const stageLabel =
    resolvedStageName && resolvedStageName !== gate.stageInstanceId
      ? humanizeStageId(resolvedStageName)
      : null;
  const notice = <StagePermissionNotice {...permission} stageLabel={stageLabel} />;
  // Shared graph cache: lets references such as FR2.4 or dec-session-tokens in a question
  // link to the matching artifact or derived-item preview.
  const { derivedItems } = useIntentGraph(projectId, intentId);
  const [overrideDraft, setOverrideDraft] = useState({ humanTaskId: gate.humanTaskId, reason: '' });
  const overrideReason = overrideDraft.humanTaskId === gate.humanTaskId ? overrideDraft.reason : '';
  // Free-text feedback for engine gates offering 'request-changes' (skeleton /
  // batch revision loops): sent as { decision, feedback } so the engine
  // re-runs the increment with it and re-asks.
  const { feedback, getFeedback, setFeedback, feedbackText, awareness, synced, documentReadOnly } =
    useCollaborativeReviewFeedback({
      projectId,
      intentId,
      humanTaskId: gate.humanTaskId,
      userName,
      enabled:
        gate.status === 'pending' &&
        Array.isArray(gate.options) &&
        gate.options.some((opt) => typeof opt === 'string' && /^request-changes/i.test(opt)),
    });
  const question = useMemo<Question | null>(() => {
    let parsed: Question['questions'];
    try {
      parsed = gate.questions ? JSON.parse(gate.questions) : [];
    } catch {
      parsed = [];
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return {
      id: gate.humanTaskId,
      agent: gate.stageInstanceId ?? 'agent',
      questions: parsed,
      sprintId: '',
      createdAt: gate.createdAt ?? '',
      ...(gate.draftAnswer ? { draftAnswer: gate.draftAnswer } : {}),
    };
  }, [gate]);
  const artifacts = detail?.artifacts;
  const references = useMemo<QuestionReferences>(
    () => ({
      artifacts: artifacts ?? [],
      derivedItems,
      onOpenArtifact: openArtifactPreview,
      onOpenItem: openItemPreview,
    }),
    [artifacts, derivedItems, openArtifactPreview, openItemPreview],
  );
  const walkingSkeletonBranch = useMemo<UnitBranchItem | null>(() => {
    if (!gate.prompt?.startsWith('Walking skeleton') || !gate.unitSlug) return null;
    return (
      (detail
        ? buildUnitBranchItems(detail).find(
            (item) =>
              item.unitSlug === gate.unitSlug &&
              (gate.sectionIndex == null || item.sectionIndex === gate.sectionIndex),
          )
        : null) ?? {
        sectionIndex: gate.sectionIndex ?? null,
        unitSlug: gate.unitSlug,
        branch: null,
        targets: [],
      }
    );
  }, [detail, gate.prompt, gate.sectionIndex, gate.unitSlug]);

  if (gate.kind === 'validation') {
    const stageArtifacts =
      detail?.artifacts.filter((a) => a.createdByStageInstanceId === gate.stageInstanceId) ?? [];
    return (
      <Card
        className="border-agent-waiting/40 bg-agent-waiting/5"
        data-testid="validation-gate-card"
      >
        <CardContent className="space-y-3 py-3">
          <div>
            <p className="text-sm font-medium">
              Review the results of {gateStageNameOf(gate.stageInstanceId ?? gate.humanTaskId)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              The agent finished this stage and produced {stageArtifacts.length} artifact
              {stageArtifacts.length === 1 ? '' : 's'}. Review them and approve or request changes.
            </p>
            {gate.loopBackReason && (
              <p className="mt-1 text-xs text-warning-fg">
                The agent recommends revising the generated code: {gate.loopBackReason}
                {gate.loopBackStatus !== 'offered' && gate.loopBackNote
                  ? ` ${gate.loopBackNote}`
                  : ''}
              </p>
            )}
          </div>
          {stageArtifacts.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {stageArtifacts.map((a) => (
                <Badge key={a.id} variant="outline" className="border-border bg-card text-[11px]">
                  {a.title || a.id}
                </Badge>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() =>
                navigate(`/space/${projectId}/intent/${intentId}/review/${gate.humanTaskId}`)
              }
            >
              <ClipboardCheck className="mr-1.5 h-4 w-4" />
              Review stage
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (gate.kind === 'review-verdict') {
    const options = Array.isArray(gate.options)
      ? gate.options.filter((o): o is string => typeof o === 'string')
      : [];
    return (
      <div>
        <div className="pb-2">{notice}</div>
        <Card className="border-agent-waiting/40 bg-agent-waiting/5 shadow-none">
          <CardContent className="space-y-3 p-3">
            <p className="text-sm font-medium">{gate.prompt || 'Review verdict required'}</p>
            {supportsAttachments && <GateAttachments upload={upload} disabled={readOnly} />}
            <div className="flex flex-wrap gap-2">
              {options.length > 0 ? (
                options.map((opt) => (
                  <Button
                    disabled={optionDisabled(opt) || (supportsAttachments && upload.busy)}
                    key={opt}
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      onAnswer(gate, {
                        answer: opt,
                        status: /reject/i.test(opt) ? 'rejected' : 'answered',
                      })
                    }
                  >
                    {gateOptionLabel(opt)}
                  </Button>
                ))
              ) : (
                <>
                  <Button
                    disabled={readOnly}
                    size="sm"
                    onClick={() => onAnswer(gate, { answer: 'approve', status: 'approved' })}
                  >
                    Approve
                  </Button>
                  <Button
                    disabled={readOnly}
                    size="sm"
                    variant="outline"
                    onClick={() => onAnswer(gate, { answer: 'reject', status: 'rejected' })}
                  >
                    Reject
                  </Button>
                </>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!question) {
    // A non-structured gate — the engine's construction gates (walking
    // skeleton / autonomy ladder / batch / halt-and-ask, docs/v2-parallel.md
    // WP5) arrive as kind 'approval' with a prompt and an options array; each
    // option submits `{ decision }` (the shape the orchestrator's parseChoice
    // consumes). Gates offering 'request-changes' carry the free-text feedback
    // below with the answer — the engine re-runs the increment with it and
    // re-asks (upstream stage-protocol §1), so a reject never kills the run.
    const options = Array.isArray(gate.options)
      ? gate.options.filter((o): o is string => typeof o === 'string')
      : [];
    const offersRevision = options.some((o) => /^request-changes/i.test(o));
    const offersOverride = options.includes('override-and-approve');
    const prompt =
      walkingSkeletonBranch?.branch && gate.prompt
        ? gate.prompt.replace(` (branch ${walkingSkeletonBranch.branch})`, '')
        : gate.prompt;
    const displayPrompt = prompt?.replace(/\b[\w-]+\b/g, (word) =>
      options.includes(word) ? gateOptionLabel(word) : word,
    );
    return (
      <div>
        <div className="pb-2">{notice}</div>
        <Card className="border-agent-waiting/40 bg-agent-waiting/5 shadow-none">
          <CardContent className="space-y-3 p-3">
            {gate.unitSlug && (
              <Badge variant="outline" size="sm" className="font-normal">
                unit {gate.unitSlug}
              </Badge>
            )}
            <p className="whitespace-pre-line text-sm">{displayPrompt || 'Approval required'}</p>
            {walkingSkeletonBranch && (
              <UnitBranchEntry
                item={walkingSkeletonBranch}
                className="border border-border/60 bg-muted/20"
              />
            )}
            {offersRevision && (
              <div className="space-y-3 rounded-md border bg-background/60 p-3">
                <Label
                  htmlFor={`gate-feedback-${gate.humanTaskId}`}
                  className="text-sm font-medium"
                >
                  Feedback for requested changes (optional)
                </Label>
                <CollaborativeTextarea
                  yText={feedbackText}
                  awareness={awareness}
                  disabled={cannotEdit || documentReadOnly || !synced}
                  id={`gate-feedback-${gate.humanTaskId}`}
                  aria-label="Feedback for requested changes (optional)"
                  value={feedback}
                  onChange={setFeedback}
                  placeholder="Describe what should change. Sent when you choose “Request changes” so the agent can revise the work."
                  rows={2}
                  className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
                />
              </div>
            )}
            {offersOverride && (
              <div className="space-y-1">
                <Label htmlFor={`gate-override-${gate.humanTaskId}`}>
                  Override reason (required)
                </Label>
                <Textarea
                  id={`gate-override-${gate.humanTaskId}`}
                  value={overrideReason}
                  onChange={(event) =>
                    setOverrideDraft({ humanTaskId: gate.humanTaskId, reason: event.target.value })
                  }
                  disabled={spaceReadOnly || role !== 'owner'}
                  maxLength={300}
                  placeholder="Why is it appropriate to accept this finding?"
                  rows={2}
                />
              </div>
            )}
            {supportsAttachments && <GateAttachments upload={upload} disabled={readOnly} />}
            <div className="flex flex-wrap gap-2">
              {options.length > 0 ? (
                options.map((opt) => (
                  <Button
                    disabled={
                      optionDisabled(opt) ||
                      (supportsAttachments && upload.busy) ||
                      (opt === 'override-and-approve' && !overrideReason.trim())
                    }
                    key={opt}
                    size="sm"
                    variant={engineGateStatusFor(opt) === 'rejected' ? 'outline' : 'default'}
                    onClick={() =>
                      onAnswer(gate, {
                        answer: {
                          decision: opt,
                          ...(opt === 'override-and-approve'
                            ? { reason: overrideReason.trim() }
                            : {}),
                          ...(/^request-changes/i.test(opt) && getFeedback().trim()
                            ? { feedback: getFeedback().trim() }
                            : {}),
                        },
                        status: engineGateStatusFor(opt),
                      })
                    }
                  >
                    {gateOptionLabel(opt)}
                  </Button>
                ))
              ) : (
                <Button
                  disabled={readOnly}
                  size="sm"
                  onClick={() => onAnswer(gate, { answer: { approved: true }, status: 'approved' })}
                >
                  Approve
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div>
      <div className="pb-2">{notice}</div>
      <QuestionEditor
        attachmentsBusy={supportsAttachments && upload.busy}
        hasAttachments={supportsAttachments && upload.files.length > 0}
        hasQuestionAttachments={(index) =>
          supportsAttachments && upload.files.some((file) => file.questionIndex === index)
        }
        renderAnswerAttachmentControl={
          supportsAttachments
            ? (index, disabled) => (
                <GateAttachmentControl
                  upload={upload}
                  disabled={disabled || readOnly}
                  questionIndex={index}
                />
              )
            : undefined
        }
        renderAnswerAttachmentFiles={
          supportsAttachments
            ? (index, disabled) => (
                <GateAttachmentFiles
                  upload={upload}
                  disabled={disabled || readOnly}
                  questionIndex={index}
                />
              )
            : undefined
        }
        canEdit={!cannotEdit}
        canSubmit={!readOnly}
        question={question}
        message={gate.message}
        // The choices of a native intent are those a run of its methodology
        // reported, described in its own words.
        ownWordsByLabel={isNativeIntent(detail?.intent)}
        references={references}
        scope={{ kind: 'intent', id: intentId, projectId }}
        userName={userName}
        connection={connection}
        onRetry={onRetry}
        hideConnectionAlert={hideConnectionAlert}
        onAnswer={(structuredAnswer, agentNote) =>
          onAnswer(gate, {
            answer: structuredAnswer,
            ...(agentNote ? { steering: agentNote } : {}),
          })
        }
        onAutoSave={async (draft) => {
          await intentsService.saveGateDraft(projectId, intentId, gate.humanTaskId, draft);
        }}
      >
        {(agentNote) =>
          offersNote && (
            <div className="space-y-3 rounded-md border bg-background/60 p-3">
              <Disclosure
                variant="inline"
                className="block [&>[data-slot=disclosure-header]]:px-1"
                contentClassName="space-y-3 px-1 pb-1"
                title={
                  <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded bg-primary/10 text-primary">
                      <FilePenLine aria-hidden="true" className="size-3.5" />
                    </span>
                    Add a note to the agent (optional)
                  </span>
                }
              >
                <CollaborativeTextarea
                  id={`gate-note-${gate.humanTaskId}`}
                  aria-label="Add a note to the agent (optional)"
                  yText={agentNote.yText}
                  awareness={agentNote.awareness}
                  value={agentNote.value}
                  onChange={agentNote.onChange}
                  disabled={readOnly || agentNote.disabled}
                  onFocus={agentNote.onFocus}
                  onBlur={agentNote.onBlur}
                  placeholder="Redirect the agent if it is heading the wrong way — e.g. 'Stop building the REST layer; integrate with the existing event bus instead.' Sent with your answer and overrides the agent's current plan."
                  rows={4}
                  className="rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm"
                />
                {supportsAttachments && <GateAttachments upload={upload} disabled={readOnly} />}
              </Disclosure>
            </div>
          )
        }
      </QuestionEditor>
    </div>
  );
}
