import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';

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
