// Cancellation must reach the transport: when the cache aborts a graph read (a
// superseding fetch, an invalidation, a cancelled prefetch), the HTTP request
// itself stops instead of competing with the current screen. Only the API
// client is stubbed, so the query runs its real fetcher and service.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/services/api', async (importActual) => {
  const actual = await importActual<typeof import('@/services/api')>();
  return { ...actual, api: { ...actual.api, get } };
});

import { queryClient } from './queryClient';
import { intentGraphQuery } from '@/hooks/useIntentGraph';
import { intentsService } from '@/services/intents';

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

beforeEach(() => {
  queryClient.clear();
  get
    .mockReset()
    .mockImplementation((_path: string, options?: { signal?: AbortSignal }) => pending(options));
});
afterEach(() => queryClient.clear());

describe('a cancelled cached graph read aborts its HTTP request', () => {
  it('removing the query aborts the request', async () => {
    const query = intentGraphQuery('p1', 'i1');
    const read = queryClient.fetchQuery(query).catch((error: unknown) => error);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(signalOf(0)?.aborted).toBe(false);
    queryClient.removeQueries({ queryKey: query.queryKey });
    await read;
    expect(signalOf(0)?.aborted).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a forced refetch aborts the request it supersedes', async () => {
    const query = intentGraphQuery('p1', 'i1');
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

describe('the graph read forwards the request options to api.get', () => {
  beforeEach(() => get.mockReset().mockResolvedValue({ nodes: [], edges: [] }));

  it('passes the signal through', async () => {
    const signal = new AbortController().signal;
    await intentsService.graph('p1', 'i1', { signal });
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1/graph', { signal });
  });

  it('without options the request stays the plain GET', async () => {
    await intentsService.graph('p1', 'i1');
    expect(get.mock.calls).toEqual([['/projects/p1/intents/i1/graph']]);
  });
});
