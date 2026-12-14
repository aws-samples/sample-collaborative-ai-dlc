import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Fragment, StrictMode, useCallback, useState } from 'react';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes, useLocation, useParams } from 'react-router';
import type { Discussion, DiscussionScope } from '@/services/discussions';

// A jump from a mention toast must bring the Discuss tab forward even when the
// thread is already open behind another activity-panel tab. Exercised through
// the real router, provider, toast and panels; only the network edges, the
// intent context and the thread body are replaced.

const listDiscussions = vi.hoisted(() => vi.fn());
const realtimeHandlers = vi.hoisted(
  () => new Map<string, (data: Record<string, unknown>) => void>(),
);
// What the intent page asked of its activity panel: above 0 once a document
// was opened in Preview.
const intentRequests = vi.hoisted(() => ({ previewSeq: 0 }));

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

vi.mock('@/services/agents', () => ({
  agentsService: { getCurrentExecution: async () => ({ status: 'IDLE' }) },
}));

vi.mock('@/services/timelineEvents', () => ({
  timelineEventsService: { list: async () => [] },
}));

vi.mock('@/contexts/IntentContext', () => ({
  INTENT_OUTPUT_KEY: 'intent',
  useIntent: () => ({
    detail: { intent: { id: 'intent-1' }, events: [] },
    stageRows: [],
    agentFocus: null,
    previewSeq: intentRequests.previewSeq,
    outputBuffers: new Map(),
    outputRows: new Map(),
    outputVersion: 1,
    stageNameOf: (key: string) => key,
    ensureOutputs: vi.fn(),
    outputPaneStatus: () => 'seeded',
  }),
}));

// The thread body talks to the collaboration server; what matters here is
// whether the panel displays it, and for which thread.
vi.mock('@/components/discussion/DiscussionPanel', async () => {
  const { useDiscussions } = await import('@/components/discussion/DiscussionProvider');
  return {
    DiscussionPanel: () => (
      <div data-testid="thread-panel">{useDiscussions()?.activeDiscussion?.id ?? 'loading'}</div>
    ),
  };
});
vi.mock('@/components/discussion/DiscussionsTab', () => ({
  DiscussionsTab: () => <div data-testid="thread-list" />,
}));

import { DiscussionProvider } from '@/components/discussion';
import { ActivityPanel } from './ActivityPanel';
import { IntentActivityPanel } from './IntentActivityPanel';

const thread = (id: string, rootId: string, entityType: Discussion['entityType']): Discussion => ({
  id,
  title: null,
  entityType,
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

const threadsByRoot: Record<string, Discussion[]> = {
  'intent-1': [thread('disc-1', 'intent-1', 'intent')],
  'sprint-9': [thread('disc-s', 'sprint-9', 'sprint')],
};

const INTENT_1 = '/space/project-1/intent/intent-1';
const SPRINT_9 = '/space/project-1/sprint/sprint-9';

// Mirrors AppShell: the provider wraps both the routed page and the panel, and
// intent routes get the intent panel while sprint routes get the sprint one.
// The panel can be hidden, which unmounts it, and a thread that opens shows it.
function Shell() {
  const { intentId, sprintId } = useParams<{ intentId: string; sprintId: string }>();
  const location = useLocation();
  const [panelShown, setPanelShown] = useState(true);
  const showPanel = useCallback(() => setPanelShown(true), []);
  const panel = intentId ? (
    <IntentActivityPanel onClose={() => {}} />
  ) : (
    <ActivityPanel sprintId={sprintId} onClose={() => {}} />
  );
  return (
    <DiscussionProvider onDiscussionOpen={showPanel}>
      <span data-testid="path">{location.pathname}</span>
      <button onClick={() => setPanelShown(false)}>Hide activity</button>
      <Outlet />
      {panelShown && panel}
    </DiscussionProvider>
  );
}

function renderAt(path: string, Mode: typeof Fragment | typeof StrictMode = Fragment) {
  return render(
    <Mode>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Shell />}>
            <Route path="/space/:projectId/intent/:intentId" element={<p>intent</p>} />
            <Route path="/space/:projectId/intent/:intentId/compose" element={<p>compose</p>} />
            <Route path="/space/:projectId/sprint/:sprintId" element={<p>sprint</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </Mode>,
  );
}

const intentMention = (messageId: string) => ({
  action: 'notification',
  type: 'discussion.mention',
  sprintId: 'intent-1',
  discussionId: 'disc-1',
  messageId,
  byName: 'Ada',
  excerpt: 'ping @me',
  entityType: 'intent',
  entityId: 'intent-1',
  projectId: 'project-1',
  intentId: 'intent-1',
});

// A sprint thread's mention carries no location.
const sprintMention = (messageId: string) => ({
  action: 'notification',
  type: 'discussion.mention',
  sprintId: 'sprint-9',
  discussionId: 'disc-s',
  messageId,
  byName: 'Ada',
  excerpt: 'ping @me',
});

const deliver = (payload: Record<string, unknown>) => {
  act(() => {
    realtimeHandlers.get('notification')!(payload);
  });
};

const toasts = () => screen.queryAllByTestId('mention-toast');
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const selected = (name: RegExp) => tab(name).getAttribute('aria-selected') === 'true';

const user = userEvent.setup();
const clickJump = () => user.click(within(toasts()[0]).getByTestId('mention-toast-jump-button'));

const expectThreadDisplayed = async (discussionId: string) => {
  await waitFor(() => expect(screen.getByTestId('thread-panel')).toHaveTextContent(discussionId));
  expect(selected(/Discuss/)).toBe(true);
};

// Opens the thread through a first jump, then hides it behind another tab.
const openThreadThenSwitchTo = async (
  mention: Record<string, unknown>,
  discussionId: string,
  otherTab: RegExp,
) => {
  deliver(mention);
  await clickJump();
  await expectThreadDisplayed(discussionId);
  await waitFor(() => expect(toasts()).toHaveLength(0));

  await user.click(tab(otherTab));
  expect(selected(otherTab)).toBe(true);
  expect(screen.queryByTestId('thread-panel')).not.toBeInTheDocument();
};

beforeEach(() => {
  realtimeHandlers.clear();
  intentRequests.previewSeq = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  listDiscussions
    .mockReset()
    .mockImplementation(async (scope: DiscussionScope) => threadsByRoot[rootOf(scope)] ?? []);
});

describe('jump to a thread that is already open behind another activity-panel tab', () => {
  it('brings the Discuss tab forward on the intent page and only then removes the toast', async () => {
    renderAt(INTENT_1);
    await openThreadThenSwitchTo(intentMention('dm-1'), 'disc-1', /Timeline/);

    deliver(intentMention('dm-2'));
    await clickJump();

    await expectThreadDisplayed('disc-1');
    expect(selected(/Timeline/)).toBe(false);
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(screen.getByTestId('path')).toHaveTextContent(INTENT_1);
  });

  it('brings the Discuss tab forward from the Agent tab on a sub-page of the intent', async () => {
    renderAt(`${INTENT_1}/compose`);
    await openThreadThenSwitchTo(intentMention('dm-1'), 'disc-1', /Agent/);

    deliver(intentMention('dm-2'));
    await clickJump();

    await expectThreadDisplayed('disc-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(screen.getByTestId('path')).toHaveTextContent(`${INTENT_1}/compose`);
  });

  it('brings the Discuss tab forward on every later jump, not just the first', async () => {
    renderAt(INTENT_1);
    await openThreadThenSwitchTo(intentMention('dm-1'), 'disc-1', /Timeline/);

    for (const [messageId, otherTab] of [
      ['dm-2', /Agent/],
      ['dm-3', /Timeline/],
    ] as const) {
      deliver(intentMention(messageId));
      await clickJump();
      await expectThreadDisplayed('disc-1');
      await waitFor(() => expect(toasts()).toHaveLength(0));
      await user.click(tab(otherTab));
      expect(selected(/Discuss/)).toBe(false);
    }
  });

  it('brings the Discuss tab forward on the sprint page for a notification without a location', async () => {
    renderAt(SPRINT_9);
    await openThreadThenSwitchTo(sprintMention('dm-1'), 'disc-s', /Agent/);

    deliver(sprintMention('dm-2'));
    await clickJump();

    await expectThreadDisplayed('disc-s');
    await waitFor(() => expect(toasts()).toHaveLength(0));
    expect(screen.getByTestId('path')).toHaveTextContent(SPRINT_9);
  });

  it('leaves the tab alone and keeps the toast with the error when the jump fails', async () => {
    renderAt(INTENT_1);
    await openThreadThenSwitchTo(intentMention('dm-1'), 'disc-1', /Timeline/);

    deliver(intentMention('dm-2'));
    listDiscussions.mockRejectedValue(new Error('network down'));
    await clickJump();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the thread');
    expect(selected(/Timeline/)).toBe(true);
    expect(screen.queryByTestId('thread-panel')).not.toBeInTheDocument();
    expect(toasts()).toHaveLength(1);
  });
});

// A panel that mounts takes up what was asked of it before it was hidden, a
// document in Preview for one. The jump is the newer request. As the app runs
// in production and under StrictMode, which mounts every effect twice.
describe.each([
  ['', Fragment],
  [' under StrictMode', StrictMode],
])('jump to a thread while the activity panel is hidden%s', (_mode, Mode) => {
  it('shows the thread instead of the document that was in Preview', async () => {
    intentRequests.previewSeq = 1;
    renderAt(INTENT_1, Mode);
    expect(selected(/Preview/)).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Hide activity' }));
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();

    deliver(intentMention('dm-1'));
    await clickJump();

    await expectThreadDisplayed('disc-1');
    await waitFor(() => expect(toasts()).toHaveLength(0));
  });
});
