import { useCallback } from 'react';
import { useSettingsQuery } from '@/components/settings/useSettingsQuery';
import { trackerProvidersQuery } from '@/lib/settingsQueries';
import type { TrackerProviderStatus } from '@/services/trackers';

interface State {
  providers: TrackerProviderStatus[];
  /** No status known yet (first read, or a Retry after a failure). */
  loading: boolean;
  // True when the last read threw and no status is known. Callers can use
  // this to fall back to a permissive default rather than blocking the user on
  // a transient blip (e.g. Connect buttons let the user try the OAuth flow anyway).
  failed: boolean;
  /** Cached statuses are shown while a newer read is in flight. */
  refreshing: boolean;
  refresh: () => Promise<void>;
}

const EMPTY: TrackerProviderStatus[] = [];
const PROVIDERS = trackerProvidersQuery();

// `GET /trackers/providers` through the query cache (qk.trackerProviders,
// 60 s), shared by Admin, space settings and GitConnectButton. A remount
// within the freshness window renders from the cache without a request; an
// OAuth config write invalidates the entry and every reader refreshes.
export function useTrackerProviders({ enabled = true }: { enabled?: boolean } = {}): State {
  const query = useSettingsQuery(PROVIDERS, { enabled });
  const { reload } = query;
  const refresh = useCallback(async () => {
    await reload();
  }, [reload]);
  return {
    providers: query.data ?? EMPTY,
    loading: query.loading,
    failed: query.data === undefined && Boolean(query.error),
    refreshing: query.refreshing,
    refresh,
  };
}
