import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';

// The real My work page, portfolio cache and services; only the HTTP layer is mocked.
const http = vi.hoisted(() => ({ get: vi.fn<(path: string) => Promise<unknown>>() }));
vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: { get: (path: string) => http.get(path) },
}));
vi.mock('@/App', () => ({ preloadRoute: vi.fn() }));

import MyWork from './MyWork';
import { ApiError } from '@/services/api';
import { queryClient } from '@/lib/queryClient';

const NOW = new Date('2026-11-21T12:00:00Z');

const SPACE = {
  id: 'p1',
  name: 'Checkout',
  kind: 'v2',
  userRole: 'owner',
  gitProvider: 'github',
  gitRepo: 'acme/checkout',
  trackers: [],
  createdAt: '2026-01-01T00:00:00Z',
};

const QUESTION = {
  id: 'i1',
  title: 'Pick the payment provider',
  status: 'WAITING',
  createdAt: '2026-11-21T11:00:00Z',
  updatedAt: '2026-11-21T11:00:00Z',
  completedAt: null,
  scope: 'feature',
  pendingHumanTaskId: 'q-1',
  resumeRequired: false,
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  queryClient.clear();
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  http.get.mockReset();
  vi.useRealTimers();
});

describe('My work — refreshing the space list', () => {
  it('does not give the all-clear when a refresh of the spaces fails, and Retry reveals the new question', async () => {
    let spaces: () => Promise<unknown> = async () => ({ items: [SPACE], nextToken: null });
    let intents: unknown[] = [];
    http.get.mockImplementation(async (path) => {
      if (path.startsWith('/projects?')) return spaces();
      if (path === '/projects/p1/intents' || path === '/projects/p1/intents?paged=1')
        return intents;
      throw new Error(`unexpected request ${path}`);
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <MemoryRouter>
        <MyWork />
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Nothing needs you right now' }),
    ).toBeVisible();

    // A question arrives while the next refresh of the space list fails.
    intents = [QUESTION];
    spaces = async () => {
      throw new ApiError(503, 'Service unavailable');
    };
    await act(() => vi.advanceTimersByTimeAsync(35_000));

    expect(
      await screen.findByRole('heading', { level: 2, name: "Couldn't check every space" }),
    ).toBeVisible();
    expect(screen.getByText(/couldn't refresh your spaces/i)).toBeVisible();
    expect(screen.queryByText('Nothing needs you right now')).not.toBeInTheDocument();

    spaces = async () => ({ items: [SPACE], nextToken: null });
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('link', { name: 'Pick the payment provider' })).toBeVisible();
    expect(screen.queryByText("Couldn't check every space")).not.toBeInTheDocument();
    expect(screen.queryByText(/may be incomplete/i)).not.toBeInTheDocument();
  });

  it('does not say there are no spaces when a refresh of an empty space list fails, and Retry reveals the new space and its question', async () => {
    let spaces: () => Promise<unknown> = async () => ({ items: [], nextToken: null });
    http.get.mockImplementation(async (path) => {
      if (path.startsWith('/projects?')) return spaces();
      if (path === '/projects/p1/intents' || path === '/projects/p1/intents?paged=1')
        return [QUESTION];
      throw new Error(`unexpected request ${path}`);
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <MemoryRouter>
        <MyWork />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { level: 2, name: 'No spaces yet' })).toBeVisible();

    // The reader is added to a space with a question while the next refresh of the space list fails.
    spaces = async () => {
      throw new ApiError(503, 'Service unavailable');
    };
    await act(() => vi.advanceTimersByTimeAsync(35_000));

    expect(
      await screen.findByRole('heading', { level: 2, name: "Couldn't check every space" }),
    ).toBeVisible();
    expect(screen.getByText(/couldn't refresh your spaces/i)).toBeVisible();
    expect(screen.queryByText('No spaces yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create your first space' })).not.toBeInTheDocument();

    spaces = async () => ({ items: [SPACE], nextToken: null });
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('link', { name: 'Pick the payment provider' })).toBeVisible();
    expect(screen.queryByText("Couldn't check every space")).not.toBeInTheDocument();
    expect(screen.queryByText(/may be incomplete/i)).not.toBeInTheDocument();
  });
});
