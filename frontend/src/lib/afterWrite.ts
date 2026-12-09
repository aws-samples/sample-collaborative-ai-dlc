import type { QueryKey } from '@tanstack/react-query';
import { queryClient } from './queryClient';

// Runs `outdate` on the views under `queryKey`, then restarts every read of
// them that was in flight, so its waiters get post-write data.
function supersede(queryKey: QueryKey, outdate: () => void): void {
  const pending = queryClient.getQueryCache().findAll({ queryKey, fetchStatus: 'fetching' });
  outdate();
  for (const query of pending)
    void queryClient
      .fetchQuery({ ...query.options, queryKey: query.queryKey, staleTime: 0 })
      .catch(() => {});
}

/**
 * Marks every cached view under `prefixes` stale once a read changed it
 * (`invalidateQueries`) and supersedes reads that started before it: a read
 * in flight is cancelled and restarted, so its waiters get post-write data.
 */
export function refreshAfterWrite(...prefixes: QueryKey[]): void {
  for (const queryKey of prefixes)
    supersede(queryKey, () => {
      void queryClient.cancelQueries({ queryKey }, { silent: true });
      void queryClient.invalidateQueries({ queryKey });
    });
}

/**
 * Like `refreshAfterWrite`, for a view whose pre-write answer must not be
 * shown while the next read runs (it would state what the write just changed).
 * The cached answer is dropped instead of marked stale: a screen showing the
 * view goes back to loading and reads again, and a screen opened later starts
 * without an answer.
 */
export function dropAfterWrite(...prefixes: QueryKey[]): void {
  for (const queryKey of prefixes)
    supersede(queryKey, () => {
      // An answer nobody shows or waits for is simply forgotten.
      queryClient.removeQueries({ queryKey, type: 'inactive', fetchStatus: 'idle' });
      void queryClient.resetQueries({ queryKey });
    });
}

/** Runs a write, then refreshes `prefixes`. A failed write may still have been applied. */
export const afterWrite = <T>(write: Promise<T>, ...prefixes: QueryKey[]): Promise<T> =>
  write.finally(() => refreshAfterWrite(...prefixes));
