import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes, useNavigate } from 'react-router';

const listMembers = vi.hoisted(() => vi.fn());
const listDiscussions = vi.hoisted(() => vi.fn());

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'u1', username: 'ada', email: 'ada@example.com' } }),
}));
vi.mock('@/services/projects', () => ({
  projectsService: { listMembers: (...args: unknown[]) => listMembers(...args) },
}));
vi.mock('@/services/discussions', () => ({
  discussionsService: { list: (...args: unknown[]) => listDiscussions(...args) },
}));
vi.mock('@/services/realtime', () => ({ realtimeService: { on: () => () => {} } }));
vi.mock('@/components/discussion/MentionToasts', () => ({ MentionToasts: () => null }));

import { DiscussionProvider, useDiscussions } from '@/components/discussion/DiscussionProvider';
import { NotificationThreadOpener } from './NotificationThreadOpener';

const thread = (projectId: string, intentId: string, discussionId: string) => ({
  notificationThread: { projectId, intentId, discussionId },
});

const destinations: Record<string, { to: string; state?: unknown }> = {
  'thread d1 of i1': { to: '/space/p1/intent/i1', state: thread('p1', 'i1', 'd1') },
  'thread d2 of i1': { to: '/space/p1/intent/i1', state: thread('p1', 'i1', 'd2') },
  'thread gone of i1': { to: '/space/p1/intent/i1', state: thread('p1', 'i1', 'gone') },
  'i1 without a thread': { to: '/space/p1/intent/i1' },
  'i1 with the thread of i2': { to: '/space/p1/intent/i1', state: thread('p1', 'i2', 'd1') },
  'i1 with the thread of another space': {
    to: '/space/p1/intent/i1',
    state: thread('p9', 'i1', 'd1'),
  },
  'i1 with a broken thread': {
    to: '/space/p1/intent/i1',
    state: { notificationThread: { projectId: 'p1', intentId: 'i1', discussionId: 7 } },
  },
  'i1 with other state': { to: '/space/p1/intent/i1', state: 'd1' },
};

function Shell() {
  const navigate = useNavigate();
  const discussions = useDiscussions();
  return (
    <>
      <NotificationThreadOpener />
      {Object.entries(destinations).map(([name, { to, state }]) => (
        <button key={name} onClick={() => navigate(to, { state })}>
          {name}
        </button>
      ))}
      <button onClick={() => discussions?.close()}>close thread</button>
      <button onClick={() => void discussions?.reloadDiscussions()}>reload threads</button>
      <output data-testid="thread">
        {discussions?.isOpen
          ? (discussions.activeDiscussion?.id ?? discussions.error ?? 'loading')
          : 'closed'}
      </output>
      <Outlet />
    </>
  );
}

function renderShell(path: string, state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: path, state }]}>
      <Routes>
        <Route
          element={
            <DiscussionProvider>
              <Shell />
            </DiscussionProvider>
          }
        >
          <Route path="/dashboard" element={null} />
          <Route path="/space/:projectId/intent/:intentId" element={null} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const shownThread = () => screen.getByTestId('thread').textContent;
const go = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(screen.getByRole('button', { name }));
const settle = () => act(async () => {});

beforeEach(() => {
  listMembers.mockReset().mockResolvedValue([]);
  listDiscussions
    .mockReset()
    .mockImplementation(async (scope: { intentId: string }) =>
      scope.intentId === 'i1' ? [{ id: 'd1' }, { id: 'd2' }] : [{ id: 'd0' }],
    );
});

describe('NotificationThreadOpener', () => {
  it('opens the thread after navigating from a page that has no intent', async () => {
    const user = userEvent.setup();
    renderShell('/dashboard');
    expect(shownThread()).toBe('closed');

    await go(user, 'thread d1 of i1');

    await waitFor(() => expect(shownThread()).toBe('d1'));
    expect(listDiscussions).toHaveBeenCalledWith({
      kind: 'intent',
      projectId: 'p1',
      intentId: 'i1',
    });
  });

  it('opens the thread after navigating from another intent', async () => {
    const user = userEvent.setup();
    renderShell('/space/p1/intent/i0');
    await settle();

    await go(user, 'thread d2 of i1');

    await waitFor(() => expect(shownThread()).toBe('d2'));
    await settle();
    expect(shownThread()).toBe('d2');
  });

  it('opens the thread when its intent is already shown', async () => {
    const user = userEvent.setup();
    renderShell('/space/p1/intent/i1');
    await settle();

    await go(user, 'thread d1 of i1');

    await waitFor(() => expect(shownThread()).toBe('d1'));
  });

  it('opens the thread when the page is loaded with the entry in its history state', async () => {
    renderShell('/space/p1/intent/i1', thread('p1', 'i1', 'd2'));

    await waitFor(() => expect(shownThread()).toBe('d2'));
  });

  it('opens a thread once per navigation: closing it or reloading the threads keeps it closed', async () => {
    const user = userEvent.setup();
    renderShell('/dashboard');
    await go(user, 'thread d1 of i1');
    await waitFor(() => expect(shownThread()).toBe('d1'));

    await go(user, 'close thread');
    await settle();
    expect(shownThread()).toBe('closed');
    await go(user, 'reload threads');
    await settle();
    expect(shownThread()).toBe('closed');

    // A second entry is a new navigation.
    await go(user, 'thread d2 of i1');
    await waitFor(() => expect(shownThread()).toBe('d2'));
  });

  it('says the discussion was not found when the thread is gone', async () => {
    const user = userEvent.setup();
    renderShell('/dashboard');

    await go(user, 'thread gone of i1');

    await waitFor(() => expect(shownThread()).toBe('Discussion not found'));
  });

  it.each([
    'i1 without a thread',
    'i1 with the thread of i2',
    'i1 with the thread of another space',
    'i1 with a broken thread',
    'i1 with other state',
  ])('opens nothing on %s', async (name) => {
    const user = userEvent.setup();
    renderShell('/dashboard');

    await go(user, name);
    await settle();
    await settle();

    expect(shownThread()).toBe('closed');
  });

  it('renders nothing and does nothing where no discussion provider is mounted', () => {
    expect(() =>
      render(
        <MemoryRouter
          initialEntries={[{ pathname: '/space/p1/intent/i1', state: thread('p1', 'i1', 'd1') }]}
        >
          <NotificationThreadOpener />
        </MemoryRouter>,
      ),
    ).not.toThrow();
    expect(listDiscussions).not.toHaveBeenCalled();
  });
});
