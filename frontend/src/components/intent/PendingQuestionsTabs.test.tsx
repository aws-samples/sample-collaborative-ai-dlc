import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { PendingQuestionsTabs, gateTabLabel } from './PendingQuestionsTabs';
import type { IntentGate } from '@/services/intents';

const gate = (over: Partial<IntentGate> = {}): IntentGate =>
  ({
    humanTaskId: 'h1',
    stageInstanceId: 'si-1',
    status: 'pending',
    kind: 'question',
    questions: '[{"text":"Question 1?"}]',
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  }) as IntentGate;

const makeGates = (count: number): IntentGate[] =>
  Array.from({ length: count }, (_, i) =>
    gate({
      humanTaskId: `h${i + 1}`,
      stageInstanceId: `si-${i + 1}`,
      questions: `[{"text":"Question ${i + 1}?"}]`,
    }),
  );

// The page owns the selection; this harness plays that part.
function Tabs({ gates, ...over }: { gates: IntentGate[] } & Record<string, unknown>) {
  const [active, setActive] = useState<string | null>(gates[0]?.humanTaskId ?? null);
  return (
    <PendingQuestionsTabs
      gates={gates}
      activeGateId={active}
      onSelectGate={setActive}
      renderGateCard={(g) => <div data-testid={`card-${g.humanTaskId}`} />}
      {...over}
    />
  );
}

const renderTabs = (gates: IntentGate[], over: Record<string, unknown> = {}) =>
  render(<Tabs gates={gates} {...over} />);

describe('gateTabLabel', () => {
  it('prefers the prompt', () => {
    expect(gateTabLabel(gate({ prompt: 'Approve the plan' }))).toBe('Approve the plan');
  });

  it('falls back to the first parsed question text', () => {
    expect(gateTabLabel(gate())).toBe('Question 1?');
  });

  it('labels validation gates without prompt/questions as reviews', () => {
    expect(gateTabLabel(gate({ kind: 'validation', questions: null }))).toBe('Review required');
  });

  it('labels unparseable non-question gates as approvals', () => {
    expect(gateTabLabel(gate({ kind: 'approval', questions: 'not-json' }))).toBe(
      'Approval required',
    );
  });
});

describe('PendingQuestionsTabs — unit labels and stage tooltips', () => {
  it('shows unit names on tabs and overflow items, with the stage on hover', async () => {
    renderTabs(
      makeGates(7).map((g, index) => ({ ...g, unitSlug: `unit-${index + 1}` })),
      {
        gateStageName: (g: IntentGate) => `Stage ${g.humanTaskId.slice(1)}`,
      },
    );
    const firstTab = screen.getByRole('tab', { name: 'unit-1' });
    expect(firstTab).toHaveAttribute('title', 'Stage 1');
    expect(within(firstTab).queryByText('Stage 1')).not.toBeInTheDocument();
    expect(firstTab).not.toHaveTextContent('Question 1?');
    await userEvent.click(screen.getByLabelText(/more questions/));
    const lastItem = await screen.findByRole('menuitem', { name: 'unit-7' });
    expect(lastItem).toHaveAttribute('title', 'Stage 7');
    await userEvent.click(lastItem);
    expect(screen.getByRole('tab', { name: 'unit-7' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('gate-panel-h7')).toBeInTheDocument();
  });

  it('uses the stage name for gates outside unit lanes', () => {
    renderTabs(makeGates(2), {
      gateStageName: (g: IntentGate) => `Stage ${g.humanTaskId.slice(1)}`,
    });
    expect(screen.getByRole('tab', { name: 'Stage 1' })).toHaveAttribute('title', 'Stage 1');
  });

  it('keeps a unit label without substituting the first question for an unknown stage tooltip', () => {
    renderTabs([gate({ unitSlug: 'bookstore-api' }), gate({ humanTaskId: 'h2' })], {
      gateStageName: () => null,
    });
    expect(screen.getByRole('tab', { name: 'bookstore-api' })).not.toHaveAttribute('title');
    expect(screen.getByRole('tab', { name: 'Question 1?' })).not.toHaveAttribute('title');
  });
});

describe('PendingQuestionsTabs — keyboard navigation', () => {
  it('cycles visible tabs with arrow keys and reaches the overflow trigger from the last tab', async () => {
    renderTabs(makeGates(8));
    const firstTab = screen.getByRole('tab', { name: 'Question 1?' });
    firstTab.focus();

    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Question 2?' })).toHaveFocus();

    await userEvent.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'Question 5?' })).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByLabelText('3 more questions')).toHaveFocus();
  });

  it('returns focus from the overflow trigger to the last visible tab on ArrowLeft', async () => {
    renderTabs(makeGates(8));
    screen.getByLabelText('3 more questions').focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Question 5?' })).toHaveFocus();
  });

  it('wraps around without an overflow trigger', async () => {
    renderTabs(makeGates(3));
    await userEvent.click(screen.getByRole('tab', { name: 'Question 3?' }));
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Question 1?' })).toHaveFocus();
  });
});

describe('PendingQuestionsTabs — header label', () => {
  it('reads "Questions for you" for question gates', () => {
    renderTabs([gate()]);
    expect(screen.getByText('Questions for you')).toBeInTheDocument();
    expect(screen.queryByText('Review required')).not.toBeInTheDocument();
  });

  it('reads "Review required" when the selected gate is a validation gate', () => {
    renderTabs([gate({ kind: 'validation', questions: null })]);
    expect(screen.getByText('Review required')).toBeInTheDocument();
    expect(screen.queryByText('Questions for you')).not.toBeInTheDocument();
  });

  it('follows the selected tab between a question and a validation gate', async () => {
    renderTabs([gate(), gate({ humanTaskId: 'h2', kind: 'validation', questions: null })]);
    expect(screen.getByText('Questions for you')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Review required/ }));
    expect(screen.getByRole('heading', { name: 'Review required' })).toBeInTheDocument();
  });

  it('exposes the region anchor the intent header scrolls to', () => {
    renderTabs([gate()]);
    expect(screen.getByRole('region', { name: 'Pending questions' })).toHaveAttribute(
      'id',
      'pending-gates',
    );
  });
});

describe('PendingQuestionsTabs — heading', () => {
  it('totals individual questions across units without counting approval gates', () => {
    renderTabs([
      gate({
        humanTaskId: 'h1',
        questions: JSON.stringify([
          { text: 'A?', type: 'single', options: [] },
          { text: 'B?', type: 'single', options: [] },
        ]),
      }),
      gate({ humanTaskId: 'h2', kind: 'approval', questions: null, prompt: 'Approve the plan' }),
      gate({ humanTaskId: 'h3', questions: JSON.stringify([{ text: 'C?' }, { text: 'D?' }]) }),
    ]);
    const heading = screen.getByRole('heading', { name: 'Questions for you' });
    expect(within(heading).getByText('4')).toBeVisible();
    expect(heading).toHaveAccessibleDescription('4 questions');
    expect(screen.getAllByRole('tab')).toHaveLength(3);
  });

  it('counts all questions when a single set is displayed without tabs', () => {
    renderTabs([
      gate({
        questions: JSON.stringify([{ text: 'A?' }, { text: 'B?' }, { text: 'C?' }]),
      }),
    ]);
    const heading = screen.getByRole('heading', { name: 'Questions for you' });
    expect(within(heading).getByText('3')).toBeVisible();
    expect(heading).toHaveAccessibleDescription('3 questions');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });
});
