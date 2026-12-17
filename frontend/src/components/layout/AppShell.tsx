import {
  SpacePermissionsProvider,
  SpacePermissionsNotice,
} from '@/contexts/SpacePermissionsContext';
import { Outlet, useParams, useLocation, useSearchParams, useNavigate } from 'react-router';
import { cn } from '@/lib/utils';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { AppSidebar } from '@/components/layout/AppSidebar';
import { AppHeader } from '@/components/layout/AppHeader';
import {
  FOLDED_PANEL_WIDTH,
  FoldedPanelStrip,
  PanelEdgeDivider,
  PanelEdgeHandle,
} from '@/components/layout/PanelEdgeHandle';
import { ACTIVITY_PANEL_ID } from '@/components/layout/activityPanelId';
import { detectSection } from '@/components/layout/IntentPipelineBar';
// Lazy: the activity panels pull react-markdown (+ transitively heavy deps)
// that don't belong in the eager main chunk — they only render when a side
// panel is open on sprint/intent routes.
const ActivityPanel = lazy(() =>
  import('@/components/layout/ActivityPanel').then((m) => ({
    default: m.ActivityPanel,
  })),
);
const IntentActivityPanel = lazy(() =>
  import('@/components/layout/IntentActivityPanel').then((m) => ({
    default: m.IntentActivityPanel,
  })),
);
const DiscussionPanel = lazy(() =>
  import('@/components/discussion/DiscussionPanel').then((m) => ({
    default: m.DiscussionPanel,
  })),
);
// Lazy: the v1 sprint bar (and its v1 services/hooks) only renders on sprint
// routes; v2 pages must not pay for it in the shell chunk.
const SprintPipelineBar = lazyWithPreload(() =>
  import('@/components/layout/SprintPipelineBar').then((m) => ({
    default: m.SprintPipelineBar,
  })),
);
import { StatusBar } from '@/components/layout/StatusBar';
import { CommandPalette } from '@/components/layout/CommandPalette';
import { NotificationToasts } from '@/components/notifications/NotificationToasts';
import { DiscussionProvider, useDiscussions } from '@/components/discussion/DiscussionProvider';
import { IntentProvider, useIntentOptional } from '@/contexts/IntentContext';
import { isAgentRunning } from '@/lib/nativeIntent';
import { useProjectSprintsCache } from '@/hooks/useProjectsCache';
import { CreateSpaceContext } from './createSpaceDialog';
import {
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  lazy,
  Suspense,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { PANELS_INLINE_MIN_WIDTH, usePanelsInline } from '@/hooks/usePanelsInline';
import { isGitProvider } from '@/services/gitProvider';
import { useResizablePanel } from '@/hooks/useResizablePanel';
import { useScrollbarWidth } from '@/hooks/useScrollbarWidth';
import { lazyWithPreload } from '@/lib/lazyWithPreload';
import { setLastIntentSection } from '@/lib/intentSectionPreference';
import { useLayoutEffect } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { installNavIntent } from '@/lib/navIntent';
import { notifyNavigation } from '@/lib/routePrefetch';
import { useIdleNext } from '@/hooks/useIdleNext';
import { isImeComposing } from '@/lib/ime';

// ---------------------------------------------------------------------------
// Route classification: determines whether the activity panel should default
// open (Work routes) or closed (non-work intent sections, top-level pages).
// Exported for testing.
// ---------------------------------------------------------------------------

const NON_WORK_SUFFIXES = ['/graph', '/audit', '/observability'];

function isIntentCreationRoute(pathname: string): boolean {
  return /\/intent\/(?:new|[^/]+\/compose)\/?$/.test(pathname);
}

/** True when the given pathname represents a "work" route where the panel opens. */
export function shouldDefaultOpen(pathname: string): boolean {
  // Sprint routes are always work routes.
  if (/\/sprint\//.test(pathname)) return true;
  // Intent creation is a focused form, not an active intent workspace.
  if (isIntentCreationRoute(pathname)) return false;
  // Intent routes: open unless the path ends with a non-work section.
  if (/\/intent\//.test(pathname)) {
    return !NON_WORK_SUFFIXES.some((suffix) => pathname.endsWith(suffix));
  }
  // Top-level (dashboard, observability, blocks, etc.) — panel hidden anyway.
  return false;
}

// Below PANELS_INLINE_MIN_WIDTH (hooks/usePanelsInline) BOTH side panels
// render as modal drawers over the content instead of grid columns. One
// shared breakpoint keeps the two panels' behavior consistent, and the
// activity drawer never opens by itself there — it would cover the page.
export { PANELS_INLINE_MIN_WIDTH };

export const ACTIVITY_PANEL_OPEN_STORAGE_KEY = 'aidlc-activity-panel-open';

export { ACTIVITY_PANEL_ID };

export const MAIN_CONTENT_ID = 'main-content';

/**
 * Initial open state of the activity panel. Narrow viewports always start
 * closed; wide viewports honor the persisted desktop preference when there is
 * one, otherwise the route default.
 */
export function shouldActivityPanelDefaultOpen({
  width,
  persisted,
  route,
}: {
  width: number;
  persisted: boolean | null | undefined;
  route: string;
}): boolean {
  if (width < PANELS_INLINE_MIN_WIDTH) return false;
  return persisted ?? shouldDefaultOpen(route);
}

function readPersistedActivityPanelOpen(): boolean | null {
  try {
    const raw = window.localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY);
    return raw === null ? null : raw === 'true';
  } catch {
    return null;
  }
}

function writePersistedActivityPanelOpen(open: boolean) {
  try {
    window.localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, String(open));
  } catch {
    // Storage unavailable (private mode, quota): the preference is session-only.
  }
}

// Side panel sizing: user-resizable on large screens from the panel's handle
// (a drag on the grip or on the divider line, the arrow keys while the grip
// has focus, a double click on the line to reset), persisted across sessions.
// A docked panel without a grip is resized from its divider line alone.
// The activity panel can grow until only the sidebar and MAIN_MIN_WIDTH of
// main content are left, so wide previews (tables, diagrams) fit beside it.
const ACTIVITY_PANEL_SIZING = {
  storageKey: 'aidlc-activity-panel-width',
  defaultWidth: 380,
  minWidth: 300,
  maxWidth: Number.POSITIVE_INFINITY,
  viewportFraction: 1,
  anchor: 'right',
} as const;
const MAIN_MIN_WIDTH = 360;

const SIDEBAR_SIZING = {
  storageKey: 'aidlc-sidebar-width',
  defaultWidth: 260,
  minWidth: 200,
  maxWidth: 420,
  viewportFraction: 0.3,
  anchor: 'left',
} as const;

function DraftDiscussionPanel({ onClose }: { onClose: () => void }) {
  const discussions = useDiscussions();
  return (
    <Suspense fallback={null}>
      <div className="flex h-full w-full min-w-0 bg-sidebar">
        <DiscussionPanel key={discussions?.activeDiscussion?.id} onClose={onClose} />
      </div>
    </Suspense>
  );
}

/**
 * The activity panel as a drawer. During intent creation the drawer holds one
 * discussion thread and nothing else, so dismissing it (Escape, a tap on the
 * scrim) closes that thread as the thread's own close button does. The Sheet
 * takes that Escape before the thread sees it.
 */
function ActivityDrawer({
  open,
  threadOnly,
  onClose,
  children,
}: {
  open: boolean;
  threadOnly: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const discussions = useDiscussions();
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        if (threadOnly) discussions?.close();
        onClose();
      }}
    >
      {children}
    </Sheet>
  );
}

// The grip on an open drawer keeps the height of the grip the closed drawer
// leaves in the page, between the header (h-12) and the status bar (h-6).
const DRAWER_GRIP_CLASS = 'top-12 bottom-6';

type EdgeHandleProps = Pick<
  ComponentProps<typeof PanelEdgeHandle>,
  | 'open'
  | 'offset'
  | 'pageScrollbar'
  | 'onToggle'
  | 'onResizeStart'
  | 'onResizeKey'
  | 'onResizeReset'
  | 'drawer'
  | 'className'
  | 'id'
>;

function SidebarEdgeHandle(props: EdgeHandleProps) {
  return (
    <PanelEdgeHandle
      {...props}
      side="left"
      name="sidebar"
      shortcutHint="⌘B"
      keyShortcuts="Meta+B Control+B"
      controls="app-sidebar"
    />
  );
}

/** The activity grip also says when an agent is running behind the fold. */
function ActivityEdgeHandle(props: EdgeHandleProps) {
  const intent = useIntentOptional();
  return (
    <PanelEdgeHandle
      {...props}
      side="right"
      name="activity"
      shortcutHint="⌥⌘B"
      keyShortcuts="Alt+Meta+B Alt+Control+B"
      controls={ACTIVITY_PANEL_ID}
      live={isAgentRunning(intent?.stageRows ?? [], intent?.detail?.intent)}
    />
  );
}

/** True while the reader types somewhere that has its own use for the keys. */
function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
      null
  );
}

export function AppShell() {
  return (
    <>
      {/* Next to the layout, not inside it: the layout remounts everything
      below its space permissions when the space changes, which would drop the
      toasts on screen and reopen the personal connection. */}
      <NotificationToasts />
      <AppShellLayout />
    </>
  );
}

function AppShellLayout() {
  const { sprintId, projectId, intentId } = useParams<{
    sprintId: string;
    projectId: string;
    intentId: string;
  }>();
  const location = useLocation();
  const { user, isPlatformAdmin } = useAuth();
  const navContext = useRef({
    user: { isPlatformAdmin },
    currentHref: location.pathname + location.search,
  });
  useLayoutEffect(() => {
    navContext.current = {
      user: { isPlatformAdmin },
      currentHref: location.pathname + location.search,
    };
    if (user) notifyNavigation(navContext.current.currentHref, navContext.current.user);
  }, [location.key, location.pathname, location.search, user, isPlatformAdmin]);
  useEffect(() => {
    if (user) return installNavIntent(() => navContext.current);
  }, [user]);
  useIdleNext(Boolean(user), isPlatformAdmin);
  const inSprint = !!sprintId;
  // v2 intent pages get their own 3-tab activity panel (IntentActivityPanel),
  // mounted in the same slots as the sprint one and backed by IntentProvider.
  const inIntent = !!intentId;
  const creatingIntent = isIntentCreationRoute(location.pathname);
  const onProjectPage = !!projectId && !inSprint && !inIntent;
  // Graph pages render a full-bleed canvas with their own toolbar: the shell's
  // content padding would float that toolbar mid-pane, so drop it there.
  const onGraphPage = location.pathname.endsWith('/graph');

  useEffect(() => {
    if (intentId) setLastIntentSection(intentId, detectSection(location.pathname));
  }, [intentId, location.pathname]);

  const panelsInline = usePanelsInline();
  // The page's own scrollbar runs down the activity side of the page: the grip
  // a closed activity drawer leaves on that screen edge stands clear of it.
  const [pageScrollerRef, pageScrollbar] = useScrollbarWidth();
  const navigate = useNavigate();
  const openCreateSpace = useCallback(() => {
    if (location.pathname === '/spaces/new') return;
    navigate('/spaces/new', { state: { returnTo: location.pathname + location.search } });
  }, [navigate, location.pathname, location.search]);
  const [searchParams] = useSearchParams();
  // Older links and OAuth callbacks still use this flag. Replace the callback
  // entry so Back cannot reopen creation, and retain its provider and instance.
  useEffect(() => {
    if (searchParams.get('reopenCreateSpace') !== '1') return;
    const provider = searchParams.get('gitProvider');
    const creation = new URLSearchParams();
    if (isGitProvider(provider)) creation.set('gitProvider', provider);
    const instanceKey = provider === 'github' ? 'githubInstance' : 'gitlabInstance';
    const instance = searchParams.get(instanceKey);
    if ((provider === 'gitlab' || provider === 'github') && instance)
      creation.set(instanceKey, instance);
    const rest = new URLSearchParams(searchParams);
    rest.delete('reopenCreateSpace');
    rest.delete('gitProvider');
    rest.delete('gitlabInstance');
    rest.delete('githubInstance');
    const returnTo =
      location.pathname === '/spaces/new'
        ? '/dashboard'
        : location.pathname + (rest.size ? `?${rest}` : '');
    navigate(`/spaces/new${creation.size ? `?${creation}` : ''}`, {
      replace: true,
      state: { returnTo },
    });
  }, [searchParams, navigate, location.pathname]);

  // On a project page (not in a sprint) the activity panel surfaces the
  // latest active sprint so it stays useful outside a sprint context.
  const { sprints: projectSprints } = useProjectSprintsCache(onProjectPage ? projectId : null);
  const latestActiveSprintId = useMemo(() => {
    if (inSprint) return sprintId;
    const active = projectSprints.find(
      (s) => s.currentAgentStatus === 'running' || s.currentAgentStatus === 'waiting',
    );
    return active?.id ?? projectSprints[0]?.id ?? null;
  }, [inSprint, sprintId, projectSprints]);

  const [activityPanelOpen, setActivityPanelOpen] = useState(() =>
    shouldActivityPanelDefaultOpen({
      width: window.innerWidth,
      persisted: readPersistedActivityPanelOpen(),
      route: location.pathname,
    }),
  );
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const sidebarCollapsed = panelsInline ? desktopSidebarCollapsed : !mobileSidebarOpen;
  const sidebarPanel = useResizablePanel(SIDEBAR_SIZING);
  const activityPanel = useResizablePanel({
    ...ACTIVITY_PANEL_SIZING,
    // What the main column and the sidebar (or the strip it folds into) keep.
    reserveWidth:
      MAIN_MIN_WIDTH +
      (sidebarCollapsed
        ? FOLDED_PANEL_WIDTH
        : Math.min(sidebarPanel.width, Math.round(window.innerWidth * 0.3))),
  });
  const activityOverlayRef = useRef<HTMLDivElement | null>(null);
  const activityReturnFocusRef = useRef<HTMLElement | null>(null);
  const shouldFocusActivityOverlayRef = useRef(false);

  // Track the route category so the panel default reapplies on section
  // navigation but not on every render — preserves manual toggle. The first
  // run only records the category: the initial state already applied the
  // viewport rule, and re-applying the route default here would pop the
  // overlay open on narrow screens.
  const prevRouteDefault = useRef<boolean | null>(null);
  useEffect(() => {
    const nextDefault = shouldDefaultOpen(location.pathname);
    if (prevRouteDefault.current === null) {
      prevRouteDefault.current = nextDefault;
      return;
    }
    if (nextDefault !== prevRouteDefault.current) {
      prevRouteDefault.current = nextDefault;
      setActivityPanelOpen(
        shouldActivityPanelDefaultOpen({
          width: window.innerWidth,
          persisted: null,
          route: location.pathname,
        }),
      );
    }
  }, [location.pathname]);

  const showSidebar = !sidebarCollapsed;
  // In two steps: a drawer the reader closes slides out, while a page without
  // an activity panel has none at once.
  const activityHosted =
    (inSprint || inIntent || onProjectPage) && (!creatingIntent || (inIntent && discussionOpen));
  const showActivity = activityHosted && activityPanelOpen;

  const toggleSidebar = useCallback(() => {
    if (panelsInline) setDesktopSidebarCollapsed((prev) => !prev);
    else setMobileSidebarOpen((prev) => !prev);
  }, [panelsInline]);
  const closeMobileSidebar = useCallback(() => {
    setMobileSidebarOpen(false);
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('#sidebar-toggle')?.focus();
    });
  }, []);

  // A drawer belongs to the current narrow-screen view. Close it when the
  // user navigates or switches back to the inline desktop layout.
  useEffect(() => {
    setMobileSidebarOpen(false);
  }, [location.key, panelsInline]);

  // Below the breakpoint the activity panel is an overlay that never opens by
  // itself: a panel docked in a wider window closes when it narrows.
  const wasPanelsInline = useRef(panelsInline);
  useEffect(() => {
    if (wasPanelsInline.current && !panelsInline) setActivityPanelOpen(false);
    wasPanelsInline.current = panelsInline;
  }, [panelsInline]);

  const closeActivityPanel = useCallback(() => {
    setActivityPanelOpen(false);
    shouldFocusActivityOverlayRef.current = false;
    const returnFocus = activityReturnFocusRef.current;
    activityReturnFocusRef.current = null;
    if (!returnFocus) return;
    window.requestAnimationFrame(() => {
      if (returnFocus.isConnected) returnFocus.focus();
    });
  }, []);
  // Opening a discussion pops the activity panel (the thread renders there).
  const showActivityPanel = useCallback(() => {
    if (!showActivity && (creatingIntent || !panelsInline)) {
      const activeElement = document.activeElement;
      activityReturnFocusRef.current =
        activeElement instanceof HTMLElement && activeElement !== document.body
          ? activeElement
          : null;
      shouldFocusActivityOverlayRef.current = !panelsInline;
    }
    setActivityPanelOpen(true);
  }, [showActivity, creatingIntent, panelsInline]);
  const toggleActivity = useCallback(() => {
    if (panelsInline) writePersistedActivityPanelOpen(!activityPanelOpen);
    if (activityPanelOpen) closeActivityPanel();
    else showActivityPanel();
  }, [activityPanelOpen, closeActivityPanel, panelsInline, showActivityPanel]);

  // The reader opens and closes the activity panel on sprint and intent pages,
  // but not while creating an intent.
  const activityToggleAvailable = !creatingIntent && (inSprint || inIntent);

  // VS Code's pair: Cmd/Ctrl+B for the sidebar, Alt+Cmd/Ctrl+B for the activity
  // panel. Not while typing, where Cmd/Ctrl+B is bold.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.repeat) return;
      // With Alt held, macOS reports the character Alt produces: go by the key's position.
      if (event.altKey ? event.code !== 'KeyB' : event.key.toLowerCase() !== 'b') return;
      if (isTypingTarget(event.target)) return;
      // A drawer is modal: while one is open, the other panel's shortcut waits.
      const drawerOpen = panelsInline ? null : showSidebar ? 'sidebar' : showActivity && 'activity';
      if (!event.altKey) {
        event.preventDefault();
        if (drawerOpen !== 'activity') toggleSidebar();
      } else if (activityToggleAvailable) {
        event.preventDefault();
        if (drawerOpen !== 'sidebar') toggleActivity();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activityToggleAvailable,
    panelsInline,
    showActivity,
    showSidebar,
    toggleActivity,
    toggleSidebar,
  ]);

  useEffect(() => {
    if (!showActivity || panelsInline || !shouldFocusActivityOverlayRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      const overlay = activityOverlayRef.current;
      if (!overlay) return;
      const closeButton = overlay.querySelector<HTMLElement>(
        '[aria-label="Close activity panel"], [aria-label="Close discussion"]',
      );
      (closeButton ?? overlay).focus();
      shouldFocusActivityOverlayRef.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [panelsInline, showActivity]);

  // Grid columns only contain panels that render INLINE at the current
  // breakpoint — overlay panels must not reserve track space.
  // A folded inline panel keeps a strip on its screen edge, under the grip that
  // opens it again.
  const foldedColumn = `${FOLDED_PANEL_WIDTH}px`;
  const leftColumn = !panelsInline
    ? null
    : showSidebar
      ? `min(${sidebarPanel.width}px, 30vw)`
      : foldedColumn;
  const rightColumn = !panelsInline
    ? null
    : showActivity
      ? // Never wider than what leaves the sidebar and MAIN_MIN_WIDTH, also after
        // the window shrinks below a stored width.
        `min(${activityPanel.width}px, max(${ACTIVITY_PANEL_SIZING.minWidth}px, calc(100vw - ${leftColumn} - ${MAIN_MIN_WIDTH}px)))`
      : activityToggleAvailable
        ? foldedColumn
        : null;
  const gridColumns = [leftColumn, 'minmax(0, 1fr)', rightColumn].filter(Boolean).join(' ');
  // The activity grip and its centred divider stand in the 24 px page gutter.
  // 20 px of it lie outside the scroller, which leaves the page's scrollbar
  // to the left of the whole handle; the scroller keeps the other 4 px as
  // padding, so the page's content does not touch that scrollbar.
  const activityGripDocked = Boolean(rightColumn) && activityToggleAvailable;
  // What the activity panel shows, docked or as a drawer. Where the reader may
  // toggle the panel, its grip is the one control that closes it, so the panel
  // shows no button of its own.
  const activityPanelClose = activityToggleAvailable ? undefined : closeActivityPanel;
  const activityPanelBody = creatingIntent ? (
    <DraftDiscussionPanel onClose={closeActivityPanel} />
  ) : inIntent ? (
    <Suspense fallback={null}>
      <IntentActivityPanel onClose={activityPanelClose} />
    </Suspense>
  ) : (
    <Suspense fallback={null}>
      <ActivityPanel
        sprintId={inSprint ? sprintId : (latestActiveSprintId ?? undefined)}
        onClose={activityPanelClose}
      />
    </Suspense>
  );

  return (
    <SpacePermissionsProvider projectId={projectId}>
      <CreateSpaceContext.Provider value={openCreateSpace}>
        <TooltipProvider delayDuration={200}>
          {/* DiscussionProvider sits above BOTH the routed pages and the
          ActivityPanel so the Discussions tab, the entry-point buttons and the
          panel-hosted thread share one state.
          IntentProvider is likewise always mounted (inert off intent routes)
          so the routed IntentView and the AppShell-hosted IntentActivityPanel
          share one fetch/realtime/output-buffer state. */}
          <DiscussionProvider onDiscussionOpen={showActivityPanel} onOpenChange={setDiscussionOpen}>
            <IntentProvider onAgentFocus={showActivityPanel}>
              <div className="flex h-dvh flex-col bg-background">
                <a
                  href={`#${MAIN_CONTENT_ID}`}
                  onClick={(event) => {
                    event.preventDefault();
                    document.getElementById(MAIN_CONTENT_ID)?.focus();
                  }}
                  className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                >
                  Skip to content
                </a>
                {/* Header. It has no panel toggles: a side panel opens and closes
                from the grip on its edge. */}
                <AppHeader onOpenCommand={() => setCommandOpen(true)} />
                <SpacePermissionsNotice />

                {/* Main content area (relative: the panel grips are placed in it,
              clipped between header and status bar) */}
                <div
                  className="relative flex-1 overflow-hidden grid"
                  style={{ gridTemplateColumns: gridColumns }}
                >
                  {/* Sidebar - inline column on lg+. Its divider is the line of
                  its handle, which also resizes it. */}
                  {showSidebar && panelsInline && (
                    <aside
                      id="app-sidebar"
                      aria-label="Main navigation"
                      className="relative flex overflow-hidden"
                    >
                      <AppSidebar onCreateSpace={openCreateSpace} />
                    </aside>
                  )}
                  {!showSidebar && panelsInline && <FoldedPanelStrip onOpen={toggleSidebar} />}
                  {leftColumn && (
                    <SidebarEdgeHandle
                      open={showSidebar}
                      offset={leftColumn}
                      onToggle={toggleSidebar}
                      onResizeStart={sidebarPanel.handleResizeStart}
                      onResizeKey={sidebarPanel.handleResizeKey}
                      onResizeReset={sidebarPanel.resetWidth}
                    />
                  )}
                  {/* Below the breakpoint the sidebar is a drawer. Closed, it leaves
                  its grip in the page gutter on the left screen edge. A phone has
                  no room for it next to the edge of an open activity drawer. */}
                  {!panelsInline && !showSidebar && (
                    <SidebarEdgeHandle
                      drawer
                      id="sidebar-toggle"
                      open={false}
                      onToggle={toggleSidebar}
                      className={showActivity ? 'max-[568px]:hidden' : undefined}
                    />
                  )}

                  {/* Main content */}
                  <main
                    id={MAIN_CONTENT_ID}
                    tabIndex={-1}
                    className="h-full overflow-hidden min-w-0 flex flex-col outline-none"
                  >
                    {inSprint && (
                      <Suspense fallback={<div aria-hidden="true" className="h-11 border-b" />}>
                        <SprintPipelineBar />
                      </Suspense>
                    )}
                    {/* `relative` makes the page scroller the containing block of
                    absolutely positioned page content (the `sr-only` inputs of
                    question options, for one). Without it that content resolves
                    against the grid, gives the grid scrollable overflow, and a
                    `scrollIntoView` near the end of the page scrolls the whole
                    grid out of view. A page that brings its own scroller
                    (`h-full overflow-y-auto`) makes it `relative` for the same
                    reason: otherwise that content resolves against this
                    scroller, which then scrolls as well. */}
                    <div
                      ref={pageScrollerRef}
                      data-slot="page-scroller"
                      className={cn(
                        'relative flex-1 overflow-y-auto min-w-0',
                        onGraphPage
                          ? 'overflow-hidden'
                          : activityGripDocked
                            ? 'mr-5 py-6 pl-6 pr-1'
                            : 'px-6 py-6',
                      )}
                    >
                      <Outlet />
                    </div>
                  </main>

                  {/* Activity panel - inline column on lg+. Its divider is the
                  line of its handle, which also resizes it. */}
                  {rightColumn && activityGripDocked && (
                    <ActivityEdgeHandle
                      open={showActivity}
                      offset={rightColumn}
                      onToggle={toggleActivity}
                      onResizeStart={activityPanel.handleResizeStart}
                      onResizeKey={activityPanel.handleResizeKey}
                      onResizeReset={activityPanel.resetWidth}
                    />
                  )}
                  {/* Where the reader closes the panel from a button of its own
                  (the discussion thread during intent creation, the panel of a
                  space page) there is no grip: the line alone resizes. */}
                  {rightColumn && showActivity && !activityGripDocked && (
                    <PanelEdgeDivider
                      side="right"
                      offset={rightColumn}
                      label={creatingIntent ? 'Resize discussion panel' : 'Resize activity panel'}
                      controls={ACTIVITY_PANEL_ID}
                      width={activityPanel.width}
                      minWidth={ACTIVITY_PANEL_SIZING.minWidth}
                      maxWidth={activityPanel.effectiveMaxWidth}
                      onResizeStart={activityPanel.handleResizeStart}
                      onResizeKey={activityPanel.handleResizeKey}
                      onResizeReset={activityPanel.resetWidth}
                    />
                  )}
                  {showActivity && panelsInline && (
                    <aside
                      id={ACTIVITY_PANEL_ID}
                      aria-label={creatingIntent ? 'Discussion panel' : 'Activity panel'}
                      // The handle owns the divider. Suppress the panel body's
                      // border here; drawers keep their own edge styling.
                      className="relative flex min-w-0 overflow-hidden shadow-[-4px_0_12px_-4px_rgba(0,0,0,0.08)] dark:shadow-[-4px_0_12px_-4px_rgba(0,0,0,0.4)] [&>*]:border-l-0"
                    >
                      {activityPanelBody}
                    </aside>
                  )}
                  {!showActivity && panelsInline && activityToggleAvailable && (
                    <FoldedPanelStrip onOpen={toggleActivity} />
                  )}

                  {/* Below the breakpoint both panels are drawers of the same kind: the
                  shared Sheet brings the scrim, the slide, tap-outside and Escape
                  to close, and focus return. A drawer's grip rides on its edge,
                  so the box inside does the clipping. */}
                  <Sheet
                    open={showSidebar && !panelsInline}
                    onOpenChange={(open) => !open && closeMobileSidebar()}
                  >
                    <SheetContent
                      side="left"
                      id="app-sidebar"
                      aria-describedby={undefined}
                      className="flex w-72 max-w-[85vw] p-0 [&>button]:hidden"
                    >
                      <SheetTitle className="sr-only">Main navigation</SheetTitle>
                      <div className="flex min-w-0 flex-1 overflow-hidden">
                        <AppSidebar variant="drawer" onCreateSpace={openCreateSpace} />
                      </div>
                      <SidebarEdgeHandle
                        drawer
                        open
                        offset="100%"
                        onToggle={closeMobileSidebar}
                        className={DRAWER_GRIP_CLASS}
                      />
                    </SheetContent>
                  </Sheet>
                  {/* The activity drawer exists only on a page that hosts the panel:
                  leaving such a page takes it along at once. It leaves a sliver
                  of the page, so it has an edge for its grip. */}
                  {!panelsInline && activityHosted && (
                    <ActivityDrawer
                      open={activityPanelOpen}
                      threadOnly={creatingIntent}
                      onClose={closeActivityPanel}
                    >
                      <SheetContent
                        ref={activityOverlayRef}
                        side="right"
                        id={ACTIVITY_PANEL_ID}
                        aria-describedby={undefined}
                        // Escape during an IME composition only cancels the composition.
                        onEscapeKeyDown={(event) => {
                          if (isImeComposing(event)) event.preventDefault();
                        }}
                        className="flex w-[calc(100%-28px)] max-w-md p-0 sm:max-w-md [&>button]:hidden"
                      >
                        <SheetTitle className="sr-only">
                          {creatingIntent ? 'Discussion panel' : 'Activity panel'}
                        </SheetTitle>
                        <div className="flex min-w-0 flex-1 overflow-hidden">
                          {activityPanelBody}
                        </div>
                        {activityToggleAvailable && (
                          <ActivityEdgeHandle
                            drawer
                            open
                            offset="100%"
                            onToggle={toggleActivity}
                            className={DRAWER_GRIP_CLASS}
                          />
                        )}
                      </SheetContent>
                    </ActivityDrawer>
                  )}
                  {/* Closed, the activity drawer leaves its grip on the right screen
                  edge, beside the page's scrollbar where a narrow desktop window
                  shows one. The grip stays mounted, hidden, while the drawer is
                  open: that is where focus returns. */}
                  {!panelsInline && activityToggleAvailable && (
                    <ActivityEdgeHandle
                      drawer
                      open={false}
                      pageScrollbar={pageScrollbar}
                      onToggle={toggleActivity}
                      className={showActivity ? 'invisible' : undefined}
                    />
                  )}
                </div>

                {/* Status bar */}
                <StatusBar />

                {/* Command palette */}
                <CommandPalette
                  open={commandOpen}
                  onOpenChange={setCommandOpen}
                  onCreateSpace={openCreateSpace}
                />
              </div>
            </IntentProvider>
          </DiscussionProvider>
        </TooltipProvider>
      </CreateSpaceContext.Provider>
    </SpacePermissionsProvider>
  );
}
