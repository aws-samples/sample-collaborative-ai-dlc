import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useEffect, useState, useCallback, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  useCollaborativeStructuredAnswer,
  type CollabScope,
} from '../hooks/useCollaborativeStructuredAnswer';
import { CollaborativeTextarea } from './CollaborativeTextarea';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Loader2, Send } from 'lucide-react';
import { DiscussButton } from '@/components/discussion';
import {
  ArtifactMarkdown,
  PreviewReferenceText,
  type MarkdownArtifactLink,
  type MarkdownDerivedItemLink,
  type OpenArtifact,
} from '@/components/intent/ArtifactMarkdown';
import type {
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

interface Props {
  children?: React.ReactNode;
  attachmentsBusy?: boolean;
  hasAttachments?: boolean;
  hasQuestionAttachments?: (questionIndex: number) => boolean;
  renderAnswerAttachmentControl?: (questionIndex: number, disabled: boolean) => React.ReactNode;
  renderAnswerAttachmentFiles?: (questionIndex: number, disabled: boolean) => React.ReactNode;
  canEdit?: boolean;
  canSubmit?: boolean;
  question: Question;
  references?: QuestionReferences;
  scope: CollabScope;
  userName: string;
  onAnswer: (structuredAnswer: StructuredAnswer) => Promise<void>;
  onAutoSave?: (draftAnswer: StructuredAnswer) => Promise<void>;
  onFocus?: () => void;
  onBlur?: () => void;
}

export default function QuestionEditor({
  question,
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
    awareness,
    remoteUsers,
    documentReadOnly,
    initFromDraft,
    toStructuredAnswer,
  } = useCollaborativeStructuredAnswer(
    scope,
    question.id,
    question.questions.length,
    userName,
    readOnly || !canEdit ? undefined : onAutoSave,
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      await onAnswer(answer);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit answer');
      setSubmitting(false);
    }
  };

  const allAnswered = question.questions.every((_, i) => {
    const sel = selections.get(i) || [];
    const ft = freeTexts.get(i) || '';
    return sel.length > 0 || ft.trim().length > 0 || hasQuestionAttachments?.(i);
  });

  const remoteCount = remoteUsers.size;

  return (
    <div className="rounded-lg border border-agent-waiting/40 bg-agent-waiting/5 p-3">
      {remoteCount > 0 && (
        <div className="flex items-center gap-1 mb-3">
          {Array.from(remoteUsers.values()).map((u, i) => (
            <div
              key={i}
              className="w-5 h-5 rounded-full text-white text-[10px] flex items-center justify-center"
              style={{ backgroundColor: u.color }}
            >
              {u.name?.charAt(0)}
            </div>
          ))}
          <span className="text-xs text-primary">collaborating...</span>
        </div>
      )}

      {error && (
        <div className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded px-2 py-1 mb-3">
          {error}
        </div>
      )}

      <div className="space-y-3">
        {question.questions.map((q, qIdx) => (
          <StructuredQuestionBlock
            key={qIdx}
            question={q}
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
            totalQuestions={question.questions.length}
            selectedOptions={selections.get(qIdx) || []}
            freeText={freeTexts.get(qIdx) || ''}
            freeTextDoc={getFreeText(qIdx)}
            awareness={awareness}
            onSelectionChange={(indices) => setSelection(qIdx, indices)}
            onFreeTextChange={(text, cursor) => setFreeText(qIdx, text, cursor)}
            disabled={documentReadOnly || readOnly || !canEdit || submitting || !synced}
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
        {children}
      </div>

      <Button
        onClick={handleSubmit}
        disabled={
          documentReadOnly ||
          readOnly ||
          !canSubmit ||
          (!allAnswered && !(hasAttachments && question.questions.length === 1)) ||
          submitting ||
          attachmentsBusy
        }
        className="mt-4"
      >
        {submitting ? (
          <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
        ) : (
          <Send className="mr-1.5 h-4 w-4" />
        )}
        {submitting
          ? 'Submitting...'
          : question.questions.length > 1
            ? 'Submit All Answers'
            : 'Submit Answer'}
      </Button>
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
function requiresFreeTextOption(opt: QuestionOption): boolean {
  const l = `${opt.label} ${opt.description ?? ''}`.toLowerCase();
  return (
    l.includes('request changes') ||
    /(^|[^a-z])other([^a-z]|$)/.test(l) ||
    l.includes('please describe') ||
    l.includes('please specify')
  );
}

/** Renders a single structured question with options + free text */
function StructuredQuestionBlock({
  question,
  references,
  questionIndex,
  totalQuestions,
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
  references?: QuestionReferences;
  questionIndex: number;
  totalQuestions: number;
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

  useEffect(() => {
    if (freeText.length > 0) setOtherOpen(true);
  }, [freeText]);

  const isOtherActive = otherOpen || freeText.length > 0;

  const handleOptionToggle = useCallback(
    (optionIdx: number) => {
      if (disabled) return;
      if (isSingle) {
        onSelectionChange([optionIdx]);
        if (freeText) onFreeTextChange('');
        setOtherOpen(false);
      } else {
        const newSelection = selectedOptions.includes(optionIdx)
          ? selectedOptions.filter((i) => i !== optionIdx)
          : [...selectedOptions, optionIdx];
        onSelectionChange(newSelection);
      }
    },
    [disabled, isSingle, selectedOptions, freeText, onSelectionChange, onFreeTextChange],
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
  const hasFreeTextOption = question.options.some(requiresFreeTextOption);

  return (
    <div className={cn(itemized && 'rounded-md border bg-background/60 p-3')}>
      <div className="mb-2 space-y-2">
        <div className="flex items-center gap-2">
          {itemized && (
            <span className="inline-flex h-5 shrink-0 items-center rounded bg-primary/10 px-1.5 text-[11px] font-semibold text-primary">
              Q{questionIndex + 1}
              <span className="ml-1 font-normal text-primary/60">/ {totalQuestions}</span>
            </span>
          )}
          <div className="min-w-0 flex-1 text-sm font-medium text-foreground prose prose-sm dark:prose-invert max-w-none">
            <QuestionMarkdown content={titleMd} references={references} />
          </div>
          {trailing && <div className="shrink-0">{trailing}</div>}
        </div>
        {bodyMd && (
          <div className="text-sm text-foreground prose prose-sm dark:prose-invert max-w-none">
            <QuestionMarkdown content={bodyMd} references={references} />
          </div>
        )}
      </div>

      {question.type === 'multi' && (
        <p className="text-xs text-muted-foreground mb-1">Select all that apply</p>
      )}

      <div className="space-y-1.5 mb-2">
        {question.options.map((opt, optIdx) => {
          const isSelected = selectedOptions.includes(optIdx);
          const requiresFreeText = requiresFreeTextOption(opt);
          return (
            <div key={optIdx}>
              <label
                className={cn(
                  'flex items-start gap-2 p-2 rounded-md border cursor-pointer transition-colors',
                  isSelected
                    ? 'border-2 border-primary bg-primary/10 p-[7px]'
                    : 'bg-card border-border hover:border-foreground/20 hover:bg-accent/50',
                  disabled && 'opacity-50 cursor-not-allowed',
                )}
                onClick={() => handleOptionToggle(optIdx)}
              >
                <span className="mt-0.5 flex-shrink-0">
                  {isSingle ? (
                    <span
                      className={cn(
                        'w-4 h-4 rounded-full border-2 flex items-center justify-center',
                        isSelected ? 'border-primary bg-primary' : 'border-muted-foreground',
                      )}
                    >
                      {isSelected && (
                        <span className="w-2 h-2 rounded-full bg-primary-foreground" />
                      )}
                    </span>
                  ) : (
                    <span
                      className={cn(
                        'w-4 h-4 rounded border-2 flex items-center justify-center',
                        isSelected ? 'border-primary bg-primary' : 'border-muted-foreground',
                      )}
                    >
                      {isSelected && (
                        <svg
                          className="w-2.5 h-2.5 text-primary-foreground"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={3}
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      )}
                    </span>
                  )}
                </span>
                <span className="text-sm">
                  <span className="font-medium text-foreground">
                    <QuestionOptionText text={opt.label} references={references} />
                  </span>
                  {opt.description && (
                    <span className="text-muted-foreground ml-1">
                      &mdash; <QuestionOptionText text={opt.description} references={references} />
                    </span>
                  )}
                </span>
              </label>
              {isSelected && requiresFreeText && (
                <div className="relative mt-1.5 ml-6 mr-2">
                  <CollaborativeTextarea
                    yText={freeTextDoc}
                    awareness={awareness}
                    value={freeText}
                    placeholder={
                      opt.label.toLowerCase().includes('request changes')
                        ? 'Describe what needs to change...'
                        : 'Type your answer...'
                    }
                    className={cn(
                      'w-full px-2 py-1 border border-border rounded-md text-sm bg-background',
                      attachmentControl && 'pr-11 min-h-16',
                    )}
                    rows={2}
                    disabled={disabled}
                    onFocus={onFocus}
                    onBlur={onBlur}
                  />
                  {attachmentControl && (
                    <div className="absolute top-1 right-1">{attachmentControl}</div>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* App-injected "Other (free text)" — only when the agent hasn't
            supplied its own free-text-style option (handled inline above). */}
        {!hasFreeTextOption && (
          <div
            className={cn(
              'p-2 rounded-md border transition-colors',
              isOtherActive
                ? 'border-2 border-primary bg-primary/10 p-[7px]'
                : 'bg-card border-border',
            )}
          >
            <label className="flex items-start gap-2 cursor-pointer" onClick={handleOtherToggle}>
              <span className="mt-0.5 flex-shrink-0">
                {isSingle ? (
                  <span
                    className={cn(
                      'w-4 h-4 rounded-full border-2 flex items-center justify-center',
                      isOtherActive && selectedOptions.length === 0
                        ? 'border-primary bg-primary'
                        : 'border-muted-foreground',
                    )}
                  >
                    {isOtherActive && selectedOptions.length === 0 && (
                      <span className="w-2 h-2 rounded-full bg-primary-foreground" />
                    )}
                  </span>
                ) : (
                  <span
                    className={cn(
                      'w-4 h-4 rounded border-2 flex items-center justify-center',
                      isOtherActive ? 'border-primary bg-primary' : 'border-muted-foreground',
                    )}
                  >
                    {isOtherActive && (
                      <svg
                        className="w-2.5 h-2.5 text-primary-foreground"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={3}
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                  </span>
                )}
              </span>
              <span className="text-sm font-medium text-muted-foreground">Other (free text)</span>
            </label>
            {showTextarea && (
              <div className="relative mt-1.5 ml-6">
                <CollaborativeTextarea
                  yText={freeTextDoc}
                  awareness={awareness}
                  value={freeText}
                  placeholder="Type your answer..."
                  className={cn(
                    'w-full px-2 py-1 border border-border rounded-md text-sm bg-background',
                    attachmentControl && 'pr-11 min-h-16',
                  )}
                  rows={2}
                  disabled={disabled}
                  onFocus={onFocus}
                  onBlur={onBlur}
                />
                {attachmentControl && (
                  <div className="absolute top-1 right-1">{attachmentControl}</div>
                )}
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
