import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { WaitingCard, type WaitingCardProps } from './WaitingCard';

const renderCard = (mayRewindStage: WaitingCardProps['mayRewindStage']) =>
  render(
    <WaitingCard
      intent={{ status: 'WAITING', currentStage: 'design' } as WaitingCardProps['intent']}
      gates={[]}
      stageRows={
        [
          { stageId: 'design', stageInstanceId: 'si-design', state: 'WAITING_FOR_HUMAN' },
        ] as WaitingCardProps['stageRows']
      }
      stageNameOf={() => 'Design'}
      mayRewindStage={mayRewindStage}
      rewindIntent={vi.fn()}
    />,
  );

describe('WaitingCard restart controls', () => {
  it('disables both restarts and says why when the API refuses the rewind', () => {
    renderCard(() => false);
    expect(screen.getByRole('button', { name: 'Restart stage' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restart with guidance' })).toBeDisabled();
    expect(
      screen.getByText(/withdraw a question or reset a stage you do not decide/),
    ).toBeVisible();
  });

  it('keeps the plain restart when only the guided rewind is refused', () => {
    renderCard((_stageId, options) => !options?.guided);
    expect(screen.getByRole('button', { name: 'Restart stage' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Restart with guidance' })).toBeDisabled();
    expect(screen.getByText(/guidance would also reset a later stage/)).toBeVisible();
  });

  it('shows no refusal when both restarts are allowed', () => {
    renderCard(() => true);
    expect(screen.getByRole('button', { name: 'Restart with guidance' })).toBeEnabled();
    expect(screen.queryByText(/you do not decide/)).not.toBeInTheDocument();
  });
});
