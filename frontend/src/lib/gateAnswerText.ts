export function formatGateAnswer(
  answer: unknown,
  questions: { text?: string; options?: { label: string }[] }[],
): string {
  if (answer == null) return '';
  if (typeof answer === 'string') return answer;
  if (typeof answer !== 'object') return String(answer);
  if ('decision' in answer && typeof answer.decision === 'string') return answer.decision;
  if ('answers' in answer && Array.isArray(answer.answers)) {
    const multiple = answer.answers.length > 1;
    return answer.answers
      .map((entry: unknown, index) => {
        if (!entry || typeof entry !== 'object') return JSON.stringify(entry) ?? '';
        const selected =
          'selectedOptions' in entry && Array.isArray(entry.selectedOptions)
            ? entry.selectedOptions
                .map((option: unknown) => {
                  const optionIndex = typeof option === 'number' ? option : Number(option);
                  return Number.isInteger(optionIndex)
                    ? (questions[index]?.options?.[optionIndex]?.label ?? String(option))
                    : String(option);
                })
                .join(', ')
            : '';
        const free =
          'freeText' in entry && typeof entry.freeText === 'string' ? entry.freeText.trim() : '';
        const response = [selected, free].filter(Boolean).join(' \u00b7 ');
        return response ? (multiple ? `Q${index + 1}: ${response}` : response) : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return JSON.stringify(answer);
}
