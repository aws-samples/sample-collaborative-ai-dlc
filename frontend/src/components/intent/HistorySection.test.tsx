import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { Intent, IntentGate, IntentSteering } from '@/services/intents';

// What the context holds of the intent: none until a test sets one.
const context = vi.hoisted(() => ({
  detail: undefined as { intent: Pick<Intent, 'status' | 'engine'> } | undefined,
  steering: [] as IntentSteering[],
  reviseGate: vi.fn(),
}));

vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    stageNameOf: (key: string) => key,
    stageRows: [],
    detail: context.detail,
    steering: context.steering,
    reviseGate: context.reviseGate,
    gateAccess: () => ({ access: { edit: true, decide: true } }),
  }),
}));
vi.mock('@/components/discussion/DiscussButton', () => ({ DiscussButton: () => null }));

import { HistorySection } from './HistorySection';

const gate = (id: string): IntentGate => ({
  humanTaskId: id,
  stageInstanceId: 'si-1',
  kind: 'question',
  status: 'answered',
  prompt: null,
  options: null,
  questions: JSON.stringify([{ text: `Question ${id}?` }]),
  answer: JSON.stringify({ answers: [{ selected: [0], freeText: 'Cognito' }] }),
  answeredBy: 'ada',
  answeredAt: '2026-01-01T01:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
});

beforeEach(() => {
  context.detail = undefined;
  context.steering = [];
  context.reviseGate.mockReset().mockResolvedValue(undefined);
});

describe('HistorySection', () => {
  it('is one inline Disclosure without a count, collapsed until opened', async () => {
    render(
      <HistorySection
        questionGates={[gate('q1'), gate('q2'), { ...gate('q3'), status: 'pending' }]}
        steering={[]}
        influencedArtifactsByQuestion={new Map()}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Past questions & corrections' });
    expect(trigger.closest('[data-slot="disclosure"]')).toHaveAttribute('data-variant', 'inline');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Question q1?')).toBeNull();

    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Question q1?')).toBeInTheDocument();
    expect(screen.getByText('Question q2?')).toBeInTheDocument();
    expect(screen.queryByText('Question q3?')).toBeNull();
  });

  it('shows no count beside a stage group or Course corrections', async () => {
    const steer: IntentSteering = {
      steerId: 's1',
      kind: 'gate-steer',
      status: 'consumed',
      message: 'Use Cognito instead',
      targetGateId: null,
      targetStageId: null,
      createdBy: 'ada',
      createdByName: 'Ada',
      createdAt: '2026-01-01T02:00:00Z',
      consumedAt: null,
      consumedByStageInstanceId: null,
    };
    render(
      <HistorySection
        questionGates={[gate('q1'), gate('q2'), { ...gate('q3'), stageInstanceId: 'si-2' }]}
        steering={[steer]}
        influencedArtifactsByQuestion={new Map()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Past questions & corrections' }));

    // Two stage groups, so each gets its heading.
    expect(screen.getAllByText('Agent question')).toHaveLength(2);
    const corrections = screen.getByRole('button', { name: 'Course corrections' });
    expect(screen.queryByText(/^\(?\d+\)?$/)).toBeNull();

    await userEvent.click(corrections);
    expect(screen.getByText('Use Cognito instead')).toBeInTheDocument();
  });

  it('renders nothing without past questions or corrections', () => {
    const { container } = render(
      <HistorySection questionGates={[]} steering={[]} influencedArtifactsByQuestion={new Map()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

// A correction of an answer is carried into the run by the stage engine. A
// native intent has none, and the API refuses the correction: its answered
// questions do not offer one. Each case has an answered question that the
// reader may decide on, in a status in which a platform intent offers it.
describe('Revise answer', () => {
  const STATUSES = ['CREATED', 'RUNNING', 'WAITING', 'FAILED'] as const;
  const correction: IntentSteering = {
    steerId: 's1',
    kind: 'revision',
    status: 'pending',
    message: 'Use Cognito instead',
    targetGateId: 'q1',
    targetStageId: null,
    createdBy: 'ada',
    createdByName: 'Ada',
    createdAt: '2026-01-01T02:00:00Z',
    consumedAt: null,
    consumedByStageInstanceId: null,
  };
  // The answered question, opened as a reader opens it.
  const openAnswer = async (answered: IntentGate = gate('q1')) => {
    render(
      <HistorySection
        questionGates={[answered]}
        steering={[]}
        influencedArtifactsByQuestion={new Map()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Past questions & corrections' }));
    const row = within(screen.getByTestId('history-row-q1'));
    await userEvent.click(row.getByRole('button', { name: /Question q1\?/ }));
    // The answer is on the page: the row is open.
    expect(row.getByText('Answer')).toBeInTheDocument();
    return row;
  };

  it.each(STATUSES)(
    'is offered on an answered question of a %s platform intent, and sends the correction',
    async (status) => {
      context.detail = { intent: { status } };
      const row = await openAnswer();

      await userEvent.click(row.getByRole('button', { name: 'Revise answer' }));
      await userEvent.type(
        row.getByPlaceholderText('What should the agent do differently?'),
        'Use Cognito instead',
      );
      await userEvent.click(row.getByRole('button', { name: 'Send correction' }));

      expect(context.reviseGate).toHaveBeenCalledTimes(1);
      expect(context.reviseGate).toHaveBeenCalledWith(
        expect.objectContaining({ humanTaskId: 'q1' }),
        'Use Cognito instead',
      );
    },
  );

  it.each(STATUSES)('is not offered on the same question of a %s native intent', async (status) => {
    context.detail = { intent: { status, engine: 'native' } };
    const row = await openAnswer();

    expect(row.queryByRole('button', { name: 'Revise answer' })).toBeNull();
    expect(row.queryByRole('textbox')).toBeNull();
    expect(row.queryByRole('button', { name: 'Send correction' })).toBeNull();
    expect(context.reviseGate).not.toHaveBeenCalled();
  });

  it('still shows a correction that is stored with an answer of a native intent', async () => {
    context.detail = { intent: { status: 'RUNNING', engine: 'native' } };
    context.steering = [correction];
    const row = await openAnswer({ ...gate('q1'), revisionSteerId: 's1' });

    expect(row.getByText('Correction (queued)')).toBeInTheDocument();
    expect(row.getByText('Use Cognito instead')).toBeInTheDocument();
    expect(row.queryByRole('button', { name: 'Revise answer' })).toBeNull();
  });
});
