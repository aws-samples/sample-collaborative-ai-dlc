import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  Route,
  RouterProvider,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router';
import type { NavigateFunction } from 'react-router';
import { UnsavedChangesGuard, useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import type { Discussion, DiscussionScope } from '@/services/discussions';

// Jump to thread from a mention toast, exercised through the real router, the
// real provider and the real toast. Only the network edges are replaced.

const listDiscussions = vi.hoisted(() => vi.fn());
const realtimeHandlers = vi.hoisted(
  () => new Map<string, (data: Record<string, unknown>) => void>(),
);

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'me', email: 'me@example.com', displayName: 'Me' } }),
}));

vi.mock('@/services/projects', () => ({
  projectsService: { listMembers: async () => [] },
}));

vi.mock('@/services/discussions', () => ({
  discussionsService: { list: (...args: unknown[]) => listDiscussions(...args) },
}));

vi.mock('@/services/realtime', () => ({
  realtimeService: {
    on: (type: string, handler: (data: Record<string, unknown>) => void) => {
      realtimeHandlers.set(type, handler);
      return () => {
        if (realtimeHandlers.get(type) === handler) realtimeHandlers.delete(type);
      };
    },
  },
}));

import { DiscussionProvider, useDiscussions } from './DiscussionProvider';

const thread = (id: string, rootId: string): Discussion => ({
  id,
  title: null,
  entityType: 'intent',
  entityId: rootId,
  entityTitle: `Thread ${id}`,
  sprintId: rootId,
  status: 'open',
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'author',
  createdByName: 'Author',
  lastMessageAt: '2026-01-01T00:00:00.000Z',
});

const rootOf = (scope: DiscussionScope) =>
  scope.kind === 'intent' ? scope.intentId : scope.sprintId;

// Threads the mocked list request answers with, per sprint or intent.
let threadsByRoot: Record<string, Discussion[]>;

const INTENT_1 = '/space/project-1/intent/intent-1';
const INTENT_2 = '/space/project-1/intent/intent-2';

// What a user would see: the route, the open thread, and every (route, thread)
// pair that was ever rendered — a thread must never show on a foreign route.
const rendered: string[] = [];
let go: NavigateFunction;
const onDiscussionOpen = vi.fn();

function Probe() {
  const ctx = useDiscussions()!;
  const location = useLocation();
  go = useNavigate();
  rendered.push(`${location.pathname}|${ctx.activeDiscussion?.id ?? '-'}`);
  return (
    <div>
      <span data-testid="path">{`${location.pathname}${location.search}${location.hash}`}</span>
      <span data-testid="thread">{ctx.activeDiscussion?.id ?? 'none'}</span>
      <span data-testid="open">{String(ctx.isOpen)}</span>
      <span data-testid="highlight">{ctx.highlightMessageId ?? 'none'}</span>
      <span data-testid="error">{ctx.error ?? 'none'}</span>
      <span data-testid="jump-seq">{ctx.jumpSeq}</span>
      <button type="button" onClick={() => ctx.openDiscussionById('disc-other')}>
        open other thread
      </button>
    </div>
  );
}

// Mirrors App.tsx: the provider sits in the layout route, pages render below.
function Shell() {
  return (
    <DiscussionProvider onDiscussionOpen={onDiscussionOpen}>
      <Probe />
      <Outlet />
    </DiscussionProvider>
  );
}

// A settings page holding input that is not saved yet, as SecretField does.
function UnsavedForm() {
  useUnsavedChangesGuard(true);
  return <p>settings</p>;
}

const routes = (
  <Routes>
    <Route element={<Shell />}>
      <Route path="/dashboard" element={<p>dashboard</p>} />
      <Route path="/space/:projectId" element={<p>project</p>} />
      <Route path="/space/:projectId/settings" element={<UnsavedForm />} />
      <Route path="/space/:projectId/intent/:intentId" element={<p>intent</p>} />
      <Route path="/space/:projectId/intent/:intentId/compose" element={<p>compose</p>} />
      <Route path="/space/:projectId/intent/:intentId/graph" element={<p>graph</p>} />
      <Route path="/space/:projectId/sprint/:sprintId" element={<p>sprint</p>} />
    </Route>
  </Routes>
);

function renderAt(path: string) {
  return render(<MemoryRouter initialEntries={[path]}>{routes}</MemoryRouter>);
}

// As App.tsx mounts the shell: in a data router, inside the guard that asks
// before a route change discards unsaved input.
function renderGuardedAt(path: string) {
  const router = createMemoryRouter(
    [{ path: '*', element: <UnsavedChangesGuard>{routes}</UnsavedChangesGuard> }],
    { initialEntries: [path] },
  );
  return render(<RouterProvider router={router} />);
}

const mention = (overrides: Record<string, unknown> = {}) => ({
  action: 'notification',
  type: 'discussion.mention',
  sprintId: 'intent-1',
  discussionId: 'disc-1',
  messageId: 'dm-1',
  byName: 'Ada',
  excerpt: 'ping @me',
  entityType: 'intent',
  entityId: 'intent-1',
  projectId: 'project-1',
  intentId: 'intent-1',
  ...overrides,
});

// The mention as an older backend (or a sprint thread) sends it: no location.
const mentionWithoutLocation = (overrides: Record<string, unknown> = {}) => {
  const { projectId: _projectId, intentId: _intentId, ...rest } = mention(overrides);
  return rest;
};

const deliver = (payload: Record<string, unknown>) => {
  act(() => {
    realtimeHandlers.get('notification')!(payload);
  });
};

const navigateTo = (to: string | number) => {
  act(() => {
    if (typeof to === 'number') go(to);
    else go(to);
  });
};

const toasts = () => screen.queryAllByTestId('mention-toast');
const jumpButton = (index = 0) => within(toasts()[index]).getByTestId('mention-toast-jump-button');
const clickJump = (index = 0) => fireEvent.click(jumpButton(index));
const clickDismiss = (index = 0) =>
  fireEvent.click(within(toasts()[index]).getByTestId('mention-toast-dismiss-button'));
// A lookup the test answers by hand, so a jump can be caught while it waits.
const holdLookup = () => {
  let answer!: (threads: Discussion[]) => void;
  listDiscussions.mockImplementation(
    () =>
      new Promise<Discussion[]>((resolve) => {
        answer = resolve;
      }),
  );
  return (threads: Discussion[]) =>
    act(async () => {
      answer(threads);
    });
};
const path = () => screen.getByTestId('path').textContent;
const openThread = () => screen.getByTestId('thread').textContent;
const highlight = () => screen.getByTestId('highlight').textContent;

const expectOpened = async (route: string, discussionId: string, messageId: string) => {
  await waitFor(() => expect(openThread()).toBe(discussionId));
  expect(path()).toBe(route);
  expect(screen.getByTestId('open')).toHaveTextContent('true');
  expect(highlight()).toBe(messageId);
};

beforeEach(() => {
  rendered.length = 0;
  realtimeHandlers.clear();
  onDiscussionOpen.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  threadsByRoot = {
    'intent-1': [thread('disc-1', 'intent-1'), thread('disc-1b', 'intent-1')],
    'intent-2': [thread('disc-2', 'intent-2'), thread('disc-other', 'intent-2')],
    'sprint-9': [thread('disc-s', 'sprint-9')],
  };
  listDiscussions
    .mockReset()
    .mockImplementation(async (scope: DiscussionScope) => threadsByRoot[rootOf(scope)] ?? []);
});

describe('jump to thread from a mention notification', () => {
  it('navigates from a page without an intent, opens the thread and removes the toast', async () => {
    renderAt(INTENT_1);
    deliver(mention());
    navigateTo('/dashboard');
    expect(toasts()).toHaveLength(1);
    listDiscussions.mockClear();

    clickJump();

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(onDiscussionOpen).toHaveBeenCalledTimes(1);
    // The authorized list request for the target intent is what found the thread.
    expect(listDiscussions).toHaveBeenCalledWith({
      kind: 'intent',
      projectId: 'project-1',
      intentId: 'intent-1',
    });
    expect(rendered).not.toContain('/dashboard|disc-1');
  });

  it('adds one history entry, so Back returns to the page the user came from', async () => {
    renderAt('/space/project-1');
    navigateTo(INTENT_1);
    deliver(mention());
    navigateTo('/dashboard');

    clickJump();
    await expectOpened(INTENT_1, 'disc-1', 'dm-1');

    navigateTo(-1);
    await waitFor(() => expect(path()).toBe('/dashboard'));
    expect(openThread()).toBe('none');
    expect(screen.getByTestId('open')).toHaveTextContent('false');
  });

  it('navigates from another intent and never shows either thread on the wrong route', async () => {
    renderAt(INTENT_2);
    fireEvent.click(screen.getByRole('button', { name: 'open other thread' }));
    await waitFor(() => expect(openThread()).toBe('disc-other'));
    deliver(mention());

    clickJump();

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(rendered).not.toContain(`${INTENT_2}|disc-1`);
    expect(rendered).not.toContain(`${INTENT_1}|disc-other`);
  });

  it('navigates from a sprint page', async () => {
    renderAt('/space/project-1/sprint/sprint-9');
    deliver(mention());

    clickJump();

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    expect(rendered).not.toContain('/space/project-1/sprint/sprint-9|disc-1');
  });

  it.each([
    ['the intent page', INTENT_1],
    ['a sub-page of the intent', `${INTENT_1}/compose`],
    ['another sub-page of the intent', `${INTENT_1}/graph`],
  ])('opens in place, without changing the route, on %s', async (_name, route) => {
    renderAt('/dashboard');
    navigateTo(route);
    deliver(mention());

    clickJump();

    await expectOpened(route, 'disc-1', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    // Still one step away from the dashboard: no history entry was added.
    navigateTo(-1);
    await waitFor(() => expect(path()).toBe('/dashboard'));
  });

  it('replaces a different thread already open on the same intent', async () => {
    renderAt(INTENT_1);
    deliver(mention({ discussionId: 'disc-1b', messageId: 'dm-b' }));
    clickJump();
    await expectOpened(INTENT_1, 'disc-1b', 'dm-b');
    rendered.length = 0;

    deliver(mention());
    clickJump();

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    // The first thread is closed before the next one opens, so the panel
    // starts the new thread from a clean state.
    expect(rendered.indexOf(`${INTENT_1}|-`)).toBeGreaterThan(-1);
    expect(rendered.indexOf(`${INTENT_1}|-`)).toBeLessThan(rendered.indexOf(`${INTENT_1}|disc-1`));
  });

  it('lets the last click win when a second toast is clicked during a pending jump', async () => {
    renderAt(INTENT_1);
    deliver(mention());
    deliver(
      mention({
        sprintId: 'intent-2',
        intentId: 'intent-2',
        discussionId: 'disc-2',
        messageId: 'dm-2',
        byName: 'Grace',
      }),
    );
    navigateTo('/dashboard');
    let releaseFirst!: (threads: Discussion[]) => void;
    listDiscussions.mockImplementation((scope: DiscussionScope) =>
      rootOf(scope) === 'intent-1'
        ? new Promise<Discussion[]>((resolve) => {
            releaseFirst = resolve;
          })
        : Promise.resolve(threadsByRoot[rootOf(scope)] ?? []),
    );

    clickJump(0);
    clickJump(1);
    await expectOpened(INTENT_2, 'disc-2', 'dm-2');
    await waitFor(() => expect(toasts()).toHaveLength(1));

    // The first jump's request answers late: it must not take the user away.
    await act(async () => {
      releaseFirst(threadsByRoot['intent-1']);
    });

    expect(path()).toBe(INTENT_2);
    expect(openThread()).toBe('disc-2');
    expect(rendered.some((entry) => entry.endsWith('|disc-1'))).toBe(false);
    // The overtaken toast is neither removed nor in error: it can be used again.
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toHaveTextContent('Ada mentioned you');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(toasts()[0]).getByTestId('mention-toast-jump-button')).toHaveAttribute(
      'aria-busy',
      'false',
    );
  });

  it('does not change the page when its notification is dismissed during the lookup', async () => {
    renderAt(INTENT_1);
    deliver(mention());
    navigateTo('/dashboard');
    const answerLookup = holdLookup();

    clickJump();
    clickDismiss();
    expect(toasts()).toHaveLength(0);
    await answerLookup(threadsByRoot['intent-1']);

    expect(path()).toBe('/dashboard');
    expect(openThread()).toBe('none');
    expect(onDiscussionOpen).not.toHaveBeenCalled();
  });

  it('finishes when another notification is dismissed during the lookup', async () => {
    renderAt(INTENT_1);
    deliver(mention());
    deliver(mention({ messageId: 'dm-2', byName: 'Grace' }));
    navigateTo('/dashboard');
    const answerLookup = holdLookup();

    clickJump(0);
    clickDismiss(1);
    await answerLookup(threadsByRoot['intent-1']);

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });

  it('closes the open thread when the user moves to another intent, keeps it on sub-pages', async () => {
    renderAt(INTENT_1);
    deliver(mention());
    clickJump();
    await expectOpened(INTENT_1, 'disc-1', 'dm-1');

    navigateTo(`${INTENT_1}/compose`);
    expect(openThread()).toBe('disc-1');

    navigateTo(INTENT_2);
    expect(openThread()).toBe('none');
    expect(screen.getByTestId('open')).toHaveTextContent('false');
    expect(rendered).not.toContain(`${INTENT_2}|disc-1`);
  });

  it('encodes each id as one path segment of the fixed intent route', async () => {
    const projectId = 'proj/../admin';
    const intentId = 'a b?x=1#frag';
    threadsByRoot[intentId] = [thread('disc-odd', intentId)];
    renderAt(INTENT_1);
    deliver(mention({ sprintId: intentId, projectId, intentId, discussionId: 'disc-odd' }));
    navigateTo('/dashboard');

    clickJump();

    await waitFor(() => expect(openThread()).toBe('disc-odd'));
    expect(path()).toBe('/space/proj%2F..%2Fadmin/intent/a%20b%3Fx%3D1%23frag');
    expect(listDiscussions).toHaveBeenCalledWith({ kind: 'intent', projectId, intentId });
  });
});

describe('jump from a page with unsaved changes', () => {
  const SETTINGS = '/space/project-1/settings';

  it('opens the thread once the user discards the changes', async () => {
    renderGuardedAt(SETTINGS);
    deliver(mention());

    clickJump();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });

  it('ends when the user keeps editing, and opens nothing on a later visit to the intent', async () => {
    renderGuardedAt(SETTINGS);
    deliver(mention());

    clickJump();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));

    // Neither opened nor failed: the notification is back to normal.
    await waitFor(() => expect(jumpButton()).toHaveAttribute('aria-busy', 'false'));
    expect(path()).toBe(SETTINGS);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // The user reaches the intent another way: the old jump must not finish there.
    navigateTo(INTENT_1);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(path()).toBe(INTENT_1));
    await act(async () => {});
    expect(openThread()).toBe('none');
    expect(toasts()).toHaveLength(1);

    clickJump();
    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
  });
});

describe('jump failures', () => {
  it('does not navigate and shows the error when the user may not read the intent', async () => {
    renderAt(INTENT_1);
    deliver(mention({ sprintId: 'intent-2', intentId: 'intent-2', discussionId: 'disc-2' }));
    navigateTo('/dashboard');
    listDiscussions.mockRejectedValue(new Error('403 Forbidden'));

    clickJump();

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Could not open the thread$/);
    expect(path()).toBe('/dashboard');
    expect(openThread()).toBe('none');
    expect(toasts()).toHaveLength(1);
    expect(onDiscussionOpen).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  it('does not navigate when the thread no longer exists, and opens it on a later retry', async () => {
    renderAt(INTENT_1);
    deliver(mention({ discussionId: 'disc-new' }));
    navigateTo('/dashboard');

    clickJump();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(path()).toBe('/dashboard');

    threadsByRoot['intent-1'].push(thread('disc-new', 'intent-1'));
    clickJump();

    await expectOpened(INTENT_1, 'disc-new', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });

  it('keeps the user on the intent page with the error when opening fails in place', async () => {
    renderAt(INTENT_1);
    deliver(mention());
    listDiscussions.mockRejectedValue(new Error('network down'));

    clickJump();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the thread');
    expect(path()).toBe(INTENT_1);
    expect(openThread()).toBe('none');
    // The failure belongs to the toast: the panel shows no error of its own.
    expect(screen.getByTestId('error')).toHaveTextContent('none');
  });
});

describe('notification without a location', () => {
  it('opens the thread as before on the page of the same intent', async () => {
    renderAt(INTENT_1);
    deliver(mentionWithoutLocation());

    clickJump();

    await expectOpened(INTENT_1, 'disc-1', 'dm-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });

  it('opens a sprint thread as before on the page of the same sprint', async () => {
    const sprintPage = '/space/project-1/sprint/sprint-9';
    renderAt(sprintPage);
    deliver(
      mentionWithoutLocation({
        sprintId: 'sprint-9',
        discussionId: 'disc-s',
        entityType: 'sprint',
        entityId: 'sprint-9',
      }),
    );
    listDiscussions.mockClear();

    clickJump();

    await expectOpened(sprintPage, 'disc-s', 'dm-1');
    expect(listDiscussions).toHaveBeenCalledWith({ kind: 'sprint', sprintId: 'sprint-9' });
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });

  it.each([
    ['a page without an intent', '/dashboard'],
    ['another intent', INTENT_2],
    ['a sprint page', '/space/project-1/sprint/sprint-9'],
  ])('does not navigate and shows the error on %s', async (_name, route) => {
    renderAt(INTENT_1);
    deliver(mentionWithoutLocation());
    navigateTo(route);
    listDiscussions.mockClear();

    clickJump();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the thread');
    expect(path()).toBe(route);
    expect(openThread()).toBe('none');
    expect(toasts()).toHaveLength(1);
    expect(rendered.some((entry) => entry.endsWith('|disc-1'))).toBe(false);
    // Nothing is looked up on a page the thread does not belong to.
    expect(listDiscussions).not.toHaveBeenCalled();
  });

  it.each([
    ['a number', { projectId: 42 }],
    ['an object', { intentId: { id: 'intent-1' } }],
    ['an empty string', { projectId: '' }],
  ])('treats a location field that is %s as no location', async (_name, bad) => {
    renderAt(INTENT_1);
    deliver(mention(bad));
    navigateTo('/dashboard');

    clickJump();

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(path()).toBe('/dashboard');
  });
});

describe('mention toasts and other ways to open a thread', () => {
  it('shows at most three toasts and ignores other notifications', () => {
    renderAt(INTENT_1);
    deliver({ action: 'notification', type: 'something.else', messageId: 'x' });
    expect(toasts()).toHaveLength(0);

    for (const n of [1, 2, 3, 4]) deliver(mention({ messageId: `dm-${n}`, byName: `User ${n}` }));

    expect(toasts()).toHaveLength(3);
    expect(toasts()[0]).toHaveTextContent('User 2 mentioned you');
    expect(toasts()[2]).toHaveTextContent('User 4 mentioned you');
  });

  it('signals every shown jump, even to the thread already open, and nothing else', async () => {
    const jumpSeq = () => Number(screen.getByTestId('jump-seq').textContent);
    renderAt(INTENT_2);
    fireEvent.click(screen.getByRole('button', { name: 'open other thread' }));
    await waitFor(() => expect(openThread()).toBe('disc-other'));
    expect(jumpSeq()).toBe(0);

    const toOpenThread = { sprintId: 'intent-2', intentId: 'intent-2', discussionId: 'disc-other' };
    // The thread is open throughout, so the highlight is what marks each jump.
    deliver(mention({ ...toOpenThread, messageId: 'dm-a' }));
    clickJump();
    await waitFor(() => expect(highlight()).toBe('dm-a'));
    await expectOpened(INTENT_2, 'disc-other', 'dm-a');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(jumpSeq()).toBe(1);

    deliver(mention({ ...toOpenThread, messageId: 'dm-b' }));
    clickJump();
    await waitFor(() => expect(highlight()).toBe('dm-b'));
    await expectOpened(INTENT_2, 'disc-other', 'dm-b');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(jumpSeq()).toBe(2);

    // A jump that fails shows nothing, so it signals nothing.
    deliver(mention({ ...toOpenThread, messageId: 'dm-c' }));
    listDiscussions.mockRejectedValueOnce(new Error('network down'));
    clickJump();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(jumpSeq()).toBe(2);
  });

  it('opens a thread by id without any highlight, and drops a highlight left by a jump', async () => {
    renderAt(INTENT_2);
    fireEvent.click(screen.getByRole('button', { name: 'open other thread' }));
    await waitFor(() => expect(openThread()).toBe('disc-other'));
    expect(highlight()).toBe('none');

    deliver(
      mention({
        sprintId: 'intent-2',
        intentId: 'intent-2',
        discussionId: 'disc-2',
        messageId: 'dm-2',
      }),
    );
    clickJump();
    await expectOpened(INTENT_2, 'disc-2', 'dm-2');

    fireEvent.click(screen.getByRole('button', { name: 'open other thread' }));
    await waitFor(() => expect(openThread()).toBe('disc-other'));
    expect(highlight()).toBe('none');
  });
});
