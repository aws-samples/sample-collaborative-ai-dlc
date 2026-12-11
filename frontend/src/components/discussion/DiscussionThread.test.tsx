import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { DiscussionThread, MENTION_HIGHLIGHT_MS } from './DiscussionThread';
import type { DiscussionMessage } from '@/services/discussions';

const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
afterEach(() => {
  if (scrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});

describe('DiscussionThread pending Quorum requests', () => {
  it('shows an actionable assist failure alongside a saved question without duplicating it', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    const question: DiscussionMessage = {
      id: 'dm-question',
      content: '@quorum check the risks',
      authorId: 'u1',
      authorName: 'Alice',
      authorType: 'user',
      mentions: ['u2'],
      createdAt: '2026-11-05T10:00:00.000Z',
      updatedAt: '2026-11-05T10:00:00.000Z',
      discussionId: 'd1',
      sprintId: 'i1',
    };
    const onRetry = vi.fn();
    render(
      <DiscussionThread
        messages={[question]}
        pending={[
          {
            id: question.id,
            content: question.content,
            mentions: question.mentions,
            status: 'failed',
            assistInstructions: 'check the risks',
          },
        ]}
        currentUserId="u1"
        hasMoreOlder={false}
        loadingOlder={false}
        onLoadOlder={vi.fn()}
        onRetry={onRetry}
        typingUsers={[]}
      />,
    );

    expect(screen.getAllByText(question.content)).toHaveLength(1);
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Quorum request not confirmed — retry' }));
    expect(onRetry).toHaveBeenCalledWith(question.id);
  });
});

// jsdom has no layout: scrollIntoView does not exist, so it is recorded here.
const scrolls: { el: Element; arg: unknown }[] = [];

const message = (
  id: string,
  minute: number,
  extra: Partial<DiscussionMessage> = {},
): DiscussionMessage => {
  const at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  return {
    id,
    content: `text of ${id}`,
    authorId: `user-${id}`,
    authorName: `User ${id}`,
    authorType: 'user',
    mentions: [],
    createdAt: at,
    updatedAt: at,
    discussionId: 'disc-1',
    sprintId: 'intent-1',
    ...extra,
  };
};

const page = [message('dm-1', 1), message('dm-2', 2), message('dm-3', 3)];

type ThreadProps = ComponentProps<typeof DiscussionThread>;

// `onBottomVisible` is left out on purpose: read marking is not under test and
// its IntersectionObserver does not exist in jsdom.
const threadProps = (overrides: Partial<ThreadProps> = {}): ThreadProps => ({
  messages: page,
  pending: [],
  currentUserId: 'me',
  hasMoreOlder: false,
  loadingOlder: false,
  onLoadOlder: vi.fn(),
  onRetry: vi.fn(),
  typingUsers: [],
  ...overrides,
});

const bubble = (id: string) => {
  const el = document.querySelector(`[data-message-id="${id}"]`);
  if (!el) throw new Error(`message ${id} is not rendered`);
  return el;
};
const highlighted = () => [...document.querySelectorAll('[data-highlighted]')];
const lastScroll = () => scrolls[scrolls.length - 1];

describe('DiscussionThread mention highlight', () => {
  // Scoped to this suite: the Quorum suite above drives real timers.
  beforeEach(() => {
    vi.useFakeTimers();
    scrolls.length = 0;
    Element.prototype.scrollIntoView = function recordScroll(this: Element, arg?: unknown) {
      scrolls.push({ el: this, arg });
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('opens on the mentioned message instead of the usual start position', () => {
    const onHighlightSettled = vi.fn();
    render(
      <DiscussionThread
        {...threadProps({
          highlightMessageId: 'dm-2',
          initialPageLoaded: true,
          onHighlightSettled,
        })}
      />,
    );

    expect(lastScroll().el).toBe(bubble('dm-2'));
    expect(lastScroll().arg).toEqual({ block: 'center' });
    expect(highlighted()).toEqual([bubble('dm-2')]);
    expect(onHighlightSettled).toHaveBeenCalledTimes(1);
  });

  it('prefers the mentioned message over the first-unread divider', () => {
    render(
      <DiscussionThread
        {...threadProps({ highlightMessageId: 'dm-1', initialPageLoaded: true, dividerIndex: 2 })}
      />,
    );

    expect(screen.getByText('New')).toBeInTheDocument();
    expect(lastScroll().el).toBe(bubble('dm-1'));
    // The divider is never used as the start position on this open.
    expect(scrolls.some((s) => s.el.textContent === 'New')).toBe(false);
  });

  it('keeps the message highlighted for at least 2000 ms, then removes it by itself', () => {
    render(
      <DiscussionThread
        {...threadProps({ highlightMessageId: 'dm-2', initialPageLoaded: true })}
      />,
    );
    expect(MENTION_HIGHLIGHT_MS).toBeGreaterThanOrEqual(2000);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(highlighted()).toEqual([bubble('dm-2')]);

    act(() => {
      vi.advanceTimersByTime(MENTION_HIGHLIGHT_MS - 2000 - 1);
    });
    expect(highlighted()).toEqual([bubble('dm-2')]);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(highlighted()).toEqual([]);
  });

  it('keeps the highlight for its full time after the owner drops the request', () => {
    const { rerender } = render(
      <DiscussionThread
        {...threadProps({ highlightMessageId: 'dm-2', initialPageLoaded: true })}
      />,
    );
    rerender(<DiscussionThread {...threadProps({ highlightMessageId: null })} />);

    act(() => {
      vi.advanceTimersByTime(MENTION_HIGHLIGHT_MS - 1);
    });
    expect(highlighted()).toEqual([bubble('dm-2')]);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(highlighted()).toEqual([]);
  });

  it('waits for the newest page when the message is not there yet', () => {
    const onHighlightSettled = vi.fn();
    const props = { highlightMessageId: 'dm-2', onHighlightSettled };
    const { rerender } = render(
      <DiscussionThread {...threadProps({ ...props, messages: [], initialPageLoaded: false })} />,
    );
    expect(onHighlightSettled).not.toHaveBeenCalled();
    expect(highlighted()).toEqual([]);

    rerender(<DiscussionThread {...threadProps({ ...props, initialPageLoaded: true })} />);

    expect(lastScroll().el).toBe(bubble('dm-2'));
    expect(highlighted()).toEqual([bubble('dm-2')]);
    expect(onHighlightSettled).toHaveBeenCalledTimes(1);
  });

  it('opens at the usual position, without highlight or error, when the message is not loaded', () => {
    const onHighlightSettled = vi.fn();
    render(
      <DiscussionThread
        {...threadProps({
          highlightMessageId: 'dm-older',
          initialPageLoaded: true,
          onHighlightSettled,
        })}
      />,
    );

    expect(highlighted()).toEqual([]);
    expect(lastScroll().arg).toEqual({ block: 'end' });
    expect(scrolls.every((s) => !(s.el instanceof HTMLElement && s.el.dataset.messageId))).toBe(
      true,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('text of dm-3')).toBeInTheDocument();
    // The request is dropped: a later page must not jump to it.
    expect(onHighlightSettled).toHaveBeenCalledTimes(1);
  });

  it('does not give up on the message before the newest page is loaded', () => {
    const onHighlightSettled = vi.fn();
    render(
      <DiscussionThread
        {...threadProps({
          highlightMessageId: 'dm-older',
          initialPageLoaded: false,
          onHighlightSettled,
        })}
      />,
    );

    expect(onHighlightSettled).not.toHaveBeenCalled();
    expect(highlighted()).toEqual([]);
  });

  it('highlights nothing when the thread is opened without a mention', () => {
    const onHighlightSettled = vi.fn();
    render(<DiscussionThread {...threadProps({ initialPageLoaded: true, onHighlightSettled })} />);

    expect(highlighted()).toEqual([]);
    expect(lastScroll().arg).toEqual({ block: 'end' });
    expect(onHighlightSettled).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(MENTION_HIGHLIGHT_MS * 2);
    });
    expect(highlighted()).toEqual([]);
  });

  it('highlights a redacted mentioned message too', () => {
    const redactedPage = [
      message('dm-1', 1),
      message('dm-2', 2, { redacted: true, content: 'Message redacted by an admin' }),
    ];
    render(
      <DiscussionThread
        {...threadProps({
          messages: redactedPage,
          highlightMessageId: 'dm-2',
          initialPageLoaded: true,
        })}
      />,
    );

    expect(bubble('dm-2')).toHaveTextContent('Message redacted by an admin');
    expect(highlighted()).toEqual([bubble('dm-2')]);
  });

  it('applies a request once: a later message does not pull the view back', () => {
    const { rerender } = render(
      <DiscussionThread
        {...threadProps({ highlightMessageId: 'dm-2', initialPageLoaded: true })}
      />,
    );
    const scrollsToMention = () => scrolls.filter((s) => s.el === bubble('dm-2')).length;
    expect(scrollsToMention()).toBe(1);

    rerender(
      <DiscussionThread
        {...threadProps({
          messages: [...page, message('dm-4', 4)],
          highlightMessageId: 'dm-2',
          initialPageLoaded: true,
        })}
      />,
    );

    expect(scrollsToMention()).toBe(1);
  });

  it('highlights again when the same message is asked for a second time', () => {
    const props = { highlightMessageId: 'dm-2', initialPageLoaded: true };
    const { rerender } = render(<DiscussionThread {...threadProps(props)} />);
    rerender(<DiscussionThread {...threadProps({ initialPageLoaded: true })} />);
    act(() => {
      vi.advanceTimersByTime(MENTION_HIGHLIGHT_MS);
    });
    expect(highlighted()).toEqual([]);

    rerender(<DiscussionThread {...threadProps(props)} />);

    expect(highlighted()).toEqual([bubble('dm-2')]);
    expect(lastScroll().el).toBe(bubble('dm-2'));
  });

  it('moves and marks without animation, so reduced motion needs no special case', () => {
    render(
      <DiscussionThread
        {...threadProps({ highlightMessageId: 'dm-2', initialPageLoaded: true })}
      />,
    );

    expect(scrolls.every((s) => !JSON.stringify(s.arg ?? {}).includes('smooth'))).toBe(true);
    expect(bubble('dm-2').className).not.toMatch(/transition|animate|duration/);
    // An outline rather than a fill: the text keeps the contrast it already has.
    expect(bubble('dm-2').className).toMatch(/outline/);
    expect(bubble('dm-2').className).not.toMatch(/\bbg-/);
  });

  it('leaves no timer running after the thread is closed', () => {
    const { unmount } = render(
      <DiscussionThread
        {...threadProps({ highlightMessageId: 'dm-2', initialPageLoaded: true })}
      />,
    );
    expect(vi.getTimerCount()).toBe(1);

    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });
});
