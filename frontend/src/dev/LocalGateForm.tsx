import { useState } from 'react';
import { StructuredAnswerForm } from '@/components/StructuredAnswerForm';
import type { QuestionAnswer } from '@/services/questions';
import type { LocalState } from './local-copilot-api';

export function LocalGateForm({
  gate,
  disabled,
  onAnswer,
}: {
  gate: NonNullable<LocalState['gate']>;
  disabled: boolean;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const [answer, setAnswer] = useState<QuestionAnswer>({ selectedOptions: [] });
  return (
    <StructuredAnswerForm
      question={{
        id: gate.id,
        agent: 'copilot',
        questions: [{ text: gate.text, type: 'single', options: [{ label: gate.option }] }],
      }}
      selections={new Map([[0, answer.selectedOptions]])}
      freeTexts={new Map([[0, answer.freeText ?? '']])}
      setSelection={(_index, selectedOptions) =>
        setAnswer((previous) => ({
          ...previous,
          selectedOptions,
        }))
      }
      setFreeText={(_index, freeText) => setAnswer((previous) => ({ ...previous, freeText }))}
      toStructuredAnswer={() => ({ answers: [answer] })}
      allowFreeText={false}
      locked={disabled}
      onAnswer={async (structured) => {
        const selected = structured.answers[0];
        if (
          structured.answers.length !== 1 ||
          selected.selectedOptions.length !== 1 ||
          selected.selectedOptions[0] !== 0 ||
          selected.freeText?.trim()
        ) {
          throw new Error('This local workflow accepts only its offered option.');
        }
        await onAnswer(gate.option);
      }}
    />
  );
}
