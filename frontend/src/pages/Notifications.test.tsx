import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectsCache: () => ({ projects: [{ project: { id: 'p1', name: 'Payments' } }] }),
}));

import {
  notificationBackend,
  sampleNotifications,
  type NotificationBackend,
} from '@/test/notificationBackend';
import Notifications from './Notifications';

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/notifications']}>
      <Notifications />
    </MemoryRouter>,
  );

let backend: NotificationBackend;

beforeEach(() => {
  backend = notificationBackend(api);
});

describe('Notifications page', () => {
  it('is titled "Notifications" and lists the 20 newest entries with the controls of the panel', async () => {
    backend.entries = sampleNotifications(45);
    renderPage();

    expect(screen.getByRole('heading', { level: 1, name: 'Notifications' })).toBeInTheDocument();
    const entries = await screen.findAllByTestId('notification-entry');
    expect(entries).toHaveLength(20);
    expect(
      within(entries[0]).getByRole('link', { name: 'Author 1 mentioned you' }),
    ).toHaveAttribute('href', '/space/p1/intent/i1?discussion=d1');
    expect(within(entries[0]).getByText('Payments')).toBeInTheDocument();
    expect(
      within(entries[0]).getByRole('button', { name: 'Mark as read: Author 1 mentioned you' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Mark all as read' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load older notifications' })).toBeInTheDocument();
    // The page is the full list: it has no link to itself.
    expect(screen.queryByRole('link', { name: 'View all notifications' })).not.toBeInTheDocument();
    expect(backend.calls).toEqual({ list: 1, older: 0, count: 1 });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('loads every older entry, 20 at a time', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(45);
    renderPage();
    await screen.findAllByTestId('notification-entry');

    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(40));
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(45));

    expect(screen.queryByRole('button', { name: 'Load older notifications' })).toBeNull();
  });

  it('says "No notifications" under the page title when there is none', async () => {
    renderPage();

    expect(
      await screen.findByRole('heading', { level: 2, name: 'No notifications' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('heading')).toHaveLength(2);
  });

  it('offers "Try again" when the list cannot be loaded', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    backend.failing.add('list');
    renderPage();

    expect(
      await screen.findByRole('heading', { level: 2, name: "Couldn't load notifications" }),
    ).toBeInTheDocument();
    backend.failing.delete('list');
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findAllByTestId('notification-entry')).toHaveLength(2);
  });

  it('is usable with the keyboard: Tab reaches "Try again", an entry and its controls, and Enter activates them', async () => {
    const user = userEvent.setup();
    const tabTo = async (target: () => HTMLElement) => {
      for (let press = 0; press < 10 && document.activeElement !== target(); press++) {
        await user.tab();
      }
      expect(target()).toHaveFocus();
    };
    backend.entries = sampleNotifications(2);
    backend.failing.add('list');
    renderPage();
    await screen.findByRole('heading', { level: 2, name: "Couldn't load notifications" });

    backend.failing.delete('list');
    await tabTo(() => screen.getByRole('button', { name: 'Try again' }));
    await user.keyboard('{Enter}');

    const [first, second] = await screen.findAllByTestId('notification-entry');
    expect(backend.calls.list).toBe(2);
    await screen.findByRole('button', { name: 'Mark all as read' });

    await tabTo(() => within(first).getByRole('button', { name: /^Mark as read/ }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(first).getByText('Read')).toBeInTheDocument());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {});

    await tabTo(() => within(second).getByRole('link', { name: 'Author 2 mentioned you' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenLastCalledWith('/users/me/notifications/n2/read', {});
  });

  it('never says "inbox"', async () => {
    backend.entries = sampleNotifications(3);
    const { container } = renderPage();
    await screen.findAllByTestId('notification-entry');

    expect(container.textContent).not.toMatch(/inbox/i);
    for (const element of container.querySelectorAll('[aria-label], [title]')) {
      expect(`${element.getAttribute('aria-label')} ${element.getAttribute('title')}`).not.toMatch(
        /inbox/i,
      );
    }
  });
});
