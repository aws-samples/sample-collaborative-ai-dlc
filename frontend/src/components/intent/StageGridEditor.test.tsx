import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import { StageGridEditor } from './StageGridEditor';

describe('StageGridEditor', () => {
  it('heads each phase in sentence case, not uppercase microtext', () => {
    render(
      <StageGridEditor
        stages={[
          { stageId: 'workspace-detection', phasePath: '01', order: 0 },
          { stageId: 'requirements-analysis', phasePath: '02', order: 1 },
        ]}
        phaseNames={{ '01': 'initialization', '02': 'Inception' }}
        grid={{ 'workspace-detection': 'EXECUTE', 'requirements-analysis': 'EXECUTE' }}
        lockedStageIds={new Set(['workspace-detection'])}
        onToggle={vi.fn()}
      />,
    );
    const initialization = screen.getByText('Initialization');
    expect(initialization.tagName).toBe('LEGEND');
    expect(initialization).not.toHaveClass('uppercase');
    expect(screen.getByText('Inception')).not.toHaveClass('uppercase');
  });

  // A locked, skipped stage read as two legend states
  // at once — struck through and locked with an empty box. Locked wins; the
  // reason sits in the tooltip.
  it('shows one state per row: a locked skipped stage is locked, not struck through', () => {
    render(
      <StageGridEditor
        stages={[
          { stageId: 'market-research', phasePath: '01', order: 0 },
          { stageId: 'feasibility', phasePath: '01', order: 1 },
          { stageId: 'nfr-design', phasePath: '02', order: 2 },
        ]}
        phaseNames={{ '01': 'Ideation', '02': 'Construction' }}
        grid={{ 'market-research': 'SKIP', feasibility: 'EXECUTE', 'nfr-design': 'SKIP' }}
        lockedStageIds={new Set(['market-research', 'feasibility'])}
        onToggle={vi.fn()}
      />,
    );

    const lockedSkipped = screen.getByTestId('grid-stage-market-research');
    expect(lockedSkipped).toHaveAttribute('data-locked', 'true');
    expect(lockedSkipped).toHaveAttribute(
      'title',
      'The run already passed this stage without it — it cannot be added back',
    );
    expect(lockedSkipped.querySelector('input')).toBeDisabled();
    expect(lockedSkipped.querySelector('input')).not.toBeChecked();

    const lockedDone = screen.getByTestId('grid-stage-feasibility');
    expect(lockedDone).toHaveAttribute('title', 'Done or running — it stays in the run');

    const outOfScope = screen.getByTestId('grid-stage-nfr-design');
    expect(outOfScope).not.toHaveAttribute('data-locked');
    expect(outOfScope).not.toHaveAttribute('title');
    expect(outOfScope.querySelector('input')).toBeEnabled();
  });

  // A draft has no run yet: its locked initialization stages say why, not
  // the recompose wording about a run that already passed them.
  it('names the caller’s reason for locked stages when one is given', () => {
    render(
      <StageGridEditor
        stages={[{ stageId: 'workspace-detection', phasePath: '01', order: 0 }]}
        phaseNames={{ '01': 'initialization' }}
        grid={{ 'workspace-detection': 'EXECUTE' }}
        lockedStageIds={new Set(['workspace-detection'])}
        lockedReason="Initialization always runs"
        onToggle={vi.fn()}
      />,
    );
    expect(screen.getByTestId('grid-stage-workspace-detection')).toHaveAttribute(
      'title',
      'Initialization always runs',
    );
  });
});
