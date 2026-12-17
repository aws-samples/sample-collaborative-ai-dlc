import { useEffect, useRef } from 'react';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import {
  useCollaborativeStructuredAnswer,
  type CollabScope,
} from '@/hooks/useCollaborativeStructuredAnswer';
import type { YjsConnection } from '@/hooks/useYjsDocument';
import type { DraftAnswer, Question, StructuredAnswer } from '@/services/questions';
import { CollaborativeTextarea } from './CollaborativeTextarea';
import { CollaborationStatusAlert } from '@/components/collab/CollaborationStatusAlert';
import { DiscussButton } from '@/components/discussion';
import { StructuredAnswerForm, type QuestionFormFields } from './StructuredAnswerForm';

export type { QuestionReferences } from './StructuredAnswerForm';

export interface AgentNoteBinding {
  yText: ReturnType<ReturnType<typeof useCollaborativeStructuredAnswer>['getAgentNoteText']>;
  awareness: ReturnType<typeof useCollaborativeStructuredAnswer>['awareness'];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  onFocus: () => void;
  onBlur?: () => void;
}

interface Props extends QuestionFormFields {
  question: Question;
  children?: React.ReactNode | ((agentNote: AgentNoteBinding) => React.ReactNode);
  scope: CollabScope;
  userName: string;
  onAnswer: (answer: StructuredAnswer, agentNote: string) => Promise<void>;
  onAutoSave?: (draft: DraftAnswer) => Promise<void>;
  connection?: YjsConnection;
  onRetry?: () => void;
  hideConnectionAlert?: boolean;
}

export default function QuestionEditor({
  question,
  scope,
  userName,
  onAnswer,
  onAutoSave,
  connection: connectionProp,
  onRetry,
  hideConnectionAlert = false,
  children,
  canEdit = true,
  onFocus,
  onBlur,
  ...fields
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
    connection,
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
  const seededDoc = useRef<typeof doc | null>(null);
  useEffect(() => {
    if (!synced || !canEdit || readOnly || documentReadOnly) return;
    if (!question.draftAnswer || seededDoc.current === doc) return;
    initFromDraft(question.draftAnswer);
    seededDoc.current = doc;
  }, [synced, canEdit, readOnly, documentReadOnly, question.draftAnswer, doc, initFromDraft]);

  const focus = () => {
    addContributor();
    onFocus?.();
  };
  return (
    <StructuredAnswerForm
      {...fields}
      question={question}
      canEdit={canEdit}
      readOnly={readOnly || documentReadOnly}
      locked={!synced}
      selections={selections}
      freeTexts={freeTexts}
      setSelection={setSelection}
      setFreeText={setFreeText}
      toStructuredAnswer={toStructuredAnswer}
      onAnswer={(answer) => onAnswer(answer, agentNote.trim())}
      onFocus={focus}
      onBlur={onBlur}
      prefix={
        <>
          {!hideConnectionAlert && (
            <CollaborationStatusAlert
              connection={connectionProp ?? connection}
              onRetry={onRetry ?? retryNow}
              context="answers"
              className="mb-3"
            />
          )}
          {remoteUsers.size > 0 && (
            <div className="mb-3 flex items-center gap-1">
              {Array.from(remoteUsers.values()).map((user, index) => (
                <span
                  key={index}
                  aria-hidden="true"
                  className="flex h-5 w-5 items-center justify-center rounded-full text-2xs font-medium text-white"
                  style={{ backgroundColor: user.color }}
                >
                  {user.name?.charAt(0)}
                </span>
              ))}
              <span className="text-xs text-primary">
                {remoteUsers.size === 1 ? '1 person is' : `${remoteUsers.size} people are`}{' '}
                answering with you
              </span>
            </div>
          )}
        </>
      }
      renderFreeText={(index, input) => (
        <CollaborativeTextarea {...input} yText={getFreeText(index)} awareness={awareness} />
      )}
      renderTrailing={(item, index) =>
        scope.kind === 'intent' || index === 0 ? (
          <DiscussButton
            entityType="question"
            entityId={question.id}
            questionIndex={scope.kind === 'intent' ? index : undefined}
            entityTitle={item.text || `${question.agent} agent question`}
          />
        ) : undefined
      }
    >
      {typeof children === 'function'
        ? (disabled) =>
            children({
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
              disabled,
              onFocus: focus,
              onBlur,
            })
        : children}
    </StructuredAnswerForm>
  );
}
