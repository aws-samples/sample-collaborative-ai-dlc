import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { DiscussionMessage } from '@/services/discussions';

// What the mocked thread hook reports; each test sets what it needs.
const thread = vi.hoisted(() => ({ messages: [] as DiscussionMessage[], seeded: false }));

const useDiscussion = vi.hoisted(() =>
  vi.fn((_args: unknown) => ({
    messages: thread.messages,
    pending: [],
    synced: true,
    seeded: thread.seeded,
    hasMoreOlder: false,
    loadingOlder: false,
    loadOlder: vi.fn(),
    sendMessage: vi.fn(),
    retryMessage: vi.fn(),
    requestAssist: vi.fn(),
    setTyping: vi.fn(),
    typingUsers: [],
    remoteUsers: new Map(),
    applyMessages: vi.fn(),
  })),
);

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: {
      userId: 'sso-sub',
      username: 'CorporateOIDC_external-user',
      email: 'user@example.com',
      displayName: 'Enterprise User',
      groups: [],
      identitySource: 'sso',
      identityProvider: 'CorporateOIDC',
    },
  }),
}));

vi.mock('@/hooks/useDiscussion', () => ({
  useDiscussion: (args: unknown) => useDiscussion(args),
}));

const useDiscussions = vi.hoisted(() => vi.fn());
vi.mock('./DiscussionProvider', () => ({
  useDiscussions: () => useDiscussions(),
}));

import { DiscussionPanel } from './DiscussionPanel';

beforeEach(() => {
  useDiscussions.mockReset().mockReturnValue(null);
  thread.messages = [];
  thread.seeded = false;
});

describe('DiscussionPanel current user identity', () => {
  it('initializes discussion ownership and presence with Cognito sub', () => {
    render(<DiscussionPanel />);

    expect(useDiscussion).toHaveBeenCalledWith(
      expect.objectContaining({
        user: {
          id: 'sso-sub',
          name: 'Enterprise User',
        },
      }),
    );
  });
});

describe('DiscussionPanel close behavior', () => {
  const close = vi.fn();
  beforeEach(() => {
    close.mockReset();
    useDiscussions.mockReturnValue({
      isOpen: true,
      loading: true,
      fallbackTitle: 'Intent description',
      activeDiscussion: null,
      members: [],
      close,
    });
  });

  it('closes the discussion and invokes the supplied wizard close handler', async () => {
    const onClose = vi.fn();
    render(<DiscussionPanel onClose={onClose} />);
    expect(screen.queryByRole('button', { name: 'Back to discussions' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close discussion' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps the usual Back to discussions action outside the wizard', async () => {
    render(<DiscussionPanel />);
    expect(screen.queryByRole('button', { name: 'Close discussion' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Back to discussions' }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes both the discussion and wizard panel with Escape', async () => {
    const onClose = vi.fn();
    render(<DiscussionPanel onClose={onClose} />);
    screen.getByRole('button', { name: 'Close discussion' }).focus();

    await userEvent.keyboard('{Escape}');
    expect(close).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

// The panel is what hands a mention jump's request to the thread, so this runs
// the real thread below the real panel.
describe('DiscussionPanel mention highlight', () => {
  const clearHighlight = vi.fn();

  const message = (id: string, minute: number): DiscussionMessage => {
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
    };
  };

  const openThreadWithRequest = (highlightMessageId: string) =>
    useDiscussions.mockReturnValue({
      scope: { kind: 'intent', projectId: 'project-1', intentId: 'intent-1' },
      isOpen: true,
      loading: false,
      error: null,
      fallbackTitle: '',
      activeDiscussion: {
        id: 'disc-1',
        title: null,
        entityType: 'intent',
        entityId: 'intent-1',
        entityTitle: 'Checkout flow',
        sprintId: 'intent-1',
        status: 'open',
        createdAt: '2026-01-01T00:00:00.000Z',
        createdBy: 'author',
        createdByName: 'Author',
        lastMessageAt: '2026-01-01T00:00:00.000Z',
      },
      members: [],
      role: 'member',
      assistAgentCli: null,
      close: vi.fn(),
      reloadDiscussions: vi.fn(),
      setActiveDiscussion: vi.fn(),
      highlightMessageId,
      clearHighlight,
    });

  const highlighted = () => document.querySelector('[data-highlighted]');

  beforeEach(() => {
    clearHighlight.mockReset();
    // jsdom has no layout: scrolling and the visible-read observer get stand-ins.
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    vi.unstubAllGlobals();
  });

  it('outlines the message a mention jump asked for and drops the request', () => {
    thread.messages = [message('dm-1', 1), message('dm-2', 2), message('dm-3', 3)];
    thread.seeded = true;
    openThreadWithRequest('dm-2');

    render(<DiscussionPanel />);

    expect(highlighted()).toHaveAttribute('data-message-id', 'dm-2');
    expect(clearHighlight).toHaveBeenCalledOnce();
  });

  it('gives up on a message outside the newest page only once that page is loaded', () => {
    thread.messages = [message('dm-1', 1)];
    openThreadWithRequest('dm-older');

    const { rerender } = render(<DiscussionPanel />);
    expect(clearHighlight).not.toHaveBeenCalled();

    thread.seeded = true;
    rerender(<DiscussionPanel />);
    expect(clearHighlight).toHaveBeenCalledOnce();
    expect(highlighted()).toBeNull();
  });
});
