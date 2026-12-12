// The mention toast of the discussion provider next to the bell: the toast is a
// passing hint and not a way to read. Its appearance, its expiry and its two
// controls leave every notification unread and ask the service for nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const realtime = vi.hoisted(() => ({
  handlers: new Map<string, (data: Record<string, unknown>) => void>(),
}));
const listDiscussions = vi.hoisted(() => vi.fn());
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/hooks/useProjectsCache', () => ({ useProjectsCache: () => ({ projects: [] }) }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'u1', username: 'ada', email: 'ada@example.com' } }),
}));
vi.mock('@/services/projects', () => ({
  projectsService: { listMembers: () => Promise.resolve([]) },
}));
vi.mock('@/services/discussions', () => ({
  discussionsService: { list: (...args: unknown[]) => listDiscussions(...args) },
}));
vi.mock('@/services/realtime', () => ({
  realtimeService: {
    on: (event: string, handler: (data: Record<string, unknown>) => void) => {
      realtime.handlers.set(event, handler);
      return () => realtime.handlers.delete(event);
    },
  },
}));

import { DiscussionProvider } from '@/components/discussion/DiscussionProvider';
import {
  notificationBackend,
  sampleNotifications,
  type NotificationBackend,
} from '@/test/notificationBackend';
import { NotificationBell } from './NotificationBell';

const TOAST = 'Toast Author mentioned you';

const renderShell = () =>
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={['/space/p1/intent/i1']}>
        <Routes>
          <Route
            path="/space/:projectId/intent/:intentId"
            element={
              <DiscussionProvider>
                <NotificationBell />
              </DiscussionProvider>
            }
          />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );

const badge = () => screen.queryByTestId('notification-bell-badge');
const settle = async () => {
  await act(async () => {});
  await act(async () => {});
};

// The event the realtime channel delivers to a person who is online and was mentioned.
const raiseMentionToast = () => {
  const handler = realtime.handlers.get('notification');
  expect(handler).toBeTypeOf('function');
  act(() =>
    handler?.({
      type: 'discussion.mention',
      messageId: 'm1',
      discussionId: 'd1',
      byName: 'Toast Author',
      excerpt: 'toast text',
    }),
  );
};

const nothingRead = (backend: NotificationBackend) => {
  expect(api.post).not.toHaveBeenCalled();
  expect(backend.entries.every((entry) => !entry.readAt)).toBe(true);
};

let backend: NotificationBackend;

beforeEach(() => {
  // Radix measures the popover anchor; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  realtime.handlers.clear();
  listDiscussions.mockReset().mockResolvedValue([]);
  backend = notificationBackend(api);
  backend.entries = sampleNotifications(3);
});

describe('a mention toast and the notifications', () => {
  it('with the panel closed: the toast appears, the count stays, and no request and no mark-read follow', async () => {
    const user = userEvent.setup();
    renderShell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 1 });
    const gets = api.get.mock.calls.length;

    raiseMentionToast();

    expect(screen.getByText(TOAST)).toBeInTheDocument();
    expect(screen.getByText('toast text')).toBeInTheDocument();
    await settle();
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 1 });
    expect(api.get).toHaveBeenCalledTimes(gets);
    nothingRead(backend);
    expect(badge()).toHaveTextContent('3');

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(screen.queryByText(TOAST)).not.toBeInTheDocument();
    await settle();
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 1 });
    expect(api.get).toHaveBeenCalledTimes(gets);
    nothingRead(backend);
    expect(badge()).toHaveTextContent('3');
  });

  it('with the panel open: the toast leaves every entry unread and causes no request', async () => {
    const user = userEvent.setup();
    renderShell();
    await user.click(screen.getByTestId('notification-bell'));
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(3);
    await waitFor(() => expect(backend.calls.count).toBe(2));
    const before = { ...backend.calls };
    const gets = api.get.mock.calls.length;

    raiseMentionToast();

    expect(screen.getByText(TOAST)).toBeInTheDocument();
    await settle();
    expect(backend.calls).toEqual(before);
    expect(api.get).toHaveBeenCalledTimes(gets);
    nothingRead(backend);
    expect(within(panel).getAllByText('Unread')).toHaveLength(3);
    expect(within(panel).queryByText('Read')).not.toBeInTheDocument();
    expect(within(panel).getAllByRole('button', { name: /^Mark as read/ })).toHaveLength(3);
    expect(badge()).toHaveTextContent('3');
  });

  it('"Jump to thread" opens the thread of the toast and marks no notification read', async () => {
    const user = userEvent.setup();
    renderShell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    await waitFor(() => expect(listDiscussions).toHaveBeenCalled());
    const lists = listDiscussions.mock.calls.length;
    raiseMentionToast();

    await user.click(screen.getByRole('button', { name: 'Jump to thread' }));

    // The thread is looked up among the discussions of the intent; the
    // notification service is not part of it.
    await waitFor(() => expect(listDiscussions.mock.calls.length).toBeGreaterThan(lists));
    expect(screen.queryByText(TOAST)).not.toBeInTheDocument();
    await settle();
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 1 });
    nothingRead(backend);
    expect(badge()).toHaveTextContent('3');
  });
});

describe('a mention toast that is left alone', () => {
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes away after 8 seconds and has marked nothing read', async () => {
    renderShell();
    await tick(0);
    expect(badge()).toHaveTextContent('3');

    raiseMentionToast();
    await tick(7_999);
    expect(screen.getByText(TOAST)).toBeInTheDocument();
    await tick(1);

    expect(screen.queryByText(TOAST)).not.toBeInTheDocument();
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 1 });
    nothingRead(backend);
    expect(badge()).toHaveTextContent('3');
  });
});
