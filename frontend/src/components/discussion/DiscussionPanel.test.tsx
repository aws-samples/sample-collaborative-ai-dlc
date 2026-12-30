import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';

const remoteUsers = vi.hoisted(() => new Map<number, { name: string; color: string }>());
const useDiscussion = vi.hoisted(() =>
  vi.fn((_args: unknown) => ({
    messages: [],
    pending: [],
    synced: true,
    hasMoreOlder: false,
    loadingOlder: false,
    loadOlder: vi.fn(),
    sendMessage: vi.fn(),
    retryMessage: vi.fn(),
    requestAssist: vi.fn(),
    setTyping: vi.fn(),
    typingUsers: [],
    remoteUsers,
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

beforeEach(() => useDiscussions.mockReset().mockReturnValue(null));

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

describe('DiscussionPanel presence', () => {
  it('names the other people who have the thread open on hover', async () => {
    useDiscussions.mockReturnValue({
      isOpen: true,
      loading: true,
      fallbackTitle: 'Intent description',
      activeDiscussion: null,
      members: [],
      close: vi.fn(),
    });
    remoteUsers.set(7, { name: 'Ada Lovelace', color: '#3b82f6' });
    try {
      render(<DiscussionPanel />);
      await userEvent.hover(screen.getByRole('button', { name: 'Ada Lovelace' }));
      expect(await screen.findByRole('tooltip', { name: 'Ada Lovelace' })).toBeInTheDocument();
    } finally {
      remoteUsers.clear();
    }
  });

  // jsdom has no layout, so this guards the structure: a full presence group in
  // the non-wrapping action row clips the action at the panel's minimum width.
  it.each([
    ['open', 'Resolve'],
    ['resolved', 'Reopen'],
  ])('keeps a full group out of the action row of an %s discussion', (status, action) => {
    useDiscussions.mockReturnValue({
      isOpen: true,
      loading: true,
      activeDiscussion: { id: 'd1', entityType: 'question', entityTitle: 'Providers', status },
      members: [],
      close: vi.fn(),
    });
    ['Ada', 'Alan', 'Grace', 'Edsger', 'Barbara', 'Katherine'].forEach((name, i) =>
      remoteUsers.set(i, { name, color: '#3b82f6' }),
    );
    try {
      render(<DiscussionPanel />);
      const actionRow = screen.getByRole('button', { name: action }).parentElement;
      expect(actionRow).toContainElement(screen.getByRole('heading', { name: 'Providers' }));
      expect(actionRow).not.toContainElement(screen.getByRole('button', { name: 'Ada' }));
      expect(actionRow).not.toContainElement(screen.getByText('+1'));
    } finally {
      remoteUsers.clear();
    }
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

  it('keeps the panel open on an Escape that cancels an IME composition', () => {
    const onClose = vi.fn();
    render(<DiscussionPanel onClose={onClose} />);
    const target = screen.getByRole('button', { name: 'Close discussion' });

    fireEvent.keyDown(target, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(target, { key: 'Escape', isComposing: false, keyCode: 229 });
    expect(close).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(target, { key: 'Escape', keyCode: 27 });
    expect(close).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
