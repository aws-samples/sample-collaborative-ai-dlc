import { useEffect, useId, useMemo, useRef } from 'react';
import { repoDisplayName, type GitProvider, type GitRepo } from '../services/gitProvider';
import { RefreshCw } from 'lucide-react';
import type { RepoSource } from '@/lib/gitRepositoryQueries';
import { useGitRepositoryDiscovery } from '@/hooks/useGitRepositoryDiscovery';
import { Skeleton } from './ui/skeleton';
import { Button } from './ui/button';
import { Alert } from './ui/alert';
import { ApiError } from '../services/api';
import { GitConnectButton } from './GitConnectButton';

// Where the repo list comes from: 'oauth' (default) lists the caller's own
// repos via their personal connection; 'github-app' lists repos across the
// platform App's installations — no personal connection needed. Every other
// provider, CodeCommit included, uses the default per-provider discovery path.

interface BaseProps {
  provider: GitProvider;
  instance?: string;
  exclude?: string[];
  repoSource?: RepoSource;
  onAuthorizationRequired?: (required: boolean) => void;
  onReviewConnection?: () => void;
  beforeConnect?: () => void;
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

export function GitRepoSelect(props: GitRepoSelectProps) {
  const { provider, instance, onAuthorizationRequired } = props;
  const radioName = useId();
  const {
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
  } = useGitRepositoryDiscovery(provider, instance, props.repoSource);
  const scope = JSON.stringify([provider, instance, props.repoSource]);
  const knownRepos = useRef({ scope, rows: new Map<string, GitRepo>() });
  useEffect(() => {
    if (knownRepos.current.scope !== scope) knownRepos.current = { scope, rows: new Map() };
    for (const repo of repos) knownRepos.current.rows.set(repo.fullName, repo);
  }, [scope, repos]);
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
      <RepositoryLoadError
        error={error}
        refresh={refresh}
        authorizationRequired={authorizationRequired}
        {...props}
      />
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
        .map(
          (fn) =>
            repos.find((r) => r.fullName === fn) ??
            (knownRepos.current.scope === scope ? knownRepos.current.rows.get(fn) : undefined),
        )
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
            {emptyRepositoryMessage(searching, loadingMore, repos.length, incomplete !== null)}
            {!searching && !loadingMore && !incomplete && repos.length === 0 && emptyHint}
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
          More repositories are available.
        </p>
      )}
      {incomplete === 'failed' && (
        <p role="alert" className="text-xs text-amber-600">
          Some repositories could not be loaded. Retry to continue.
        </p>
      )}
      {incomplete && (
        <Button type="button" variant="outline" size="sm" disabled={isFetching} onClick={loadMore}>
          {incomplete === 'failed' ? 'Retry loading more repositories' : 'Load more repositories'}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">
        {canSearch
          ? 'Searches GitLab for 3 or more characters; shorter text filters loaded repositories.'
          : 'Search filters loaded repositories. Load more to search the remaining repositories.'}
      </p>
      {props.multiple && selected.size > 0 && (
        <p className="text-xs text-gray-500">{selected.size} selected</p>
      )}
    </div>
  );
}

function RepositoryLoadError({
  error,
  refresh,
  authorizationRequired,
  provider,
  instance,
  beforeConnect,
  onReviewConnection,
}: BaseProps & {
  error: Error;
  refresh: () => void;
  authorizationRequired: boolean;
}) {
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
      {authorizationRequired && onReviewConnection ? (
        <Button type="button" variant="outline" size="sm" onClick={onReviewConnection}>
          Review connection
        </Button>
      ) : provider !== 'codecommit' && authorizationRequired && beforeConnect ? (
        <GitConnectButton
          provider={provider}
          instance={instance}
          beforeConnect={beforeConnect}
          connected={false}
          reauthorizationRequired
          onDisconnect={() => {}}
        />
      ) : null}
    </div>
  );
}

function emptyRepositoryMessage(
  searching: boolean,
  loadingMore: boolean,
  repoCount: number,
  incomplete: boolean,
) {
  if (searching) return 'Searching...';
  if (loadingMore) return 'Loading more repositories...';
  if (repoCount === 0 && incomplete) return 'No repositories found in the pages loaded so far.';
  return repoCount === 0 ? 'No repositories available' : 'No matching repositories';
}
