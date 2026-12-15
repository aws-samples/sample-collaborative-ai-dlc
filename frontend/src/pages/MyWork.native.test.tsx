import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import { MemoryRouter } from 'react-router';

// The mark of a native intent in the inbox of My work. The inbox is built from
// the summaries the shell keeps, so the summary has to carry the engine.

const fixtures = vi.hoisted(() => ({ projects: [] as unknown[] }));
vi.mock('@/lib/routePrefetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/routePrefetch')>()),
  prefetchHref: vi.fn(),
  cancelHrefPrefetch: vi.fn(),
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectsCache: () => ({
    projects: fixtures.projects,
    loading: false,
    error: null,
    refreshError: null,
    refresh: vi.fn(),
    invalidate: () => {},
  }),
  projectLastActivityAt: (p: { project: { lastActivityAt?: string | null } }) =>
    p.project.lastActivityAt ?? null,
}));
vi.mock('@/App', () => ({ preloadRoute: vi.fn() }));
import MyWork from './MyWork';
import { queryClient } from '@/lib/queryClient';
import { setProjectSort } from '@/hooks/useProjectSort';
import { qk } from '@/lib/queryKeys';

const NOW = new Date('2026-12-04T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const summary = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Intent ${id}`,
  status: 'WAITING',
  createdAt: hoursAgo(5),
  updatedAt: hoursAgo(2),
  completedAt: null,
  scope: null,
  pendingHumanTaskId: 'question',
  resumeRequired: false,
  ...extra,
});

const space = (intents: ReturnType<typeof summary>[]) => ({
  project: {
    id: 'shop',
    kind: 'v2',
    name: 'Shop',
    userRole: 'owner',
    createdAt: hoursAgo(500),
    lastActivityAt: hoursAgo(2),
    gitRepo: 'example/shop',
    gitProvider: 'github',
  },
  latestIntent: intents[0] ?? null,
  intents,
  activity: { inProgress: 0, attention: intents.length },
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  localStorage.clear();
  queryClient.clear();
  setProjectSort('attention');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('My work with a native intent', () => {
  it('marks the native intent that waits for an answer, and no other row', () => {
    fixtures.projects = [
      space([
        summary('native-1', { engine: 'native' }),
        summary('platform-1', { scope: 'feature' }),
      ]),
    ];

    render(
      <MemoryRouter>
        <MyWork />
      </MemoryRouter>,
    );

    const inbox = screen.getByRole('region', { name: /needs your attention/i });
    const rows = within(inbox).getAllByRole('listitem');
    const rowOf = (title: string) => {
      const found = rows.find((li) => within(li).queryByRole('link', { name: title }));
      expect(found).toBeDefined();
      return within(found as HTMLElement);
    };

    const badge = rowOf('Intent native-1').getByTestId('native-intent-badge');
    expect(badge).toHaveTextContent('Native');
    const meta = rowOf('Intent native-1').getByTestId('inbox-row-meta');
    expect(meta.firstElementChild).toBe(badge);
    expect(meta).toHaveTextContent(/^Native.*Shop$/);
    expect(rowOf('Intent platform-1').queryByTestId('native-intent-badge')).toBeNull();
    expect(rowOf('Intent platform-1').getByTestId('inbox-row-meta')).not.toHaveTextContent(
      'Native',
    );
  });

  // The inbox reads the stage of a row from the list of the space, which the
  // shell has loaded. A native intent has one once its run reported a stage,
  // and its row then reads as the row of a platform intent does.
  it('names the stage a native intent waits at, as for a platform intent, and none before it has one', () => {
    fixtures.projects = [
      space([
        summary('native-1', { engine: 'native' }),
        summary('platform-1'),
        summary('native-2', { engine: 'native' }),
      ]),
    ];
    queryClient.setQueryData(qk.projectIntents('shop'), [
      { id: 'native-1', currentStage: 'requirements-analysis', failureReason: null },
      { id: 'platform-1', currentStage: 'requirements-analysis', failureReason: null },
      { id: 'native-2', currentStage: null, failureReason: null },
    ]);

    render(
      <MemoryRouter>
        <MyWork />
      </MemoryRouter>,
    );

    const inbox = screen.getByRole('region', { name: /needs your attention/i });
    const metaOf = (title: string) => {
      const found = within(inbox)
        .getAllByRole('listitem')
        .find((li) => within(li).queryByRole('link', { name: title }));
      expect(found).toBeDefined();
      return within(found as HTMLElement).getByTestId('inbox-row-meta');
    };

    expect(metaOf('Intent native-1')).toHaveTextContent(/^Native.*Requirements Analysis.*Shop$/);
    expect(metaOf('Intent native-1').textContent).toBe(
      `Native${metaOf('Intent platform-1').textContent}`,
    );
    expect(metaOf('Intent native-2')).not.toHaveTextContent('Requirements Analysis');
    expect(metaOf('Intent native-2')).toHaveTextContent(/^Native.*Shop$/);
  });
});
