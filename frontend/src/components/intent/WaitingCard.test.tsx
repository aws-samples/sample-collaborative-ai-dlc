import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import { WaitingCard, type WaitingCardProps } from './WaitingCard';

// The card of a run that waits for an answer. Its two restarts rewind the
// stage engine. A native intent has none, and the API refuses the rewind: its
// card says what waits and offers neither, whatever stage rows it has. Work
// shows the card of a pending question in its place, so the card is rendered
// here with what the progress card hands it.

const gate = {
  humanTaskId: 'q-1',
  stageInstanceId: null,
  kind: 'question',
  status: 'pending',
  prompt: 'Which plan should this run?',
  questions: null,
} as unknown as WaitingCardProps['gates'][number];

const waitingRow = {
  stageId: 'requirements-analysis',
  stageInstanceId: 'si-0000000000000001',
  state: 'WAITING_FOR_HUMAN',
} as unknown as WaitingCardProps['stageRows'][number];

const renderCard = (engine: 'native' | undefined, mayControlStage = true) => {
  const rewindIntent = vi.fn();
  render(
    <WaitingCard
      intent={
        {
          status: 'WAITING',
          engine,
          pendingHumanTaskId: 'q-1',
          currentStage: 'requirements-analysis',
        } as WaitingCardProps['intent']
      }
      gates={[gate]}
      stageRows={[waitingRow]}
      stageNameOf={() => 'Requirements Analysis'}
      mayControlStage={() => mayControlStage}
      rewindIntent={rewindIntent}
    />,
  );
  return rewindIntent;
};

describe('WaitingCard', () => {
  it('offers a platform intent to restart the stage that waits, with or without guidance', () => {
    renderCard(undefined);

    expect(screen.getByText('Waiting for your input')).toBeInTheDocument();
    expect(screen.getByText('Requirements Analysis')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart stage' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Restart with guidance' })).toBeEnabled();
  });

  it('shows a member who may not decide on the stage both restarts, disabled', () => {
    renderCard(undefined, false);

    expect(screen.getByRole('button', { name: 'Restart stage' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restart with guidance' })).toBeDisabled();
  });

  it('says what a native intent waits for, and offers neither restart', () => {
    const rewindIntent = renderCard('native');

    expect(screen.getByText('Waiting for your input')).toBeInTheDocument();
    expect(screen.getByText('Requirements Analysis')).toBeInTheDocument();
    expect(screen.getByText(/Which plan should this run\?/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/Restart/)).toBeNull();
    expect(rewindIntent).not.toHaveBeenCalled();
  });
});
