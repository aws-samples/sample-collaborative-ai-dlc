import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/hooks/useProjectsCache', () => ({ useProjectsCache: () => ({ projects: [] }) }));
vi.mock('./NotificationThreadOpener', () => ({ NotificationThreadOpener: () => null }));

import { endUserCache } from '@/lib/persistentCache';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import {
  notificationBackend,
  sampleNotifications,
  NOTIFICATION_READ_AT,
  type NotificationBackend,
} from '@/test/notificationBackend';
import { NotificationBell } from './NotificationBell';

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

const bellTree = () => (
  <TooltipProvider>
    <MemoryRouter initialEntries={['/dashboard']}>
      <NotificationBell />
      <LocationProbe />
    </MemoryRouter>
  </TooltipProvider>
);
const renderBell = () => render(bellTree());

const bell = () => screen.getByTestId('notification-bell');
const badge = () => screen.queryByTestId('notification-bell-badge');
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  });
};

let backend: NotificationBackend;

beforeEach(() => {
  // Radix measures the popover anchor; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  backend = notificationBackend(api);
});

describe('NotificationBell count', () => {
  it('shows no badge before the first answer and none at zero', async () => {
    renderBell();
    expect(bell()).toHaveAccessibleName('Notifications');
    expect(badge()).not.toBeInTheDocument();

    await waitFor(() => expect(backend.calls.count).toBe(1));
    await act(async () => {});
    expect(bell()).toHaveAccessibleName('Notifications');
    expect(badge()).not.toBeInTheDocument();
  });

  it.each([
    [1, '1'],
    [3, '3'],
    [99, '99'],
    [100, '99+'],
    [2500, '99+'],
  ])('with %i unread shows "%s" and says the exact count', async (unread, shown) => {
    backend.unreadCount = unread;
    renderBell();

    await waitFor(() => expect(badge()).toHaveTextContent(shown));
    expect(badge()?.textContent).toBe(shown);
    expect(bell()).toHaveAccessibleName(`Notifications, ${unread} unread`);
  });

  it('asks for the count only, not the list, while the panel is closed', async () => {
    backend.entries = sampleNotifications(3);
    renderBell();

    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 1 });
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith('/users/me/notifications/unread-count', {
      signal: expect.any(AbortSignal),
    });
    expect(screen.queryByTestId('notification-panel')).not.toBeInTheDocument();
  });
});

describe('NotificationBell panel', () => {
  it('opens the panel, which reads the 20 newest entries and the count again', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(25);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('25'));
    expect(bell()).toHaveAttribute('aria-expanded', 'false');

    await user.click(bell());

    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(bell()).toHaveAttribute('aria-expanded', 'true');
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(20);
    expect(within(panel).getByRole('button', { name: 'Mark all as read' })).toBeInTheDocument();
    expect(
      within(panel).getByRole('button', { name: 'Load older notifications' }),
    ).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'View all notifications' })).toHaveAttribute(
      'href',
      '/notifications',
    );
    await waitFor(() => expect(backend.calls).toEqual({ list: 1, older: 0, count: 2 }));
    // Opening the panel marks nothing read.
    expect(api.post).not.toHaveBeenCalled();
    expect(badge()).toHaveTextContent('25');
  });

  it('opens with Enter and with Space, moves focus in, and Escape returns it to the bell', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(1);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('1'));

    await user.tab();
    expect(bell()).toHaveFocus();
    await user.keyboard('{Enter}');
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(bell()).toHaveFocus();
    expect(bell()).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard(' ');
    expect(await screen.findByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('puts focus on the heading of the panel on every opening, so a second Enter marks nothing', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    await user.tab();

    await user.keyboard('{Enter}');
    let panel = await screen.findByRole('dialog', { name: 'Notifications' });
    await within(panel).findByRole('button', { name: 'Mark all as read' });
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(bell()).toHaveFocus();

    // The list is cached now: "Mark all as read" is there as the panel opens.
    await user.keyboard('{Enter}');
    panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(within(panel).getByRole('button', { name: 'Mark all as read' })).toBeInTheDocument();
    expect(within(panel).getByRole('heading', { name: 'Notifications' })).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(api.post).not.toHaveBeenCalled();
    expect(badge()).toHaveTextContent('3');
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('"Mark as read" keeps the panel open and lowers the badge', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderBell();
    await user.click(bell());
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    const [first] = await within(panel).findAllByTestId('notification-entry');

    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    await waitFor(() => expect(badge()).toHaveTextContent('1'));
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/dashboard');
    expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
  });

  it('"Mark all as read" clears the badge and the control', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(25);
    renderBell();
    await user.click(bell());
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });

    await user.click(await within(panel).findByRole('button', { name: 'Mark all as read' }));

    await waitFor(() => expect(badge()).not.toBeInTheDocument());
    expect(bell()).toHaveAccessibleName('Notifications');
    expect(within(panel).queryByRole('button', { name: 'Mark all as read' })).toBeNull();
    expect(within(panel).queryByText('Unread')).not.toBeInTheDocument();
  });

  it('with 150 unread of which 20 are loaded, "Mark all as read" brings the count to 0 and every entry is shown as read', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(150);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('99+'));
    expect(bell()).toHaveAccessibleName('Notifications, 150 unread');
    await user.click(bell());
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(20);
    expect(within(panel).getAllByText('Unread')).toHaveLength(20);

    await user.click(await within(panel).findByRole('button', { name: 'Mark all as read' }));

    await waitFor(() => expect(badge()).not.toBeInTheDocument());
    expect(bell()).toHaveAccessibleName('Notifications');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/read-all', {});
    expect(backend.entries).toHaveLength(150);
    expect(backend.entries.every((entry) => entry.readAt === NOTIFICATION_READ_AT)).toBe(true);
    await waitFor(() => expect(within(panel).queryByText('Unread')).not.toBeInTheDocument());

    // The 130 entries that were not loaded are read as well, once they are shown.
    for (let shown = 40; shown < 170; shown += 20) {
      await user.click(within(panel).getByRole('button', { name: 'Load older notifications' }));
      await waitFor(() =>
        expect(within(panel).getAllByTestId('notification-entry')).toHaveLength(
          Math.min(shown, 150),
        ),
      );
    }
    expect(within(panel).getAllByText('Read')).toHaveLength(150);
    expect(within(panel).queryByText('Unread')).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /^Mark as read/ })).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Load older notifications' })).toBeNull();
    expect(badge()).not.toBeInTheDocument();
  }, 15_000);

  it('"View all notifications" opens the page and closes the panel', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(1);
    renderBell();
    await user.click(bell());

    await user.click(await screen.findByRole('link', { name: 'View all notifications' }));

    expect(screen.getByTestId('location')).toHaveTextContent('/notifications');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('opening an entry goes to its target, closes the panel and lowers the badge', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderBell();
    await user.click(bell());

    await user.click(await screen.findByRole('link', { name: 'Author 1 mentioned you' }));

    expect(screen.getByTestId('location')).toHaveTextContent('/space/p1/intent/i1');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {});
    await waitFor(() => expect(badge()).toHaveTextContent('1'));
  });

  it('never says "inbox", in its text or in an accessible name', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(25);
    renderBell();
    await user.click(bell());
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    await within(panel).findAllByTestId('notification-entry');

    for (const root of [bell(), panel]) {
      expect(root.textContent).not.toMatch(/inbox/i);
      for (const element of [root, ...root.querySelectorAll('*')]) {
        for (const name of ['aria-label', 'title', 'placeholder']) {
          expect(element.getAttribute(name) ?? '').not.toMatch(/inbox/i);
        }
      }
    }
  });
});

describe('NotificationBell keyboard', () => {
  type User = ReturnType<typeof userEvent.setup>;

  const openWithKeyboard = async (user: User) => {
    await user.tab();
    expect(bell()).toHaveFocus();
    await user.keyboard('{Enter}');
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
    return panel;
  };

  // Presses Tab until `target` has focus. An entry is two stops (its link and
  // its "Mark as read"), so 20 unread entries are 40 stops.
  const tabTo = async (user: User, target: () => HTMLElement, limit = 80) => {
    for (let press = 0; press < limit && document.activeElement !== target(); press++) {
      await user.tab();
    }
    expect(target()).toHaveFocus();
  };

  it('Tab reaches every entry and every control of the panel in their order, and Enter activates the last', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(25);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('25'));
    const panel = await openWithKeyboard(user);
    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(20);
    await within(panel).findByRole('button', { name: 'Mark all as read' });

    const controls = [...panel.querySelectorAll<HTMLElement>('a[href], button')];
    expect(within(panel).getAllByRole('link', { name: /mentioned you$/ })).toHaveLength(20);
    expect(within(panel).getAllByRole('button', { name: /^Mark as read/ })).toHaveLength(20);
    // 20 entries, 20 "Mark as read", and the three controls of the panel.
    expect(controls).toHaveLength(43);
    expect(controls[0]).toHaveAccessibleName('Mark all as read');
    expect(controls[41]).toHaveAccessibleName('Load older notifications');
    expect(controls[42]).toHaveAccessibleName('View all notifications');

    const reached: Element[] = [];
    for (let press = 0; press < 80 && document.activeElement !== controls[42]; press++) {
      await user.tab();
      const focused = document.activeElement as HTMLElement;
      // Focus stays in the panel on the way.
      expect(panel.contains(focused)).toBe(true);
      if (controls.includes(focused)) reached.push(focused);
    }
    expect(reached).toEqual(controls);
    // Tab alone marks nothing read and loads nothing.
    expect(api.post).not.toHaveBeenCalled();
    expect(backend.calls.older).toBe(0);

    await user.keyboard('{Enter}');

    expect(screen.getByTestId('location')).toHaveTextContent('/notifications');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  }, 15_000);

  it('Enter on a focused entry opens its target, marks it read, closes the panel and gives the focus to the bell', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('2'));
    const panel = await openWithKeyboard(user);
    await within(panel).findAllByTestId('notification-entry');

    await tabTo(user, () => within(panel).getByRole('link', { name: 'Author 2 mentioned you' }));
    await user.keyboard('{Enter}');

    expect(screen.getByTestId('location')).toHaveTextContent('/space/p1/intent/i1');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Closing the panel gives the focus back to the bell.
    expect(bell()).toHaveFocus();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n2/read', {});
    await waitFor(() => expect(badge()).toHaveTextContent('1'));
  });

  it('Enter on a focused "Mark as read" marks that entry in the open panel, and "Mark all as read" marks the rest', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const panel = await openWithKeyboard(user);
    await within(panel).findAllByTestId('notification-entry');

    await tabTo(user, () =>
      within(panel).getByRole('button', { name: 'Mark as read: Author 1 mentioned you' }),
    );
    await user.keyboard('{Enter}');

    await waitFor(() => expect(badge()).toHaveTextContent('2'));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {});
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/dashboard');

    await tabTo(user, () => within(panel).getByRole('button', { name: 'Mark all as read' }));
    await user.keyboard('{Enter}');

    await waitFor(() => expect(badge()).not.toBeInTheDocument());
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post).toHaveBeenLastCalledWith('/users/me/notifications/read-all', {});
    await waitFor(() => expect(within(panel).queryByText('Unread')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('Enter on "Mark all as read" moves the focus to the heading of the panel', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const panel = await openWithKeyboard(user);
    await user.tab();
    expect(within(panel).getByRole('button', { name: 'Mark all as read' })).toHaveFocus();

    await user.keyboard('{Enter}');

    const heading = within(panel).getByRole('heading', { name: 'Notifications' });
    expect(heading).toHaveFocus();
    await waitFor(() => expect(badge()).not.toBeInTheDocument());
    expect(within(panel).queryByRole('button', { name: 'Mark all as read' })).toBeNull();
    expect(heading).toHaveFocus();
  });

  it('"Mark all as read" that fails in the panel gives the focus back to it', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    backend.failing.add('markAll');
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const panel = await openWithKeyboard(user);
    await user.tab();
    const markAll = within(panel).getByRole('button', { name: 'Mark all as read' });

    await user.keyboard('{Enter}');

    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      "Couldn't mark all as read. Try again.",
    );
    await waitFor(() => expect(markAll).toHaveFocus());
    expect(badge()).toHaveTextContent('3');
  });

  it('"Try again" is reached with Tab and repeats the request of the first page with Enter', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    backend.failing.add('list');
    renderBell();
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    const panel = await openWithKeyboard(user);
    expect(
      await within(panel).findByRole('heading', { name: "Couldn't load notifications" }),
    ).toBeInTheDocument();
    expect(backend.calls.list).toBe(1);

    backend.failing.delete('list');
    await tabTo(user, () => within(panel).getByRole('button', { name: 'Try again' }));
    await user.keyboard('{Enter}');

    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(3);
    expect(backend.calls.list).toBe(2);
    expect(
      within(panel).queryByRole('heading', { name: "Couldn't load notifications" }),
    ).not.toBeInTheDocument();
  });

  it('Enter on "Load older notifications" asks for the next page, and "Try again" repeats it by keyboard when it failed', async () => {
    const user = userEvent.setup();
    // Read entries have no "Mark as read", which keeps the way to the control short.
    backend.entries = sampleNotifications(25, { readAt: NOTIFICATION_READ_AT });
    backend.failing.add('older');
    renderBell();
    await waitFor(() => expect(backend.calls.count).toBe(1));
    const panel = await openWithKeyboard(user);
    expect(await within(panel).findAllByTestId('notification-entry')).toHaveLength(20);

    await tabTo(user, () =>
      within(panel).getByRole('button', { name: 'Load older notifications' }),
    );
    await user.keyboard('{Enter}');

    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      "Couldn't load older notifications.",
    );
    expect(backend.calls.older).toBe(1);
    expect(within(panel).getAllByTestId('notification-entry')).toHaveLength(20);

    backend.failing.delete('older');
    await tabTo(user, () => within(panel).getByRole('button', { name: 'Try again' }));
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(within(panel).getAllByTestId('notification-entry')).toHaveLength(25),
    );
    expect(backend.calls.older).toBe(2);
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  }, 15_000);
});

describe('NotificationBell refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    vi.useRealTimers();
  });

  it('asks for the count once every 30 seconds while the panel is closed', async () => {
    backend.unreadCount = 1;
    renderBell();
    await tick(0);
    expect(badge()).toHaveTextContent('1');

    backend.unreadCount = 4;
    await tick(29_999);
    expect(backend.calls.count).toBe(1);
    await tick(1);
    expect(backend.calls.count).toBe(2);
    expect(badge()).toHaveTextContent('4');

    await tick(60_000);
    expect(backend.calls).toEqual({ list: 0, older: 0, count: 4 });
  });

  it('makes no request while the tab is hidden and refreshes when it returns', async () => {
    backend.unreadCount = 1;
    renderBell();
    await tick(0);

    setVisibility('hidden');
    backend.unreadCount = 6;
    await tick(120_000);
    expect(backend.calls.count).toBe(1);
    expect(badge()).toHaveTextContent('1');

    setVisibility('visible');
    await tick(0);
    expect(backend.calls.count).toBe(2);
    expect(badge()).toHaveTextContent('6');
  });

  it('keeps the last count and shows no error when a refresh fails', async () => {
    backend.unreadCount = 5;
    renderBell();
    await tick(0);
    expect(badge()).toHaveTextContent('5');

    backend.failing.add('count');
    await tick(30_000);
    expect(backend.calls.count).toBe(2);
    expect(badge()).toHaveTextContent('5');
    expect(bell()).toHaveAccessibleName('Notifications, 5 unread');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    backend.failing.delete('count');
    backend.unreadCount = 2;
    await tick(30_000);
    expect(badge()).toHaveTextContent('2');
  });

  it('shows no badge and no error when the first count fails', async () => {
    backend.unreadCount = 5;
    backend.failing.add('count');
    renderBell();
    await tick(0);

    expect(backend.calls.count).toBe(1);
    expect(badge()).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stops asking and drops the count once the session ended, while still shown', async () => {
    backend.entries = sampleNotifications(3);
    const view = renderBell();
    await tick(0);
    act(() => bell().click());
    await tick(0);
    expect(badge()).toHaveTextContent('3');
    api.get.mockClear();

    // The session ends and the shell renders once more before it leaves.
    act(() => endUserCache('logout'));
    view.rerender(bellTree());
    expect(badge()).not.toBeInTheDocument();
    expect(screen.queryByTestId('notification-entry')).not.toBeInTheDocument();
    await tick(90_000);
    setVisibility('hidden');
    setVisibility('visible');
    await tick(0);

    expect(api.get).not.toHaveBeenCalled();
  });

  it('with the panel open reads the count and the first page once every 30 seconds', async () => {
    backend.entries = sampleNotifications(3);
    renderBell();
    await tick(0);
    act(() => bell().click());
    await tick(0);
    expect(screen.getAllByTestId('notification-entry')).toHaveLength(3);
    const opened = { ...backend.calls };

    await tick(30_000);
    expect(backend.calls).toEqual({
      list: opened.list + 1,
      older: 0,
      count: opened.count + 1,
    });
  });
});

describe('NotificationBell session end', () => {
  it('empties the cached count and list, and a new bell starts without them', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    const first = renderBell();
    await user.click(bell());
    expect(await screen.findAllByTestId('notification-entry')).toHaveLength(3);
    await waitFor(() => expect(badge()).toHaveTextContent('3'));
    expect(queryClient.getQueryData(qk.notificationUnreadCount())).toBe(3);

    act(() => endUserCache('logout'));
    first.unmount();

    expect(queryClient.getQueryCache().findAll({ queryKey: qk.notifications() })).toHaveLength(0);

    api.get.mockClear();
    renderBell();
    await act(async () => {});
    expect(badge()).not.toBeInTheDocument();
    expect(bell()).toHaveAccessibleName('Notifications');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('does not show an answer that was on its way when the session ended', async () => {
    let answer = (_value: { unreadCount: number }) => {};
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const first = renderBell();
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));

    act(() => endUserCache('session-expired'));
    first.unmount();
    renderBell();
    await act(async () => answer({ unreadCount: 7 }));

    expect(badge()).not.toBeInTheDocument();
    expect(queryClient.getQueryData(qk.notificationUnreadCount())).toBeUndefined();
  });
});
