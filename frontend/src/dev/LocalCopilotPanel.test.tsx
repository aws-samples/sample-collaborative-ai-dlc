import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalCopilotPanel } from './LocalCopilotPanel';
import type { LocalCopilotApi, LocalState } from './local-copilot-api';

beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

const initial = (): LocalState => ({
  version: 'Copilot test',
  token: 'local-request-token',
  phase: 'idle',
  runId: null,
  startedAt: null,
  error: null,
  stageState: null,
  outputs: [],
  gate: null,
  answer: null,
  artifacts: [],
  verification: null,
  localTask: null,
  review: null,
  archived: false,
  history: [],
});

it('requires explicit Start and Proceed, then shows the real artifact and output', async () => {
  const user = userEvent.setup();
  let state = initial();
  const start = vi.fn(async () => {
    state = {
      ...state,
      phase: 'waiting',
      runId: 'run-1',
      gate: { id: 'gate-1', text: 'Should this sample continue?', option: 'Proceed' },
    };
  });
  const answer = vi.fn(async () => {
    state = {
      ...state,
      phase: 'succeeded',
      gate: null,
      answer: { text: 'Should this sample continue?', answer: 'Proceed' },
      artifacts: [
        { id: 'artifact-1', title: 'Copilot result', content: '**Cold resume succeeded.**' },
      ],
      outputs: [
        {
          seq: 1,
          stageInstanceId: 'stage-1',
          kind: 'text',
          timestamp: '2026-12-10T10:00:00Z',
          content: 'Sample output from the process store.',
        },
      ],
      verification: { artifactAnchored: true, sessionPreserved: true, outputs: 1, metrics: 1 },
    };
  });
  const api: LocalCopilotApi = {
    state: vi.fn(async () => state),
    start,
    answer,
    stop: vi.fn(async () => {}),
    select: vi.fn(async () => {}),
  };
  render(<LocalCopilotPanel api={api} />);
  await screen.findByText('Ready');
  expect(start).not.toHaveBeenCalled();
  expect(answer).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Submit answer' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Start sample' }));
  await screen.findByText('Should this sample continue?');
  expect(answer).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Start sample' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
  expect(screen.queryByText('Other (free text)')).not.toBeInTheDocument();
  await user.click(screen.getByRole('radio', { name: 'Proceed' }));
  expect(answer).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Submit answer' }));
  expect(answer).toHaveBeenCalledExactlyOnceWith(
    'local-request-token',
    'run-1',
    'gate-1',
    'Proceed',
  );
  expect((await screen.findByText('Cold resume succeeded.')).tagName).toBe('STRONG');
  expect(screen.getByText('Sample output from the process store.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Submit answer' })).not.toBeInTheDocument();
});

describe('live state and errors', () => {
  it('uses the shared intent fields and starts a real task only after explicit submission', async () => {
    const user = userEvent.setup();
    const api: LocalCopilotApi = {
      state: vi.fn(async () => initial()),
      start: vi.fn(async () => {}),
      answer: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      select: vi.fn(async () => {}),
    };
    render(<LocalCopilotPanel api={api} />);
    await screen.findByText('Ready');
    expect(screen.getByRole('button', { name: 'Plan task' })).toBeDisabled();
    await user.type(screen.getByLabelText('Local repository'), '/tmp/selected-repository');
    await user.type(screen.getByLabelText('Title'), 'Implement clamp');
    await user.type(
      screen.getByLabelText('Description'),
      'Implement clamp without changing tests.',
    );
    expect(api.start).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Plan task' }));
    expect(api.start).toHaveBeenCalledExactlyOnceWith('local-request-token', {
      repository: '/tmp/selected-repository',
      title: 'Implement clamp',
      prompt: 'Implement clamp without changing tests.',
      checks: 'node-test',
      useCommittedHead: false,
    });
  });

  it('offers explicit HEAD-only recovery without sign-in advice and resets consent for another repo', async () => {
    const user = userEvent.setup();
    const start = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          'This checkout has uncommitted changes. Select a clean checkout or explicitly choose "Use committed HEAD only".',
        ),
      )
      .mockResolvedValue(undefined);
    const api: LocalCopilotApi = {
      state: vi.fn(async () => initial()),
      start,
      answer: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      select: vi.fn(async () => {}),
    };
    render(<LocalCopilotPanel api={api} />);
    await screen.findByText('Ready');
    await user.type(screen.getByLabelText('Local repository'), '/tmp/dirty-repository');
    await user.type(screen.getByLabelText('Title'), 'Task');
    await user.type(screen.getByLabelText('Description'), 'Goal');
    await user.click(screen.getByRole('button', { name: 'Plan task' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('uncommitted changes');
    expect(alert).not.toHaveTextContent('sign-in');
    expect(alert).not.toHaveTextContent('--login');
    expect(start.mock.calls[0][1].useCommittedHead).toBe(false);
    await user.click(screen.getByRole('combobox', { name: 'Source snapshot' }));
    await user.click(await screen.findByRole('option', { name: 'Use committed HEAD only' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/Staged, unstaged, and untracked edits are excluded/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Plan task' }));
    expect(start.mock.calls[1][1].useCommittedHead).toBe(true);
    await user.clear(screen.getByLabelText('Local repository'));
    await user.type(screen.getByLabelText('Local repository'), '/tmp/another-repository');
    expect(screen.getByRole('combobox', { name: 'Source snapshot' })).toHaveTextContent(
      'Require a clean checkout',
    );
  });

  it('keeps Stop available if live reads fail during a known active run', async () => {
    const api: LocalCopilotApi = {
      state: vi.fn(async (): Promise<LocalState> => ({
        ...initial(),
        phase: 'running',
        runId: 'active-run',
      })),
      start: vi.fn(async () => {}),
      answer: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      select: vi.fn(async () => {}),
    };
    const { rerender } = render(<LocalCopilotPanel api={api} />);
    await screen.findByText('Copilot is running');
    const failing = {
      ...api,
      state: vi.fn(async (): Promise<LocalState> => {
        throw new Error('Cannot read local state');
      }),
    };
    rerender(<LocalCopilotPanel api={failing} />);
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Start sample' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop run' })).toBeEnabled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Stop run' }));
    expect(api.stop).toHaveBeenCalledExactlyOnceWith('local-request-token', 'active-run');
  });

  it('restores a parked run on reload without automatically answering it', async () => {
    const api: LocalCopilotApi = {
      state: vi.fn(async (): Promise<LocalState> => ({
        ...initial(),
        phase: 'waiting',
        runId: 'existing',
        gate: { id: 'gate-existing', text: 'Waiting for you', option: 'Proceed' },
      })),
      start: vi.fn(async () => {}),
      answer: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      select: vi.fn(async () => {}),
    };
    render(<LocalCopilotPanel api={api} />);
    expect(await screen.findByText('Waiting for you')).toBeVisible();
    expect(api.start).not.toHaveBeenCalled();
    expect(api.answer).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Proceed' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
  });

  it('surfaces stale-answer errors rather than reporting completion', async () => {
    const api: LocalCopilotApi = {
      state: vi.fn(async (): Promise<LocalState> => ({
        ...initial(),
        phase: 'waiting',
        runId: 'existing',
        gate: { id: 'gate-existing', text: 'Waiting for you', option: 'Proceed' },
      })),
      start: vi.fn(async () => {}),
      answer: vi.fn(async () => {
        throw new Error('The question was already answered.');
      }),
      stop: vi.fn(async () => {}),
      select: vi.fn(async () => {}),
    };
    render(<LocalCopilotPanel api={api} />);
    await screen.findByText('Waiting for you');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Proceed' }));
    await user.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already answered');
    expect(screen.queryByText('Completed')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeEnabled();
  });

  it('stops only the current run and disables actions while disconnected', async () => {
    let state: LocalState = { ...initial(), phase: 'running', runId: 'active-run' };
    const api: LocalCopilotApi = {
      state: vi.fn(async () => state),
      start: vi.fn(async () => {}),
      answer: vi.fn(async () => {}),
      stop: vi.fn(async () => {
        state = { ...state, phase: 'stopped' };
      }),
      select: vi.fn(async () => {}),
    };
    const { unmount } = render(<LocalCopilotPanel api={api} />);
    await screen.findByText('Copilot is running');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Stop run' }));
    expect(api.stop).toHaveBeenCalledExactlyOnceWith('local-request-token', 'active-run');
    await screen.findByText('Stopped');
    unmount();

    api.state = vi.fn(async () => {
      throw new Error('Local server unavailable');
    });
    render(<LocalCopilotPanel api={api} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('unavailable'));
    expect(screen.getByRole('button', { name: 'Start sample' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Submit answer' })).not.toBeInTheDocument();
  });
});
