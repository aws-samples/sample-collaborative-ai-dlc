import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';

// Cancel in the list of a space, for a native intent whose agent runs. The row
// menu takes its rule from the menu of the intent page, and the page of the
// space owns the confirmation: both have to know the engine of the row.

const useProjectCache = vi.fn();
const spaceIntents = vi.hoisted(() => ({ intents: [] as unknown[] }));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: (...a: unknown[]) => useProjectCache(...a),
  useProjectSprintsCache: () => ({ sprints: [] }),
  useProjectsCache: () => ({ invalidate: () => {} }),
  useSpaceIntents: () => ({
    intents: spaceIntents.intents,
    loading: false,
    error: null,
    updatedAt: null,
    refresh: vi.fn().mockResolvedValue(undefined),
  }),
}));
const cancelIntent = vi.fn().mockResolvedValue(undefined);
vi.mock('@/services/intents', () => ({
  intentsService: {
    list: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue(undefined),
    cancel: (...a: unknown[]) => cancelIntent(...a),
  },
}));
vi.mock('@/services/projects', () => ({ projectsService: {} }));
vi.mock('@/services/api', () => ({ api: { get: vi.fn() } }));
vi.mock('@/App', () => ({ preloadRoute: vi.fn() }));

import Project from './Project';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';

const SPACE = {
  id: 'p1',
  name: 'Shop',
  kind: 'v2',
  workflowId: 'aidlc-v2',
  gitRepo: 'acme/shop',
  gitProvider: 'github',
  userRole: 'member',
  trackers: [],
};

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

// A row as the list of a space holds it. A native intent carries its engine.
function running(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    status: 'RUNNING',
    createdAt: minutesAgo(20),
    updatedAt: minutesAgo(2),
    completedAt: null,
    currentStage: null,
    pendingHumanTaskId: null,
    workflowId: 'aidlc-v2',
    ...extra,
  };
}
const NATIVE = { engine: 'native', workflowId: null };

const renderSpace = () =>
  render(
    <MemoryRouter initialEntries={['/space/p1']}>
      <Routes>
        <Route path="/space/:projectId" element={<Project />} />
      </Routes>
    </MemoryRouter>,
  );

const openRowMenu = (title: string) =>
  userEvent.click(screen.getByRole('button', { name: `Actions for intent ${title}` }));

beforeEach(() => {
  useProjectCache.mockReset().mockReturnValue({ project: SPACE, loading: false });
  cancelIntent.mockReset().mockResolvedValue(undefined);
  spaceIntents.intents = [];
  localStorage.clear();
  queryClient.clear();
});

describe('Cancel in the list of a space while a native intent runs', () => {
  it('stops the running agent after a confirmation that says what happens', async () => {
    spaceIntents.intents = [running('n1', 'Health endpoint', NATIVE)];
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    renderSpace();

    await openRowMenu('Health endpoint');
    const item = screen.getByRole('menuitem', { name: 'Cancel run' });
    expect(item).not.toHaveAttribute('aria-disabled');
    await userEvent.click(item);

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading', { name: 'Cancel this run?' })).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      'The running agent will be stopped and "Health endpoint" will end as cancelled. What the agent wrote stays in the workspace and is not delivered.',
    );
    expect(dialog).not.toHaveTextContent('pending questions');
    expect(cancelIntent).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel run' }));

    await waitFor(() => expect(cancelIntent).toHaveBeenCalledWith('p1', 'n1'));
    expect(cancelIntent).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.projectIntents('p1') }),
    );
    invalidate.mockRestore();
  });

  it('keeps the run when the confirmation is declined', async () => {
    spaceIntents.intents = [running('n1', 'Health endpoint', NATIVE)];
    renderSpace();

    await openRowMenu('Health endpoint');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Keep run' }),
    );

    expect(cancelIntent).not.toHaveBeenCalled();
  });

  it('still refuses a running platform intent in the same list, with the reason', async () => {
    spaceIntents.intents = [
      running('n1', 'Health endpoint', NATIVE),
      running('p2', 'Cart quantity stepper'),
    ];
    renderSpace();

    await openRowMenu('Cart quantity stepper');
    const item = screen.getByRole('menuitem', { name: /Cancel run/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('The engine still reports this run as running.');
    await userEvent.click(item);

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(cancelIntent).not.toHaveBeenCalled();
  });

  it('still refuses to delete a running native intent', async () => {
    useProjectCache.mockReturnValue({ project: { ...SPACE, userRole: 'owner' }, loading: false });
    spaceIntents.intents = [running('n1', 'Health endpoint', NATIVE)];
    renderSpace();

    await openRowMenu('Health endpoint');
    expect(screen.getByRole('menuitem', { name: 'Cancel run' })).not.toHaveAttribute(
      'aria-disabled',
    );
    const remove = screen.getByRole('menuitem', { name: /Delete intent/ });
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(remove).toHaveTextContent('The engine still reports this run as running.');
  });

  it('keeps the confirmation of a native intent that waits, where no agent runs', async () => {
    spaceIntents.intents = [
      running('n1', 'Health endpoint', { ...NATIVE, status: 'WAITING', pendingHumanTaskId: 'g1' }),
    ];
    renderSpace();

    await openRowMenu('Health endpoint');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Cancel run' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(
      '"Health endpoint" will stop and its pending questions will be retired',
    );
    expect(dialog).not.toHaveTextContent('The running agent will be stopped');
  });
});

// A start over is an action of the page of an intent, where its confirmation
// and the reason of the failure are. The list of a space does not offer it.
describe('Start over in the list of a space', () => {
  it.each(['FAILED', 'CANCELLED'])(
    'is not in the row menu of a %s native intent',
    async (status) => {
      useProjectCache.mockReturnValue({ project: { ...SPACE, userRole: 'owner' }, loading: false });
      spaceIntents.intents = [
        running('n1', 'Health endpoint', { ...NATIVE, status, completedAt: minutesAgo(1) }),
      ];
      renderSpace();

      await openRowMenu('Health endpoint');
      expect(screen.getByRole('menuitem', { name: /Delete intent/ })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /Start over/ })).toBeNull();
    },
  );
});
