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

// The link of a mention or reply entry: the intent, with the thread in the
// `discussion` parameter.
const destinations: Record<string, string> = {
  'thread d1 of i1': '/space/p1/intent/i1?discussion=d1',
  'thread d2 of i1': '/space/p1/intent/i1?discussion=d2',
  'thread gone of i1': '/space/p1/intent/i1?discussion=gone',
  'i1 without a thread': '/space/p1/intent/i1',
  'i1 with an empty thread': '/space/p1/intent/i1?discussion=',
  'i1 with another parameter': '/space/p1/intent/i1?gate=d1',
  'a page without an intent': '/dashboard?discussion=d1',
};

function Shell() {
  const navigate = useNavigate();
  const discussions = useDiscussions();
  return (
    <>
      <NotificationThreadOpener />
      {Object.entries(destinations).map(([name, to]) => (
        <button key={name} onClick={() => navigate(to)}>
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

function renderShell(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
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

  it('opens the thread when the page is loaded at the link of the entry', async () => {
    renderShell('/space/p1/intent/i1?discussion=d2');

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
    'i1 with an empty thread',
    'i1 with another parameter',
    'a page without an intent',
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
        <MemoryRouter initialEntries={['/space/p1/intent/i1?discussion=d1']}>
          <NotificationThreadOpener />
        </MemoryRouter>,
      ),
    ).not.toThrow();
    expect(listDiscussions).not.toHaveBeenCalled();
  });
});
