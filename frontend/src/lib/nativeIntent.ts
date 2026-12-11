import type { Intent, StageState } from '@/services/intents';

/**
 * A native intent runs with its methodology's own tooling instead of the
 * platform's stage engine. It has no workflow, so nothing of a compiled plan
 * exists for it, and it has no stage rows until its stages are synced from the
 * methodology's progress (docs/development/native-execution-plan.md, PR 15).
 * The pages ask this one question; they name no methodology.
 */
export function isNativeIntent(intent: Pick<Intent, 'engine'> | null | undefined): boolean {
  return intent?.engine === 'native';
}

/**
 * A choice of a native intent that was picked, as a member reads it after the
 * answer: its label with its description. The choices are those a run of the
 * methodology reported, and a run may label them "A" to "D" and say in the
 * description what each one means. The label alone does not say what was
 * chosen then.
 */
export function nativeChoiceText(choice: {
  label?: string;
  description?: unknown;
}): string | undefined {
  const meaning = typeof choice.description === 'string' ? choice.description.trim() : '';
  return choice.label !== undefined && meaning ? `${choice.label} — ${meaning}` : choice.label;
}

/**
 * Whether an agent is at work on the intent. A native intent has no stage
 * rows: its agent runs while the intent does.
 */
export function isAgentRunning(
  stageRows: ReadonlyArray<{ state: StageState }>,
  intent: Pick<Intent, 'engine' | 'status'> | null | undefined,
): boolean {
  return (
    stageRows.some((row) => row.state === 'RUNNING') ||
    (isNativeIntent(intent) && intent?.status === 'RUNNING')
  );
}
