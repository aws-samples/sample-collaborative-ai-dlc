import { describe, expect, it } from 'vitest';
import {
  buildApprovalGuidance,
  APPROVAL_GUIDANCE_ENTRY_LIMIT,
  APPROVAL_GUIDANCE_TOTAL_LIMIT,
} from '../approval-guidance.js';

const stage = { stageInstanceId: 's1', stageId: 'requirements', startedAt: '2026-12-01T10:00:00Z' };
const gate = {
  stageInstanceId: 's1',
  humanTaskId: 'g1',
  kind: 'validation',
  status: 'approved',
  createdAt: '2026-12-01T11:00:00Z',
  answeredAt: '2026-12-01T12:00:00Z',
  answeredByName: 'Ada',
  answer: { decision: 'approve', feedback: 'Keep the public API stable.' },
};
const build = (gates = [gate], stages = [stage], target = {}) =>
  buildApprovalGuidance({ stages, humanTasks: gates }, { stageInstanceId: 'next', ...target });

describe('approval guidance', () => {
  it.each(['approve', 'override-and-approve', 'grant-autonomy'])(
    'carries feedback for %s',
    (decision) => {
      expect(build([{ ...gate, answer: { ...gate.answer, decision } }])).toEqual([
        expect.objectContaining({
          stageId: 'requirements',
          approvedBy: 'Ada',
          feedback: gate.answer.feedback,
        }),
      ]);
    },
  );
  it('omits blank approvals but includes an approval with files only', () => {
    expect(build([{ ...gate, answer: { feedback: '  ' } }])).toEqual([]);
    expect(
      build([{ ...gate, answer: {}, attachments: [{ filename: 'api.pdf' }] }])[0].filenames,
    ).toEqual(['api.pdf']);
  });
  it('uses only the latest gate, including a blank re-approval or request for changes', () => {
    const later = { ...gate, humanTaskId: 'g2', createdAt: '2026-12-01T13:00:00Z', answer: {} };
    expect(build([gate, later])).toEqual([]);
    expect(
      build([gate, { ...later, status: 'rejected', answer: { feedback: 'Redo it' } }]),
    ).toEqual([]);
    expect(
      build([
        { ...gate, status: 'rejected' },
        { ...later, answer: { feedback: 'Use v2' } },
      ])[0].feedback,
    ).toBe('Use v2');
  });
  it('excludes resets, approvals before a re-run, and the dispatched stage', () => {
    expect(build([gate], [{ ...stage, startedAt: null }])).toEqual([]);
    expect(build([gate], [{ ...stage, startedAt: '2026-12-01T13:00:00Z' }])).toEqual([]);
    expect(build([gate], [stage], { stageInstanceId: 's1' })).toEqual([]);
  });
  it('applies global guidance to all lanes and lane guidance only to its lane', () => {
    expect(build([gate], [stage], { unitSlug: 'billing' })).toHaveLength(1);
    expect(
      build([{ ...gate, unitSlug: 'billing' }], [stage], { unitSlug: 'billing' }),
    ).toHaveLength(1);
    expect(build([{ ...gate, unitSlug: 'billing' }], [stage], { unitSlug: 'auth' })).toEqual([]);
    expect(build([{ ...gate, unitSlug: 'billing' }])).toEqual([]);
    expect(build([{ ...gate, kind: 'approval' }])).toEqual([]);
  });
  it('orders by answer time and bounds both individual entries and total guidance with a marker', () => {
    const stages = Array.from({ length: 20 }, (_, i) => ({ ...stage, stageInstanceId: `s${i}` }));
    const gates = stages.map((s, i) => ({
      ...gate,
      stageInstanceId: s.stageInstanceId,
      answeredAt: `2026-12-01T12:${String(i).padStart(2, '0')}:00Z`,
      answer: { feedback: '\u0000'.repeat(10000) },
      attachments: Array.from({ length: 50 }, () => ({ filename: 'x'.repeat(255) })),
    }));
    const result = build(gates.toReversed(), stages);
    expect(result.length).toBeGreaterThan(0);
    expect(result.length).toBeLessThan(20);
    expect(result[0].answeredAt).toBe(gates[0].answeredAt);
    expect(
      result.every(
        (entry) => entry.truncated && JSON.stringify(entry).length <= APPROVAL_GUIDANCE_ENTRY_LIMIT,
      ),
    ).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(APPROVAL_GUIDANCE_TOTAL_LIMIT);
  });
});
