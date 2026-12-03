// A unit lane's `v2.review.cross_unit` event carries a bounded excerpt of the
// reviewer's report; the sensor run holds the whole of it. A successful lane has
// no validation gate, so the timeline entry must expand to the complete report.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  CROSS_UNIT_PARAGRAPHS,
  CROSS_UNIT_TAIL,
  LONG_CROSS_UNIT_REPORT,
} from '@/test/crossUnitReport';
import { crossUnitReportForEvent } from '@/components/intent/CrossUnitFindings';
import type { IntentActivityEvent, IntentSensorRun } from '@/services/intents';

const event = (overrides: Partial<IntentActivityEvent> = {}): IntentActivityEvent => ({
  eventId: 'cross-1',
  type: 'v2.review.cross_unit',
  stageInstanceId: 'lane-instance',
  unitSlug: 'billing',
  actor: 'unit-reviewer',
  // As process-bridge writes it: the report cut at 4,000 characters.
  summary: `Reviewer unit-reviewer recorded findings for other units (not counted towards READY): ${LONG_CROSS_UNIT_REPORT.slice(0, 4000)}`,
  timestamp: '2026-08-11T10:00:05Z',
  ...overrides,
});

const run = (overrides: Partial<IntentSensorRun> = {}): IntentSensorRun => ({
  sensorRunId: 'review-1',
  stageInstanceId: 'lane-instance',
  unitSlug: 'billing',
  sensorId: 'reviewer:unit-reviewer',
  result: 'PASS',
  severity: 'advisory',
  held: false,
  detail: { verdict: 'READY', crossUnitFindings: LONG_CROSS_UNIT_REPORT },
  timestamp: '2026-08-11T10:00:04Z',
  ...overrides,
});

const intent: { events: IntentActivityEvent[]; sensorRuns: IntentSensorRun[] } = {
  events: [],
  sensorRuns: [],
};

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

vi.mock('@/contexts/IntentContext', () => ({
  INTENT_OUTPUT_KEY: 'intent',
  useIntent: () => ({
    detail: { intent: { id: 'i1' }, events: intent.events, sensorRuns: intent.sensorRuns },
    stageRows: [],
    agentFocus: null,
    previewSeq: 0,
    outputBuffers: new Map(),
    outputVersion: 1,
    stageNameOf: (key: string) => key,
    ensureOutputs: vi.fn(),
    outputPaneStatus: () => 'seeded',
  }),
}));
vi.mock('@/components/discussion', () => ({
  DiscussionPanel: () => <div />,
  useDiscussions: () => ({ discussions: [], isOpen: false, activeDiscussion: null }),
}));
vi.mock('@/components/discussion/DiscussionsTab', () => ({
  DiscussionsTab: () => <div />,
}));

import { IntentActivityPanel } from './IntentActivityPanel';

const timelineItem = () =>
  screen.getByText('Findings for other units').closest('.flex.gap-3.py-2') as HTMLElement;

describe('IntentActivityPanel — findings for other units on a successful lane', () => {
  it('expands the excerpt to a report longer than 4,000 characters in full', () => {
    expect(LONG_CROSS_UNIT_REPORT.length).toBeGreaterThan(4000);
    intent.events = [event()];
    intent.sensorRuns = [run()];

    render(<IntentActivityPanel onClose={() => {}} />);

    const item = timelineItem();
    expect(item.textContent).not.toContain(CROSS_UNIT_TAIL);
    const toggle = within(item).getByRole('button', { name: 'Show full report' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);

    const report = within(item).getByTestId('timeline-full-report-cross-1');
    for (const paragraph of CROSS_UNIT_PARAGRAPHS) {
      expect(within(report).getByText(paragraph)).toBeInTheDocument();
    }
    expect(within(item).getByRole('button', { name: 'Show less' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('keeps the excerpt alone when no sensor run holds the report', () => {
    intent.events = [event()];
    intent.sensorRuns = [];

    render(<IntentActivityPanel onClose={() => {}} />);

    expect(within(timelineItem()).queryByRole('button', { name: 'Show full report' })).toBeNull();
  });
});

describe('crossUnitReportForEvent', () => {
  const report = (findings: string, overrides: Partial<IntentSensorRun>) =>
    run({ detail: { verdict: 'READY', crossUnitFindings: findings }, ...overrides });

  it('picks the reviewer round the event followed, not a later one', () => {
    const runs = [
      report('First round.', { sensorRunId: 'a', timestamp: '2026-08-11T10:00:04Z' }),
      report('Second round.', { sensorRunId: 'b', timestamp: '2026-08-11T11:00:00Z' }),
    ];
    expect(crossUnitReportForEvent(event(), runs)).toBe('First round.');
    expect(crossUnitReportForEvent(event({ timestamp: '2026-08-11T11:00:01Z' }), runs)).toBe(
      'Second round.',
    );
  });

  it('matches only the event’s stage, lane and reviewer', () => {
    const runs = [
      report('Other stage.', { sensorRunId: 'a', stageInstanceId: 'other' }),
      report('Other lane.', { sensorRunId: 'b', unitSlug: 'invoices' }),
      report('Other reviewer.', { sensorRunId: 'c', sensorId: 'reviewer:someone-else' }),
      run({ sensorRunId: 'd', sensorId: 'type-check' }),
    ];
    expect(crossUnitReportForEvent(event(), runs)).toBeNull();
  });

  it('ignores other event types', () => {
    expect(crossUnitReportForEvent(event({ type: 'v2.review.ready' }), [run()])).toBeNull();
  });
});
