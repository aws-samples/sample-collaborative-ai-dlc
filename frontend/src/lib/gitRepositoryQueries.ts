import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import { qk } from './queryKeys';
import { getGitProviderService, githubAppService, type GitProvider } from '@/services/gitProvider';
import { MAX_LIST_PAGES } from '@/services/pagination';

export type RepoSource = 'oauth' | 'github-app';
export const REPOSITORIES_STALE_MS = 5 * 60_000;

// Keep provider discovery in the shared, session-bound cache. Separate App
// installations, personal connections and GitHub/GitLab hosts can expose different repos.
export function gitRepositoryListQuery(
  provider: GitProvider,
  instance?: string,
  source: RepoSource = 'oauth',
) {
  const service = getGitProviderService(provider, instance);
  return infiniteQueryOptions({
    queryKey: qk.gitRepositoryList(provider, instance, source),
    staleTime: REPOSITORIES_STALE_MS,
    gcTime: REPOSITORIES_STALE_MS,
    initialPageParam: 1,
    queryFn: async ({ pageParam, signal }) => {
      if (source === 'github-app')
        return { repos: await githubAppService.listRepos({ signal }, instance), nextPage: null };
      if (!service.listReposPage)
        return { repos: await service.listRepos({ signal }), nextPage: null };
      const page = await service.listReposPage(pageParam, { signal });
      // A server that predates paging answers with a bare array.
      return Array.isArray(page) ? { repos: page, nextPage: null } : page;
    },
    getNextPageParam: (last, pages) =>
      pages.length < MAX_LIST_PAGES ? (last.nextPage ?? undefined) : undefined,
  });
}

export function gitRepositorySearchQuery(
  provider: GitProvider,
  instance: string | undefined,
  term: string,
) {
  const service = getGitProviderService(provider, instance);
  return queryOptions({
    queryKey: qk.gitRepositorySearch(provider, instance, term),
    staleTime: REPOSITORIES_STALE_MS,
    gcTime: REPOSITORIES_STALE_MS,
    enabled: Boolean(service.searchRepos && term.trim().length >= 3),
    queryFn: ({ signal }) => service.searchRepos?.(term.trim(), { signal }) ?? Promise.resolve([]),
  });
}
