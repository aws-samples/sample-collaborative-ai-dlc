import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';

const fixtures = vi.hoisted(() => ({
  projects: [] as unknown[],
  loading: false,
  error: null as string | null,
  deleteSpace: vi.fn(),
  getDeletionMode: vi.fn(),
  refresh: vi.fn(),
  preloadRoute: vi.fn(),
  prefetchHref: vi.fn(),
}));
vi.mock('@/lib/routePrefetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/routePrefetch')>()),
  prefetchHref: fixtures.prefetchHref,
  cancelHrefPrefetch: vi.fn(),
}));
vi.mock('@/services/projects', () => ({
  projectsService: {
    delete: fixtures.deleteSpace,
    getDeletionMode: fixtures.getDeletionMode,
    list: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectsCache: () => ({
    projects: fixtures.projects,
    loading: fixtures.loading,
    error: fixtures.error,
    refresh: fixtures.refresh,
    invalidate: () => {},
  }),
  projectLastActivityAt: (p: { project: { lastActivityAt?: string | null } }) =>
    p.project.lastActivityAt ?? null,
}));
vi.mock('@/App', () => ({ preloadRoute: fixtures.preloadRoute }));
import Spaces from './Spaces';
import { CreateSpaceContext } from '@/components/layout/createSpaceDialog';
import { queryClient } from '@/lib/queryClient';
import { setProjectSort } from '@/hooks/useProjectSort';
import { TONE_CLASSES } from '@/lib/statusModel';

const NOW = new Date('2026-11-21T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

function intent(
  id: string,
  status: string,
  updatedAt: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    title: `Intent ${id}`,
    status,
    createdAt: updatedAt,
    updatedAt,
    completedAt: null,
    scope: 'feature',
    pendingHumanTaskId: null,
    resumeRequired: false,
    ...extra,
  };
}

function space(
  id: string,
  name: string,
  intents: ReturnType<typeof intent>[],
  project: Record<string, unknown> = {},
) {
  return {
    project: {
      id,
      kind: 'v2',
      name,
      userRole: 'owner',
      createdAt: daysAgo(200),
      lastActivityAt:
        intents.map((i) => i.updatedAt).toSorted((a, b) => b.localeCompare(a))[0] ?? daysAgo(200),
      gitRepo: `example/${id}`,
      gitProvider: 'github',
      ...project,
    },
    latestIntent: intents[0] ?? null,
    intents,
    activity: { inProgress: 0, attention: 0 },
  };
}

function CurrentLocation() {
  const { pathname, search } = useLocation();
  return <span data-testid="current-location">{pathname + search}</span>;
}

// Shell navigation is exercised fully in AppShell.test.tsx.
function Shell({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  return (
    <CreateSpaceContext.Provider value={() => navigate('/spaces/new')}>
      {children}
    </CreateSpaceContext.Provider>
  );
}

const spacesTree = (entries: string[]) => (
  <MemoryRouter initialEntries={entries}>
    <Shell>
      <CurrentLocation />
      <Routes>
        <Route path="/spaces/new" element={<h1>New space</h1>} />
        <Route path="/spaces" element={<Spaces />} />
        <Route path="/dashboard" element={<Spaces />} />
        <Route path="/space/:projectId" element={<h1>Space</h1>} />
        <Route path="/space/:projectId/settings" element={<h1>Space settings</h1>} />
      </Routes>
    </Shell>
  </MemoryRouter>
);

const renderSpaces = (entries: string[] = ['/dashboard']) => render(spacesTree(entries));
// The table is the remembered alternative to the cards.
const rememberListView = () => localStorage.setItem('aidlc-spaces-view', 'list');

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  localStorage.clear();
  queryClient.clear();
  setProjectSort('attention');
  fixtures.getDeletionMode.mockReset().mockResolvedValue({ archive: false });
});

afterEach(() => {
  fixtures.projects = [];
  fixtures.loading = false;
  fixtures.error = null;
  fixtures.deleteSpace.mockReset();
  fixtures.refresh.mockReset();
  fixtures.preloadRoute.mockReset();
  fixtures.prefetchHref.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Spaces — states', () => {
  it('shows "Spaces" as the page title and an empty state with one primary action', () => {
    renderSpaces();
    expect(screen.getByRole('heading', { level: 1, name: 'Spaces' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Search spaces' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'No spaces yet' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create your first space' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New space' })).not.toBeInTheDocument();
  });

  it('offers Browse spaces from the empty state', () => {
    renderSpaces();
    expect(
      screen.getByRole('link', {
        name: 'Or browse spaces you can ask to join',
      }),
    ).toHaveAttribute('href', '/browse-spaces');
  });

  it('shows skeleton rows while loading instead of flashing the empty state', () => {
    fixtures.loading = true;
    renderSpaces();
    expect(screen.getByRole('status', { name: 'Loading spaces' })).toBeInTheDocument();
    expect(screen.queryByText('No spaces yet')).not.toBeInTheDocument();
  });

  it('shows an error state with Retry when the portfolio cannot load', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.error = 'Network down';
    renderSpaces();
    expect(screen.getByRole('heading', { level: 2, name: "Couldn't load spaces" })).toBeVisible();
    expect(screen.getByText('Network down')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fixtures.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('No spaces yet')).not.toBeInTheDocument();
  });

  it('lists spaces only: the inbox lives on My work', () => {
    rememberListView();
    fixtures.projects = [
      space('retail', 'Retail', [
        intent('q1', 'WAITING', daysAgo(108), { pendingHumanTaskId: 'task-1' }),
        intent('f1', 'FAILED', daysAgo(56)),
      ]),
    ];
    renderSpaces();
    expect(screen.getByRole('table', { name: 'Spaces' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /needs your attention/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Intent q1' })).not.toBeInTheDocument();
  });

  it('leaves a reopenCreateSpace link to the shell, which opens the creation page', () => {
    fixtures.projects = [space('retail', 'Retail', [])];
    renderSpaces(['/dashboard?reopenCreateSpace=1&gitProvider=github']);
    expect(screen.getByRole('heading', { level: 1, name: 'Spaces' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Create space' })).not.toBeInTheDocument();
  });

  it.each(['/dashboard', '/spaces'])('is the same page at %s, never a redirect', (path) => {
    fixtures.projects = [space('retail', 'Retail', [])];
    renderSpaces([`${path}?reopenCreateSpace=1`]);
    expect(screen.getByRole('heading', { level: 1, name: 'Spaces' })).toBeInTheDocument();
    expect(screen.getByTestId('current-location')).toHaveTextContent(`${path}?reopenCreateSpace=1`);
  });
});

describe('Work status', () => {
  const retail = () =>
    space('retail', 'Retail', [
      intent('q1', 'WAITING', daysAgo(108), { pendingHumanTaskId: 'task-1' }),
      intent('f1', 'FAILED', daysAgo(56)),
      intent('r1', 'RUNNING', hoursAgo(0.1)),
      intent('r2', 'RUNNING', hoursAgo(2)),
      intent('w1', 'WAITING', daysAgo(3)),
    ]);
  const platform = () =>
    space('platform', 'Platform', [
      intent('q2', 'WAITING', daysAgo(10), { resumeRequired: true }),
      intent('s1', 'SUCCEEDED', daysAgo(1)),
    ]);
  const quiet = () => space('quiet', 'Quiet', [intent('s2', 'SUCCEEDED', hoursAgo(1))]);

  it('splits each space signal into pills and never counts a stalled run as live', () => {
    rememberListView();
    fixtures.projects = [quiet(), platform(), retail()];
    renderSpaces();
    const table = screen.getByRole('table', { name: 'Spaces' });
    const rows = within(table).getAllByRole('row');
    // Default order: spaces waiting on a human first, then the rest by activity.
    expect(rows.slice(1).map((r) => within(r).getByRole('rowheader').textContent)).toEqual([
      'Retail',
      'Platform',
      'Quiet',
    ]);
    const retailRow = rows[1];
    for (const pill of ['1 question', '1 failed', '1 running', '1 stalled'])
      expect(within(retailRow).getByText(pill)).toBeVisible();
    expect(within(retailRow).queryByText(/need attention/)).not.toBeInTheDocument();
    expect(within(rows[2]).getByText('1 question')).toBeVisible();
    expect(within(rows[3]).getByLabelText('No open work')).toBeInTheDocument();
  });

  it('does not make a pill a link to a filter the space page cannot apply', () => {
    rememberListView();
    fixtures.projects = [retail()];
    renderSpaces();
    const row = within(screen.getByRole('table', { name: 'Spaces' })).getAllByRole('row')[1];
    for (const pill of ['1 question', '1 failed', '1 stalled'])
      expect(within(row).queryByRole('link', { name: pill })).not.toBeInTheDocument();
    for (const link of within(row).queryAllByRole('link'))
      expect(link.getAttribute('href')).not.toContain('filter=');
  });

  describe('access requests', () => {
    // The space list reports the number only to an Owner of a discoverable space.
    const asked = (count: number, intents: ReturnType<typeof intent>[] = []) =>
      space('asked', 'Asked for', intents, { pendingAccessRequests: count });

    it('shows on a card how many people asked to join, with a link to decide', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      fixtures.projects = [
        asked(2),
        quiet(),
        space('none', 'None', [], { pendingAccessRequests: 0 }),
      ];
      renderSpaces();
      const pills = screen.getAllByRole('link', { name: /access request/ });
      expect(pills).toHaveLength(1);
      expect(pills[0]).toHaveAccessibleName('2 access requests');
      expect(pills[0]).toHaveAttribute('href', '/space/asked/settings?tab=members');
      // A request waits for someone like a question does, not like a stalled run.
      expect(pills[0]).toHaveClass(...TONE_CLASSES.waiting.pill.split(' '));
      await user.click(pills[0]);
      expect(screen.getByTestId('current-location')).toHaveTextContent(
        '/space/asked/settings?tab=members',
      );
    });

    it('shows in the table one request beside the work of the space, or alone', () => {
      rememberListView();
      fixtures.projects = [
        asked(1, [intent('r1', 'RUNNING', hoursAgo(0.1))]),
        space('only', 'Only asked', [], { pendingAccessRequests: 3 }),
        quiet(),
      ];
      renderSpaces();
      const rowOf = (name: string) =>
        screen.getByRole('rowheader', { name }).closest('tr') as HTMLTableRowElement;
      expect(within(rowOf('Asked for')).getByText('1 running')).toBeVisible();
      expect(
        within(rowOf('Asked for')).getByRole('link', { name: '1 access request' }),
      ).toHaveAttribute('href', '/space/asked/settings?tab=members');
      expect(
        within(rowOf('Only asked')).getByRole('link', { name: '3 access requests' }),
      ).toBeVisible();
      expect(within(rowOf('Only asked')).queryByLabelText('No open work')).not.toBeInTheDocument();
      expect(within(rowOf('Quiet')).getByLabelText('No open work')).toBeInTheDocument();
      expect(
        within(rowOf('Quiet')).queryByRole('link', { name: /access request/ }),
      ).not.toBeInTheDocument();
    });

    it('puts a space with a request among those that need attention in the default order', () => {
      rememberListView();
      fixtures.projects = [
        quiet(),
        space('failing', 'Failing', [intent('f1', 'FAILED', hoursAgo(0.5))]),
        space('only', 'Only asked', [], { pendingAccessRequests: 1 }),
      ];
      renderSpaces();
      const table = screen.getByRole('table', { name: 'Spaces' });
      const rows = within(table).getAllByRole('row').slice(1);
      expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual([
        'Only asked',
        'Failing',
        'Quiet',
      ]);
    });
  });
});

describe('Create space navigation', () => {
  it.each(['New space', 'Create your first space'])(
    'opens the creation page from "%s"',
    async (button) => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      fixtures.projects = button === 'New space' ? [space('retail', 'Retail', [])] : [];
      renderSpaces();
      await user.click(screen.getByRole('button', { name: button }));
      expect(screen.getByTestId('current-location')).toHaveTextContent('/spaces/new');
      expect(screen.getByRole('heading', { name: 'New space' })).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    },
  );
});

describe('Spaces cards', () => {
  it.each(['grid', 'list'])('offers the same owner-only actions in %s view', async (view) => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    localStorage.setItem('aidlc-spaces-view', view);
    fixtures.projects = [
      space('retail', 'Retail', []),
      space('member', 'Member space', [], { userRole: 'member' }),
      space('viewer', 'Viewer space', [], { userRole: 'viewer' }),
      space('unknown', 'Unknown role', [], { userRole: undefined }),
    ];
    renderSpaces();

    expect(screen.getAllByRole('button', { name: /Actions for space/ })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Space settings',
      'Delete space',
    ]);
    expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/dashboard$/);
  });

  it.each([false, true])(
    'opens settings from the card menu without navigating to the space (active intents: %s)',
    async (hasIntents) => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      fixtures.projects = [
        space('retail', 'Retail', hasIntents ? [intent('r1', 'RUNNING', hoursAgo(0.1))] : []),
      ];
      renderSpaces();

      await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
      expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/dashboard$/);
      await user.click(screen.getByRole('menuitem', { name: 'Space settings' }));
      expect(screen.getByTestId('current-location')).toHaveTextContent(
        /^\/space\/retail\/settings$/,
      );
    },
  );

  it('supports keyboard opening, dismissal and selection of the card menu', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [space('retail', 'Retail', [])];
    renderSpaces();

    screen.getByRole('link', { name: 'Retail' }).focus();
    await user.tab();
    const trigger = screen.getByRole('button', { name: 'Actions for space Retail' });
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Space settings' })).toHaveFocus();
    expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/dashboard$/);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}{ArrowDown}{Enter}');
    expect(screen.getByRole('alertdialog', { name: 'Delete Retail?' })).toBeVisible();
    expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/dashboard$/);
    expect(fixtures.deleteSpace).not.toHaveBeenCalled();
  });

  it('requires confirmation before deleting from a card and lets the owner cancel', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [space('retail', 'Retail', [intent('r1', 'RUNNING', hoursAgo(0.1))])];
    fixtures.deleteSpace.mockResolvedValueOnce(undefined);
    renderSpaces();

    const openDelete = async () => {
      await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
      await user.click(screen.getByRole('menuitem', { name: 'Delete space' }));
      expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/dashboard$/);
      return screen.getByRole('alertdialog', { name: 'Delete Retail?' });
    };
    const dialog = await openDelete();
    await within(dialog).findByText(/running or waiting work/);
    expect(fixtures.deleteSpace).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(fixtures.deleteSpace).not.toHaveBeenCalled();

    const confirmation = await openDelete();
    await within(confirmation).findByText(/cannot be undone/);
    await user.click(within(confirmation).getByRole('button', { name: 'Delete space' }));
    expect(fixtures.deleteSpace).toHaveBeenCalledExactlyOnceWith('retail', false);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('current-location')).toHaveTextContent(/^\/dashboard$/);
  });

  it("are the default view and fold each space's open intents behind one line, what needs someone first", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [
      space('retail', 'Retail', [
        intent('r1', 'RUNNING', hoursAgo(0.1)),
        intent('q1', 'WAITING', daysAgo(108), { pendingHumanTaskId: 'task-1' }),
        intent('s1', 'SUCCEEDED', daysAgo(1)),
        intent('r2', 'RUNNING', hoursAgo(0.2)),
        intent('r3', 'RUNNING', hoursAgo(0.3)),
        intent('r4', 'RUNNING', hoursAgo(0.4)),
        intent('r5', 'RUNNING', hoursAgo(0.5)),
        intent('r6', 'RUNNING', hoursAgo(1)),
      ]),
      space('quiet', 'Quiet', [intent('s2', 'SUCCEEDED', hoursAgo(1))]),
    ];
    renderSpaces();
    expect(screen.queryByRole('table', { name: 'Spaces' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Retail' })).toHaveAttribute('href', '/space/retail');
    expect(screen.queryByText('example/retail')).not.toBeInTheDocument();
    // Owners keep Delete on the card, whatever the screen size.
    await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
    expect(screen.getByRole('menuitem', { name: 'Delete space' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Folded by default: no intent rows until asked; a quiet space has no line.
    const toggle = screen.getByRole('button', { name: '7 active intents' });
    expect(toggle).toHaveAccessibleDescription('Last activity 6m ago');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('link', { name: /Intent q1/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /active intent/ })).toBe(toggle);

    const activityTime = within(toggle).getByText('6m ago');
    expect(activityTime).not.toHaveAttribute('tabindex');
    await user.click(activityTime);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('list');
    const rows = within(list)
      .getAllByRole('listitem')
      .map((item) => within(item).getByRole('link'));
    // The question first, then the newest runs; five at most, each with its pill.
    expect(rows.map((row) => row.getAttribute('href'))).toEqual([
      '/space/retail/intent/q1',
      '/space/retail/intent/r1/observability',
      '/space/retail/intent/r2/observability',
      '/space/retail/intent/r3/observability',
      '/space/retail/intent/r4/observability',
    ]);
    expect(rows[0]).toHaveTextContent('Waiting for input');
    expect(rows[1]).toHaveTextContent('Running');
    expect(screen.getByRole('link', { name: '2 more in the space' })).toHaveAttribute(
      'href',
      '/space/retail',
    );
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '2 more in the space' })).not.toBeInTheDocument();
  });
  it('shows a resume-needed intent as "Needs resume", the same pill as My work and the space row', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [
      space('platform', 'Platform', [
        intent('q2', 'WAITING', daysAgo(10), { resumeRequired: true }),
      ]),
    ];
    renderSpaces();
    await user.click(screen.getByRole('button', { name: '1 active intent' }));
    const row = screen.getByRole('link', { name: /Intent q2/ });
    expect(row).toHaveTextContent('Needs resume');
    expect(row).not.toHaveTextContent('Waiting for input');
  });
});

describe('Spaces table', () => {
  it('is the remembered alternative, shows the role only when not Owner and uses relative times', () => {
    rememberListView();
    fixtures.projects = [
      space('retail', 'Retail', [intent('s1', 'SUCCEEDED', daysAgo(1))]),
      space('platform', 'Platform', [intent('s2', 'SUCCEEDED', daysAgo(40))], {
        userRole: 'member',
        gitRepo: undefined,
        kind: 'v1',
      }),
    ];
    renderSpaces();

    const table = screen.getByRole('table', { name: 'Spaces' });
    const rows = within(table).getAllByRole('row');
    const headers = within(rows[0])
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers).toEqual(['Space', 'Work status', 'Repository', 'Last activity', 'Actions']);
    expect(headers).not.toContain('Role');

    expect(within(rows[1]).getByRole('link', { name: 'Retail' })).toHaveAttribute(
      'href',
      '/space/retail',
    );
    expect(within(rows[1]).queryByText(/owner/i)).not.toBeInTheDocument();
    expect(within(rows[2]).getByText('Member')).toBeVisible();
    expect(within(rows[2]).getByText('Legacy · read-only')).toBeVisible();

    expect(within(rows[1]).getAllByRole('cell')[1]).toHaveTextContent('example/retail');
    expect(within(rows[2]).getAllByRole('cell')[1]).toHaveTextContent('—');

    const retailTime = within(rows[1]).getAllByRole('cell')[2].querySelector('time');
    const platformTime = within(rows[2]).getAllByRole('cell')[2].querySelector('time');
    expect(retailTime).toHaveAttribute('dateTime', daysAgo(1));
    expect(retailTime).toHaveTextContent('1d ago');
    expect(platformTime).toHaveAttribute('dateTime', daysAgo(40));

    // Members get no destructive row menu; owners do.
    expect(screen.getByRole('button', { name: 'Actions for space Retail' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Actions for space Platform' }),
    ).not.toBeInTheDocument();
  });

  it('is chosen from the cards and remembered', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [space('retail', 'Retail', [intent('s1', 'SUCCEEDED', daysAgo(1))])];
    renderSpaces();
    expect(screen.queryByRole('table', { name: 'Spaces' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getByRole('table', { name: 'Spaces' })).toBeInTheDocument();
    expect(localStorage.getItem('aidlc-spaces-view')).toBe('list');
    await user.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(screen.queryByRole('table', { name: 'Spaces' })).not.toBeInTheDocument();
    expect(localStorage.getItem('aidlc-spaces-view')).toBe('grid');
  });

  it('says that the space is archived when the platform archives deleted spaces', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [space('retail', 'Retail', [])];
    fixtures.getDeletionMode.mockResolvedValue({ archive: true });
    fixtures.deleteSpace.mockResolvedValueOnce(undefined);
    renderSpaces();
    await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete space' }));
    const dialog = screen.getByRole('alertdialog');
    await within(dialog).findByText(/will be archived/);
    expect(dialog).not.toHaveTextContent(/cannot be undone/);
    await user.click(within(dialog).getByRole('button', { name: 'Archive space' }));
    expect(fixtures.deleteSpace).toHaveBeenCalledExactlyOnceWith('retail', true);
  });

  it('does not offer the delete while its outcome is unknown', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [space('retail', 'Retail', [])];
    fixtures.getDeletionMode.mockRejectedValue(new Error('down'));
    renderSpaces();
    await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete space' }));
    const dialog = screen.getByRole('alertdialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not check');
    expect(within(dialog).getByRole('button', { name: 'Delete space' })).toBeDisabled();
  });

  it('retains a failed delete confirmation with its error', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    fixtures.projects = [space('retail', 'Retail', [intent('r1', 'RUNNING', hoursAgo(0.1))])];
    fixtures.deleteSpace.mockRejectedValueOnce(new Error('Space still in use'));
    renderSpaces();
    await user.click(screen.getByRole('button', { name: 'Actions for space Retail' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete space' }));
    const dialog = screen.getByRole('alertdialog');
    // Names the space, so a delete from the wrong card is caught here.
    expect(within(dialog).getByRole('heading', { name: 'Delete Retail?' })).toBeInTheDocument();
    await within(dialog).findByText(/running or waiting work/);
    await user.click(within(dialog).getByRole('button', { name: 'Delete space' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Space still in use');
    expect(dialog).toBeVisible();
  });

  it('shows card-shaped placeholders while loading in the default card view', () => {
    fixtures.loading = true;
    renderSpaces();
    expect(screen.getByTestId('spaces-skeleton-grid')).toBeInTheDocument();
    expect(screen.queryByTestId('spaces-skeleton-list')).not.toBeInTheDocument();
  });

  it('keeps list placeholders while loading when the table view is remembered', () => {
    rememberListView();
    fixtures.loading = true;
    renderSpaces();
    expect(screen.getByTestId('spaces-skeleton-list')).toBeInTheDocument();
    expect(screen.queryByTestId('spaces-skeleton-grid')).not.toBeInTheDocument();
  });
});
