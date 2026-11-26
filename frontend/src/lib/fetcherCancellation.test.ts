// Cancellation must reach the transport: when the cache aborts a read (a
// superseding fetch, an invalidation, a cancelled prefetch), the HTTP request
// itself stops instead of competing with the current screen. Only the API
// client is stubbed, so each query runs its real fetcher and service.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/services/api', async (importActual) => {
  const actual = await importActual<typeof import('@/services/api')>();
  return { ...actual, api: { ...actual.api, get } };
});

import { queryClient } from './queryClient';
import type { FetchQueryOptions } from '@tanstack/react-query';
type QueryOptions = FetchQueryOptions<any, any, any, any>;
import { intentCompiledQuery } from './intentEntry';
import { intentGraphQuery } from '@/hooks/useIntentGraph';
import { projectIntentsQuery } from '@/hooks/useProjectsCache';
import { intentsService, type IntentDetail } from '@/services/intents';
import { projectsService } from '@/services/projects';
import { sprintsService } from '@/services/sprints';

const abortError = () => new DOMException('The request was aborted.', 'AbortError');

// A request that only ends when its signal aborts (or when the test settles it).
function pending(options?: { signal?: AbortSignal }) {
  return new Promise((_resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) return reject(abortError());
    signal?.addEventListener('abort', () => reject(abortError()));
  });
}

const signalOf = (call: number) => (get.mock.calls[call]?.[1] as { signal?: AbortSignal })?.signal;

async function abortedByRemove(query: QueryOptions) {
  const read = queryClient.fetchQuery(query).catch((error: unknown) => error);
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  expect(signalOf(0)?.aborted).toBe(false);
  queryClient.removeQueries({ queryKey: query.queryKey });
  await read;
  return signalOf(0);
}

const detail = (pin: boolean) =>
  ({
    intent: {
      id: 'i1',
      projectId: 'p1',
      workflowId: 'w1',
      workflowVersion: 2,
      methodologyRelease: pin ? { releaseId: 'aidlc:2', importerRevision: 4 } : null,
    },
  }) as IntentDetail;

beforeEach(() => {
  queryClient.clear();
  get
    .mockReset()
    .mockImplementation((_path: string, options?: { signal?: AbortSignal }) => pending(options));
});
afterEach(() => queryClient.clear());

describe('a cancelled cached read aborts its HTTP request', () => {
  it.each<[string, () => QueryOptions]>([
    ['portfolio intents list', () => projectIntentsQuery('p1')],
    ['intent graph', () => intentGraphQuery('p1', 'i1')],
    ['intent compiled (unpinned)', () => intentCompiledQuery(detail(false))],
    ['intent compiled (pinned)', () => intentCompiledQuery(detail(true))],
  ])('%s', async (_name, query) => {
    expect((await abortedByRemove(query()))?.aborted).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a forced refetch aborts the request it supersedes', async () => {
    const query = projectIntentsQuery('p1');
    void queryClient.fetchQuery(query).catch(() => undefined);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
    void queryClient.fetchQuery({ ...query, staleTime: 0 }).catch(() => undefined);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(signalOf(0)?.aborted).toBe(true);
    expect(signalOf(1)?.aborted).toBe(false);
    queryClient.removeQueries({ queryKey: query.queryKey });
  });
});

describe('service reads forward the request options to api.get', () => {
  const options = () => ({ signal: new AbortController().signal });

  beforeEach(() => get.mockReset().mockResolvedValue({ items: [], nextToken: null }));

  it.each<[string, (o: ReturnType<typeof options>) => Promise<unknown>, string]>([
    ['projects list', (o) => projectsService.list(o), '/projects?paged=1'],
    ['intent graph', (o) => intentsService.graph('p1', 'i1', o), '/projects/p1/intents/i1/graph'],
    ['intent audit', (o) => intentsService.audit('p1', 'i1', o), '/projects/p1/intents/i1/audit'],
    ['v1 sprints', (o) => sprintsService.list('p1', o), '/projects/p1/sprints'],
  ])('%s', async (_name, read, path) => {
    const o = options();
    await read(o);
    expect(get).toHaveBeenCalledWith(path, { signal: o.signal });
  });

  it('without options the request stays the plain GET', async () => {
    await intentsService.graph('p1', 'i1');
    await sprintsService.list('p1');
    expect(get.mock.calls).toEqual([['/projects/p1/intents/i1/graph'], ['/projects/p1/sprints']]);
  });
});
