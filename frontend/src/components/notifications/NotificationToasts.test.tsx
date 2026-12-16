// The in-app channel next to the bell: a notification delivered on the
// personal channel is shown as a toast and brings the bell up to date. Opening
// the toast reads the notification; dismissing it or letting it pass does not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';

const USER = '0f8fad5b-d9cb-469f-a165-70867728950e';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const auth = vi.hoisted(() => ({ user: null as { userId: string } | null }));
const realtime = vi.hoisted(() => ({
  handlers: new Map<string, (data: unknown) => void>(),
  acquire: vi.fn(),
  release: vi.fn(),
}));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/hooks/useProjectsCache', () => ({ useProjectsCache: () => ({ projects: [] }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock('@/services/realtime', () => ({
  personalRealtimeService: {
    acquireConnection: (...args: unknown[]) => {
      realtime.acquire(...args);
      return { ready: Promise.resolve(), release: realtime.release };
    },
    on: (event: string, handler: (data: unknown) => void) => {
      realtime.handlers.set(event, handler);
      return () => realtime.handlers.delete(event);
    },
  },
}));

import {
  notificationBackend,
  sampleNotification,
  sampleNotifications,
  type NotificationBackend,
} from '@/test/notificationBackend';
import type { NotificationEntry } from '@/services/notifications';
import { NotificationBell } from './NotificationBell';
import { NOTIFICATION_TOAST_MS, NotificationToasts } from './NotificationToasts';

function Address() {
  const location = useLocation();
  return <output data-testid="address">{location.pathname + location.search}</output>;
}

const shell = () => (
  <TooltipProvider>
    <MemoryRouter initialEntries={['/spaces']}>
      <NotificationBell />
      <NotificationToasts />
      <Address />
    </MemoryRouter>
  </TooltipProvider>
);

const badge = () => screen.queryByTestId('notification-bell-badge');
const toasts = () => screen.queryAllByTestId('notification-toast');

// What the delivery function sends to the personal channel: the notification
// as the inbox returns it. The service has the record before it is delivered.
const deliver = (entry: NotificationEntry, stored = true) => {
  if (stored && !backend.entries.some((item) => item.notificationId === entry.notificationId)) {
    backend.entries = [entry, ...backend.entries];
  }
  const handler = realtime.handlers.get('notification');
  expect(handler).toBeTypeOf('function');
  act(() => handler?.({ action: 'notification', notification: { ...entry } }));
};

const arriving = (fields: Partial<NotificationEntry> = {}) =>
  sampleNotification(50, {
    text: 'Grace mentioned you',
    excerpt: 'please look at this',
    link: '/space/p1/intent/i1?discussion=d50',
    createdAt: 1_800_000_000_000,
    ...fields,
  });

let backend: NotificationBackend;

beforeEach(() => {
  // Radix measures the popover anchor; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  auth.user = { userId: USER };
  realtime.handlers.clear();
  realtime.acquire.mockReset();
  realtime.release.mockReset();
  backend = notificationBackend(api);
  backend.entries = sampleNotifications(3);
});

describe('the personal channel', () => {
  it('is held for the signed-in person and given up when they sign out', async () => {
    const view = render(shell());
    expect(realtime.acquire).toHaveBeenCalledTimes(1);
    expect(realtime.acquire).toHaveBeenCalledWith(`user:${USER}`, { userId: USER });
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    expect(toasts()).toHaveLength(1);

    auth.user = null;
    view.rerender(shell());

    expect(realtime.release).toHaveBeenCalledTimes(1);
    expect(realtime.handlers.has('notification')).toBe(false);
    expect(toasts()).toHaveLength(0);
  });

  it('is not opened while no one is signed in', () => {
    auth.user = null;
    render(shell());

    expect(realtime.acquire).not.toHaveBeenCalled();
    expect(realtime.handlers.has('notification')).toBe(false);
  });
});

describe('a notification delivered in the app', () => {
  it('shows a toast and brings the bell up to date at once, reading nothing', async () => {
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    expect(backend.calls.count).toBe(1);

    deliver(arriving());

    const toast = screen.getByTestId('notification-toast');
    expect(within(toast).getByText('Grace mentioned you')).toBeInTheDocument();
    expect(within(toast).getByText('please look at this')).toBeInTheDocument();
    await waitFor(() => expect(badge()).toHaveTextContent('4'));
    expect(backend.calls.count).toBe(2);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('adds the entry to the open panel', async () => {
    const user = userEvent.setup();
    render(shell());
    await user.click(screen.getByTestId('notification-bell'));
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(3);

    deliver(arriving());

    await waitFor(() => expect(within(panel).getAllByTestId('notification-entry')).toHaveLength(4));
    expect(within(panel).getByRole('link', { name: 'Grace mentioned you' })).toBeInTheDocument();
    expect(within(panel).getAllByText('Unread')).toHaveLength(4);
  });

  it('"Open" leads to what the notification is about and marks it read', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    await waitFor(() => expect(badge()).toHaveTextContent('4'));

    await user.click(screen.getByRole('link', { name: 'Open: Grace mentioned you' }));

    expect(screen.getByTestId('address')).toHaveTextContent('/space/p1/intent/i1?discussion=d50');
    expect(toasts()).toHaveLength(0);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n50/read', {});
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
  });

  it('"Open" leads there also when the notification cannot be marked read', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    backend.failing.add('markRead');

    await user.click(screen.getByRole('link', { name: 'Open: Grace mentioned you' }));

    expect(screen.getByTestId('address')).toHaveTextContent('/space/p1/intent/i1?discussion=d50');
    expect(toasts()).toHaveLength(0);
    await waitFor(() => expect(badge()).toHaveTextContent('4'));
  });

  it('"Dismiss" takes the toast away and leaves the notification unread', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    await waitFor(() => expect(badge()).toHaveTextContent('4'));

    await user.click(screen.getByRole('button', { name: 'Dismiss: Grace mentioned you' }));

    expect(toasts()).toHaveLength(0);
    expect(screen.getByTestId('address')).toHaveTextContent('/spaces');
    expect(api.post).not.toHaveBeenCalled();
    expect(badge()).toHaveTextContent('4');
  });

  it('leaves the focus where it is when it appears', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    await user.tab();
    const bell = screen.getByTestId('notification-bell');
    expect(bell).toHaveFocus();

    deliver(arriving());

    expect(toasts()).toHaveLength(1);
    expect(bell).toHaveFocus();
  });

  it('"Dismiss" by keyboard gives the focus back to where it was before the toast', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    await user.tab();
    const bell = screen.getByTestId('notification-bell');
    expect(bell).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('link', { name: 'Open: Grace mentioned you' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Dismiss: Grace mentioned you' })).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(toasts()).toHaveLength(0);
    expect(bell).toHaveFocus();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('"Open" by keyboard leaves the focus to the page it opens, not where it was before', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    await user.tab();
    expect(screen.getByTestId('notification-bell')).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Open: Grace mentioned you' })).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(screen.getByTestId('address')).toHaveTextContent('/space/p1/intent/i1?discussion=d50');
    expect(toasts()).toHaveLength(0);
    expect(document.body).toHaveFocus();
  });

  it('gives the focus back when a newer toast pushes out the one that has it', async () => {
    const user = userEvent.setup();
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    deliver(arriving());
    deliver(arriving({ notificationId: 'n51', text: 'Alan mentioned you' }));
    deliver(arriving({ notificationId: 'n52', text: 'Ada mentioned you' }));
    await user.tab();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Open: Grace mentioned you' })).toHaveFocus();

    deliver(arriving({ notificationId: 'n53', text: 'Edsger mentioned you' }));

    expect(screen.queryByText('Grace mentioned you')).not.toBeInTheDocument();
    expect(screen.getByTestId('notification-bell')).toHaveFocus();
  });

  it('has no "Open" when the notification leads nowhere', async () => {
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));

    deliver(arriving({ link: undefined }));

    expect(screen.getByText('Grace mentioned you')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Open/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Dismiss/ })).toBeInTheDocument();
  });

  it('is shown once when it is delivered twice, and a newer reply takes the place of the earlier one', async () => {
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const reply = arriving({ eventType: 'discussion.reply', text: 'Grace replied in a thread' });

    deliver(reply);
    deliver(reply);

    expect(toasts()).toHaveLength(1);
    await waitFor(() => expect(badge()).toHaveTextContent('4'));
    expect(backend.calls.count).toBe(2);

    // The same notification, raised again by a newer reply.
    deliver({ ...reply, text: 'Alan replied in a thread', createdAt: reply.createdAt + 1_000 });

    expect(toasts()).toHaveLength(1);
    expect(screen.getByText('Alan replied in a thread')).toBeInTheDocument();
    expect(screen.queryByText('Grace replied in a thread')).not.toBeInTheDocument();
  });

  it('leaves out an earlier reply that arrives after a newer one', async () => {
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const newer = arriving({
      eventType: 'discussion.reply',
      text: 'Alan replied in a thread',
      occurrenceId: 'm-2',
    });

    deliver(newer);
    await waitFor(() => expect(badge()).toHaveTextContent('4'));
    // Delivered late: the reply before it, and one of the same time that the
    // store orders before it by its ID.
    deliver({
      ...newer,
      text: 'Grace replied in a thread',
      occurrenceId: 'm-9',
      createdAt: newer.createdAt - 1_000,
    });
    deliver({ ...newer, text: 'Linus replied in a thread', occurrenceId: 'm-1' });

    expect(toasts()).toHaveLength(1);
    expect(screen.getByText('Alan replied in a thread')).toBeInTheDocument();
    await act(async () => {});
    expect(backend.calls.count).toBe(2);

    // A reply of the same time with a later ID is the newer one.
    deliver({ ...newer, text: 'Ada replied in a thread', occurrenceId: 'm-3' });

    expect(toasts()).toHaveLength(1);
    expect(screen.getByText('Ada replied in a thread')).toBeInTheDocument();
  });

  it('keeps the three most recent toasts', async () => {
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));

    for (const index of [51, 52, 53, 54]) {
      deliver(arriving({ notificationId: `n${index}`, text: `Mention ${index}` }));
    }

    expect(toasts().map((toast) => within(toast).getByText(/^Mention/).textContent)).toEqual([
      'Mention 52',
      'Mention 53',
      'Mention 54',
    ]);
  });

  it('ignores a frame that carries no notification', async () => {
    render(shell());
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const handler = realtime.handlers.get('notification');

    act(() => {
      handler?.({ action: 'notification' });
      handler?.({ action: 'notification', notification: { text: 'no id' } });
      handler?.({ action: 'notification', type: 'discussion.mention', messageId: 'm1' });
    });

    expect(toasts()).toHaveLength(0);
    await act(async () => {});
    expect(backend.calls.count).toBe(1);
  });
});

describe('a toast that is left alone', () => {
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes away after 8 seconds and leaves the notification unread', async () => {
    render(shell());
    await tick(0);
    expect(badge()).toHaveTextContent('3');

    deliver(arriving());
    await tick(NOTIFICATION_TOAST_MS - 1);
    expect(toasts()).toHaveLength(1);
    // A later toast does not give the earlier one more time.
    deliver(arriving({ notificationId: 'n51', text: 'Alan mentioned you' }));
    await tick(1);

    expect(screen.queryByText('Grace mentioned you')).not.toBeInTheDocument();
    expect(screen.getByText('Alan mentioned you')).toBeInTheDocument();
    await tick(NOTIFICATION_TOAST_MS);
    expect(toasts()).toHaveLength(0);
    expect(api.post).not.toHaveBeenCalled();
    expect(badge()).toHaveTextContent('5');
  });
});

describe('a toast under the pointer or the focus', () => {
  // Only `tick` moves the clock. user-event is left out: Testing Library waits
  // for a real timer after each of its steps, which a fake clock never fires.
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const focus = (element: HTMLElement) => act(() => element.focus());

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stays while the pointer is on it, and has its full time again once the pointer leaves', async () => {
    render(shell());
    await tick(0);
    deliver(arriving());
    await tick(NOTIFICATION_TOAST_MS / 2);

    fireEvent.pointerEnter(screen.getByTestId('notification-toast'));
    await tick(NOTIFICATION_TOAST_MS * 3);
    expect(toasts()).toHaveLength(1);

    fireEvent.pointerLeave(screen.getByTestId('notification-toast'));
    await tick(NOTIFICATION_TOAST_MS - 1);
    expect(toasts()).toHaveLength(1);
    await tick(1);
    expect(toasts()).toHaveLength(0);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('stays while the focus is in it, and goes away after its time once the focus leaves', async () => {
    render(shell());
    await tick(0);
    deliver(arriving());
    const bell = screen.getByTestId('notification-bell');
    focus(bell);

    focus(screen.getByRole('button', { name: 'Dismiss: Grace mentioned you' }));
    await tick(NOTIFICATION_TOAST_MS * 3);
    expect(toasts()).toHaveLength(1);

    // Moving between the controls of the toast keeps it.
    focus(screen.getByRole('link', { name: 'Open: Grace mentioned you' }));
    await tick(NOTIFICATION_TOAST_MS * 3);
    expect(toasts()).toHaveLength(1);

    focus(bell);
    await tick(NOTIFICATION_TOAST_MS - 1);
    expect(toasts()).toHaveLength(1);
    await tick(1);
    expect(toasts()).toHaveLength(0);
    expect(bell).toHaveFocus();
  });

  it('stays while the focus is in it and the person is in another window', async () => {
    render(shell());
    await tick(0);
    deliver(arriving());
    const open = screen.getByRole('link', { name: 'Open: Grace mentioned you' });
    focus(open);

    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    act(() => open.blur());
    await tick(NOTIFICATION_TOAST_MS * 3);

    expect(toasts()).toHaveLength(1);
  });
});
