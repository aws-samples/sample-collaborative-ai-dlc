import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { agentsService, type AgentCapabilities } from '@/services/agents';

// How often a page re-reads while the backend refreshes its stored model lists.
const REFRESH_POLL_MS = 3_000;

/**
 * The one project capability read (CLI availability and model lists). The New
 * Intent page starts it so a cold backend answers while the form is filled in;
 * the compose page shows it. Both use this query, so they share one request
 * and one cached answer, and credential or agent-settings writes drop it
 * (services/agents.ts): a page opened after such a write shows its loader, not
 * the answer from before it.
 *
 * The read deliberately ignores the abort signal: a read whose signal was
 * consumed is cancelled when its last reader unmounts, which would drop the
 * request in flight while the compose page is still loading its chunk.
 *
 * `refreshing` means the backend answered from stored model lists older than
 * its limit and is re-reading them; CLI availability in that answer is already
 * exact. The query re-reads until the flag clears, and stops when a read
 * fails: the last answer stays, so its flag would otherwise keep every open
 * page asking a backend that is failing.
 */
export function projectCapabilitiesQuery(projectId: string | null | undefined) {
  return queryOptions({
    queryKey: qk.projectCapabilities(projectId ?? ''),
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    queryFn: projectId
      ? (): Promise<AgentCapabilities> => agentsService.getProjectCapabilities(projectId, true)
      : skipToken,
    refetchInterval: (query) =>
      query.state.status !== 'error' && query.state.data?.refreshing ? REFRESH_POLL_MS : false,
  });
}

/** Reads (and keeps reading while `refreshing`) the capabilities of one space. */
export function useProjectCapabilities(projectId: string | null | undefined) {
  return useQuery(projectCapabilitiesQuery(projectId));
}
