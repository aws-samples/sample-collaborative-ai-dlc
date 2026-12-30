import { ApiError } from '@/services/api';
import type { Intent, IntentDetail } from '@/services/intents';
import { describeFailure } from '@/lib/failureReasons';
import { formatCost, summarizeCost } from '@/lib/metricAggregation';
import { isNativeIntent } from '@/lib/nativeIntent';

const RESHAPE_STATUSES: ReadonlySet<Intent['status']> = new Set(['WAITING', 'FAILED']);

/** Why a Viewer's intent action is disabled: they read the run but change nothing (#777). */
export const VIEW_ONLY_REASON = 'You have view-only access to this space.';

/**
 * Why "Reshape remaining stages" is unavailable, undefined when it is offered.
 * One rule for Overview, Work and Audit: reshaping is a decision on a parked or
 * failed run of a workflow, and an autonomous construction has no stages left
 * to pick.
 */
export function reshapeDisabledReason(
  intent: Pick<Intent, 'status' | 'constructionAutonomyMode' | 'workflowId'>,
): string | undefined {
  // A native intent has no workflow, so there are no stages to pick from.
  if (!intent.workflowId) return 'Not available for an intent without a workflow';
  if (intent.constructionAutonomyMode === 'autonomous') {
    return 'Not available for autonomous construction';
  }
  if (!RESHAPE_STATUSES.has(intent.status)) return 'Only while the run is waiting or has failed';
  return undefined;
}

/**
 * Whether a native intent can be resumed, for Overview and Work alike. These
 * are the two states in which the Start route begins a new run in the same
 * workspace: a failed run, and an intent that was started and that no run ever
 * claimed. `stalled` is the stall rule of `deriveIntentStatus`, so a start of
 * a moment ago still gets its time. An intent that a run claimed and that then
 * went silent is not offered: the route refuses it, as it refuses every other
 * status.
 */
export function nativeResumeAvailable(
  intent: Pick<Intent, 'status' | 'orchestratorStartedAt'>,
  stalled: boolean,
): boolean {
  if (intent.status === 'FAILED') return true;
  return intent.status === 'CREATED' && stalled && !intent.orchestratorStartedAt;
}

const START_OVER_STATUSES: ReadonlySet<Intent['status']> = new Set(['FAILED', 'CANCELLED']);

/**
 * Whether a native intent can be started over, for Overview and Work alike:
 * its workspace is emptied and set up again, and the agent starts with the
 * request of the intent. The Start route takes it for a run that failed and
 * for one that was cancelled, and refuses every other status. A platform
 * intent is never started over.
 */
export function nativeStartOverAvailable(intent: Pick<Intent, 'status' | 'engine'>): boolean {
  return isNativeIntent(intent) && START_OVER_STATUSES.has(intent.status);
}

/** The reasons of a failure that a resume runs into again, in the same workspace. */
const RESUME_FAILS_AGAIN: ReadonlySet<string> = new Set(['native_checkout_missing']);

/**
 * Whether a resume of this failed native intent cannot work: its workspace
 * lost a checkout, and a resume goes on in that workspace. The failure line
 * offers a start over in the place of "Resume" then. The reason is read as
 * the line reads it, from the code or from the start of the recorded text.
 */
export function nativeResumeCannotWork(
  intent: Pick<Intent, 'status' | 'engine' | 'failure' | 'failureReason'>,
): boolean {
  if (intent.status !== 'FAILED' || !isNativeIntent(intent)) return false;
  const { code } = describeFailure(
    intent.failure?.code,
    intent.failure?.message ?? intent.failureReason,
    { native: true },
  );
  return code !== undefined && RESUME_FAILS_AGAIN.has(code);
}

/**
 * What the intent has cost so far, as the last sentence of a confirmation
 * that spends again: every attempt's metrics, the spend of the intent and not
 * of one run. It begins with a space, and is empty when nothing is priced.
 */
export function costSoFarSentence(metrics: IntentDetail['metrics']): string {
  const spent = summarizeCost(metrics);
  if (!spent?.priced) return '';
  const amount = formatCost(spent.totalCost, spent.currency);
  return ` So far this intent has cost ${spent.estimated ? 'about ' : ''}${amount}.`;
}

export interface StartOverConfirmationCopy {
  title: string;
  description: string;
  keep: string;
  confirm: string;
}

/**
 * The AlertDialog copy for a start over, shared by the menu of the intent and
 * by the failure line. It says what is lost, and names no stage, workflow or
 * methodology.
 */
export function startOverConfirmationCopy(
  metrics: IntentDetail['metrics'] = [],
): StartOverConfirmationCopy {
  return {
    title: 'Start this intent over?',
    description: `The workspace is emptied and set up again, and the agent starts from the request of this intent. What the agent wrote and was not delivered is lost, the answers given so far are not passed on, and the agent spends again.${costSoFarSentence(metrics)}`,
    keep: 'Keep workspace',
    confirm: 'Start over',
  };
}

export interface ResumeNotice {
  kind: 'expired' | 'retryable';
  title: string;
  message: string;
}

/**
 * "Resume run" for every page that offers it. The resume endpoint has three
 * outcomes, and collapsing them into one error toast offered the human a button
 * that could never work. 409 `durable_execution_expired` is TERMINAL: the
 * durable execution is gone and the API already failed the run and cleared the
 * marker, so the intent is re-read (which drops the affordance) and the human is
 * told to rewind. 503 is retryable and the button must stay. Any other error is
 * rethrown as an ordinary failure.
 */
export async function resumeOrExplain(
  resume: () => Promise<void>,
  reload: () => Promise<void>,
): Promise<ResumeNotice | null> {
  try {
    await resume();
    return null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      await reload();
      return {
        kind: 'expired',
        title: 'This run can no longer be resumed',
        message:
          'The durable execution expired before your answer could resume the run. The run is now failed — rewind to the stage you want to re-run; your answer is still on the record.',
      };
    }
    if (err instanceof ApiError && err.status === 503) {
      return {
        kind: 'retryable',
        title: 'Resume did not go through',
        message:
          'The durable callback could not be reached just now. Nothing was lost — try Resume again in a moment.',
      };
    }
    throw err;
  }
}
