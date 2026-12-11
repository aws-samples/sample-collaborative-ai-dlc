import { describe, expect, it } from 'vitest';
import { deriveLaneWaits, LANE_PREVIEW_MAX, lanePreview } from './intentRecovery';
import type { IntentGate, IntentStage } from '@/services/intents';

const stage = (over: Partial<IntentStage> = {}): IntentStage => ({
  stageInstanceId: 'si-auth',
  stageId: 'functional-design',
  unitSlug: 'auth',
  sectionIndex: 1,
  phase: 'construction',
  state: 'WAITING_FOR_HUMAN',
  attempt: 0,
  cli: 'claude',
  runtimeError: null,
  startedAt: '2026-01-01T00:00:00Z',
  completedAt: null,
  updatedAt: null,
  parkedAt: '2026-01-01T00:01:00Z',
  pendingHumanTaskId: 'q-auth',
  ...over,
});

const gate = (over: Partial<IntentGate> = {}): IntentGate => ({
  humanTaskId: 'q-auth',
  stageInstanceId: 'si-auth',
  unitSlug: 'auth',
  sectionIndex: 1,
  kind: 'question',
  status: 'pending',
  prompt: 'Choose the persistence model.',
  options: null,
  questions: null,
  answer: null,
  answeredBy: null,
  answeredAt: null,
  createdAt: '2026-01-01T00:01:00Z',
  ...over,
});

describe('deriveLaneWaits', () => {
  it('recognizes a pending gate only when it belongs to the exact lane stage', () => {
    expect(deriveLaneWaits([stage()], [gate()])['s1:auth']).toMatchObject({
      kind: 'input',
      humanTaskId: 'q-auth',
    });
  });

  it('marks answered, missing, and sibling-owned gates as recovery', () => {
    expect(deriveLaneWaits([stage()], [gate({ status: 'answered' })])['s1:auth'].kind).toBe(
      'recovery',
    );
    expect(
      deriveLaneWaits([stage()], [gate({ stageInstanceId: 'si-billing', unitSlug: 'billing' })])[
        's1:auth'
      ].kind,
    ).toBe('recovery');
    expect(deriveLaneWaits([stage()], [])['s1:auth'].kind).toBe('recovery');
  });

  it('shows a lane the server reports as resuming instead of asking for repair', () => {
    expect(
      deriveLaneWaits([stage({ laneResuming: true })], [gate({ status: 'answered' })])['s1:auth'],
    ).toMatchObject({ kind: 'resuming', humanTaskId: 'q-auth' });
    expect(
      deriveLaneWaits([stage({ laneResuming: false })], [gate({ status: 'answered' })])['s1:auth']
        .kind,
    ).toBe('recovery');
  });

  it('prefers a new pending question over a resume', () => {
    expect(deriveLaneWaits([stage({ laneResuming: true })], [gate()])['s1:auth'].kind).toBe(
      'input',
    );
  });
});

describe('lanePreview', () => {
  const long = [
    '## NFR Design — unit `u1-notification-store-core`',
    '',
    'What I understood: the unit must persist **notifications** with a 30 day retention window and',
    'expose them through the existing [store API](/docs/store.md), plus the audit trail the',
    'platform team asked for in the review thread last week.',
    '',
    '- keeps the artifact descriptions out of the card',
    '- stays one line',
  ].join('\n');

  it('turns a long markdown prompt into one short plain line', () => {
    const preview = lanePreview(long);

    expect(preview.length).toBeLessThanOrEqual(LANE_PREVIEW_MAX + 1);
    expect(preview.endsWith('\u2026')).toBe(true);
    expect(preview).not.toContain('\n');
    expect(preview).not.toMatch(/[#*`]/);
    expect(preview).toContain('NFR Design');
  });

  it('leaves a short question untouched', () => {
    expect(lanePreview('Choose the persistence model.')).toBe('Choose the persistence model.');
  });

  it('cuts at a word boundary rather than mid word', () => {
    const preview = lanePreview('word '.repeat(40));
    expect(preview.endsWith('word\u2026')).toBe(true);
  });
});

describe('deriveLaneWaits blocker text', () => {
  it('keeps the stage prefix and shows the short preview', () => {
    const waits = deriveLaneWaits(
      [stage()],
      [gate({ prompt: '## Heading\n\n' + 'a long explanation '.repeat(20) })],
    );

    const blocker = waits['s1:auth']?.blocker ?? '';
    expect(blocker.startsWith('functional-design: ')).toBe(true);
    expect(blocker.length).toBeLessThan(160);
    expect(blocker.endsWith('\u2026')).toBe(true);
  });
});
