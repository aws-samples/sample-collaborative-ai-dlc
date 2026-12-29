import type { IntentArtifact, IntentGate, IntentSensorRun } from '@/services/intents';
import { sentenceCaseSlug } from '@/lib/timelineEvents';

// What a stage review reads out of its gate and its stage's records. Pure, so
// the rules (what counts as ready, what the engine offers, what the previous
// round asked for) are tested without rendering the Yjs-bound page.

// AI-DLC names the questions file of a stage `<stage>-questions`, and that name
// is the type of the document it becomes. The engine tells the file apart by
// the same ending (`isQuestionChannelOutput` in lambda/shared/aidlc-capabilities.js).
const QUESTIONS_DOCUMENT_SUFFIX = '-questions';

/**
 * A stage's questions file: what the agent asked and what it was answered.
 * People gave those answers, so a review does not present it as work to check.
 */
export function isQuestionsDocument(artifact: Pick<IntentArtifact, 'artifactType'>): boolean {
  const type = artifact.artifactType ?? '';
  return type.length > QUESTIONS_DOCUMENT_SUFFIX.length && type.endsWith(QUESTIONS_DOCUMENT_SUFFIX);
}

/** The decisions the engine offers on this gate. Empty on a legacy gate, which offers approve. */
export function gateOptionList(gate: Pick<IntentGate, 'options'>): string[] {
  return Array.isArray(gate.options)
    ? gate.options.filter((option): option is string => typeof option === 'string')
    : [];
}

/** The reviewer verdict as recorded: the structured `detail.verdict`, else the run result. */
export function reviewerRunVerdict(run: IntentSensorRun): string {
  return run.detail?.verdict != null ? String(run.detail.verdict) : run.result;
}

/** A reviewer run that leaves nothing for the author to change. */
export function reviewerRunReady(run: IntentSensorRun): boolean {
  return run.result === 'PASS' || run.detail?.verdict === 'READY';
}

const VERDICT_LABELS: Record<string, string> = {
  READY: 'Ready',
  PASS: 'Ready',
  'NOT-READY': 'Not ready',
  FAIL: 'Not ready',
  BLOCKED: 'Blocked',
  INCONCLUSIVE: 'Inconclusive',
};

/** The verdict in the words of the page ("Not ready"), never the recorded value ("NOT-READY"). */
export function reviewerVerdictLabel(run: IntentSensorRun): string {
  const verdict = reviewerRunVerdict(run).trim();
  const known = VERDICT_LABELS[verdict.toUpperCase().replace(/[\s_]+/g, '-')];
  if (known) return known;
  const words = verdict.replace(/[\s_-]+/g, ' ').toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'No verdict';
}

/** `reviewer:architecture-reviewer` → "Architecture reviewer". */
export function reviewerName(run: Pick<IntentSensorRun, 'sensorId'>): string {
  return sentenceCaseSlug(run.sensorId.replace(/^reviewer:/, '')) || 'Reviewer agent';
}

export interface LoopBackOffer {
  /** The stage a `loop-back` answer returns to; null when the engine withheld the option. */
  target: string | null;
  /** Why the agent recommended it, in its own words. */
  reason: string | null;
  /** The engine's sentence on why the option is withheld. */
  note: string | null;
}

/**
 * The agent's loop-back recommendation, when there is something to tell the
 * reviewer: the option with its target, or the reason it is withheld. The
 * option counts as offered only when the engine both lists it and names the
 * stage it returns to. Null on every gate without a recommendation to show.
 */
export function loopBackOffer(gate: IntentGate): LoopBackOffer | null {
  const target = gateOptionList(gate).includes('loop-back') ? (gate.loopBackTarget ?? null) : null;
  const withheld = Boolean(gate.loopBackStatus && gate.loopBackStatus !== 'offered' && !target);
  if (!target && !withheld) return null;
  return {
    target,
    reason: gate.loopBackReason ?? null,
    note: withheld ? (gate.loopBackNote ?? null) : null,
  };
}

export interface PreviousRound {
  feedback: string | null;
  by: string | null;
  at: string | null;
}

function recordedFeedback(answer: unknown): string | null {
  let value = answer;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const feedback = (value as { feedback?: unknown }).feedback;
  return typeof feedback === 'string' && feedback.trim() ? feedback.trim() : null;
}

/**
 * The last time this stage was sent back from its review: the most recent
 * earlier review of the same stage instance that was answered with a rejection
 * (request changes or a loop-back). A review retired by a cancel or rewind is
 * `superseded`, not `rejected`, and does not count.
 */
export function previousRound(
  gate: IntentGate,
  gates: readonly IntentGate[],
): PreviousRound | null {
  if (!gate.stageInstanceId) return null;
  const earlier = gates
    .filter(
      (other) =>
        other.kind === 'validation' &&
        other.status === 'rejected' &&
        other.humanTaskId !== gate.humanTaskId &&
        other.stageInstanceId === gate.stageInstanceId &&
        (other.unitSlug ?? null) === (gate.unitSlug ?? null) &&
        (!gate.createdAt || !other.answeredAt || other.answeredAt <= gate.createdAt),
    )
    .toSorted((a, b) => (b.answeredAt ?? '').localeCompare(a.answeredAt ?? ''))[0];
  if (!earlier) return null;
  return {
    feedback: recordedFeedback(earlier.answer),
    by: earlier.answeredByName || earlier.answeredBy || null,
    at: earlier.answeredAt,
  };
}
