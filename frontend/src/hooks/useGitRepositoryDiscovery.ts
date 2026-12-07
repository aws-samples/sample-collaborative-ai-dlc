import { useState, useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { getGitProviderService, type GitProvider, type GitRepo } from '@/services/gitProvider';
import { MAX_LIST_PAGES } from '@/services/pagination';
import { ApiError } from '@/services/api';
import { queryClient, querySessionOpen } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import {
  gitRepositoryListQuery,
  gitRepositorySearchQuery,
  type RepoSource,
} from '@/lib/gitRepositoryQueries';

// GitLab ignores shorter search terms.
const MIN_SERVER_SEARCH_LENGTH = 3;
const SERVER_SEARCH_DEBOUNCE_MS = 300;

// Keep search discoveries resolvable after the search is cleared.
const mergeRepos = (current: GitRepo[], more: GitRepo[]) => {
  const known = new Set(current.map((r) => r.id));
  const added = more.filter((r) => !known.has(r.id));
  return added.length ? [...current, ...added] : current;
};

function needsAuthorization(error: unknown, provider: GitProvider, source: RepoSource) {
  if (source !== 'oauth' || provider === 'codecommit' || !(error instanceof ApiError)) return false;
  if (typeof error.body?.reconnect === 'boolean') return error.body.reconnect;
  return [401, 403].includes(error.status);
}

export function useGitRepositoryDiscovery(
  provider: GitProvider,
  instance?: string,
  repoSource: RepoSource = 'oauth',
) {
  const service = useMemo(() => getGitProviderService(provider, instance), [provider, instance]);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const catalog = useInfiniteQuery({
    ...gitRepositoryListQuery(provider, instance, repoSource),
    enabled: querySessionOpen,
  });
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), SERVER_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const canSearch = repoSource === 'oauth' && Boolean(service.searchRepos);
  const matches = useQuery({
    ...gitRepositorySearchQuery(provider, instance, debouncedSearch),
    enabled: querySessionOpen && canSearch && debouncedSearch.length >= MIN_SERVER_SEARCH_LENGTH,
  });

  // As before, show page 1 immediately and read the remaining pages in order.
  // Cached pages survive leaving the step; a cancelled next page resumes on return.
  const { hasNextPage, isFetching, isError, fetchNextPage } = catalog;
  useEffect(() => {
    if (querySessionOpen && hasNextPage && !isFetching && !isError)
      void fetchNextPage({ cancelRefetch: false });
  }, [hasNextPage, isFetching, isError, fetchNextPage]);

  // Keep search discoveries resolvable when the search is cleared or the picker
  // reopens. These are the same query entries, not a second repository cache.
  const discoveries =
    repoSource === 'oauth'
      ? queryClient
          .getQueriesData<GitRepo[]>({
            queryKey: [...qk.gitRepositories(provider, instance), 'search'],
          })
          .flatMap(([, rows]) => rows ?? [])
      : [];
  const repos = mergeRepos(
    (catalog.data?.pages ?? []).reduce<GitRepo[]>((rows, page) => mergeRepos(rows, page.repos), []),
    discoveries,
  );
  const fetching = !catalog.data && catalog.isPending;
  const loadError = catalog.error ?? matches.error;
  const authorizationRequired = needsAuthorization(loadError, provider, repoSource);
  const accessDenied =
    loadError instanceof ApiError && [401, 403, 404, 410].includes(loadError.status);
  const error = authorizationRequired || accessDenied || !catalog.data ? loadError : null;
  const loadingMore = hasNextPage && !isError;
  const incomplete =
    catalog.error && catalog.data
      ? 'failed'
      : catalog.data &&
          catalog.data.pages.length >= MAX_LIST_PAGES &&
          catalog.data.pages.at(-1)?.nextPage
        ? 'capped'
        : null;
  const searching =
    canSearch &&
    search.trim().length >= MIN_SERVER_SEARCH_LENGTH &&
    (search.trim() !== debouncedSearch || matches.isFetching);
  const refresh = () => {
    void catalog.refetch();
    if (canSearch)
      void queryClient.resetQueries({
        queryKey: [...qk.gitRepositories(provider, instance), 'search'],
      });
  };
  return {
    search,
    setSearch,
    repos,
    fetching,
    error,
    authorizationRequired,
    loadingMore,
    incomplete,
    searching,
    isFetching,
    refresh,
  };
}
