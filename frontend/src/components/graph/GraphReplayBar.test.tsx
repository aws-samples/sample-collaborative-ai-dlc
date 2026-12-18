import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@/test/query';
import { GraphReplayBar, type GraphReplayBarProps } from './GraphReplayBar';
import { formatReplayTime, type ReplayPlan } from './graphReplay';

const FIRST = Date.parse('2026-12-14T09:00:00Z');
const plan: ReplayPlan = {
  steps: [
    { time: FIRST, ids: ['intent'] },
    { time: FIRST + 600_000, ids: ['requirements', 'fr-1'] },
    { time: FIRST + 1_800_000, ids: ['design'] },
  ],
  undated: ['knowledge'],
};

function renderBar(props: Partial<GraphReplayBarProps> = {}) {
  const handlers = {
    onStart: vi.fn(),
    onTogglePlay: vi.fn(),
    onStep: vi.fn(),
    onExit: vi.fn(),
  };
  render(
    <GraphReplayBar
      plan={plan}
      step={null}
      playing={false}
      shown={5}
      total={5}
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe('GraphReplayBar', () => {
  it('is one button until the replay starts', () => {
    const { onStart } = renderBar();
    expect(screen.queryByRole('group', { name: 'Replay' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('says where the replay is: the moment of the step and how many records are on the map', () => {
    renderBar({ step: 2, playing: true, shown: 4 });
    const group = screen.getByRole('group', { name: 'Replay' });
    expect(group).toHaveTextContent(formatReplayTime(FIRST + 600_000));
    expect(group).toHaveTextContent('4 of 5 records');
    const slider = screen.getByRole('slider', { name: 'Replay position' });
    expect(slider).toHaveValue('2');
    expect(slider).toHaveAttribute('max', '3');
    expect(slider).toHaveAttribute(
      'aria-valuetext',
      `${formatReplayTime(FIRST + 600_000)}, 4 of 5 records`,
    );
  });

  it('names the state before the first dated record', () => {
    renderBar({ step: 0, shown: 1 });
    expect(screen.getByRole('group', { name: 'Replay' })).toHaveTextContent(
      'Before the first record',
    );
  });

  it('pauses, resumes and offers to start over at the end', () => {
    const handlers = renderBar({ step: 1, playing: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pause replay' }));
    expect(handlers.onTogglePlay).toHaveBeenCalledTimes(1);
  });

  it.each([
    [1, 'Play replay'],
    [3, 'Replay from the start'],
  ])('labels the play button at step %i as "%s"', (step, name) => {
    renderBar({ step, playing: false });
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  it('scrubs to a step and ends the replay', () => {
    const handlers = renderBar({ step: 1, playing: true });
    fireEvent.change(screen.getByRole('slider', { name: 'Replay position' }), {
      target: { value: '3' },
    });
    expect(handlers.onStep).toHaveBeenCalledWith(3);
    fireEvent.click(screen.getByRole('button', { name: 'End replay' }));
    expect(handlers.onExit).toHaveBeenCalledTimes(1);
  });
});
