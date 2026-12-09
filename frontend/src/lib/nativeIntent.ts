import type { Intent } from '@/services/intents';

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
