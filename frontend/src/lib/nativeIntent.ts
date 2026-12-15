import type { Intent, IntentDetail, IntentGate, IntentPlan, StageState } from '@/services/intents';
import type { CompiledWorkflow } from '@/services/workflows';

/**
 * A native intent runs with its methodology's own tooling instead of the
 * platform's stage engine. It has no workflow, so nothing is compiled for it:
 * its plan and its stage rows are what its run reported at the end of its
 * last turn (`IntentDetail.plan`), and it has neither until a turn reported
 * them. The stage engine's controls (retry, restart, reshape) are not for it.
 * The pages ask this one question; they name no methodology.
 */
export function isNativeIntent(intent: Pick<Intent, 'engine'> | null | undefined): boolean {
  return intent?.engine === 'native';
}

/**
 * The plan of a native intent in the shape the views of stages read, so they
 * show it by the code that shows a compiled workflow. What only a workflow
 * has is empty: autonomy, rules and the dependencies between stages.
 */
export function nativePlanAsCompiled(plan: IntentPlan): CompiledWorkflow {
  return {
    phases: plan.phases,
    scopeGrid: plan.scopeGrid,
    autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
    graph: {
      nodes: plan.graph.nodes,
      edges: [],
      cycles: [],
      danglingConsumes: [],
      orphanProduces: [],
      unknownArtifacts: [],
      acyclic: true,
    },
    rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
  };
}

/**
 * Whether the pages show the views of stages for the intent. A platform
 * intent always has them, and they wait for its workflow to compile. A native
 * intent has them once it has a plan, and nothing on its pages waits for one.
 */
export function showsStageViews(
  detail: Pick<IntentDetail, 'intent' | 'plan'> | null | undefined,
): boolean {
  return !isNativeIntent(detail?.intent) || Boolean(detail?.plan);
}

/**
 * The gates a stage row shows. A gate of a platform intent names its stage
 * instance. A gate of a native intent names no stage: a row that waits shows
 * the open gate of the intent, and no row shows a gate that is closed.
 */
export function stageGatesOf(
  row: { state: StageState; stageInstanceId: string | null },
  intent: Pick<Intent, 'engine'> | null | undefined,
  gates: readonly IntentGate[],
): IntentGate[] {
  if (isNativeIntent(intent)) {
    return row.state === 'WAITING_FOR_HUMAN' ? gates.filter((g) => g.status === 'pending') : [];
  }
  const instanceId = row.stageInstanceId;
  return instanceId ? gates.filter((g) => g.stageInstanceId === instanceId) : [];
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
 * Whether an agent is at work on the intent. A platform intent says so with a
 * stage row that runs. The agent of a native intent runs while the intent
 * does, whatever its rows say: a row that ran when the intent was cancelled
 * stays as it was.
 */
export function isAgentRunning(
  stageRows: ReadonlyArray<{ state: StageState }>,
  intent: Pick<Intent, 'engine' | 'status'> | null | undefined,
): boolean {
  if (isNativeIntent(intent)) return intent?.status === 'RUNNING';
  return stageRows.some((row) => row.state === 'RUNNING');
}
