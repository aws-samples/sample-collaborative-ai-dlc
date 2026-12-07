import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MENTION_JUMP_ERROR, MENTION_TOAST_TTL_MS, MentionToasts } from './MentionToasts';
import type { MentionJumpOutcome, MentionToast } from './MentionToasts';

const toast: MentionToast = {
  id: 'toast-1',
  discussionId: 'disc-1',
  messageId: 'dm-1',
  byName: 'Ada',
  excerpt: 'ping @you',
  scopeRootId: 'intent-1',
  projectId: 'project-1',
  intentId: 'intent-1',
};

// A jump the test settles by hand, so the in-progress state can be observed.
function deferredJump() {
  let settle!: (outcome: MentionJumpOutcome) => void;
  const promise = new Promise<MentionJumpOutcome>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

const jumpButton = () => screen.getByTestId('mention-toast-jump-button');
const settleWith = async (settle: (o: MentionJumpOutcome) => void, outcome: MentionJumpOutcome) => {
  await act(async () => {
    settle(outcome);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('MentionToasts', () => {
  it('renders nothing without toasts', () => {
    const { container } = render(
      <MentionToasts toasts={[]} onOpen={vi.fn()} onDismiss={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('expires a toast nobody clicked after the time to live, not before', () => {
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={vi.fn()} onDismiss={onDismiss} />);

    act(() => {
      vi.advanceTimersByTime(MENTION_TOAST_TTL_MS - 1);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('removes the toast only once the thread is displayed', async () => {
    const jump = deferredJump();
    const onOpen = vi.fn(() => jump.promise);
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={onOpen} onDismiss={onDismiss} />);

    fireEvent.click(jumpButton());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(toast);
    expect(onDismiss).not.toHaveBeenCalled();

    await settleWith(jump.settle, 'opened');
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('stays without expiring while a jump is in progress and starts no second jump', async () => {
    const jump = deferredJump();
    const onOpen = vi.fn(() => jump.promise);
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={onOpen} onDismiss={onDismiss} />);

    fireEvent.click(jumpButton());
    fireEvent.click(jumpButton());
    fireEvent.click(jumpButton());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(jumpButton()).toHaveAttribute('aria-busy', 'true');
    expect(jumpButton()).toHaveAttribute('aria-disabled', 'true');
    // Still focusable: a keyboard user does not lose their place.
    expect(jumpButton()).not.toBeDisabled();

    act(() => {
      vi.advanceTimersByTime(MENTION_TOAST_TTL_MS * 3);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByTestId('mention-toast')).toBeInTheDocument();

    await settleWith(jump.settle, 'opened');
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('shows the error on a failed jump and keeps the toast until it is dismissed', async () => {
    const onOpen = vi.fn(async (): Promise<MentionJumpOutcome> => 'failed');
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={onOpen} onDismiss={onDismiss} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(jumpButton());
    });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(MENTION_JUMP_ERROR);
    expect(alert).toHaveTextContent('Could not open the thread');
    expect(jumpButton()).toHaveAttribute('aria-busy', 'false');

    act(() => {
      vi.advanceTimersByTime(MENTION_TOAST_TTL_MS * 3);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('mention-toast-dismiss-button'));
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('shows the same fixed error when the jump throws, without leaking the cause', async () => {
    const onOpen = vi.fn(async (): Promise<MentionJumpOutcome> => {
      throw new Error('403 not a member of project-9');
    });
    render(<MentionToasts toasts={[toast]} onOpen={onOpen} onDismiss={vi.fn()} />);

    await act(async () => {
      fireEvent.click(jumpButton());
    });

    expect(screen.getByRole('alert')).toHaveTextContent(/^Could not open the thread$/);
    expect(screen.getByTestId('mention-toast')).not.toHaveTextContent('project-9');
    expect(console.error).toHaveBeenCalled();
  });

  it('retries a failed jump on the next click and clears the error once it succeeds', async () => {
    const retry = deferredJump();
    const onOpen = vi
      .fn<(t: MentionToast) => Promise<MentionJumpOutcome>>()
      .mockResolvedValueOnce('failed')
      .mockReturnValueOnce(retry.promise);
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={onOpen} onDismiss={onDismiss} />);

    await act(async () => {
      fireEvent.click(jumpButton());
    });
    expect(screen.getByRole('alert')).toBeInTheDocument();

    fireEvent.click(jumpButton());
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();

    await settleWith(retry.settle, 'opened');
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('returns to its normal state, expiry included, when a later jump takes over', async () => {
    const jump = deferredJump();
    const onOpen = vi.fn(() => jump.promise);
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={onOpen} onDismiss={onDismiss} />);

    fireEvent.click(jumpButton());
    await settleWith(jump.settle, 'superseded');

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(jumpButton()).toHaveAttribute('aria-busy', 'false');
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(MENTION_TOAST_TTL_MS);
    });
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('can be dismissed while a jump is in progress', () => {
    const jump = deferredJump();
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast]} onOpen={() => jump.promise} onDismiss={onDismiss} />);

    fireEvent.click(jumpButton());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(onDismiss).toHaveBeenCalledExactlyOnceWith('toast-1');
  });

  it('keeps each toast on its own state', async () => {
    const second: MentionToast = { ...toast, id: 'toast-2', byName: 'Grace' };
    const onOpen = vi.fn(async (t: MentionToast): Promise<MentionJumpOutcome> =>
      t.id === 'toast-1' ? 'failed' : 'opened',
    );
    const onDismiss = vi.fn();
    render(<MentionToasts toasts={[toast, second]} onOpen={onOpen} onDismiss={onDismiss} />);

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('mention-toast-jump-button')[0]);
    });

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getAllByTestId('mention-toast')[0]).toHaveTextContent(MENTION_JUMP_ERROR);
    expect(screen.getAllByTestId('mention-toast')[1]).not.toHaveTextContent(MENTION_JUMP_ERROR);
  });

  it('exposes both actions as real buttons reachable from the keyboard', () => {
    render(<MentionToasts toasts={[toast]} onOpen={vi.fn()} onDismiss={vi.fn()} />);

    const jump = screen.getByRole('button', { name: 'Jump to thread' });
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    expect(jump.tagName).toBe('BUTTON');
    expect(dismiss.tagName).toBe('BUTTON');
    expect(jump).not.toHaveAttribute('tabindex', '-1');
    jump.focus();
    expect(jump).toHaveFocus();
  });
});
