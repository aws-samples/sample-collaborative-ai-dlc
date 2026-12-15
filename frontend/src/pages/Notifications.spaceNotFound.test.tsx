// An entry whose space is gone: the Notifications page and the real space page
// on one router. The space lookup is the one of the real `useProjectCache`.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));

const spaces = vi.hoisted(() => ({
  projects: [{ project: { id: 'p1', name: 'Payments' } }] as Array<{
    project: { id: string; name: string };
  }>,
}));
const listIntents = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectsCache: () => ({ projects: spaces.projects, invalidate: () => {} }),
  useProjectCache: (projectId: string | null) => ({
    project: spaces.projects.find((entry) => entry.project.id === projectId)?.project ?? null,
    loading: false,
    error: null,
    refresh: async () => {},
  }),
  useProjectSprintsCache: () => ({ sprints: [], loading: false }),
  useSpaceIntents: () => ({
    intents: [],
    loading: false,
    error: null,
    updatedAt: null,
    refresh: async () => {},
  }),
}));
vi.mock('@/services/intents', () => ({
  intentsService: { list: (...args: unknown[]) => listIntents(...args) },
}));
vi.mock('@/services/projects', () => ({ projectsService: {} }));
vi.mock('@/App', () => ({ preloadRoute: vi.fn() }));

import {
  notificationBackend,
  sampleNotification,
  type NotificationBackend,
} from '@/test/notificationBackend';
import Notifications from './Notifications';
import Project from './Project';

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location">{location.pathname + location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>
        Back in history
      </button>
    </>
  );
}

const renderApp = () =>
  render(
    <MemoryRouter initialEntries={['/notifications']}>
      <Routes>
        <Route path="/notifications" element={<Notifications />} />
        <Route path="/space/:projectId" element={<Project />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );

const location = () => screen.getByTestId('location').textContent;

let backend: NotificationBackend;

beforeEach(() => {
  listIntents.mockReset().mockResolvedValue([]);
  backend = notificationBackend(api);
});

describe('Notifications page: an entry whose space is gone', () => {
  it('opens "Space not found", marks the entry read, and keeps it in the list with its text', async () => {
    const user = userEvent.setup();
    backend.entries = [
      sampleNotification(1, {
        eventType: 'space.member.added',
        projectId: 'space-gone',
        text: 'You were added to a space',
        excerpt: undefined,
        link: '/space/space-gone',
      }),
      sampleNotification(2),
    ];
    renderApp();

    const [gone] = await screen.findAllByTestId('notification-entry');
    const link = within(gone).getByRole('link', { name: 'You were added to a space' });
    expect(link).toHaveAttribute('href', '/space/space-gone');
    expect(within(gone).getByText('Unread')).toBeInTheDocument();
    // The list does not know the space is gone: it names no space and asks nothing about it.
    expect(gone).not.toHaveTextContent('space-gone');
    expect(backend.calls).toEqual({ list: 1, older: 0, count: 1 });

    await user.click(link);

    expect(location()).toBe('/space/space-gone');
    expect(screen.getByRole('heading', { level: 1, name: 'Space not found' })).toBeInTheDocument();
    expect(
      screen.getByText('This space may have been removed, or you may no longer have access to it.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to spaces' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
    // The destination shows nothing of the space and nothing of the notification.
    expect(screen.queryByTestId('notification-entry')).not.toBeInTheDocument();
    expect(listIntents).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {});

    await user.click(screen.getByRole('button', { name: 'Back in history' }));

    expect(location()).toBe('/notifications');
    const [kept, other] = await screen.findAllByTestId('notification-entry');
    expect(within(kept).getByRole('link', { name: 'You were added to a space' })).toHaveAttribute(
      'href',
      '/space/space-gone',
    );
    await waitFor(() => expect(within(kept).getByText('Read')).toBeInTheDocument());
    expect(within(kept).queryByRole('button', { name: /^Mark as read/ })).not.toBeInTheDocument();
    expect(within(other).getByText('Unread')).toBeInTheDocument();
    expect(backend.entries).toHaveLength(2);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('opens "Space not found" as well for a space the person has left, from an unread or a read entry', async () => {
    const user = userEvent.setup();
    // The person was in "Payments" when the record was written and is not any more.
    spaces.projects = [];
    backend.entries = [
      sampleNotification(1, {
        eventType: 'space.member.added',
        text: 'You were added to a space',
        excerpt: undefined,
        link: '/space/p1',
        readAt: 1_800_000_000_000,
      }),
    ];
    try {
      renderApp();
      const [entry] = await screen.findAllByTestId('notification-entry');
      expect(entry).not.toHaveTextContent('Payments');

      await user.click(within(entry).getByRole('link', { name: 'You were added to a space' }));

      expect(location()).toBe('/space/p1');
      expect(
        screen.getByRole('heading', { level: 1, name: 'Space not found' }),
      ).toBeInTheDocument();
      // A read entry sends no further mark-read.
      expect(api.post).not.toHaveBeenCalled();
    } finally {
      spaces.projects = [{ project: { id: 'p1', name: 'Payments' } }];
    }
  });
});
