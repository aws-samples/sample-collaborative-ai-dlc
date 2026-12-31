import { infiniteQueryOptions } from '@tanstack/react-query';
import { qk } from './queryKeys';
import { getGitProviderService, githubAppService, type GitProvider } from '@/services/gitProvider';
import type { InfiniteData } from '@tanstack/react-query';
import type { RepositoryPage } from '@/services/gitProvider';

export type RepoSource = 'oauth' | 'github-app';
export const REPOSITORIES_STALE_MS = 5 * 60_000;

// Keep provider discovery in the shared, session-bound cache. Separate App
// installations, personal connections and GitHub/GitLab hosts can expose different repos.
export function gitRepositoryListQuery(
  provider: GitProvider,
  instance?: string,
  source: RepoSource = 'oauth',
) {
  return repositoryQuery(provider, instance, source, '');
}

function repositoryQuery(
  provider: GitProvider,
  instance: string | undefined,
  source: RepoSource,
  search: string,
) {
  const service = getGitProviderService(provider, instance);
  const queryKey = search
    ? qk.gitRepositorySearch(provider, instance, search)
    : qk.gitRepositoryList(provider, instance, source);
  return infiniteQueryOptions({
    queryKey,
    staleTime: REPOSITORIES_STALE_MS,
    gcTime: REPOSITORIES_STALE_MS,
    initialPageParam: null as string | null,
    retry: false,
    queryFn: async ({ pageParam, signal, client }): Promise<RepositoryPage> => {
      const result =
        source === 'github-app'
          ? await githubAppService.discoverRepos(pageParam, search, { signal }, instance)
          : await service.discoverRepos(pageParam, search, { signal });
      // A backend predating the opt-in still returns its legacy bare array.
      if (Array.isArray(result)) return { repos: result, nextCursor: null };
      if (
        !result ||
        !Array.isArray(result.repos) ||
        (result.nextCursor !== null &&
          (typeof result.nextCursor !== 'string' || !result.nextCursor))
      )
        throw new Error('Invalid repository continuation. Refresh to restart discovery.');
      const params =
        client.getQueryData<InfiniteData<RepositoryPage, string | null>>(queryKey)?.pageParams ??
        [];
      const position = params.indexOf(pageParam);
      const previous = pageParam === null ? [] : position < 0 ? params : params.slice(0, position);
      if (
        result.nextCursor !== null &&
        (result.nextCursor === pageParam || previous.includes(result.nextCursor))
      )
        throw new Error('Repeated repository continuation. Refresh to restart discovery.');
      return result;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function gitRepositorySearchQuery(
  provider: GitProvider,
  instance: string | undefined,
  term: string,
) {
  return repositoryQuery(provider, instance, 'oauth', term.trim());
}
