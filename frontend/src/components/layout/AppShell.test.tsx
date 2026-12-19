import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router';

import {
  ACTIVITY_PANEL_OPEN_STORAGE_KEY,
  shouldActivityPanelDefaultOpen,
  shouldDefaultOpen,
} from './AppShell';

const shellTestState = vi.hoisted(() => ({
  panelsInline: true,
  onAgentFocus: null as null | (() => void),
  // What useIntentOptional answers: null off an intent page.
  intent: null as null | { stageRows: Array<{ state: string }>; detail: null },
  // What the shell asks the activity panel's resize to leave for the rest.
  activityReserveWidth: undefined as number | undefined,
  // What the panels' handles asked of the resize, by the panel's anchor:
  // "left:drag", "right:ArrowLeft", "right:reset".
  resizes: [] as string[],
  mediaListeners: [] as Array<(event: MediaQueryListEvent) => void>,
  sprintPipelineBarImported: vi.fn(),
  installNavIntent: vi.fn(),
  uninstallNavIntent: vi.fn(),
  notifyNavigation: vi.fn(),
  useIdleNext: vi.fn(),
  discussionList: vi.fn(),
  discussionGetOrCreate: vi.fn(),
  notificationToasts: { mounted: 0, unmounted: 0 },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: 'test-user', isPlatformAdmin: true }),
}));
vi.mock('@/lib/navIntent', () => ({
  installNavIntent: (...args: unknown[]) => {
    shellTestState.installNavIntent(...args);
    return shellTestState.uninstallNavIntent;
  },
}));
vi.mock('@/lib/routePrefetch', () => ({
  notifyNavigation: (...args: unknown[]) => shellTestState.notifyNavigation(...args),
}));
vi.mock('@/hooks/useIdleNext', () => ({
  useIdleNext: (...args: unknown[]) => shellTestState.useIdleNext(...args),
}));

const DESKTOP_WIDTH = 1280;
const MOBILE_WIDTH = 390;

// ---------------------------------------------------------------------------
// Unit tests for shouldDefaultOpen (pure function — no mocking needed)
// ---------------------------------------------------------------------------

describe('shouldDefaultOpen', () => {
  it('returns true for intent work root', () => {
    expect(shouldDefaultOpen('/space/p1/intent/i1')).toBe(true);
  });

  it('returns true for intent review sub-route', () => {
    expect(shouldDefaultOpen('/space/p1/intent/i1/review/ht-1')).toBe(true);
  });

  it('returns false for new intent creation', () => {
    expect(shouldDefaultOpen('/space/p1/intent/new')).toBe(false);
  });

  it('returns false for intent graph', () => {
    expect(shouldDefaultOpen('/space/p1/intent/i1/graph')).toBe(false);
  });

  it('returns false for intent audit', () => {
    expect(shouldDefaultOpen('/space/p1/intent/i1/audit')).toBe(false);
  });

  it('returns false for intent compose', () => {
    expect(shouldDefaultOpen('/space/p1/intent/i1/compose')).toBe(false);
  });

  it('returns false for intent observability', () => {
    expect(shouldDefaultOpen('/space/p1/intent/i1/observability')).toBe(false);
  });

  it('returns true for sprint routes', () => {
    expect(shouldDefaultOpen('/space/p1/sprint/s1')).toBe(true);
    expect(shouldDefaultOpen('/space/p1/sprint/s1/graph')).toBe(true);
  });

  it('returns false for top-level routes', () => {
    expect(shouldDefaultOpen('/dashboard')).toBe(false);
    expect(shouldDefaultOpen('/observability')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unit tests for shouldActivityPanelDefaultOpen (pure — viewport + persisted
// desktop preference + route)
// ---------------------------------------------------------------------------

describe('shouldActivityPanelDefaultOpen', () => {
  const route = '/space/p1/intent/i1';

  it('is closed below 1024px whatever the route or persisted preference says', () => {
    expect(shouldActivityPanelDefaultOpen({ width: 390, persisted: true, route })).toBe(false);
    expect(shouldActivityPanelDefaultOpen({ width: 1023, persisted: null, route })).toBe(false);
    expect(
      shouldActivityPanelDefaultOpen({
        width: 768,
        persisted: true,
        route: '/space/p1/sprint/s1',
      }),
    ).toBe(false);
  });

  it('follows the route default at 1024px and above when nothing is persisted', () => {
    expect(shouldActivityPanelDefaultOpen({ width: 1024, persisted: null, route })).toBe(true);
    expect(
      shouldActivityPanelDefaultOpen({
        width: 1440,
        persisted: undefined,
        route,
      }),
    ).toBe(true);
    expect(
      shouldActivityPanelDefaultOpen({
        width: 1440,
        persisted: null,
        route: `${route}/graph`,
      }),
    ).toBe(false);
  });

  it('lets the persisted desktop preference override the route default', () => {
    expect(shouldActivityPanelDefaultOpen({ width: 1440, persisted: false, route })).toBe(false);
    expect(
      shouldActivityPanelDefaultOpen({
        width: 1440,
        persisted: true,
        route: `${route}/graph`,
      }),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Integration: AppShell route-aware panel defaults
// ---------------------------------------------------------------------------

vi.mock('@/components/layout/AppSidebar', async () => {
  const router = await import('react-router');
  return {
    AppSidebar: ({
      onCreateSpace,
      variant = 'inline',
    }: {
      onCreateSpace?: () => void;
      variant?: 'inline' | 'drawer';
    }) => (
      <nav data-testid="sidebar" data-variant={variant}>
        <button type="button" onClick={onCreateSpace}>
          New space
        </button>
        <router.Link data-testid="sidebar-dashboard-link" to="/dashboard">
          Spaces
        </router.Link>
      </nav>
    ),
  };
});
vi.mock('@/components/CreateSpaceWizard', () => ({
  CreateSpaceWizard: ({
    onClose,
    initialProvider = '',
    initialInstance,
  }: {
    onClose: () => void;
    initialProvider?: string;
    initialInstance?: string;
  }) => (
    <section
      aria-label="Create space"
      data-provider={initialProvider}
      data-instance={initialInstance}
    >
      <input aria-label="Space name" />
      <button type="button" onClick={onClose}>
        Cancel
      </button>
    </section>
  ),
}));
vi.mock('@/components/layout/AppHeader', () => ({ AppHeader: () => <header /> }));
vi.mock('@/components/layout/SprintPipelineBar', () => {
  shellTestState.sprintPipelineBarImported();
  return { SprintPipelineBar: () => <div data-testid="sprint-pipeline-bar" /> };
});
// Like the real panels, the stand-ins show a close button only when the shell
// passes onClose.
vi.mock('@/components/layout/ActivityPanel', () => ({
  ActivityPanel: ({ onClose }: { onClose?: () => void }) => (
    <div data-testid="activity-panel">
      {onClose && (
        <button aria-label="Close activity panel" onClick={onClose}>
          close
        </button>
      )}
    </div>
  ),
}));
vi.mock('@/components/layout/IntentActivityPanel', () => ({
  IntentActivityPanel: ({ onClose }: { onClose?: () => void }) => (
    <div data-testid="intent-activity-panel">
      {onClose && (
        <button data-testid="close-panel" aria-label="Close activity panel" onClick={onClose}>
          close
        </button>
      )}
    </div>
  ),
}));
vi.mock('@/components/layout/StatusBar', () => ({ StatusBar: () => null }));
vi.mock('@/components/notifications/NotificationToasts', async () => {
  const { useEffect } = await import('react');
  return {
    NotificationToasts: () => {
      useEffect(() => {
        shellTestState.notificationToasts.mounted++;
        return () => {
          shellTestState.notificationToasts.unmounted++;
        };
      }, []);
      return null;
    },
  };
});
vi.mock('@/components/layout/CommandPalette', () => ({
  CommandPalette: () => null,
}));
vi.mock('@/services/discussions', () => ({
  discussionsService: {
    list: (...args: unknown[]) => shellTestState.discussionList(...args),
    getOrCreate: (...args: unknown[]) => shellTestState.discussionGetOrCreate(...args),
  },
}));
vi.mock('@/services/projects', async (original) => {
  const actual = await original<typeof import('@/services/projects')>();
  return {
    ...actual,
    projectsService: {
      ...actual.projectsService,
      listMembers: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue({
        permissions: { read: true, write: true, manage: true },
        userRole: 'owner',
      }),
    },
  };
});
vi.mock('@/components/discussion/DiscussionPanel', async () => {
  const { useDiscussions } = await import('@/components/discussion/DiscussionProvider');
  return {
    DiscussionPanel: ({ onClose }: { onClose?: () => void }) => {
      const discussion = useDiscussions();
      return (
        <div data-testid="discussion-panel">
          {discussion?.loading ? 'Loading discussion' : discussion?.activeDiscussion?.entityTitle}
          <button
            aria-label="Close discussion"
            onClick={() => {
              discussion?.close();
              onClose?.();
            }}
          >
            close
          </button>
        </div>
      );
    },
  };
});
vi.mock('@/contexts/IntentContext', () => ({
  IntentProvider: ({
    children,
    onAgentFocus,
  }: {
    children: React.ReactNode;
    onAgentFocus?: () => void;
  }) => {
    shellTestState.onAgentFocus = onAgentFocus ?? null;
    return <>{children}</>;
  },
  useIntentOptional: () => shellTestState.intent,
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectSprintsCache: () => ({ sprints: [] }),
  useProjectsCache: () => ({ projects: [], loading: false, refresh: vi.fn() }),
}));
vi.mock('@/hooks/useResizablePanel', () => ({
  useResizablePanel: (options: { anchor: 'left' | 'right'; reserveWidth?: number }) => {
    if (options.anchor === 'right') shellTestState.activityReserveWidth = options.reserveWidth;
    return {
      width: 380,
      effectiveMaxWidth: 540,
      handleResizeStart: () => shellTestState.resizes.push(`${options.anchor}:drag`),
      handleResizeKey: (event: { key: string }) =>
        shellTestState.resizes.push(`${options.anchor}:${event.key}`),
      resetWidth: () => shellTestState.resizes.push(`${options.anchor}:reset`),
    };
  },
}));

import { AppShell } from './AppShell';
import NewSpacePage from '@/pages/NewSpacePage';
import { useOpenCreateSpace } from './createSpaceDialog';
import { useDiscussions } from '@/components/discussion/DiscussionProvider';

function CurrentLocation() {
  const { pathname, search } = useLocation();
  return <span data-testid="current-location">{pathname + search}</span>;
}

function HistoryBackButton() {
  const navigate = useNavigate();
  return (
    <button data-testid="go-back" onClick={() => navigate(-1)}>
      Back
    </button>
  );
}

function CreateSpaceOpener() {
  const openCreateSpace = useOpenCreateSpace();
  return (
    <button type="button" onClick={openCreateSpace}>
      Start a space
    </button>
  );
}

function DiscussionControls() {
  const discussion = useDiscussions();
  return (
    <>
      <button
        onClick={() =>
          discussion?.openDiscussion({ entityType: 'intent', entityTitle: 'Draft discussion' })
        }
      >
        Discuss description
      </button>
      <button onClick={() => discussion?.openDiscussionById('thread-1')}>
        Open mentioned discussion
      </button>
      {/* What the provider holds open, whether or not a panel shows it. */}
      <output data-testid="open-thread">{discussion?.isOpen ? 'open' : 'none'}</output>
    </>
  );
}

function DraftDiscussionControls() {
  return (
    <>
      <DiscussionControls />
      <Link to="/space/p1/intent/i1">Open workspace</Link>
      <Link to="/space/p1/intent/i2/compose">Open another draft</Link>
    </>
  );
}

function renderAtRoute(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/space/:projectId/intent/new" element={<div>new intent</div>} />
          <Route
            path="/space/:projectId/intent/:intentId"
            element={
              <>
                <button data-testid="open-preview" onClick={() => shellTestState.onAgentFocus?.()}>
                  preview
                </button>
                <DiscussionControls />
                <Link data-testid="navigate-dashboard" to="/dashboard">
                  Dashboard
                </Link>
                <Link to="/space/p1/intent/i1/compose">Edit draft</Link>
                <CurrentLocation />
              </>
            }
          />
          <Route
            path="/space/:projectId/intent/:intentId/review/:humanTaskId"
            element={<div>review</div>}
          />
          <Route path="/space/:projectId/intent/:intentId/graph" element={<div>graph</div>} />
          <Route path="/space/:projectId/intent/:intentId/audit" element={<div>audit</div>} />
          <Route
            path="/space/:projectId/intent/:intentId/compose"
            element={<DraftDiscussionControls />}
          />
          <Route
            path="/space/:projectId/intent/:intentId/observability"
            element={<div>observability</div>}
          />
          <Route path="/space/:projectId/sprint/:sprintId" element={<div>sprint</div>} />
          <Route path="/space/:projectId" element={<div>space</div>} />
          <Route
            path="/dashboard"
            element={
              <>
                <div>dashboard</div>
                <HistoryBackButton />
                <CurrentLocation />
              </>
            }
          />
          <Route
            path="/spaces/new"
            element={
              <>
                <NewSpacePage />
                <CurrentLocation />
              </>
            }
          />
          <Route path="/spaces" element={<CurrentLocation />} />
          <Route path="/opener" element={<CreateSpaceOpener />} />
          <Route path="*" element={<div>page</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

// The activity panel is open when it is in the document, docked or as a drawer.
const panelState = () => (document.getElementById('activity-panel') ? 'open' : 'closed');

function setViewport(panelsInline: boolean) {
  shellTestState.panelsInline = panelsInline;
  window.innerWidth = panelsInline ? DESKTOP_WIDTH : MOBILE_WIDTH;
}

it('installs the delegated listener once, updates its location, and uninstalls on unmount', async () => {
  shellTestState.installNavIntent.mockClear();
  shellTestState.uninstallNavIntent.mockClear();
  const view = renderAtRoute('/space/p1/intent/i1');
  expect(shellTestState.installNavIntent).toHaveBeenCalledTimes(1);
  const getContext = shellTestState.installNavIntent.mock.calls[0][0] as () => {
    currentHref: string;
  };
  expect(getContext().currentHref).toBe('/space/p1/intent/i1');
  await userEvent.click(screen.getByTestId('navigate-dashboard'));
  expect(getContext().currentHref).toBe('/dashboard');
  expect(shellTestState.notifyNavigation).toHaveBeenLastCalledWith('/dashboard', {
    isPlatformAdmin: true,
  });
  expect(shellTestState.installNavIntent).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(shellTestState.uninstallNavIntent).toHaveBeenCalledTimes(1);
});

it('keeps the notification toasts, and with them the personal connection, when the space changes', async () => {
  shellTestState.notificationToasts = { mounted: 0, unmounted: 0 };
  const view = renderAtRoute('/space/p1/intent/i1');
  expect(shellTestState.notificationToasts).toEqual({ mounted: 1, unmounted: 0 });

  // Leaving the space remounts what is inside the space permissions.
  await userEvent.click(screen.getByTestId('navigate-dashboard'));
  expect(screen.getByText('dashboard')).toBeInTheDocument();
  expect(shellTestState.notificationToasts).toEqual({ mounted: 1, unmounted: 0 });

  // Entering a space again does too.
  await userEvent.click(screen.getByTestId('go-back'));
  expect(await screen.findByTestId('current-location')).toHaveTextContent('/space/p1/intent/i1');
  expect(shellTestState.notificationToasts).toEqual({ mounted: 1, unmounted: 0 });

  view.unmount();
  expect(shellTestState.notificationToasts).toEqual({ mounted: 1, unmounted: 1 });
});

it('runs the idle next-page pass for the signed-in user', () => {
  shellTestState.useIdleNext.mockClear();
  renderAtRoute('/space/p1/intent/i1');
  expect(shellTestState.useIdleNext).toHaveBeenCalledWith(true, true);
});

function setPanelsInline(panelsInline: boolean) {
  setViewport(panelsInline);
  act(() => {
    for (const listener of shellTestState.mediaListeners) {
      listener({ matches: panelsInline } as MediaQueryListEvent);
    }
  });
}

beforeEach(() => {
  setViewport(true);
  shellTestState.onAgentFocus = null;
  shellTestState.intent = null;
  shellTestState.resizes = [];
  shellTestState.mediaListeners = [];
  shellTestState.sprintPipelineBarImported.mockClear();
  shellTestState.discussionList.mockReset().mockResolvedValue([
    {
      id: 'thread-1',
      entityType: 'intent',
      entityTitle: 'Existing draft discussion',
      messageCount: 1,
      unreadCount: 0,
    },
  ]);
  shellTestState.discussionGetOrCreate.mockReset().mockResolvedValue({
    id: 'thread-1',
    entityType: 'intent',
    entityTitle: 'Draft discussion',
    messageCount: 0,
    unreadCount: 0,
  });
  window.localStorage.clear();
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      get matches() {
        return query === '(min-width: 1024px)' && shellTestState.panelsInline;
      },
      media: query,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        shellTestState.mediaListeners.push(listener);
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        shellTestState.mediaListeners = shellTestState.mediaListeners.filter(
          (registered) => registered !== listener,
        );
      },
    })),
  });
});

describe('AppShell Create space page', () => {
  it('closes the narrow drawer when New space opens the page, so the page can be reached', async () => {
    const user = userEvent.setup();
    setViewport(false);
    renderAtRoute('/dashboard');
    await user.click(screen.getByRole('button', { name: 'Show sidebar' }));
    expect(screen.getByLabelText('Main navigation')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New space' }));

    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());
    const page = screen.getByRole('region', { name: 'Create space' });
    // Nothing modal is left to hide the page or block pointer and focus.
    expect(page.closest('[aria-hidden="true"]')).toBeNull();
    expect(document.body).not.toHaveStyle('pointer-events: none');
    page.querySelector('button')!.focus();
    expect(page).toContainElement(document.activeElement as HTMLElement);
  });

  it('keeps the page opened from the sidebar mounted when the viewport narrows and the sidebar unmounts', async () => {
    renderAtRoute('/space/p1/intent/i1');
    await userEvent.click(screen.getByRole('button', { name: 'New space' }));
    expect(screen.getByRole('region', { name: 'Create space' })).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Space name' }), 'Payments');

    setPanelsInline(false);
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(screen.getByRole('region', { name: 'Create space' })).toBeInTheDocument();

    setPanelsInline(true);
    expect(screen.getByRole('region', { name: 'Create space' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Space name' })).toHaveValue('Payments');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Create space' })).toBeNull();
    expect(screen.getByTestId('current-location')).toHaveTextContent('/space/p1/intent/i1');
  });

  it('opens its page for a page that asks through useOpenCreateSpace, across layout changes', async () => {
    renderAtRoute('/opener');
    await userEvent.click(screen.getByRole('button', { name: 'Start a space' }));
    const page = screen.getByRole('region', { name: 'Create space' });
    setPanelsInline(false);
    setPanelsInline(true);
    expect(screen.getByRole('region', { name: 'Create space' })).toBe(page);
  });

  it('opens the page from ?reopenCreateSpace=1 on the page the reader lands on and clears the flag', async () => {
    renderAtRoute('/dashboard?reopenCreateSpace=1&gitProvider=gitlab&tab=x');
    const page = await screen.findByRole('region', { name: 'Create space' });
    expect(page).toHaveAttribute('data-provider', 'gitlab');
    await waitFor(() =>
      expect(screen.getByTestId('current-location')).toHaveTextContent(
        '/spaces/new?gitProvider=gitlab',
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Create space' })).toBeNull();
    expect(screen.getByTestId('current-location')).toHaveTextContent('/dashboard?tab=x');
  });

  it('reopens on the self-managed GitLab instance the connection returned from', async () => {
    renderAtRoute(
      '/dashboard?reopenCreateSpace=1&gitProvider=gitlab&gitlabInstance=git.example.org',
    );
    const page = await screen.findByRole('region', { name: 'Create space' });
    expect(page).toHaveAttribute('data-instance', 'git.example.org');
    await waitFor(() =>
      expect(screen.getByTestId('current-location')).toHaveTextContent(
        '/spaces/new?gitProvider=gitlab&gitlabInstance=git.example.org',
      ),
    );
  });

  it.each([true, false])(
    'opens the page on /spaces whatever the layout (inline: %s)',
    async (inline) => {
      setViewport(inline);
      renderAtRoute('/spaces?reopenCreateSpace=1');
      expect(await screen.findByRole('region', { name: 'Create space' })).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/spaces\/new$/),
      );
    },
  );
});

describe('AppShell panel default behavior', () => {
  it('opens panel on intent work root', async () => {
    renderAtRoute('/space/p1/intent/i1');
    expect(panelState()).toBe('open');
    // The panel is lazy-loaded — wait for the chunk to resolve.
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
  });

  it('lets the activity column grow until only the sidebar and the main column minimum are left', async () => {
    renderAtRoute('/space/p1/intent/i1');
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
    const grid = screen.getByRole('main').parentElement as HTMLElement;
    const columns = grid.style.gridTemplateColumns;
    expect(columns).toContain('calc(100vw - min(380px, 30vw) - 360px)');
    expect(columns).not.toContain('45vw');
  });

  it('names the inline activity panel landmark at 1024px and above', async () => {
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');
    const panel = screen.getByRole('complementary', { name: 'Activity panel' });
    expect(panel).toHaveAttribute('id', 'activity-panel');
    expect(panel).toContainElement(screen.getByTestId('intent-activity-panel'));
  });

  it('closes panel on intent graph', () => {
    renderAtRoute('/space/p1/intent/i1/graph');
    expect(panelState()).toBe('closed');
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();
  });

  it('closes panel on intent audit', () => {
    renderAtRoute('/space/p1/intent/i1/audit');
    expect(panelState()).toBe('closed');
  });

  it('closes panel on intent compose', () => {
    renderAtRoute('/space/p1/intent/i1/compose');
    expect(panelState()).toBe('closed');
  });

  it.each([
    '/space/p1/intent/new',
    '/space/p1/intent/new/',
    '/space/p1/intent/i1/compose',
    '/space/p1/intent/i1/compose/',
  ])('hides the activity panel and toggle throughout creation at %s', (path) => {
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
    renderAtRoute(path);

    const expectHidden = () => {
      expect(screen.queryByRole('complementary', { name: 'Activity panel' })).toBeNull();
      expect(screen.queryByRole('button', { name: /^(Hide|Show) activity$/ })).toBeNull();
      expect(panelState()).toBe('closed');
    };
    expectHidden();
    expect(screen.getByRole('main').parentElement).toHaveStyle({
      gridTemplateColumns: 'min(380px, 30vw) minmax(0, 1fr)',
    });

    act(() => shellTestState.onAgentFocus?.());
    expectHidden();
    setPanelsInline(false);
    act(() => shellTestState.onAgentFocus?.());
    expectHidden();
    expect(window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe('true');
  });

  it('hides an open panel when entering the wizard and restores it in the workspace', async () => {
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
    renderAtRoute('/space/p1/intent/i1');
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('link', { name: 'Edit draft' }));
    expect(screen.queryByTestId('intent-activity-panel')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Hide|Show) activity$/ })).toBeNull();
    expect(window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe('true');

    await userEvent.click(screen.getByRole('link', { name: 'Open workspace' }));
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide activity' })).toBeInTheDocument();
  });

  it.each([true, false])(
    'opens only the requested discussion in the wizard and hides the panel when closed (inline: %s)',
    async (inline) => {
      setViewport(inline);
      window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
      renderAtRoute('/space/p1/intent/i1/compose');
      expect(screen.queryByTestId('discussion-panel')).not.toBeInTheDocument();
      expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'Discuss description' }));
      expect(await screen.findByTestId('discussion-panel')).toHaveTextContent('Draft discussion');
      // Docked it is a landmark beside the page, below 1024px a drawer over it.
      expect(
        screen.getByRole(inline ? 'complementary' : 'dialog', { name: 'Discussion panel' }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('complementary', { name: 'Activity panel' })).toBeNull();
      expect(screen.queryByRole('dialog', { name: 'Activity panel' })).toBeNull();
      expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^(Hide|Show) activity$/ })).toBeNull();
      // Docked, the thread has no grip: its divider is what resizes it. A
      // drawer has no divider.
      if (inline) {
        const divider = screen.getByRole('separator', { name: 'Resize discussion panel' });
        expect(divider).toHaveAttribute('aria-controls', 'activity-panel');
        expect(divider).toHaveAttribute('aria-valuenow', '380');
        fireEvent.pointerDown(divider, { button: 0, clientX: 900 });
        divider.focus();
        await userEvent.keyboard('{ArrowLeft}');
        expect(shellTestState.resizes).toEqual(['right:drag', 'right:ArrowLeft']);
        await userEvent.dblClick(divider);
        expect(resets()).toEqual(['right:reset']);
        expect(screen.getByTestId('discussion-panel')).toBeInTheDocument();
      } else {
        expect(screen.queryByRole('separator')).toBeNull();
      }
      expect(panelState()).toBe('open');
      expect(shellTestState.discussionGetOrCreate).toHaveBeenCalledWith(
        { kind: 'intent', projectId: 'p1', intentId: 'i1' },
        { entityType: 'intent', entityTitle: 'Draft discussion' },
      );

      await userEvent.click(screen.getByRole('button', { name: 'Close discussion' }));
      expect(screen.queryByTestId('discussion-panel')).not.toBeInTheDocument();
      expect(panelState()).toBe('closed');
      expect(window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe('true');
    },
  );

  it('opens a mentioned thread during creation and closes it when changing drafts', async () => {
    renderAtRoute('/space/p1/intent/i1/compose');
    await userEvent.click(screen.getByRole('button', { name: 'Open mentioned discussion' }));
    expect(await screen.findByTestId('discussion-panel')).toHaveTextContent(
      'Existing draft discussion',
    );
    expect(shellTestState.discussionGetOrCreate).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('link', { name: 'Open another draft' }));
    expect(screen.queryByTestId('discussion-panel')).not.toBeInTheDocument();
    expect(panelState()).toBe('closed');
    expect(shellTestState.discussionList).toHaveBeenCalledWith({
      kind: 'intent',
      projectId: 'p1',
      intentId: 'i2',
    });
  });

  it('closes a narrow wizard discussion with Escape and restores focus to its opener', async () => {
    setViewport(false);
    renderAtRoute('/space/p1/intent/i1/compose');
    const opener = screen.getByRole('button', { name: 'Discuss description' });
    await userEvent.click(opener);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Close discussion' })).toHaveFocus(),
    );

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('discussion-panel')).not.toBeInTheDocument();
    expect(panelState()).toBe('closed');
    // The drawer takes Escape before the thread sees it: the thread closes
    // with it, and does not come back in the next panel opened for the intent.
    expect(screen.getByTestId('open-thread')).toHaveTextContent('none');
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('keeps a narrow wizard discussion open on an Escape that cancels an IME composition', async () => {
    setViewport(false);
    renderAtRoute('/space/p1/intent/i1/compose');
    await userEvent.click(screen.getByRole('button', { name: 'Discuss description' }));
    const drawer = await screen.findByRole('dialog', { name: 'Discussion panel' });

    fireEvent.keyDown(drawer, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(drawer, { key: 'Escape', isComposing: false, keyCode: 229 });
    expect(panelState()).toBe('open');
    expect(screen.getByTestId('open-thread')).toHaveTextContent('open');

    fireEvent.keyDown(drawer, { key: 'Escape', keyCode: 27 });
    await waitFor(() => expect(panelState()).toBe('closed'));
    expect(screen.getByTestId('open-thread')).toHaveTextContent('none');
  });

  it('closes a narrow wizard discussion with a tap outside its drawer', async () => {
    setViewport(false);
    renderAtRoute('/space/p1/intent/i1/compose');
    await userEvent.click(screen.getByRole('button', { name: 'Discuss description' }));
    const drawer = await screen.findByRole('dialog', { name: 'Discussion panel' });
    expect(screen.getByTestId('open-thread')).toHaveTextContent('open');

    // The scrim is what the Sheet renders just before its drawer.
    await userEvent.click(drawer.previousElementSibling as HTMLElement);
    expect(panelState()).toBe('closed');
    expect(screen.getByTestId('open-thread')).toHaveTextContent('none');
  });

  it('keeps the thread of a narrow workspace drawer for the next time the drawer opens', async () => {
    setViewport(false);
    renderAtRoute('/space/p1/intent/i1');
    await userEvent.click(screen.getByRole('button', { name: 'Discuss description' }));
    await screen.findByRole('dialog', { name: 'Activity panel' });

    await userEvent.keyboard('{Escape}');
    expect(panelState()).toBe('closed');
    expect(screen.getByTestId('open-thread')).toHaveTextContent('open');
  });

  it('reopens the workspace panel when the same discussion is requested after closing the panel', async () => {
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'false');
    renderAtRoute('/space/p1/intent/i1');
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();

    const opener = screen.getByRole('button', { name: 'Discuss description' });
    await userEvent.click(opener);
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Hide activity' }));
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();

    await userEvent.click(opener);
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
    expect(shellTestState.discussionGetOrCreate).toHaveBeenCalledTimes(2);
  });

  it('allows manual toggle on a closed-by-default route', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1/graph');
    expect(panelState()).toBe('closed');

    await user.click(screen.getByRole('button', { name: 'Show activity' }));
    expect(panelState()).toBe('open');
  });

  it('allows manual close on a work route', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');
    expect(panelState()).toBe('open');

    await user.click(screen.getByRole('button', { name: 'Hide activity' }));
    expect(panelState()).toBe('closed');
  });

  it('moves focus into a narrow activity drawer and restores its invoking control', async () => {
    setViewport(false);
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    expect(panelState()).toBe('closed');
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();

    const preview = screen.getByTestId('open-preview');
    await user.click(preview);

    // The panel has no button of its own here: focus goes to the drawer, and
    // the grip on its edge is what closes it.
    const drawer = await screen.findByRole('dialog', { name: 'Activity panel' });
    await waitFor(() => expect(drawer).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Close activity panel' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Hide activity' }));
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();
    await waitFor(() => expect(preview).toHaveFocus());
  });

  it('closes a narrow activity drawer with Escape and restores its invoking control', async () => {
    setViewport(false);
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    const preview = screen.getByTestId('open-preview');
    await user.click(preview);
    const drawer = await screen.findByRole('dialog', { name: 'Activity panel' });
    await waitFor(() => expect(drawer).toHaveFocus());

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();
    await waitFor(() => expect(preview).toHaveFocus());
  });

  it('keeps a narrow activity drawer open on an Escape that cancels an IME composition', async () => {
    setViewport(false);
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    await user.click(screen.getByTestId('open-preview'));
    const drawer = await screen.findByRole('dialog', { name: 'Activity panel' });

    fireEvent.keyDown(drawer, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(drawer, { key: 'Escape', isComposing: false, keyCode: 229 });
    expect(screen.getByTestId('intent-activity-panel')).toBeInTheDocument();

    fireEvent.keyDown(drawer, { key: 'Escape', keyCode: 27 });
    await waitFor(() =>
      expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument(),
    );
  });

  it('keeps the activity drawer closed on first render below 1024px even when a desktop preference says open', () => {
    setViewport(false);
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
    renderAtRoute('/space/p1/intent/i1');

    expect(panelState()).toBe('closed');
    expect(screen.queryByLabelText('Activity panel')).not.toBeInTheDocument();
  });

  it('closes the docked activity panel when the window narrows below 1024px instead of overlaying the page', async () => {
    renderAtRoute('/space/p1/intent/i1');
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
    expect(panelState()).toBe('open');

    setPanelsInline(false);

    expect(panelState()).toBe('closed');
    expect(screen.queryByLabelText('Activity panel')).not.toBeInTheDocument();
  });

  it('takes a narrow activity drawer along at once when the route category changes', async () => {
    setViewport(false);
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    await user.click(screen.getByRole('button', { name: 'Show activity' }));
    expect(await screen.findByRole('dialog', { name: 'Activity panel' })).toBeInTheDocument();

    // The page behind the drawer is inert, but a navigation still happens:
    // browser back, or a link inside the panel.
    fireEvent.click(screen.getByTestId('navigate-dashboard'));
    await waitFor(() => expect(panelState()).toBe('closed'));
    // Nothing modal is left behind on the page the reader arrives at.
    expect(document.body).not.toHaveStyle('pointer-events: none');
    expect(screen.getByText('dashboard').closest('[aria-hidden="true"]')).toBeNull();
  });

  it('respects a persisted closed preference at 1024px and above', () => {
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'false');
    renderAtRoute('/space/p1/intent/i1');

    expect(panelState()).toBe('closed');
    expect(screen.queryByTestId('intent-activity-panel')).not.toBeInTheDocument();
  });

  it('respects a persisted open preference at 1024px and above on a closed-by-default route', async () => {
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
    renderAtRoute('/space/p1/intent/i1/graph');

    expect(panelState()).toBe('open');
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
  });

  it('persists a manual desktop toggle but not a narrow-screen one', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    await user.click(screen.getByRole('button', { name: 'Hide activity' }));
    expect(window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe('false');

    setPanelsInline(false);
    await user.click(screen.getByRole('button', { name: 'Show activity' }));
    expect(panelState()).toBe('open');
    expect(window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe('false');
  });

  it('does not import the v1 sprint pipeline bar on a v2 route', async () => {
    renderAtRoute('/dashboard');

    expect(screen.getByText('dashboard')).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
    expect(shellTestState.sprintPipelineBarImported).not.toHaveBeenCalled();
  });

  it('loads the v1 sprint pipeline bar on a sprint route', async () => {
    renderAtRoute('/space/p1/sprint/s1');

    expect(await screen.findByTestId('sprint-pipeline-bar')).toBeInTheDocument();
    expect(shellTestState.sprintPipelineBarImported).toHaveBeenCalled();
  });

  it('keeps desktop preference separate from the mobile drawer across breakpoint and route changes', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    // Inline column: the full sidebar with the space list.
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-variant', 'inline');
    setPanelsInline(false);
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());
    const showSidebar = () => screen.getByRole('button', { name: 'Show sidebar' });
    expect(showSidebar()).toHaveAttribute('aria-expanded', 'false');

    await user.click(showSidebar());
    // Narrow drawer: My work, Spaces and intents only (no space list).
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-variant', 'drawer');
    expect(screen.getByLabelText('Main navigation')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());
    await waitFor(() => expect(showSidebar()).toHaveFocus());

    setPanelsInline(true);
    await waitFor(() => expect(screen.getByTestId('sidebar')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();

    setPanelsInline(false);
    await user.click(showSidebar());
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    // The drawer is modal (scrim + focus trap): the page behind it is inert,
    // so navigation comes from the drawer itself and closes it.
    expect(screen.getByTestId('navigate-dashboard')).toHaveStyle('pointer-events: none');
    await user.click(screen.getByTestId('sidebar-dashboard-link'));
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());

    await user.click(showSidebar());
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    // Browser back (history) while the drawer is open: the route change closes it.
    fireEvent.click(screen.getByTestId('go-back'));
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());

    setPanelsInline(true);
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());
  });
});

// The two presses of a double click each start a drag that goes nowhere: what
// the double click itself asked for is the reset.
const resets = () => shellTestState.resizes.filter((entry) => entry.endsWith(':reset'));

// jsdom lays nothing out: this says that the shell's page scroller shows a
// scrollbar of that width. Returns what undoes it.
function showPageScrollbar(width: number) {
  const isPageScroller = (element: Element) =>
    element.getAttribute('data-slot') === 'page-scroller';
  const offsetWidth = vi
    .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return isPageScroller(this) ? 800 : 0;
    });
  const clientWidth = vi
    .spyOn(Element.prototype, 'clientWidth', 'get')
    .mockImplementation(function (this: Element) {
      return isPageScroller(this) ? 800 - width : 0;
    });
  return () => {
    offsetWidth.mockRestore();
    clientWidth.mockRestore();
  };
}

describe('AppShell panel edge handles', () => {
  const gridColumns = () =>
    (screen.getByRole('main').parentElement as HTMLElement).style.gridTemplateColumns;

  it('puts one grip beside each divider at 1024px and above, instead of a close button', async () => {
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');

    const sidebarGrip = screen.getByRole('button', { name: 'Hide sidebar' });
    expect(sidebarGrip).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarGrip).toHaveAttribute('aria-controls', 'app-sidebar');
    const activityGrip = screen.getByRole('button', { name: 'Hide activity' });
    expect(activityGrip).toHaveAttribute('aria-expanded', 'true');
    expect(activityGrip).toHaveAttribute('aria-controls', 'activity-panel');

    expect(screen.queryByRole('button', { name: 'Close activity panel' })).toBeNull();
  });

  const pageScroller = () =>
    screen.getByRole('main').querySelector('[data-slot="page-scroller"]') as HTMLElement;

  // The activity grip stands in the page gutter, on its divider. jsdom lays
  // nothing out, so this pins what keeps the page's scrollbar on the page side
  // of the grip: 20 px of the gutter are a margin outside the scroller, where
  // the scroller's own padding would put the scrollbar between grip and
  // divider. The 4 px of padding left keep the content off that scrollbar.
  it('keeps the scrollbar of the page on the page side of the activity grip', async () => {
    const restore = showPageScrollbar(6);
    try {
      const user = userEvent.setup();
      renderAtRoute('/space/p1/intent/i1');
      await screen.findByTestId('intent-activity-panel');

      expect(pageScroller()).toHaveClass('mr-5', 'pr-1', 'pl-6');
      expect(pageScroller()).not.toHaveClass('px-6');
      // The grip stays on the divider: it does not step aside for the scrollbar.
      const activityAnchor = screen.getByRole('button', { name: 'Hide activity' }).parentElement;
      expect(activityAnchor?.style.marginRight).toBe('');

      // Folded, the grip is still there, and so is its gutter.
      await user.click(screen.getByRole('button', { name: 'Hide activity' }));
      expect(pageScroller()).toHaveClass('mr-5', 'pr-1', 'pl-6');
    } finally {
      restore();
    }
  });

  it('leaves the page its own padding where no activity grip stands beside it', async () => {
    const dashboard = renderAtRoute('/dashboard');
    expect(pageScroller()).toHaveClass('px-6');
    expect(pageScroller()).not.toHaveClass('mr-5');
    dashboard.unmount();

    // A panel without a grip: the scrollbar runs down its divider.
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
    renderAtRoute('/space/p1');
    await screen.findByTestId('activity-panel');
    expect(pageScroller()).toHaveClass('px-6');
    expect(pageScroller()).not.toHaveClass('mr-5');
  });

  it('folds each panel into a strip on its screen edge and opens it again from the same grip', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');

    await user.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    await user.click(screen.getByRole('button', { name: 'Hide activity' }));
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(screen.queryByTestId('intent-activity-panel')).toBeNull();
    expect(gridColumns()).toBe('16px minmax(0, 1fr) 16px');
    expect(screen.getByRole('button', { name: 'Show sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );

    await user.click(screen.getByRole('button', { name: 'Show sidebar' }));
    await user.click(screen.getByRole('button', { name: 'Show activity' }));
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
    expect(gridColumns()).not.toContain('16px');
  });

  // The grid applies the same rule in CSS (`calc(100vw - 16px - 360px)`), which
  // jsdom cannot parse, so this holds the half the resize gets as a number.
  it('lets the activity panel grow into the room a folded sidebar frees, less its strip', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');
    // Main column minimum plus the open sidebar.
    expect(shellTestState.activityReserveWidth).toBe(360 + 380);

    await user.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expect(shellTestState.activityReserveWidth).toBe(360 + 16);
  });

  it('offers no activity grip on a page that has no activity panel', () => {
    renderAtRoute('/dashboard');
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Hide|Show) activity$/ })).toBeNull();
    expect(gridColumns()).toBe('min(380px, 30vw) minmax(0, 1fr)');
  });

  // A space page never offered a toggle for the panel an earlier choice left
  // open there: it keeps its close button and gets no grip. Its divider is
  // what resizes it, without leaving the page.
  it('leaves the panel of a space page with its own close button and resizes it from its divider', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'true');
    renderAtRoute('/space/p1');
    expect(await screen.findByTestId('activity-panel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Hide|Show) activity$/ })).toBeNull();

    const divider = screen.getByRole('separator', { name: 'Resize activity panel' });
    expect(divider).toHaveAttribute('aria-controls', 'activity-panel');
    expect(divider).toHaveAttribute('aria-valuenow', '380');
    expect(divider).toHaveAttribute('aria-valuemin', '300');
    // The reachable maximum, not the configured one.
    expect(divider).toHaveAttribute('aria-valuemax', '540');
    fireEvent.pointerDown(divider, { button: 0, clientX: 900 });
    divider.focus();
    await user.keyboard('{ArrowLeft}');
    expect(shellTestState.resizes).toEqual(['right:drag', 'right:ArrowLeft']);
    await user.dblClick(divider);
    expect(resets()).toEqual(['right:reset']);
    expect(screen.getByTestId('activity-panel')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close activity panel' }));
    expect(screen.queryByTestId('activity-panel')).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(gridColumns()).toBe('min(380px, 30vw) minmax(0, 1fr)');
  });

  it('gives the grips to a sprint page too', async () => {
    renderAtRoute('/space/p1/sprint/s1');
    expect(await screen.findByTestId('activity-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide activity' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close activity panel' })).toBeNull();
  });

  it('marks the folded activity grip while an agent runs', async () => {
    shellTestState.intent = { stageRows: [{ state: 'RUNNING' }], detail: null };
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, 'false');
    renderAtRoute('/space/p1/intent/i1');

    const grip = screen.getByRole('button', { name: 'Show activity' });
    expect(grip.querySelector('[data-slot="live-dot"]')).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Hide sidebar' }).querySelector('[data-slot="live-dot"]'),
    ).toBeNull();
  });
});

// Below the inline breakpoint both panels are drawers of the same kind: a grip
// on the screen edge opens them, the grip on their own edge closes them.
describe('AppShell drawers below 1024px', () => {
  beforeEach(() => setViewport(false));

  it('leaves the grip of each closed drawer on its screen edge, and nothing to resize', () => {
    renderAtRoute('/space/p1/intent/i1');

    const sidebarGrip = screen.getByRole('button', { name: 'Show sidebar' });
    expect(sidebarGrip).toHaveAttribute('aria-expanded', 'false');
    expect(sidebarGrip).toHaveAttribute('aria-controls', 'app-sidebar');
    const activityGrip = screen.getByRole('button', { name: 'Show activity' });
    expect(activityGrip).toHaveAttribute('aria-expanded', 'false');
    expect(activityGrip).toHaveAttribute('aria-controls', 'activity-panel');
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.getByRole('main').parentElement).toHaveStyle({
      gridTemplateColumns: 'minmax(0, 1fr)',
    });
  });

  // A narrow desktop window has a page scrollbar on the right screen edge,
  // where the closed activity drawer leaves its grip.
  it('keeps the grip of the closed activity drawer clear of the scrollbar of the page', () => {
    const restore = showPageScrollbar(6);
    try {
      renderAtRoute('/space/p1/intent/i1');
      expect(screen.getByRole('button', { name: 'Show activity' }).parentElement).toHaveStyle({
        right: '12px',
        marginRight: '6px',
      });
    } finally {
      restore();
    }
  });

  it('offers no activity grip on a page that has no activity panel', () => {
    renderAtRoute('/dashboard');
    expect(screen.getByRole('button', { name: 'Show sidebar' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Hide|Show) activity$/ })).toBeNull();
  });

  it('opens the sidebar drawer from its grip and closes it from the grip on its edge', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    await user.click(screen.getByRole('button', { name: 'Show sidebar' }));
    const drawer = screen.getByRole('dialog', { name: 'Main navigation' });
    expect(drawer).toContainElement(screen.getByTestId('sidebar'));
    const hide = screen.getByRole('button', { name: 'Hide sidebar' });
    expect(drawer).toContainElement(hide);
    expect(hide).toHaveAttribute('aria-expanded', 'true');

    await user.click(hide);
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show sidebar' })).toHaveFocus());
  });

  // The same drawer as the sidebar's: modal over an inert page, closed by the
  // grip on its edge and not by a button of its own.
  it('opens the activity panel as a drawer of the same kind', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    const show = screen.getByRole('button', { name: 'Show activity' });
    show.focus();
    await user.click(show);
    const drawer = await screen.findByRole('dialog', { name: 'Activity panel' });
    expect(drawer).toHaveAttribute('id', 'activity-panel');
    expect(drawer).toContainElement(await screen.findByTestId('intent-activity-panel'));
    const hide = screen.getByRole('button', { name: 'Hide activity' });
    expect(drawer).toContainElement(hide);
    expect(screen.queryByRole('button', { name: 'Close activity panel' })).toBeNull();
    expect(screen.getByTestId('open-preview')).toHaveStyle('pointer-events: none');

    await user.click(hide);
    expect(panelState()).toBe('closed');
    expect(document.body).not.toHaveStyle('pointer-events: none');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Show activity' })).toHaveFocus(),
    );
  });

  it('opens and closes the activity drawer with a swipe on its grip', async () => {
    renderAtRoute('/space/p1/intent/i1');

    // Towards the page, from the right screen edge.
    const show = screen.getByRole('button', { name: 'Show activity' });
    fireEvent.pointerDown(show, { button: 0, clientX: 380 });
    fireEvent.pointerMove(show, { clientX: 340 });
    expect(await screen.findByRole('dialog', { name: 'Activity panel' })).toBeInTheDocument();

    const hide = screen.getByRole('button', { name: 'Hide activity' });
    fireEvent.pointerDown(hide, { button: 0, clientX: 28 });
    fireEvent.pointerMove(hide, { clientX: 70 });
    expect(panelState()).toBe('closed');
  });
});

describe('AppShell panel shortcuts', () => {
  const press = (init: KeyboardEventInit, target: Element = document.body) =>
    fireEvent.keyDown(target, { key: 'b', code: 'KeyB', ...init });

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'folds and opens the sidebar on Cmd/Ctrl+B (%o)',
    async (modifier) => {
      renderAtRoute('/space/p1/intent/i1');
      await screen.findByTestId('intent-activity-panel');

      expect(press(modifier)).toBe(false);
      expect(screen.queryByTestId('sidebar')).toBeNull();
      // Activity is a different shortcut.
      expect(screen.getByTestId('intent-activity-panel')).toBeInTheDocument();

      press(modifier);
      expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    },
  );

  it('folds and opens the activity panel on Alt+Cmd/Ctrl+B, by the position of the key', async () => {
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');

    // macOS reports the character Alt produces, not "b".
    expect(press({ metaKey: true, altKey: true, key: '∫' })).toBe(false);
    expect(screen.queryByTestId('intent-activity-panel')).toBeNull();
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe('false');

    press({ ctrlKey: true, altKey: true });
    expect(await screen.findByTestId('intent-activity-panel')).toBeInTheDocument();
  });

  it('leaves the keys to a text field, and to the browser where there is nothing to toggle', async () => {
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');
    const field = document.createElement('input');
    document.body.append(field);

    try {
      // Not prevented: the field (bold in an editor) keeps the key.
      expect(press({ metaKey: true }, field)).toBe(true);
      expect(press({ metaKey: true, altKey: true }, field)).toBe(true);
      expect(screen.getByTestId('sidebar')).toBeInTheDocument();
      expect(screen.getByTestId('intent-activity-panel')).toBeInTheDocument();
      // Other chords with B are not ours.
      expect(press({ metaKey: true, shiftKey: true })).toBe(true);
      expect(press({})).toBe(true);
      expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    } finally {
      field.remove();
    }
  });

  it('does not take Alt+Cmd+B on a page without an activity panel', () => {
    renderAtRoute('/dashboard');
    expect(press({ metaKey: true, altKey: true })).toBe(true);
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
  });

  it('opens the drawer below 1024px too', async () => {
    setViewport(false);
    renderAtRoute('/dashboard');
    expect(screen.queryByTestId('sidebar')).toBeNull();

    press({ metaKey: true });
    expect(await screen.findByTestId('sidebar')).toHaveAttribute('data-variant', 'drawer');
  });

  // A drawer is modal: a second one must not open over it.
  it('opens one drawer at a time below 1024px', async () => {
    setViewport(false);
    renderAtRoute('/space/p1/intent/i1');

    press({ metaKey: true });
    expect(await screen.findByTestId('sidebar')).toBeInTheDocument();
    // Taken from the browser, but the activity drawer waits.
    expect(press({ metaKey: true, altKey: true })).toBe(false);
    expect(panelState()).toBe('closed');

    press({ metaKey: true });
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument());
    press({ metaKey: true, altKey: true });
    expect(await screen.findByRole('dialog', { name: 'Activity panel' })).toBeInTheDocument();
    expect(press({ metaKey: true })).toBe(false);
    expect(screen.queryByTestId('sidebar')).toBeNull();
  });
});

describe('AppShell keyboard access', () => {
  it('offers "Skip to content" as the first Tab stop and moves focus to the main landmark', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');

    await user.tab();
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(skip).toHaveFocus();
    expect(skip).toHaveAttribute('href', '#main-content');

    await user.keyboard('{Enter}');
    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('id', 'main-content');
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).toHaveFocus();
  });

  // The handle is the one way to resize a docked panel, so it has to work
  // without a pointer as well. Its grip is the one control a reader of the
  // page hears of: the line it is attached to takes the pointer only.
  it('resizes each docked panel from its grip, with the pointer and with the arrow keys', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');
    expect(screen.queryByRole('separator')).toBeNull();

    const sidebarGrip = screen.getByRole('button', { name: 'Hide sidebar' });
    fireEvent.pointerDown(sidebarGrip, { button: 0, clientX: 380 });
    sidebarGrip.focus();
    await user.keyboard('{ArrowRight}');
    expect(shellTestState.resizes).toEqual(['left:drag', 'left:ArrowRight']);

    const activityGrip = screen.getByRole('button', { name: 'Hide activity' });
    fireEvent.pointerDown(activityGrip, { button: 0, clientX: 900 });
    activityGrip.focus();
    await user.keyboard('{ArrowLeft}');
    expect(shellTestState.resizes.slice(2)).toEqual(['right:drag', 'right:ArrowLeft']);

    // The keys resized: they did not fold a panel.
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('intent-activity-panel')).toBeInTheDocument();
  });

  // The divider line is part of each panel's handle: a drag on it resizes that
  // panel, and a double click on it brings the default width back. The click
  // that folds a panel belongs to the grip, so a reset leaves the panel open.
  it('resizes and resets each docked panel from its divider line, and leaves it open', async () => {
    const user = userEvent.setup();
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');
    const lineOf = (grip: string) =>
      screen
        .getByRole('button', { name: grip })
        .parentElement?.querySelector('[data-slot="edge-resizer"]') as HTMLElement;

    fireEvent.pointerDown(lineOf('Hide sidebar'), { button: 0, clientX: 380 });
    expect(shellTestState.resizes).toEqual(['left:drag']);
    await user.dblClick(lineOf('Hide sidebar'));
    expect(resets()).toEqual(['left:reset']);

    shellTestState.resizes = [];
    fireEvent.pointerDown(lineOf('Hide activity'), { button: 0, clientX: 900 });
    expect(shellTestState.resizes).toEqual(['right:drag']);
    await user.dblClick(lineOf('Hide activity'));
    expect(resets()).toEqual(['right:reset']);

    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('intent-activity-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide activity' })).toBeInTheDocument();

    // A folded panel has nothing to resize.
    await user.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expect(
      screen
        .getByRole('button', { name: 'Show sidebar' })
        .parentElement?.querySelector('[data-slot="edge-resizer"]'),
    ).toBeNull();
  });

  // jsdom does no layout, so this pins the class that keeps absolutely
  // positioned page content (sr-only option inputs) inside the page scroller
  // instead of overflowing the shell grid, which scrollIntoView then scrolls.
  it('makes the page scroller the containing block of page content', async () => {
    renderAtRoute('/space/p1/intent/i1');
    await screen.findByTestId('intent-activity-panel');

    const scroller = screen.getByRole('main').querySelector('[data-slot="page-scroller"]');
    expect(scroller).toHaveClass('relative');
  });
});
