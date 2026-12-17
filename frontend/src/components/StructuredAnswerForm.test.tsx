import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { StructuredAnswerForm } from './StructuredAnswerForm';
import type { QuestionAnswer, StructuredAnswer } from '@/services/questions';

function StandaloneForm({ onAnswer }: { onAnswer: (answer: StructuredAnswer) => Promise<void> }) {
  const [answer, setAnswer] = useState<QuestionAnswer>({ selectedOptions: [] });
  return (
    <StructuredAnswerForm
      question={{
        id: 'local-question',
        agent: 'agent',
        questions: [
          {
            text: 'Choose a path',
            type: 'single',
            options: [{ label: 'First' }, { label: 'Second' }],
          },
        ],
      }}
      selections={new Map([[0, answer.selectedOptions]])}
      freeTexts={new Map([[0, answer.freeText ?? '']])}
      setSelection={(_index, selectedOptions) =>
        setAnswer((previous) => ({ ...previous, selectedOptions }))
      }
      setFreeText={(_index, freeText) => setAnswer((previous) => ({ ...previous, freeText }))}
      toStructuredAnswer={() => ({ answers: [answer] })}
      onAnswer={onAnswer}
    />
  );
}

it('uses the shared selection and validation UI without authentication or collaboration contexts', async () => {
  const user = userEvent.setup();
  const onAnswer = vi.fn(async () => {});
  render(<StandaloneForm onAnswer={onAnswer} />);
  const submit = screen.getByRole('button', { name: 'Submit answer' });
  expect(submit).toBeDisabled();
  await user.click(screen.getByRole('radio', { name: 'First' }));
  await user.click(screen.getByRole('radio', { name: 'Second' }));
  expect(screen.getByRole('radio', { name: 'First' })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: 'Second' })).toBeChecked();
  await user.click(screen.getByRole('radio', { name: 'Other (free text)' }));
  expect(submit).toBeDisabled();
  await user.type(screen.getByRole('textbox', { name: 'Answer for: Choose a path' }), 'My answer');
  await user.click(submit);
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [{ selectedOptions: [], freeText: 'My answer' }],
  });
});
