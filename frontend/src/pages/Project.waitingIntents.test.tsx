import { INTENT_LIST_CAP } from '@/lib/intentListLimit';
import { expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiError } from '@/services/api';
import Project from './Project';

const http = vi.hoisted(() => ({ get: vi.fn<(path: string) => Promise<unknown>>() }));
vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: { get: (path: string) => http.get(path) },
}));
vi.mock('@/App', () => ({ preloadRoute: vi.fn() }));

const SPACE = { id: 'p1', name: 'Checkout', kind: 'v2', userRole: 'owner', trackers: [] };
const timestamp = '2026-11-21T11:00:00Z';
const completed = Array.from({ length: INTENT_LIST_CAP }, (_, index) => ({
  id: `done-${index + 1}`,
  title: `Completed intent ${index + 1}`,
  status: 'SUCCEEDED',
  createdAt: timestamp,
  updatedAt: timestamp,
  completedAt: timestamp,
}));
const approval = {
  id: 'approval',
  title: 'Approve deployment',
  status: 'WAITING',
  createdAt: timestamp,
  updatedAt: timestamp,
  pendingHumanTaskId: 'deployment-gate',
};

function mockRequests(waiting: () => Promise<unknown[]>) {
  http.get.mockReset().mockImplementation(async (path) => {
    if (path.startsWith('/projects?')) return { items: [SPACE], nextToken: null };
    if (path === '/projects/p1/intents' || path === '/projects/p1/intents?paged=1')
      return completed;
    if (path === '/projects/p1/intents?status=WAITING') return waiting();
    throw new Error(`Unexpected request ${path}`);
  });
}

function deferredIntents() {
  let resolve!: (intents: unknown[]) => void;
  const promise = new Promise<unknown[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function renderSpace(path = '/space/p1') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/space/:projectId" element={<Project />} />
      </Routes>
    </MemoryRouter>,
  );
}

it('keeps loaded rows visible and waits for the supplemental request before saying there are no matches', async () => {
  const waiting = deferredIntents();
  mockRequests(() => waiting.promise);
  const user = userEvent.setup();
  renderSpace();

  expect(await screen.findByRole('link', { name: 'Completed intent 1' })).toBeVisible();
  await user.click(screen.getByRole('radio', { name: 'Needs your attention' }));
  expect(screen.getByText('Loading waiting intents…')).toHaveAttribute('role', 'status');
  expect(screen.queryByText('No intents match these filters')).not.toBeInTheDocument();

  waiting.resolve([approval]);
  expect(await screen.findByRole('link', { name: 'Approve deployment' })).toBeVisible();
  expect(screen.queryByText('Loading waiting intents…')).not.toBeInTheDocument();
});

it('offers Retry after a waiting request fails and only shows no matches after it succeeds', async () => {
  const retry = deferredIntents();
  const waiting = vi
    .fn(() => retry.promise)
    .mockRejectedValueOnce(new ApiError(503, 'Service unavailable'));
  mockRequests(waiting);
  const user = userEvent.setup();
  renderSpace('/space/p1?filter=needs-attention');

  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load waiting intents");
  expect(screen.queryByText('No intents match these filters')).not.toBeInTheDocument();
  await user.click(screen.getByRole('radio', { name: 'All' }));
  expect(screen.getByRole('link', { name: 'Completed intent 1' })).toBeVisible();
  await user.click(screen.getByRole('radio', { name: 'Needs your attention' }));
  await user.click(screen.getByRole('button', { name: 'Retry' }));

  expect(waiting).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Loading waiting intents…')).toBeVisible();
  expect(screen.queryByText('No intents match these filters')).not.toBeInTheDocument();

  retry.resolve([]);
  expect(await screen.findByText('No intents match these filters')).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
