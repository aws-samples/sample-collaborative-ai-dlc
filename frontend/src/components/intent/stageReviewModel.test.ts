import { describe, expect, it } from 'vitest';
import type { IntentGate, IntentSensorRun } from '@/services/intents';
import {
  gateOptionList,
  isQuestionsDocument,
  loopBackOffer,
  previousRound,
  reviewerName,
  reviewerRunReady,
  reviewerRunVerdict,
  reviewerVerdictLabel,
} from './stageReviewModel';

const run = (over: Partial<IntentSensorRun> = {}): IntentSensorRun =>
  ({
    sensorRunId: 'sr-1',
    stageInstanceId: 'si-1',
    sensorId: 'reviewer:architecture-reviewer',
    result: 'PASS',
    detail: null,
    timestamp: '2026-01-01T00:00:00Z',
    ...over,
  }) as IntentSensorRun;

const gate = (over: Partial<IntentGate> = {}): IntentGate =>
  ({
    humanTaskId: 'eg-validation-si-1-1-run1',
    stageInstanceId: 'si-1',
    unitSlug: null,
    kind: 'validation',
    status: 'pending',
    options: ['approve', 'request-changes'],
    answer: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: '2026-03-02T10:00:00Z',
    ...over,
  }) as IntentGate;

describe('isQuestionsDocument', () => {
  it('recognises the questions file of a stage by the name AI-DLC gives it', () => {
    for (const artifactType of [
      'requirements-analysis-questions',
      'intent-capture-questions',
      'code-generation-questions',
    ]) {
      expect(isQuestionsDocument({ artifactType })).toBe(true);
    }
  });

  it('leaves every other document with the work to review', () => {
    for (const artifactType of [
      'requirements-analysis',
      // The ending alone names no stage.
      '-questions',
      'questions',
      'questions-and-assumptions',
      null,
    ]) {
      expect(isQuestionsDocument({ artifactType })).toBe(false);
    }
  });
});

describe('reviewer verdict', () => {
  it('reads detail.verdict, and the run result when there is none', () => {
    expect(reviewerRunVerdict(run({ detail: { verdict: 'READY' }, result: 'PASS' }))).toBe('READY');
    expect(reviewerRunVerdict(run({ detail: null, result: 'FAIL' }))).toBe('FAIL');
  });

  it('counts a passed run or a READY verdict as ready, and nothing else', () => {
    expect(reviewerRunReady(run({ result: 'PASS' }))).toBe(true);
    expect(reviewerRunReady(run({ result: 'FAIL', detail: { verdict: 'READY' } }))).toBe(true);
    expect(reviewerRunReady(run({ result: 'FAIL', detail: { verdict: 'NOT-READY' } }))).toBe(false);
    expect(reviewerRunReady(run({ result: 'FAIL', detail: { verdict: 'INCONCLUSIVE' } }))).toBe(
      false,
    );
  });

  it.each([
    [{ detail: { verdict: 'READY' } }, 'Ready'],
    [{ detail: null, result: 'PASS' }, 'Ready'],
    [{ detail: { verdict: 'NOT-READY' }, result: 'FAIL' }, 'Not ready'],
    [{ detail: { verdict: 'not_ready' }, result: 'FAIL' }, 'Not ready'],
    [{ detail: null, result: 'FAIL' }, 'Not ready'],
    [{ detail: { verdict: 'BLOCKED' }, result: 'FAIL' }, 'Blocked'],
    [{ detail: { verdict: 'INCONCLUSIVE' }, result: 'FAIL' }, 'Inconclusive'],
    // A verdict this page does not know still reads as words, never as a slug.
    [{ detail: { verdict: 'NEEDS-HUMAN_REVIEW' }, result: 'FAIL' }, 'Needs human review'],
  ] as [Partial<IntentSensorRun>, string][])('labels %j as %s', (over, label) => {
    expect(reviewerVerdictLabel(run(over))).toBe(label);
  });

  it('names the reviewer in words, without the sensor prefix', () => {
    expect(reviewerName(run())).toBe('Architecture reviewer');
    expect(reviewerName(run({ sensorId: 'reviewer:' }))).toBe('Reviewer agent');
  });
});

describe('gateOptionList', () => {
  it('is empty for a legacy gate without options', () => {
    expect(gateOptionList(gate({ options: null }))).toEqual([]);
    expect(gateOptionList(gate({ options: ['approve', 7 as unknown as string] }))).toEqual([
      'approve',
    ]);
  });
});

describe('loopBackOffer', () => {
  it('is null on a gate without a recommendation', () => {
    expect(loopBackOffer(gate())).toBeNull();
  });

  it('offers the target only when the engine lists the option and names the stage', () => {
    expect(
      loopBackOffer(
        gate({
          options: ['approve', 'request-changes', 'loop-back'],
          loopBackTarget: 'code-generation',
          loopBackReason: 'the tests fail',
          loopBackStatus: 'offered',
          loopBackNote: 'Choose loop-back to send this work back.',
        }),
      ),
    ).toEqual({ target: 'code-generation', reason: 'the tests fail', note: null });
    // The option without a target, and a target without the option: no button.
    expect(loopBackOffer(gate({ options: ['approve', 'loop-back'] }))).toBeNull();
    expect(loopBackOffer(gate({ loopBackTarget: 'code-generation' }))).toBeNull();
  });

  it("keeps the engine's note when the recommendation is withheld", () => {
    expect(
      loopBackOffer(
        gate({
          loopBackTarget: 'code-generation',
          loopBackReason: 'the tests fail',
          loopBackStatus: 'at-cap',
          loopBackNote: 'This intent has already used all 3 loop-backs.',
        }),
      ),
    ).toEqual({
      target: null,
      reason: 'the tests fail',
      note: 'This intent has already used all 3 loop-backs.',
    });
  });
});

describe('previousRound', () => {
  const earlier = (over: Partial<IntentGate> = {}) =>
    gate({
      humanTaskId: 'eg-validation-si-1-0-run1',
      status: 'rejected',
      answer: { decision: 'request-changes', feedback: '  Name the owner of NFR-3.  ' },
      answeredBy: 'u-priya',
      answeredByName: 'Priya',
      answeredAt: '2026-03-02T09:00:00Z',
      createdAt: '2026-03-02T08:00:00Z',
      ...over,
    });

  it('finds the feedback the stage was last sent back with', () => {
    const current = gate();
    expect(previousRound(current, [earlier(), current])).toEqual({
      feedback: 'Name the owner of NFR-3.',
      by: 'Priya',
      at: '2026-03-02T09:00:00Z',
    });
  });

  it('reads an answer stored as a JSON string', () => {
    const current = gate();
    const stored = earlier({
      answer: '{"decision":"loop-back","feedback":"Check the refund path"}',
    });
    expect(previousRound(current, [stored, current])?.feedback).toBe('Check the refund path');
  });

  it('takes the most recent of several earlier rounds', () => {
    const current = gate();
    const first = earlier({
      humanTaskId: 'r0',
      answeredAt: '2026-03-01T09:00:00Z',
      answer: { decision: 'request-changes', feedback: 'first' },
    });
    const second = earlier({
      humanTaskId: 'r1',
      answeredAt: '2026-03-02T09:00:00Z',
      answer: { decision: 'request-changes', feedback: 'second' },
    });
    expect(previousRound(current, [first, second, current])?.feedback).toBe('second');
  });

  it.each([
    ['another stage instance', { stageInstanceId: 'si-2' }],
    ['another unit', { unitSlug: 'billing' }],
    ['a review retired by a rewind', { status: 'superseded' as const }],
    ['an approved review', { status: 'approved' as const }],
    ['a question of the same stage', { kind: 'question' as const }],
    ['a review answered after this one opened', { answeredAt: '2026-03-02T11:00:00Z' }],
  ])('ignores %s', (_, over) => {
    const current = gate();
    expect(previousRound(current, [earlier(over), current])).toBeNull();
  });

  it('is null for a first round, and for a gate without a stage instance', () => {
    const current = gate();
    expect(previousRound(current, [current])).toBeNull();
    expect(previousRound(gate({ stageInstanceId: null }), [earlier()])).toBeNull();
  });

  it('still reports a round whose answer carries no text', () => {
    const current = gate();
    expect(previousRound(current, [earlier({ answer: { decision: 'request-changes' } })])).toEqual({
      feedback: null,
      by: 'Priya',
      at: '2026-03-02T09:00:00Z',
    });
  });
});
