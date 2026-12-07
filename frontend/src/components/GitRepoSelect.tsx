import { useState, useEffect, useId, useMemo } from 'react';
import {
  getGitProviderService,
  repoDisplayName,
  type GitProvider,
  type GitRepo,
} from '../services/gitProvider';
import { MAX_LIST_PAGES, MAX_LIST_ROWS } from '../services/pagination';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { queryClient, querySessionOpen } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import {
  gitRepositoryListQuery,
  gitRepositorySearchQuery,
  type RepoSource,
} from '@/lib/gitRepositoryQueries';
import { Skeleton } from './ui/skeleton';
import { Button } from './ui/button';
import { Alert } from './ui/alert';
import { ApiError } from '../services/api';
import { GitConnectButton } from './GitConnectButton';

// Where the repo list comes from: 'oauth' (default) lists the caller's own
// repos via their personal connection; 'github-app' lists repos across the
// platform App's installations — no personal connection needed. Every other
// provider, CodeCommit included, uses the default per-provider listRepos path.

// GitLab ignores shorter search terms.
const MIN_SERVER_SEARCH_LENGTH = 3;
const SERVER_SEARCH_DEBOUNCE_MS = 300;

interface BaseProps {
  provider: GitProvider;
  instance?: string;
  exclude?: string[];
  repoSource?: RepoSource;
  onAuthorizationRequired?: (required: boolean) => void;
  onReviewConnection?: () => void;
}

// One repository: the list shows radio buttons, and a pick replaces the value.
interface SingleProps extends BaseProps {
  multiple?: false;
  value: string;
  onChange: (repo: GitRepo) => void;
}

interface MultiProps extends BaseProps {
  multiple: true;
  value: string[];
  onChange: (repos: GitRepo[]) => void;
}

export type GitRepoSelectProps = SingleProps | MultiProps;

// Appends the repos not already listed, keeping earlier selections resolvable.
const mergeRepos = (current: GitRepo[], more: GitRepo[]) => {
  const known = new Set(current.map((r) => r.id));
  const added = more.filter((r) => !known.has(r.id));
  return added.length ? [...current, ...added] : current;
};

export function GitRepoSelect(props: GitRepoSelectProps) {
  const { provider, instance } = props;
  const service = useMemo(() => getGitProviderService(provider, instance), [provider, instance]);
  const repoSource = props.repoSource ?? 'oauth';

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const radioName = useId();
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
  const authorizationRequired =
    repoSource === 'oauth' &&
    provider !== 'codecommit' &&
    loadError instanceof ApiError &&
    (typeof loadError.body?.reconnect === 'boolean'
      ? loadError.body.reconnect
      : [401, 403].includes(loadError.status));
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
  const { onAuthorizationRequired } = props;
  useEffect(() => {
    if (!fetching) onAuthorizationRequired?.(authorizationRequired);
  }, [fetching, authorizationRequired, onAuthorizationRequired]);

  const excludeSet = useMemo(() => new Set(props.exclude ?? []), [props.exclude]);

  const filtered = useMemo(() => {
    const available = repos.filter((r) => !excludeSet.has(r.fullName));
    // Every word must appear, so "emu steering" matches ".../emu/utilities/
    // steering-docs" the same way GitLab's namespace search does.
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return available;
    return available.filter((r) => {
      const names = `${r.fullName} ${repoDisplayName(provider, r.fullName)}`.toLowerCase();
      return words.every((w) => names.includes(w));
    });
  }, [repos, excludeSet, search, provider]);

  if (fetching)
    return (
      <div role="status" aria-busy="true" aria-label="Loading repositories" className="space-y-2">
        <span className="sr-only">Loading repositories...</span>
        <Skeleton className="h-10 w-full bg-muted" />
        <Skeleton className="h-60 w-full bg-muted" />
      </div>
    );
  if (error)
    return (
      <div className="space-y-3">
        <Alert tone="danger" live>
          {error.message}
          {error instanceof ApiError && typeof error.body?.providerMessage === 'string' && (
            <p className="mt-1 text-xs">{error.body.providerMessage}</p>
          )}
        </Alert>
        <Button type="button" variant="outline" size="sm" onClick={refresh}>
          Retry loading repositories
        </Button>
        {authorizationRequired && props.onReviewConnection ? (
          <Button type="button" variant="outline" size="sm" onClick={props.onReviewConnection}>
            Review connection
          </Button>
        ) : provider === 'bitbucket' && authorizationRequired ? (
          <GitConnectButton
            provider="bitbucket"
            connected={false}
            reauthorizationRequired
            onDisconnect={() => {}}
          />
        ) : null}
      </div>
    );

  // CodeCommit has no self-service way to widen access from here; when the role
  // sees nothing, point the user at their AWS admin (works for the tag and the
  // explicit-ARN list alike).
  const emptyHint =
    provider === 'codecommit' ? (
      <p className="px-3 pb-4 text-center text-xs text-gray-500">
        Ask your AWS admin to grant the platform role access to the repositories you need.
      </p>
    ) : null;

  // Both modes share the search, the list and its notices. They differ in the
  // input of a row and in what a pick does.
  const selected = new Set(props.multiple ? props.value : props.value ? [props.value] : []);

  const pick = (repo: GitRepo) => {
    if (!props.multiple) {
      props.onChange(repo);
      return;
    }
    const next = selected.has(repo.fullName)
      ? props.value.filter((v) => v !== repo.fullName)
      : [...props.value, repo.fullName];
    props.onChange(
      next
        .map((fn) => repos.find((r) => r.fullName === fn))
        .filter((r): r is GitRepo => r !== undefined),
    );
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search repositories..."
          className="min-w-0 flex-1 border dark:border-gray-600 rounded px-3 py-2 text-sm dark:bg-gray-700 dark:text-white"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Refresh repositories"
          title="Refresh repositories"
          aria-busy={isFetching || searching}
          disabled={isFetching || searching}
          onClick={refresh}
        >
          <RefreshCw
            aria-hidden="true"
            className={isFetching || searching ? 'motion-safe:animate-spin' : undefined}
          />
        </Button>
      </div>
      <div className="max-h-60 overflow-y-auto border dark:border-gray-600 rounded divide-y dark:divide-gray-600">
        {filtered.length === 0 ? (
          <div role="status" className="px-3 py-4 text-center text-sm text-gray-500">
            {searching
              ? 'Searching...'
              : loadingMore
                ? 'Loading more repositories...'
                : repos.length === 0
                  ? 'No repositories available'
                  : 'No matching repositories'}
            {!searching && repos.length === 0 && emptyHint}
          </div>
        ) : (
          filtered.map((repo) => (
            <label
              key={repo.id}
              className="flex items-center gap-3 px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-700 cursor-pointer"
            >
              <input
                type={props.multiple ? 'checkbox' : 'radio'}
                name={props.multiple ? undefined : radioName}
                checked={selected.has(repo.fullName)}
                onChange={() => pick(repo)}
                className="rounded border-gray-300"
              />
              <span className="text-sm flex-1 min-w-0 wrap-anywhere" title={repo.fullName}>
                {repoDisplayName(provider, repo.fullName)}
              </span>
              {repo.private && <span className="text-xs text-gray-400">🔒</span>}
            </label>
          ))
        )}
      </div>
      {loadingMore && filtered.length > 0 && (
        <p role="status" className="text-xs text-gray-500">
          Loading more repositories...
        </p>
      )}
      {incomplete === 'capped' && (
        <p role="status" className="text-xs text-gray-500">
          Showing the {MAX_LIST_ROWS.toLocaleString('en-US')} most recently updated repositories.
        </p>
      )}
      {incomplete === 'failed' && (
        <p role="alert" className="text-xs text-amber-600">
          Some repositories could not be loaded. Refresh to try again.
        </p>
      )}
      {props.multiple && selected.size > 0 && (
        <p className="text-xs text-gray-500">{selected.size} selected</p>
      )}
    </div>
  );
}
