import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useEffect, useId, useState, useCallback, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  useCollaborativeStructuredAnswer,
  type CollabScope,
} from '../hooks/useCollaborativeStructuredAnswer';
import type { YjsConnection } from '../hooks/useYjsDocument';
import { CollaborativeTextarea } from './CollaborativeTextarea';
import { CollaborationStatusAlert } from '@/components/collab/CollaborationStatusAlert';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Send } from 'lucide-react';
import { DiscussButton } from '@/components/discussion';
import {
  ArtifactMarkdown,
  PreviewReferenceText,
  type MarkdownArtifactLink,
  type MarkdownDerivedItemLink,
  type OpenArtifact,
} from '@/components/intent/ArtifactMarkdown';
import type {
  DraftAnswer,
  Question,
  StructuredQuestion,
  StructuredAnswer,
  QuestionOption,
} from '../services/questions';

/**
 * The artifacts and derived items a question may mention. When given, matching
 * references in the question and its options link to their previews.
 */
export interface QuestionReferences {
  artifacts: MarkdownArtifactLink[];
  derivedItems: MarkdownDerivedItemLink[];
  onOpenArtifact: OpenArtifact;
  onOpenItem: (itemId: string) => void;
}

// The shared note to the agent, for a CollaborativeTextarea in the children.
export interface AgentNoteBinding {
  yText: ReturnType<ReturnType<typeof useCollaborativeStructuredAnswer>['getAgentNoteText']>;
  awareness: ReturnType<typeof useCollaborativeStructuredAnswer>['awareness'];
  value: string;
  // Only the unshared fallback textarea calls this; the shared editor writes
  // to yText itself.
  onChange: (value: string) => void;
  disabled: boolean;
  onFocus: () => void;
  onBlur?: () => void;
}
interface Props {
  /**
   * Content below the questions. As a function it is given the shared note to
   * the agent, which is edited with the answer and saved in its draft.
   */
  children?: React.ReactNode | ((agentNote: AgentNoteBinding) => React.ReactNode);
  attachmentsBusy?: boolean;
  hasAttachments?: boolean;
  hasQuestionAttachments?: (questionIndex: number) => boolean;
  renderAnswerAttachmentControl?: (questionIndex: number, disabled: boolean) => React.ReactNode;
  renderAnswerAttachmentFiles?: (questionIndex: number, disabled: boolean) => React.ReactNode;
  canEdit?: boolean;
  canSubmit?: boolean;
  question: Question;
  /**
   * What the agent said when it asked, as Markdown. Shown above the questions,
   * in the same card. Without it the card holds the questions alone.
   */
  message?: string | null;
  /**
   * Whether a choice opens the field for the member's own words by its label
   * alone. By default its description counts as well, which fits choices an
   * agent wrote for this editor. A choice that is reported as it was asked
   * elsewhere describes itself in any words ("Share it with the other
   * services"), and must not take the row "Other (free text)" away for that.
   */
  ownWordsByLabel?: boolean;
  /**
   * Whether the one choice a member picks for a question takes a comment in
   * their own words, sent with the choice: an approval with a remark. The
   * field of the comment stands below the picked choice, and below the
   * choices before one is picked where no row "Other (free text)" would
   * show a field. By default a question for one choice takes a choice or a
   * text, and only a choice that asks for words opens a field.
   */
  commentOnChoice?: boolean;
  references?: QuestionReferences;
  scope: CollabScope;
  userName: string;
  onAnswer: (structuredAnswer: StructuredAnswer, agentNote: string) => Promise<void>;
  onAutoSave?: (draftAnswer: DraftAnswer) => Promise<void>;
  onFocus?: () => void;
  onBlur?: () => void;
  /**
   * A parent that owns the live-collaboration state (one alert for several
   * editors) passes it here; otherwise the editor reads its own document.
   */
  connection?: YjsConnection;
  onRetry?: () => void;
  hideConnectionAlert?: boolean;
}

export default function QuestionEditor({
  question,
  message,
  ownWordsByLabel = false,
  commentOnChoice = false,
  children,
  attachmentsBusy = false,
  hasAttachments = false,
  hasQuestionAttachments,
  renderAnswerAttachmentControl,
  renderAnswerAttachmentFiles,
  references,
  scope,
  userName,
  onAnswer,
  onAutoSave,
  canEdit = true,
  canSubmit = true,
  onFocus,
  onBlur,
  connection: connectionProp,
  onRetry,
  hideConnectionAlert = false,
}: Props) {
  const { readOnly } = useSpacePermissions();
  const {
    doc,
    selections,
    freeTexts,
    setSelection,
    setFreeText,
    getFreeText,
    addContributor,
    synced,
    connection: ownConnection,
    retryNow,
    awareness,
    remoteUsers,
    documentReadOnly,
    agentNote,
    getAgentNoteText,
    initFromDraft,
    toStructuredAnswer,
  } = useCollaborativeStructuredAnswer(
    scope,
    question.id,
    question.questions.length,
    userName,
    readOnly || !canEdit ? undefined : onAutoSave,
  );
  const connection = connectionProp ?? ownConnection;
  const retry = onRetry ?? retryNow;
  // Selections live in the shared Yjs document: nothing can be chosen or
  // submitted before its first sync. The alert above explains the lock.
  const locked = !synced;

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groupName = useId();

  const seededDoc = useRef<typeof doc | null>(null);
  useEffect(() => {
    if (!synced || !canEdit || readOnly || documentReadOnly) return;
    if (!question.draftAnswer || seededDoc.current === doc) return;
    initFromDraft(question.draftAnswer);
    seededDoc.current = doc;
  }, [synced, canEdit, readOnly, documentReadOnly, question.draftAnswer, doc, initFromDraft]);

  const handleSubmit = async () => {
    if (documentReadOnly || readOnly || !canSubmit || submitting || attachmentsBusy) return;
    const answer = toStructuredAnswer();
    const allAnswered = answer.answers.every(
      (a, i) =>
        a.selectedOptions.length > 0 ||
        (a.freeText && a.freeText.trim().length > 0) ||
        hasQuestionAttachments?.(i),
    );
    if (!allAnswered && !(hasAttachments && question.questions.length === 1)) return;

    setSubmitting(true);
    setError(null);
    try {
      await onAnswer(answer, agentNote.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit answer');
      setSubmitting(false);
    }
  };

  const total = question.questions.length;
  const answeredCount = question.questions.filter((_, i) => {
    const sel = selections.get(i) || [];
    const ft = freeTexts.get(i) || '';
    return sel.length > 0 || ft.trim().length > 0 || hasQuestionAttachments?.(i);
  }).length;
  const allAnswered = answeredCount === total;

  const remoteCount = remoteUsers.size;
  const blocked = documentReadOnly || readOnly || submitting || locked;

  return (
    <div
      data-slot="question-editor"
      className="rounded-lg border border-agent-waiting/40 bg-agent-waiting/5 p-3"
    >
      {!hideConnectionAlert && (
        <CollaborationStatusAlert
          connection={connection}
          onRetry={retry}
          context="answers"
          className="mb-3"
        />
      )}

      <QuestionMessage message={message} references={references} />

      {remoteCount > 0 && (
        <div className="mb-3 flex items-center gap-1">
          {Array.from(remoteUsers.values()).map((u, i) => (
            <span
              key={i}
              aria-hidden="true"
              className="flex h-5 w-5 items-center justify-center rounded-full text-2xs font-medium text-white"
              style={{ backgroundColor: u.color }}
            >
              {u.name?.charAt(0)}
            </span>
          ))}
          <span className="text-xs text-primary">
            {remoteCount === 1 ? '1 person is' : `${remoteCount} people are`} answering with you
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mb-3 rounded border border-destructive/20 bg-destructive/10 px-2 py-1 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      <div className="space-y-3">
        {question.questions.map((q, qIdx) => (
          <StructuredQuestionBlock
            key={qIdx}
            question={q}
            ownWordsByLabel={ownWordsByLabel}
            commentOnChoice={commentOnChoice}
            references={references}
            attachmentControl={renderAnswerAttachmentControl?.(
              qIdx,
              documentReadOnly || readOnly || !canSubmit || submitting || !synced,
            )}
            attachmentFiles={renderAnswerAttachmentFiles?.(
              qIdx,
              documentReadOnly || readOnly || !canSubmit || submitting || !synced,
            )}
            questionIndex={qIdx}
            totalQuestions={total}
            groupName={`${groupName}-${qIdx}`}
            selectedOptions={selections.get(qIdx) || []}
            freeText={freeTexts.get(qIdx) || ''}
            freeTextDoc={getFreeText(qIdx)}
            awareness={awareness}
            onSelectionChange={(indices) => setSelection(qIdx, indices)}
            onFreeTextChange={(text, cursor) => setFreeText(qIdx, text, cursor)}
            disabled={blocked || !canEdit}
            onFocus={() => {
              addContributor();
              onFocus?.();
            }}
            onBlur={onBlur}
            trailing={
              scope.kind === 'intent' || qIdx === 0 ? (
                <DiscussButton
                  entityType="question"
                  entityId={question.id}
                  questionIndex={scope.kind === 'intent' ? qIdx : undefined}
                  entityTitle={q.text || `${question.agent} agent question`}
                />
              ) : undefined
            }
          />
        ))}
        {typeof children === 'function'
          ? children({
              yText: getAgentNoteText(),
              awareness,
              value: agentNote,
              onChange: (value) => {
                const text = getAgentNoteText();
                text.doc?.transact(() => {
                  text.delete(0, text.length);
                  text.insert(0, value);
                });
              },
              disabled: blocked || !canEdit,
              onFocus: () => {
                addContributor();
                onFocus?.();
              },
              onBlur,
            })
          : children}
      </div>

      {/* `-bottom-6` matches the page scroller's `pb-6` (AppShell): sticky
          offsets are measured from the scroller's content box, so `bottom-0`
          would float the bar 24 px above the edge with text showing below it. */}
      <div
        data-slot="question-editor-submit-bar"
        className="sticky -bottom-6 z-10 -mx-3 -mb-3 mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-b-lg border-t border-agent-waiting/30 bg-card px-3 py-2"
      >
        {total > 1 ? (
          <span role="status" className="text-xs tabular-nums text-muted-foreground">
            {answeredCount} of {total} answered
          </span>
        ) : (
          <span />
        )}
        <Button
          size="sm"
          onClick={handleSubmit}
          disabled={
            (!allAnswered && !(hasAttachments && total === 1)) ||
            blocked ||
            !canSubmit ||
            attachmentsBusy
          }
          loading={submitting}
        >
          <Send aria-hidden="true" />
          {submitting ? 'Submitting…' : total > 1 ? 'Submit all answers' : 'Submit answer'}
        </Button>
      </div>
    </div>
  );
}

function QuestionMarkdown({
  content,
  references,
}: {
  content: string;
  references?: QuestionReferences;
}) {
  if (!references) return <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>;
  return <ArtifactMarkdown content={content} {...references} preserveReferenceText />;
}

/** The agent's message above its questions; nothing for a gate without one. */
function QuestionMessage({
  message,
  references,
}: {
  message?: string | null;
  references?: QuestionReferences;
}) {
  if (!message?.trim()) return null;
  return (
    <div
      data-slot="gate-message"
      className="mb-3 border-b border-agent-waiting/30 pb-3 prose prose-sm max-w-none text-sm text-foreground dark:prose-invert"
    >
      <QuestionMarkdown content={message} references={references} />
    </div>
  );
}

function QuestionOptionText({
  text,
  references,
}: {
  text: string;
  references?: QuestionReferences;
}) {
  if (!references) return <>{text}</>;
  // Links sit inside the option's clickable row, so a link click must not select it.
  return (
    <PreviewReferenceText
      text={text}
      {...references}
      preserveReferenceText
      stopLinkPropagation
      linkClassName="text-primary underline underline-offset-2 hover:text-primary/80"
    />
  );
}

function plainText(markdown: string): string {
  return markdown
    .replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, '$1')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitLeadingBlock(text: string): [string, string | null] {
  const idx = text.indexOf('\n\n');
  if (idx === -1) return [text, null];
  return [text.slice(0, idx), text.slice(idx + 2).trim() || null];
}

/**
 * An agent-provided option that should behave like our free-text "Other":
 * selecting it reveals an inline textarea, and it suppresses our own injected
 * "Other (free text)" block so the two don't double up. Covers explicit
 * review actions ("request changes") and catch-all options the agent writes
 * itself ("Other", "Other (please describe)", "please specify", ...).
 */
function requiresFreeTextOption(opt: QuestionOption, byLabel = false): boolean {
  const l = (byLabel ? opt.label : `${opt.label} ${opt.description ?? ''}`).toLowerCase();
  return (
    l.includes('request changes') ||
    /(^|[^a-z])other([^a-z]|$)/.test(l) ||
    l.includes('please describe') ||
    l.includes('please specify')
  );
}

const COMMENT_PLACEHOLDER = 'Add a comment (optional)...';

/** What the field below a picked choice asks for. */
function choiceFieldPlaceholder(opt: QuestionOption, requiresFreeText: boolean): string {
  if (!requiresFreeText) return COMMENT_PLACEHOLDER;
  return opt.label.toLowerCase().includes('request changes')
    ? 'Describe what needs to change...'
    : 'Type your answer...';
}

function OptionIndicator({ single, checked }: { single: boolean; checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex h-4 w-4 items-center justify-center border-2',
        single ? 'rounded-full' : 'rounded',
        checked ? 'border-primary bg-primary' : 'border-muted-foreground/40',
      )}
    >
      {checked &&
        (single ? (
          <span className="h-2 w-2 rounded-full bg-primary-foreground" />
        ) : (
          <svg
            className="h-2.5 w-2.5 text-primary-foreground"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={3}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        ))}
    </span>
  );
}

/** The text field of a question, with the control for its files in the corner. */
function AnswerField({
  yText,
  awareness,
  value,
  label,
  placeholder,
  rows,
  disabled,
  onFocus,
  onBlur,
  control,
}: {
  yText: import('yjs').Text;
  awareness: import('y-protocols/awareness').Awareness;
  value: string;
  label: string;
  placeholder: string;
  rows: number;
  disabled?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  control?: React.ReactNode;
}) {
  return (
    <>
      <CollaborativeTextarea
        yText={yText}
        awareness={awareness}
        value={value}
        aria-label={label}
        placeholder={placeholder}
        className={cn(
          'w-full px-2 py-1 border border-border rounded-md text-sm bg-background',
          control && 'pr-11 min-h-16',
        )}
        rows={rows}
        disabled={disabled}
        onFocus={onFocus}
        onBlur={onBlur}
      />
      {control && <div className="absolute top-1 right-1">{control}</div>}
    </>
  );
}

const optionRowClass = (selected: boolean, disabled?: boolean) =>
  cn(
    'flex cursor-pointer items-start gap-2 rounded-md border p-2 transition-colors',
    'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1',
    selected
      ? 'border-2 border-primary bg-primary/10 p-[7px]'
      : 'border-border bg-card hover:border-foreground/20 hover:bg-accent/50',
    disabled && 'cursor-not-allowed opacity-50',
  );

/** Renders a single structured question with options + free text */
function StructuredQuestionBlock({
  question,
  ownWordsByLabel = false,
  commentOnChoice = false,
  references,
  questionIndex,
  totalQuestions,
  groupName,
  selectedOptions,
  freeText,
  freeTextDoc,
  awareness,
  onSelectionChange,
  onFreeTextChange,
  disabled,
  onFocus,
  onBlur,
  trailing,
  attachmentControl,
  attachmentFiles,
}: {
  question: StructuredQuestion;
  ownWordsByLabel?: boolean;
  commentOnChoice?: boolean;
  references?: QuestionReferences;
  questionIndex: number;
  totalQuestions: number;
  groupName: string;
  selectedOptions: number[];
  freeText: string;
  freeTextDoc: import('yjs').Text;
  awareness: import('y-protocols/awareness').Awareness;
  onSelectionChange: (indices: number[]) => void;
  onFreeTextChange: (text: string, cursorPos?: number) => void;
  disabled?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  /** Extra control (discuss button) rendered on the title row, right-aligned. */
  trailing?: React.ReactNode;
  attachmentControl?: React.ReactNode;
  attachmentFiles?: React.ReactNode;
}) {
  const isSingle = question.type === 'single';
  const [otherOpen, setOtherOpen] = useState(freeText.length > 0);
  const itemized = totalQuestions > 1;
  // Title row = the markdown's leading block; the rest renders full-width so
  // body paragraphs stay left-aligned with the option rows below.
  const [titleMd, bodyMd] = splitLeadingBlock(question.text);
  const answerLabel = `Answer for: ${plainText(titleMd)}`;
  const commentLabel = `Comment for: ${plainText(titleMd)}`;

  useEffect(() => {
    if (freeText.length > 0) setOtherOpen(true);
  }, [freeText]);

  const hasFreeTextOption = question.options.some((opt) =>
    requiresFreeTextOption(opt, ownWordsByLabel),
  );
  // The text beside the one picked choice is a comment on that choice, and
  // not an answer of its own.
  const commentsChoice = commentOnChoice && isSingle;
  const commented = commentsChoice && selectedOptions.length > 0;
  // A question with a choice that asks for words, an approval, has no row
  // "Other (free text)". Its field for a comment stands below the choices
  // until one is picked: a member looks for it before picking.
  const commentsAhead = commentsChoice && hasFreeTextOption && selectedOptions.length === 0;
  const isOtherActive = !commented && (otherOpen || freeText.length > 0);
  // The words of a choice that asks for them, such as a change request, are
  // the answer itself and no comment: they must not ride along with another
  // choice, an approval least of all.
  const keepsComment =
    commentsAhead ||
    (commented &&
      !selectedOptions.some((index) => {
        const picked = question.options[index];
        return picked !== undefined && requiresFreeTextOption(picked, ownWordsByLabel);
      }));
  const field = {
    yText: freeTextDoc,
    awareness,
    value: freeText,
    disabled,
    onFocus,
    onBlur,
    control: attachmentControl,
  };

  const handleOptionToggle = useCallback(
    (optionIdx: number) => {
      if (disabled) return;
      if (isSingle) {
        onSelectionChange([optionIdx]);
        // A text that stood in the place of a choice, or was the words a
        // choice asked for, goes when a choice is picked. A comment on a
        // choice stays with the member's next choice.
        if (freeText && !keepsComment) onFreeTextChange('');
        setOtherOpen(false);
      } else {
        const newSelection = selectedOptions.includes(optionIdx)
          ? selectedOptions.filter((i) => i !== optionIdx)
          : [...selectedOptions, optionIdx];
        onSelectionChange(newSelection);
      }
    },
    [
      disabled,
      isSingle,
      keepsComment,
      selectedOptions,
      freeText,
      onSelectionChange,
      onFreeTextChange,
    ],
  );

  const handleOtherToggle = useCallback(() => {
    if (disabled) return;
    if (isSingle) {
      onSelectionChange([]);
      setOtherOpen(true);
    } else {
      if (otherOpen) {
        onFreeTextChange('');
        setOtherOpen(false);
      } else {
        setOtherOpen(true);
      }
    }
  }, [disabled, isSingle, otherOpen, onSelectionChange, onFreeTextChange]);

  const showTextarea = isOtherActive || (isSingle && selectedOptions.length === 0);
  const otherChecked = isSingle ? isOtherActive && selectedOptions.length === 0 : isOtherActive;
  const inputType = isSingle ? 'radio' : 'checkbox';

  return (
    <div
      data-slot="structured-question"
      className={cn('scroll-mb-24', itemized && 'rounded-md border bg-background/60 p-3')}
    >
      <div className="mb-2 space-y-2">
        <div className="flex items-center gap-2">
          {itemized && (
            <span className="inline-flex h-5 shrink-0 items-center rounded bg-primary/10 px-1.5 text-2xs font-semibold text-primary">
              Q{questionIndex + 1}
              <span className="ml-1 font-normal text-muted-foreground-on-tint">
                / {totalQuestions}
              </span>
            </span>
          )}
          <div className="min-w-0 flex-1 text-sm font-medium text-foreground prose prose-sm dark:prose-invert max-w-none">
            <QuestionMarkdown content={titleMd} references={references} />
          </div>
          {trailing && <div className="shrink-0">{trailing}</div>}
        </div>
        {bodyMd && (
          <div className="prose prose-sm max-w-none text-sm text-foreground dark:prose-invert">
            <QuestionMarkdown content={bodyMd} references={references} />
          </div>
        )}
      </div>

      {question.type === 'multi' && (
        <p className="mb-1 text-xs text-muted-foreground">Select all that apply</p>
      )}

      <div className="mb-2 space-y-1.5">
        {question.options.map((opt, optIdx) => {
          const isSelected = selectedOptions.includes(optIdx);
          const requiresFreeText = requiresFreeTextOption(opt, ownWordsByLabel);
          return (
            <div key={optIdx}>
              <label className={optionRowClass(isSelected, disabled)}>
                <input
                  type={inputType}
                  name={groupName}
                  className="sr-only"
                  checked={isSelected}
                  disabled={disabled}
                  onChange={() => handleOptionToggle(optIdx)}
                />
                <span className="mt-0.5 flex-shrink-0">
                  <OptionIndicator single={isSingle} checked={isSelected} />
                </span>
                <span className="text-sm">
                  <span className="font-medium text-foreground">
                    <QuestionOptionText text={opt.label} references={references} />
                  </span>
                  {opt.description && (
                    <span
                      className={cn(
                        'ml-1',
                        isSelected ? 'text-muted-foreground-on-tint' : 'text-muted-foreground',
                      )}
                    >
                      &mdash; <QuestionOptionText text={opt.description} references={references} />
                    </span>
                  )}
                </span>
              </label>
              {isSelected && (requiresFreeText || commentsChoice) && (
                <div className="relative mt-1.5 ml-6 mr-2">
                  <AnswerField
                    {...field}
                    label={requiresFreeText ? answerLabel : commentLabel}
                    placeholder={choiceFieldPlaceholder(opt, requiresFreeText)}
                    rows={requiresFreeText ? 4 : 2}
                  />
                </div>
              )}
            </div>
          );
        })}

        {commentsAhead && (
          <div className="relative ml-6 mr-2">
            <AnswerField
              {...field}
              label={commentLabel}
              placeholder={COMMENT_PLACEHOLDER}
              rows={2}
            />
          </div>
        )}

        {/* App-injected "Other (free text)" — only when the agent hasn't
            supplied its own free-text-style option (handled inline above). */}
        {!hasFreeTextOption && (
          <div
            className={cn(
              'rounded-md border p-2 transition-colors',
              'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1',
              isOtherActive
                ? 'border-2 border-primary bg-primary/10 p-[7px]'
                : 'border-border bg-card',
            )}
          >
            <label
              className={cn(
                'flex cursor-pointer items-start gap-2',
                disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              <input
                type={inputType}
                name={groupName}
                className="sr-only"
                checked={otherChecked}
                disabled={disabled}
                onChange={handleOtherToggle}
              />
              <span className="mt-0.5 flex-shrink-0">
                <OptionIndicator single={isSingle} checked={otherChecked} />
              </span>
              <span
                className={cn(
                  'text-sm font-medium',
                  isOtherActive ? 'text-muted-foreground-on-tint' : 'text-muted-foreground',
                )}
              >
                Other (free text)
              </span>
            </label>
            {showTextarea && (
              <div className="relative mt-1.5 ml-6">
                <AnswerField
                  {...field}
                  label={answerLabel}
                  placeholder="Type your answer..."
                  rows={4}
                />
              </div>
            )}
          </div>
        )}
      </div>
      {attachmentFiles && (
        <div
          className={
            hasFreeTextOption
              ? 'ml-6 mr-2'
              : // The injected Other textarea also sits inside its option's padding and border.
                'ml-[calc(2rem+1px)] mr-[calc(0.5rem+1px)]'
          }
        >
          {attachmentFiles}
        </div>
      )}
    </div>
  );
}
