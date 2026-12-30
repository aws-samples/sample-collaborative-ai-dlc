// A unit lane normally has no validation gate, so the stage review (and its
// "Findings for other units" section) never opens for it. The stage details are
// where the lane's complete cross-unit report is read: these tests pin that a
// successful lane with no gate shows the whole report, beyond the timeline's
// 4,000-character excerpt.
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { IntentSensorRun } from '@/services/intents';
import {
  CROSS_UNIT_PARAGRAPHS,
  CROSS_UNIT_TAIL,
  LONG_CROSS_UNIT_REPORT,
} from '@/test/crossUnitReport';
import { StageDetail } from './StageDetail';

const state: { runs: IntentSensorRun[] } = { runs: [] };

vi.mock('@/contexts/IntentContext', () => ({
  stageRowKey: (row: { stageId: string; stageInstanceId: string | null }) =>
    row.stageInstanceId ?? row.stageId,
  useIntent: () => ({
    detail: null,
    mayControlStage: () => false,
    mayRewindStage: () => false,
    mayRetryFailedStage: () => false,
    stageEdges: [],
    stageRows: [],
    // No validation gate for the lane.
    gates: [],
    sensorsByStage: new Map([['lane-instance', state.runs]]),
    artifactsByStage: new Map(),
    outputBuffers: new Map(),
    setSelectedStageId: vi.fn(),
    focusOutput: vi.fn(),
    openArtifactPreview: vi.fn(),
    rewindIntent: vi.fn(),
  }),
}));

const laneRow = {
  stageId: 'code-generation',
  phase: null,
  state: 'SUCCEEDED' as const,
  stageInstanceId: 'lane-instance',
  unitSlug: 'billing',
  runtimeError: null,
  startedAt: null,
  completedAt: null,
  waitMs: 0,
  parkedAt: null,
  pendingHumanTaskId: null,
  attempt: 1,
  cli: null,
  resolvedModel: null,
  order: 1,
  planned: true,
};

const reviewerRun = (overrides: Partial<IntentSensorRun> = {}): IntentSensorRun => ({
  sensorRunId: 'review-1',
  stageInstanceId: 'lane-instance',
  unitSlug: 'billing',
  sensorId: 'reviewer:unit-reviewer',
  result: 'PASS',
  severity: 'advisory',
  held: false,
  detail: { verdict: 'READY', findings: '', crossUnitFindings: LONG_CROSS_UNIT_REPORT },
  timestamp: '2026-08-11T10:00:00Z',
  ...overrides,
});

describe('StageDetail — findings for other units on a successful lane', () => {
  it('shows a report longer than 4,000 characters in full without a validation gate', () => {
    expect(LONG_CROSS_UNIT_REPORT.length).toBeGreaterThan(4000);
    state.runs = [reviewerRun()];

    render(<StageDetail row={laneRow} />);

    const section = screen.getByRole('region', { name: 'Findings for other units' });
    expect(within(section).getByText('Advisory')).toBeInTheDocument();
    expect(section).toHaveTextContent('not counted towards the verdict');
    for (const paragraph of CROSS_UNIT_PARAGRAPHS) {
      expect(within(section).getByText(paragraph)).toBeInTheDocument();
    }
    expect(within(section).getByText(CROSS_UNIT_TAIL)).toBeInTheDocument();
  });

  it('lists the reviewer rounds newest first', () => {
    state.runs = [
      reviewerRun({
        sensorRunId: 'older',
        detail: { verdict: 'READY', crossUnitFindings: 'Older round.' },
        timestamp: '2026-08-11T10:00:00Z',
      }),
      reviewerRun({
        sensorRunId: 'newer',
        detail: { verdict: 'READY', crossUnitFindings: 'Newer round.' },
        timestamp: '2026-08-11T11:00:00Z',
      }),
    ];

    render(<StageDetail row={laneRow} />);

    const runs = screen.getAllByTestId(/^cross-unit-run-/).map((node) => node.dataset.testid);
    expect(runs).toEqual(['cross-unit-run-newer', 'cross-unit-run-older']);
  });

  it('shows no section when no reviewer run recorded findings for other units', () => {
    state.runs = [reviewerRun({ detail: { verdict: 'READY', findings: '' } })];

    render(<StageDetail row={laneRow} />);

    expect(screen.queryByRole('region', { name: 'Findings for other units' })).toBeNull();
  });
});
