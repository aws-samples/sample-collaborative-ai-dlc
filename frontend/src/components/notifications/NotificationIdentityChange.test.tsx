// A change of identity while a LIST request is still open: the request of the
// earlier person is cancelled, and its answer, should it arrive anyway, is
// neither shown nor kept, in the panel and on the page.
//
// `persistentCache` holds one identity per document and this file is one
// document: only the last test binds a person.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/hooks/useProjectsCache', () => ({ useProjectsCache: () => ({ projects: [] }) }));
vi.mock('./NotificationThreadOpener', () => ({ NotificationThreadOpener: () => null }));

import { bindUserCache, endUserCache } from '@/lib/persistentCache';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { sampleNotification } from '@/test/notificationBackend';
import Notifications from '@/pages/Notifications';
import { NotificationBell } from './NotificationBell';

const OF_A = [1, 2].map((index) =>
  sampleNotification(index, {
    display: { authorName: 'Contact of A', excerpt: 'text meant for A only' },
  }),
);
const OF_B = [
  sampleNotification(9, { display: { authorName: 'Contact of B', excerpt: 'text for B' } }),
];

// Requests of person A stay open until `answerA`, which answers them whether
// or not they were cancelled; requests of person B are answered at once.
function identities() {
  let person: 'A' | 'B' = 'A';
  const open: Array<() => void> = [];
  const calls = { A: { list: 0, count: 0 }, B: { list: 0, count: 0 } };
  const listSignalsOfA: AbortSignal[] = [];
  api.post.mockReset();
  api.get.mockReset().mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
    const count = path.endsWith('/unread-count');
    calls[person][count ? 'count' : 'list']++;
    if (person === 'B') {
      return Promise.resolve(
        count ? { unreadCount: 1 } : { notifications: OF_B.map((entry) => ({ ...entry })) },
      );
    }
    if (!count && options?.signal) listSignalsOfA.push(options.signal);
    return new Promise((resolve) => {
      open.push(() =>
        resolve(
          count ? { unreadCount: 2 } : { notifications: OF_A.map((entry) => ({ ...entry })) },
        ),
      );
    });
  });
  return {
    calls,
    listSignalsOfA,
    toB: () => {
      person = 'B';
    },
    answerA: async () => {
      await act(async () => {
        for (const answer of open.splice(0)) answer();
      });
      await act(async () => {});
    },
  };
}

const page = () => (
  <MemoryRouter initialEntries={['/notifications']}>
    <Notifications />
  </MemoryRouter>
);
const bellTree = () => (
  <TooltipProvider>
    <MemoryRouter initialEntries={['/dashboard']}>
      <NotificationBell />
    </MemoryRouter>
  </TooltipProvider>
);
const shell = () => (
  <TooltipProvider>
    <MemoryRouter initialEntries={['/notifications']}>
      <NotificationBell />
      <Notifications />
    </MemoryRouter>
  </TooltipProvider>
);

const badge = () => screen.queryByTestId('notification-bell-badge');
const nothingOfA = () => {
  expect(screen.queryByText(/Contact of A/)).not.toBeInTheDocument();
  expect(screen.queryByText('text meant for A only')).not.toBeInTheDocument();
};
const nothingKept = () => {
  expect(queryClient.getQueryData(qk.notificationList())).toBeUndefined();
  expect(queryClient.getQueryData(qk.notificationUnreadCount())).toBeUndefined();
};

beforeEach(() => {
  // Radix measures the popover anchor; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

describe('a list request that is open when the identity changes', () => {
  it('page: the request is cancelled when the session ends, and its late answer is not shown and not kept', async () => {
    const ids = identities();
    const first = render(page());
    await waitFor(() => expect(ids.calls.A.list).toBe(1));
    expect(ids.listSignalsOfA).toHaveLength(1);
    expect(ids.listSignalsOfA[0].aborted).toBe(false);

    act(() => endUserCache('session-expired'));

    expect(ids.listSignalsOfA[0].aborted).toBe(true);
    first.unmount();
    ids.toB();
    render(page());
    await ids.answerA();

    nothingOfA();
    expect(screen.queryByTestId('notification-entry')).not.toBeInTheDocument();
    nothingKept();
    // Nothing is asked for in a document whose session ended.
    expect(ids.calls.B).toEqual({ list: 0, count: 0 });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('page: the late answer is not shown in the page that was open when the session ended', async () => {
    const ids = identities();
    render(page());
    await waitFor(() => expect(ids.calls.A.list).toBe(1));

    act(() => endUserCache('logout'));
    await ids.answerA();

    expect(ids.listSignalsOfA[0].aborted).toBe(true);
    nothingOfA();
    expect(screen.queryByTestId('notification-entry')).not.toBeInTheDocument();
    nothingKept();
  });

  it('panel: the request is cancelled when the session ends, and its late answer is not shown and not kept', async () => {
    const user = userEvent.setup();
    const ids = identities();
    const first = render(bellTree());
    await user.click(screen.getByTestId('notification-bell'));
    await screen.findByRole('dialog', { name: 'Notifications' });
    await waitFor(() => expect(ids.calls.A.list).toBe(1));
    expect(ids.listSignalsOfA[0].aborted).toBe(false);

    act(() => endUserCache('logout'));

    expect(ids.listSignalsOfA[0].aborted).toBe(true);
    first.unmount();
    ids.toB();
    render(bellTree());
    await user.click(screen.getByTestId('notification-bell'));
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    await ids.answerA();

    nothingOfA();
    expect(within(panel).queryByTestId('notification-entry')).not.toBeInTheDocument();
    expect(badge()).not.toBeInTheDocument();
    nothingKept();
    expect(ids.calls.B).toEqual({ list: 0, count: 0 });
  });

  // Harder than the app, which never reopens a session in the same document:
  // here the next person is bound while the request of the earlier one is open.
  it('bell, panel and page of the next person show only what that person was answered', async () => {
    const user = userEvent.setup();
    const ids = identities();
    const first = render(shell());
    await waitFor(() => expect(ids.calls.A.list).toBe(1));
    await waitFor(() => expect(ids.calls.A.count).toBeGreaterThanOrEqual(1));

    act(() => endUserCache('user-switch'));
    first.unmount();
    expect(ids.listSignalsOfA[0].aborted).toBe(true);
    expect(bindUserCache('person-b')).toBe('bound');
    ids.toB();
    render(shell());
    expect(await screen.findByRole('link', { name: 'Contact of B mentioned you' })).toBeVisible();
    await waitFor(() => expect(badge()).toHaveTextContent('1'));

    await ids.answerA();

    nothingOfA();
    expect(screen.getAllByTestId('notification-entry')).toHaveLength(1);
    expect(badge()).toHaveTextContent('1');
    expect(queryClient.getQueryData(qk.notificationUnreadCount())).toBe(1);
    expect(
      queryClient
        .getQueryData<{ pages: Array<{ notifications: Array<{ notificationId: string }> }> }>(
          qk.notificationList(),
        )
        ?.pages.flatMap((entries) => entries.notifications.map((entry) => entry.notificationId)),
    ).toEqual(['n9']);

    await user.click(screen.getByTestId('notification-bell'));
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    await act(async () => {});
    nothingOfA();
    expect(within(panel).getAllByTestId('notification-entry')).toHaveLength(1);
    expect(screen.getAllByRole('link', { name: 'Contact of B mentioned you' })).toHaveLength(2);
    expect(api.post).not.toHaveBeenCalled();
  });
});
