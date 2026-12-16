import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));

const projectsCache = vi.hoisted(() => ({ projects: [] as unknown[] }));
vi.mock('@/hooks/useProjectsCache', () => ({ useProjectsCache: () => projectsCache }));

import {
  notificationBackend,
  sampleNotification,
  sampleNotifications,
  NOTIFICATION_READ_AT,
  type NotificationBackend,
} from '@/test/notificationBackend';
import { NotificationList } from './NotificationList';

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}|{JSON.stringify(location.state)}
    </output>
  );
}

function renderList(props: Parameters<typeof NotificationList>[0] = {}, lists = 1) {
  return render(
    <MemoryRouter initialEntries={['/dashboard']}>
      {Array.from({ length: lists }, (_, index) => (
        <NotificationList key={index} {...props} />
      ))}
      <LocationProbe />
    </MemoryRouter>,
  );
}

const rows = () => screen.findAllByTestId('notification-entry');
const location = () => screen.getByTestId('location').textContent;

let backend: NotificationBackend;

// Holds every mark-read request of the backend until `release` is called.
function holdMarkRead() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = api.post.getMockImplementation();
  api.post.mockImplementation(async (...args: unknown[]) => {
    await held;
    return answer?.(...args);
  });
  return { release: () => release() };
}

// Holds every list request of the backend, older pages included, until
// `release` is called.
function holdListRequests() {
  let release = () => {};
  backend.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release: () => release() };
}

beforeEach(() => {
  projectsCache.projects = [];
  backend = notificationBackend(api);
});

describe('NotificationList entries', () => {
  it('announces loading, then shows each entry with its text, excerpt, read state and time', async () => {
    backend.entries = [
      sampleNotification(1, {
        text: 'Ada Lovelace mentioned you',
        excerpt: 'Can you look at this?',
      }),
      sampleNotification(2, {
        eventType: 'discussion.reply',
        text: 'Grace Hopper replied',
        excerpt: undefined,
        readAt: NOTIFICATION_READ_AT,
      }),
    ];
    renderList();

    expect(screen.getByRole('status', { name: 'Loading notifications' })).toHaveAttribute(
      'aria-busy',
      'true',
    );

    const [first, second] = await rows();
    expect(screen.queryByRole('status', { name: 'Loading notifications' })).not.toBeInTheDocument();
    expect(within(first).getByRole('link', { name: 'Ada Lovelace mentioned you' })).toHaveAttribute(
      'href',
      '/space/p1/intent/i1?discussion=d1',
    );
    expect(within(first).getByText('Can you look at this?')).toBeInTheDocument();
    expect(within(first).getByText('Unread')).toBeInTheDocument();
    expect(first.querySelector('time')).not.toBeNull();
    expect(
      within(first).getByRole('button', { name: 'Mark as read: Ada Lovelace mentioned you' }),
    ).toHaveTextContent('Mark as read');

    expect(within(second).getByRole('link', { name: 'Grace Hopper replied' })).toBeInTheDocument();
    expect(within(second).getByText('Read')).toBeInTheDocument();
    expect(within(second).queryByRole('button', { name: /Mark as read/ })).not.toBeInTheDocument();

    expect(api.get).toHaveBeenCalledWith('/users/me/notifications?pageSize=20', {
      signal: expect.any(AbortSignal),
    });
  });

  it('has two Tab stops per entry, its link and "Mark as read", and none for its time', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderList();
    const [first, second] = await rows();
    const markAll = await screen.findByRole('button', { name: 'Mark all as read' });

    await user.tab();
    expect(markAll).toHaveFocus();
    await user.tab();
    expect(within(first).getByRole('link')).toHaveFocus();
    await user.tab();
    expect(within(first).getByRole('button', { name: /^Mark as read/ })).toHaveFocus();
    await user.tab();
    expect(within(second).getByRole('link')).toHaveFocus();
    await user.tab();
    expect(within(second).getByRole('button', { name: /^Mark as read/ })).toHaveFocus();
    await user.tab();
    expect(document.body).toHaveFocus();
  });

  it('describes the link of an entry with its read state, space and exact date', async () => {
    projectsCache.projects = [{ project: { id: 'p1', name: 'Payments' } }];
    backend.entries = [sampleNotification(1, { createdAt: Date.UTC(2026, 0, 15, 12) })];
    renderList();
    const [row] = await rows();

    expect(within(row).getByRole('link')).toHaveAccessibleDescription(
      /^Unread, Payments, 15 Jan 2026, \d\d:\d\d$/,
    );
  });

  it('names the space only when it is one the person has, and makes no request per entry', async () => {
    projectsCache.projects = [{ project: { id: 'p1', name: 'Payments' } }];
    backend.entries = [sampleNotification(1), sampleNotification(2, { projectId: 'space-gone' })];
    renderList();

    const [known, unknown] = await rows();
    expect(within(known).getByText('Payments')).toBeInTheDocument();
    expect(unknown).not.toHaveTextContent('Payments');
    expect(unknown).not.toHaveTextContent('space-gone');
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(backend.calls).toEqual({ list: 1, older: 0, count: 1 });
  });

  it('shows an entry without a link as text, with its excerpt and nothing to open', async () => {
    backend.entries = [
      sampleNotification(1, {
        eventType: 'something.new',
        text: 'You have a notification',
        link: undefined,
      }),
    ];
    renderList();

    const [row] = await rows();
    expect(within(row).getByText('You have a notification')).toBeInTheDocument();
    expect(within(row).getByText('Excerpt 1')).toBeInTheDocument();
    expect(within(row).queryByRole('link')).not.toBeInTheDocument();
    expect(
      within(row).getByRole('button', { name: 'Mark as read: You have a notification' }),
    ).toBeInTheDocument();
  });

  it('says "No notifications" with what will appear, and offers no action', async () => {
    renderList();

    expect(await screen.findByRole('heading', { name: 'No notifications' })).toBeInTheDocument();
    expect(
      screen.getByText('Mentions, replies and requests that need you will appear here.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Load older notifications' }),
    ).not.toBeInTheDocument();
  });

  it('shows an error with "Try again" when the first page cannot be loaded', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    backend.failing.add('list');
    renderList();

    expect(
      await screen.findByRole('heading', { name: "Couldn't load notifications" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('notification-entry')).not.toBeInTheDocument();

    backend.failing.delete('list');
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await rows()).toHaveLength(2);
    expect(
      screen.queryByRole('heading', { name: "Couldn't load notifications" }),
    ).not.toBeInTheDocument();
  });
});

describe('NotificationList paging', () => {
  it('adds 20 older entries at a time and drops the control at the end', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(45);
    renderList();

    expect(await rows()).toHaveLength(20);
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(40));
    expect(api.get).toHaveBeenCalledWith('/users/me/notifications?pageSize=20&cursor=20', {
      signal: expect.any(AbortSignal),
    });

    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(45));
    expect(
      screen.queryByRole('button', { name: 'Load older notifications' }),
    ).not.toBeInTheDocument();
    // Showing and paging the list marks nothing read.
    expect(api.post).not.toHaveBeenCalled();
  });

  it('moves the focus to the first older entry once the last page is loaded and the control goes away', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(25, { readAt: NOTIFICATION_READ_AT });
    renderList();
    expect(await rows()).toHaveLength(20);

    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));

    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Author 21 mentioned you' })).toHaveFocus(),
    );
    expect(screen.getAllByTestId('notification-entry')).toHaveLength(25);
    expect(
      screen.queryByRole('button', { name: 'Load older notifications' }),
    ).not.toBeInTheDocument();
  });

  it('leaves the focus on the entry the person moved to while older entries load', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(25, { readAt: NOTIFICATION_READ_AT });
    renderList();
    expect(await rows()).toHaveLength(20);
    const answer = holdListRequests();
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await user.tab({ shift: true });
    const moved = screen.getByRole('link', { name: 'Author 20 mentioned you' });
    expect(moved).toHaveFocus();

    answer.release();

    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(25));
    expect(moved).toHaveFocus();
  });

  it('moves the focus to an older entry once, not again when a refresh shows that entry anew', async () => {
    const user = userEvent.setup();
    backend.entries = [
      sampleNotification(1),
      sampleNotification(2),
      ...sampleNotifications(25, { readAt: NOTIFICATION_READ_AT }).slice(2),
    ];
    renderList();
    expect(await rows()).toHaveLength(20);
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Author 21 mentioned you' })).toHaveFocus(),
    );

    // The refresh after a "Mark as read" drops the entry, the next one shows it again.
    const [older] = backend.entries.splice(20, 1);
    await user.click(screen.getByRole('button', { name: 'Mark as read: Author 1 mentioned you' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('link', { name: 'Author 21 mentioned you' }),
      ).not.toBeInTheDocument(),
    );
    backend.entries.splice(20, 0, older);
    await user.click(screen.getByRole('button', { name: 'Mark as read: Author 2 mentioned you' }));
    await screen.findByRole('link', { name: 'Author 21 mentioned you' });

    expect(screen.getByRole('link', { name: 'Author 2 mentioned you' })).toHaveFocus();
  });

  it('keeps the shown entries when older ones fail to load, and repeats that page', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(30);
    backend.failing.add('older');
    renderList();

    expect(await rows()).toHaveLength(20);
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load older notifications.",
    );
    expect(screen.getAllByTestId('notification-entry')).toHaveLength(20);

    backend.failing.delete('older');
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(30));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('moves the focus to "Try again" when older entries fail to load', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(30);
    backend.failing.add('older');
    renderList();
    expect(await rows()).toHaveLength(20);

    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus());
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load older notifications.");
  });

  it('leaves the focus on the entry the person moved to while older entries fail to load', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(30, { readAt: NOTIFICATION_READ_AT });
    backend.failing.add('older');
    renderList();
    expect(await rows()).toHaveLength(20);
    const answer = holdListRequests();
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));
    await user.tab({ shift: true });
    const moved = screen.getByRole('link', { name: 'Author 20 mentioned you' });
    expect(moved).toHaveFocus();

    answer.release();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load older notifications.",
    );
    expect(moved).toHaveFocus();
  });

  it('shows an entry once when it is in two pages', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(40);
    renderList();
    expect(await rows()).toHaveLength(20);

    // A newer entry pushes the last one of the first page into the second.
    backend.entries.unshift(sampleNotification(0));
    await user.click(screen.getByRole('button', { name: 'Load older notifications' }));

    await waitFor(() => expect(screen.getAllByTestId('notification-entry')).toHaveLength(39));
  });
});

describe('NotificationList read state', () => {
  it('"Mark as read" marks one entry without navigating and refreshes list and count', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(3);
    renderList({ title: 'Notifications' });

    const [first] = await rows();
    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    await waitFor(() => expect(within(first).getByText('Read')).toBeInTheDocument());
    expect(within(first).queryByRole('button', { name: /^Mark as read/ })).not.toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {});
    expect(screen.getAllByText('Unread')).toHaveLength(2);
    expect(location()).toBe('/dashboard|null');
    expect(backend.calls).toEqual({ list: 2, older: 0, count: 2 });
  });

  it('"Mark as read" moves the focus to the link of its entry, while the request is on its way and after', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    const answer = holdMarkRead();
    renderList();
    const [first] = await rows();
    const link = within(first).getByRole('link', { name: 'Author 1 mentioned you' });

    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    expect(link).toHaveFocus();
    answer.release();
    await waitFor(() => expect(within(first).getByText('Read')).toBeInTheDocument());
    expect(link).toHaveFocus();
  });

  it('"Mark as read" moves the focus to the text of an entry that leads nowhere', async () => {
    const user = userEvent.setup();
    backend.entries = [sampleNotification(1, { text: 'You have a notification', link: undefined })];
    renderList();
    const [row] = await rows();

    await user.click(within(row).getByRole('button', { name: /^Mark as read/ }));

    await waitFor(() => expect(within(row).getByText('Read')).toBeInTheDocument());
    expect(within(row).getByText('You have a notification')).toHaveFocus();
  });

  it('"Mark as read" that fails leaves the focus on the link, with the error and the button for another try', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    backend.failing.add('markRead');
    renderList();
    const [first] = await rows();

    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    expect(await within(first).findByRole('alert')).toHaveTextContent(
      "Couldn't mark this notification as read. Try again.",
    );
    expect(within(first).getByRole('link', { name: 'Author 1 mentioned you' })).toHaveFocus();
    expect(within(first).getByRole('button', { name: /^Mark as read/ })).toBeEnabled();
    expect(screen.queryByText(/^Marked as read/)).not.toBeInTheDocument();
  });

  it('"Mark as read" says that the entry was marked, as the focus is already on its link', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderList();
    const [first] = await rows();

    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    const said = await screen.findByText('Marked as read: Author 1 mentioned you');
    expect(said.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite');
  });

  it('"Mark as read" says it again for a second entry with the same text', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2, { text: 'Ana mentioned you' });
    renderList();
    const [first, second] = await rows();
    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));
    const firstSaid = await screen.findByText('Marked as read: Ana mentioned you');
    const region = firstSaid.closest('[aria-live]');

    await user.click(within(second).getByRole('button', { name: /^Mark as read/ }));

    // A new node in the same live region is read out; an unchanged one is not.
    await waitFor(() => expect(firstSaid).not.toBeInTheDocument());
    const secondSaid = screen.getByText('Marked as read: Ana mentioned you');
    expect(secondSaid.closest('[aria-live]')).toBe(region);
  });

  it('"Mark as read" on a reply leaves a newer reply of the thread unread', async () => {
    const user = userEvent.setup();
    const reply = (messageId: string) =>
      sampleNotification(1, {
        eventType: 'discussion.reply',
        text: 'Grace Hopper replied',
        excerpt: `Reply ${messageId}`,
        occurrenceId: messageId,
      });
    backend.entries = [reply('m1')];
    renderList();

    const [row] = await rows();
    expect(within(row).getByText('Reply m1')).toBeInTheDocument();
    // A newer reply replaces the entry before the list is read again.
    backend.entries = [reply('m2')];
    await user.click(within(row).getByRole('button', { name: /^Mark as read/ }));

    expect(await within(row).findByText('Reply m2')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {
      occurrenceId: 'm1',
    });
    expect(within(row).getByText('Unread')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: /^Mark as read/ }));

    await waitFor(() => expect(within(row).getByText('Read')).toBeInTheDocument());
    expect(api.post).toHaveBeenLastCalledWith('/users/me/notifications/n1/read', {
      occurrenceId: 'm2',
    });
  });

  it('opening a reply marks whatever its thread shows by then', async () => {
    const user = userEvent.setup();
    const reply = (messageId: string) =>
      sampleNotification(1, {
        eventType: 'discussion.reply',
        text: 'Author 1 replied',
        occurrenceId: messageId,
      });
    backend.entries = [reply('m1')];
    renderList();

    const [row] = await rows();
    backend.entries = [reply('m2')];
    await user.click(within(row).getByRole('link', { name: 'Author 1 replied' }));

    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n1/read', {});
    await waitFor(() => expect(within(row).getByText('Read')).toBeInTheDocument());
  });

  it('shows the error next to "Mark as read" when it fails, and still refreshes', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    backend.failing.add('markRead');
    renderList();

    const [first, second] = await rows();
    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    expect(await within(first).findByRole('alert')).toHaveTextContent(
      "Couldn't mark this notification as read. Try again.",
    );
    expect(within(first).getByText('Unread')).toBeInTheDocument();
    expect(within(second).queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(backend.calls).toEqual({ list: 2, older: 0, count: 2 }));
  });

  it('"Mark all as read" marks every unread notification without asking', async () => {
    const user = userEvent.setup();
    // Five unread notifications are older than the first page.
    backend.entries = sampleNotifications(25);
    renderList();

    expect(await rows()).toHaveLength(20);
    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));

    await waitFor(() => expect(screen.queryByText('Unread')).not.toBeInTheDocument());
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/read-all', {});
    expect(backend.entries.every((entry) => entry.readAt === NOTIFICATION_READ_AT)).toBe(true);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument(),
    );
    expect(backend.calls).toEqual({ list: 2, older: 0, count: 2 });
  });

  it('"Mark all as read" says that everything was marked, as its button goes away', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderList();
    await rows();

    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));

    const said = await screen.findByText('Marked all as read');
    expect(said.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite');
  });

  it('"Mark all as read" on the page moves the focus to the list, which has the heading outside', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderList();
    await rows();

    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));

    expect(screen.getByRole('list', { name: 'Notifications' })).toHaveFocus();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('list', { name: 'Notifications' })).toHaveFocus();
  });

  it('shows the error next to "Mark all as read" when it fails, and still refreshes', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    backend.failing.add('markAll');
    renderList();

    await user.click(await screen.findByRole('button', { name: 'Mark all as read' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't mark all as read. Try again.",
    );
    expect(screen.getAllByText('Unread')).toHaveLength(2);
    await waitFor(() => expect(backend.calls).toEqual({ list: 2, older: 0, count: 2 }));
  });

  it('"Mark all as read" that fails gives the focus back to it, with the error', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    backend.failing.add('markAll');
    renderList();
    const markAll = await screen.findByRole('button', { name: 'Mark all as read' });

    await user.click(markAll);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't mark all as read. Try again.",
    );
    await waitFor(() => expect(markAll).toHaveFocus());
    expect(markAll).toBeEnabled();
    expect(screen.queryByText('Marked all as read')).not.toBeInTheDocument();
  });

  it('does not offer "Mark all as read" when nothing is unread', async () => {
    backend.entries = sampleNotifications(2, { readAt: NOTIFICATION_READ_AT });
    renderList();

    expect(await rows()).toHaveLength(2);
    await waitFor(() => expect(backend.calls.count).toBe(1));
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument();
  });

  it('opening an entry marks that entry only, navigates to its target and tells the panel', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    backend.entries = sampleNotifications(3);
    renderList({ onNavigate });

    const [, second] = await rows();
    await user.click(within(second).getByRole('link', { name: 'Author 2 mentioned you' }));

    expect(location()).toBe('/space/p1/intent/i1?discussion=d2|null');
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/users/me/notifications/n2/read', {});
    await waitFor(() => expect(screen.getAllByText('Unread')).toHaveLength(2));
    expect(within(second).getByText('Read')).toBeInTheDocument();
  });

  it('still navigates when the mark-read of an opened entry fails, and the entry stays unread', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(1);
    backend.failing.add('markRead');
    renderList();

    const [row] = await rows();
    await user.click(within(row).getByRole('link', { name: 'Author 1 mentioned you' }));

    expect(location()).toContain('/space/p1/intent/i1?discussion=d1|');
    await waitFor(() => expect(backend.calls).toEqual({ list: 2, older: 0, count: 2 }));
    expect(within(row).getByText('Unread')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opening a read entry sends no mark-read', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(1, { readAt: NOTIFICATION_READ_AT });
    renderList();

    const [row] = await rows();
    await user.click(within(row).getByRole('link', { name: 'Author 1 mentioned you' }));

    expect(location()).toContain('/space/p1/intent/i1?discussion=d1|');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps the loaded pages when an entry is marked while the list is being read', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(30);
    renderList();
    const [first, second] = await rows();

    let release = () => {};
    backend.listGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first mark starts a read of the list that waits; the second mark
    // finds that read in flight and restarts it.
    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));
    await waitFor(() => expect(backend.calls.list).toBe(2));
    await user.click(within(second).getByRole('button', { name: /^Mark as read/ }));
    await waitFor(() => expect(backend.calls.list).toBe(3));
    backend.listGate = undefined;
    await act(async () => release());

    await waitFor(() => expect(screen.getAllByText('Read')).toHaveLength(2));
    expect(screen.getAllByTestId('notification-entry')).toHaveLength(20);
    expect(screen.getByRole('button', { name: 'Load older notifications' })).toBeInTheDocument();
  });
});

describe('NotificationList shared cache', () => {
  it('reads one list and one count for two lists, and a mark in one shows in the other', async () => {
    const user = userEvent.setup();
    backend.entries = sampleNotifications(2);
    renderList({}, 2);

    const [panel, page] = await screen.findAllByTestId('notification-list');
    await waitFor(() => expect(within(page).getAllByTestId('notification-entry')).toHaveLength(2));
    expect(backend.calls).toEqual({ list: 1, older: 0, count: 1 });

    const [first] = within(panel).getAllByTestId('notification-entry');
    await user.click(within(first).getByRole('button', { name: /^Mark as read/ }));

    await waitFor(() => expect(within(page).getAllByText('Read')).toHaveLength(1));
    expect(within(panel).getAllByText('Read')).toHaveLength(1);
  });
});

describe('NotificationList refresh', () => {
  const setVisibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
  };
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    vi.useRealTimers();
  });

  it('reads the shown list again every 30 seconds while the tab is visible', async () => {
    backend.entries = sampleNotifications(1);
    renderList();
    await tick(0);
    expect(backend.calls.list).toBe(1);

    backend.entries.unshift(sampleNotification(0, { text: 'Newcomer mentioned you' }));
    await tick(29_999);
    expect(backend.calls.list).toBe(1);
    await tick(1);
    expect(backend.calls.list).toBe(2);
    expect(screen.getByRole('link', { name: 'Newcomer mentioned you' })).toBeInTheDocument();
  });

  it('makes no request while the tab is hidden and reads again when it returns', async () => {
    backend.entries = sampleNotifications(1);
    renderList();
    await tick(0);
    api.get.mockClear();

    setVisibility('hidden');
    await tick(90_000);
    expect(api.get).not.toHaveBeenCalled();

    setVisibility('visible');
    await tick(0);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith('/users/me/notifications?pageSize=20', {
      signal: expect.any(AbortSignal),
    });
  });

  it('refreshes the list and the count each time it is opened', async () => {
    backend.entries = sampleNotifications(1);
    const first = renderList();
    await tick(0);
    first.unmount();
    expect(backend.calls).toEqual({ list: 1, older: 0, count: 1 });

    renderList();
    await tick(0);
    expect(backend.calls).toEqual({ list: 2, older: 0, count: 2 });
  });
});
