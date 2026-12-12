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
