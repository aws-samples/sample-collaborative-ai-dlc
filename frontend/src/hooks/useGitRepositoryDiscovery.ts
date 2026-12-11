import { useState, useEffect, useMemo } from 'react';
import { useInfiniteQuery, type InfiniteData } from '@tanstack/react-query';
import {
  getGitProviderService,
  type GitProvider,
  type GitRepo,
  type RepositoryPage,
} from '@/services/gitProvider';
import { MAX_LIST_PAGES } from '@/services/pagination';
import { ApiError } from '@/services/api';
import { queryClient, querySessionOpen } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import {
  gitRepositoryListQuery,
  gitRepositorySearchQuery,
  type RepoSource,
} from '@/lib/gitRepositoryQueries';

const MIN_SERVER_SEARCH_LENGTH = 3;
const SERVER_SEARCH_DEBOUNCE_MS = 300;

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
  const scope = JSON.stringify([provider, instance, repoSource]);
  const [searchState, setSearchState] = useState({ scope, value: '' });
  const [debounced, setDebounced] = useState({ scope, value: '' });
  const search = searchState.scope === scope ? searchState.value : '';
  const debouncedSearch = debounced.scope === scope ? debounced.value : '';
  const setSearch = (value: string) => setSearchState({ scope, value });
  useEffect(() => {
    setSearchState({ scope, value: '' });
    setDebounced({ scope, value: '' });
  }, [scope]);
  useEffect(() => {
    const timer = setTimeout(
      () => setDebounced({ scope, value: search.trim() }),
      SERVER_SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [search, scope]);
  const canSearch = repoSource === 'oauth' && Boolean(service.searchRepos);
  const serverSearch =
    canSearch &&
    search.trim().length >= MIN_SERVER_SEARCH_LENGTH &&
    debouncedSearch.length >= MIN_SERVER_SEARCH_LENGTH;
  const catalog = useInfiniteQuery({
    ...gitRepositoryListQuery(provider, instance, repoSource),
    enabled: querySessionOpen,
  });
  const matches = useInfiniteQuery({
    ...gitRepositorySearchQuery(provider, instance, debouncedSearch),
    enabled: querySessionOpen && serverSearch,
  });
  const active = serverSearch ? matches : catalog;
  const budgetKey = `${scope}|${serverSearch ? debouncedSearch : ''}`;
  const [budget, setBudget] = useState({ key: budgetKey, pages: MAX_LIST_PAGES });
  const pageBudget = budget.key === budgetKey ? budget.pages : MAX_LIST_PAGES;
  const pageCount = active.data?.pages.length ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = active;
  // The initial budget limits automatic requests, not the reachable inventory.
  useEffect(() => {
    if (querySessionOpen && hasNextPage && !isFetching && !isError && pageCount < pageBudget)
      void fetchNextPage({ cancelRefetch: false });
  }, [hasNextPage, isFetching, isError, fetchNextPage, pageCount, pageBudget]);

  // Search discoveries remain available on clearing search or reopening the picker.
  const discoveries =
    repoSource === 'oauth'
      ? queryClient
          .getQueriesData<InfiniteData<RepositoryPage>>({
            queryKey: [...qk.gitRepositories(provider, instance), 'search'],
          })
          .flatMap(([, data]) => data?.pages.flatMap((page) => page.repos) ?? [])
      : [];
  const rows = [...(catalog.data?.pages.flatMap((page) => page.repos) ?? []), ...discoveries];
  const repos = [...new Map(rows.map((repo) => [repo.fullName, repo])).values()] as GitRepo[];
  const fetching = !catalog.data && catalog.isPending;
  const loadError = active.error;
  const authorizationRequired = needsAuthorization(loadError, provider, repoSource);
  const accessDenied =
    loadError instanceof ApiError && [401, 403, 404, 410].includes(loadError.status);
  const error =
    authorizationRequired || accessDenied || (!catalog.data && !active.data) ? loadError : null;
  const loadingMore = hasNextPage && !isError && (isFetching || pageCount < pageBudget);
  const incomplete =
    active.error && (active.data || catalog.data)
      ? 'failed'
      : hasNextPage && !loadingMore
        ? 'capped'
        : null;
  const searching =
    canSearch &&
    search.trim().length >= MIN_SERVER_SEARCH_LENGTH &&
    (search.trim() !== debouncedSearch || matches.isFetching);
  const loadMore = () => {
    setBudget({ key: budgetKey, pages: pageCount + MAX_LIST_PAGES });
    if (active.data && (!active.error || active.isFetchNextPageError))
      void fetchNextPage({ cancelRefetch: false });
    else void active.refetch();
  };
  const refresh = () => {
    if (canSearch && !serverSearch) {
      const queryKey = [...qk.gitRepositories(provider, instance), 'search'];
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
    }
    const queryKey = serverSearch
      ? qk.gitRepositorySearch(provider, instance, debouncedSearch)
      : qk.gitRepositoryList(provider, instance, repoSource);
    // Restart at page one, without a refetch of an arbitrarily large inventory.
    queryClient.setQueryData<InfiniteData<RepositoryPage, string | null>>(queryKey, (data) =>
      data
        ? {
            pages: [
              {
                repos: data.pages.flatMap((page) => page.repos),
                nextCursor: data.pages[0].nextCursor,
              },
            ],
            pageParams: [null],
          }
        : data,
    );
    setBudget({ key: budgetKey, pages: MAX_LIST_PAGES });
    void active.refetch();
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
    loadMore,
    canSearch,
  };
}
