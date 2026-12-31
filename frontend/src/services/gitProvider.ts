import { uiI18n } from '@/lib/i18n';
import { api, type ApiGetOptions } from './api';
import { afterWrite } from '@/lib/afterWrite';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';

// =============================================================================
// Shared types — provider-agnostic shapes returned by every git provider.
// =============================================================================

// The set of supported git providers. Kept as a string-literal union (not a TS
// enum) because the values are wire strings sent to/from the API and stored in
// the DB — a union assigns directly from those strings with zero runtime cost.
export type GitProvider = 'github' | 'gitlab' | 'bitbucket' | 'azure-devops' | 'codecommit';

// Connection changes can replace the OAuth identity. Drop its discovery data,
// including unfinished reads, instead of showing the previous account's repos.
export function clearGitRepositoryCache(provider: string, instance?: string): void {
  const queryKey = qk.gitRepositories(provider, instance);
  void queryClient.cancelQueries({ queryKey });
  queryClient.removeQueries({ queryKey });
}

export const GIT_PROVIDER_WEB_URL: Record<Exclude<GitProvider, 'codecommit'>, string> = {
  github: 'https://github.com',
  gitlab: 'https://gitlab.com',
  bitbucket: 'https://bitbucket.org',
  'azure-devops': 'https://dev.azure.com',
};

export const gitlabInstanceForRepo = (repo?: string | null) =>
  /^gitlab:([a-z0-9.-]+(?::[0-9]+)?)\//.exec(repo ?? '')?.[1];
export const githubInstanceForRepo = (repo?: string | null) =>
  /^github:([a-z0-9.-]+(?::[0-9]+)?)\//.exec(repo ?? '')?.[1];
export const gitInstanceForRepo = (provider: GitProvider, repo?: string | null) =>
  provider === 'github'
    ? githubInstanceForRepo(repo)
    : provider === 'gitlab'
      ? gitlabInstanceForRepo(repo)
      : undefined;
const githubRepoWebUrl = (repo: string) =>
  githubInstanceForRepo(repo)
    ? `https://${repo.slice('github:'.length)}`
    : `https://github.com/${repo}`;
const gitlabRepoWebUrl = (repo: string) =>
  gitlabInstanceForRepo(repo)
    ? `https://${repo.slice('gitlab:'.length)}`
    : `https://gitlab.com/${repo}`;

type RepoWebUrlOptions = { branch?: string; path?: string };

const azureRepoWebUrl = (repoId: string, { branch, path }: RepoWebUrlOptions): string | null => {
  const match = /^azure-devops:([a-z0-9-]+)\/([^/]+)\/([^/]+)$/i.exec(repoId);
  if (!match) return null;
  const [, org, project, repo] = match;
  const url = new URL(`${GIT_PROVIDER_WEB_URL['azure-devops']}/${org}/${project}/_git/${repo}`);
  if (branch) url.searchParams.set('version', `GB${branch}`);
  if (path) url.searchParams.set('path', `/${path.replace(/^\//, '')}`);
  return url.toString();
};

export const gitRepoSlug = (repo: string) =>
  repo
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/^git@[^:]+:/, '')
    .replace(/\.git$/, '')
    .replace(/^\/+|\/+$/g, '');

export const gitProviderForRepo = (
  repo: string,
  fallback: string | null | undefined,
  providers: Record<string, string> | null | undefined,
): string | null => providers?.[repo] ?? providers?.[gitRepoSlug(repo)] ?? fallback ?? null;

const configuredRepoBaseUrl = (repo: string): string | null => {
  const trimmed = repo.replace(/\.git$/, '').replace(/\/+$/, '');
  try {
    const url = new URL(trimmed);
    return ['http:', 'https:'].includes(url.protocol)
      ? `${url.origin}${url.pathname.replace(/\/+$/, '')}`
      : null;
  } catch {
    const ssh = /^git@([^:]+):(.+)$/.exec(trimmed);
    return ssh ? `https://${ssh[1]}/${ssh[2].replace(/^\/+/, '')}` : null;
  }
};

export const gitBranchWebUrl = (
  provider: string | null | undefined,
  repo: string,
  branch: string,
): string | null => {
  // A CodeCommit repository id is an ARN: its web page is the regional console.
  if (provider === 'codecommit' || provider === 'azure-devops')
    return repoWebUrl(provider, repo, { branch });
  if (!provider || !Object.hasOwn(GIT_PROVIDER_WEB_URL, provider)) return null;
  const encodedBranch = branch.split('/').map(encodeURIComponent).join('/');
  const typedProvider = provider as Exclude<GitProvider, 'codecommit'>;
  if (typedProvider === 'github' && githubInstanceForRepo(repo))
    return `${githubRepoWebUrl(repo)}/tree/${encodedBranch}`;
  if (typedProvider === 'gitlab' && gitlabInstanceForRepo(repo))
    return `${gitlabRepoWebUrl(repo)}/-/tree/${encodedBranch}`;
  const base =
    configuredRepoBaseUrl(repo) ?? `${GIT_PROVIDER_WEB_URL[typedProvider]}/${gitRepoSlug(repo)}`;
  if (typedProvider === 'gitlab') return `${base}/-/tree/${encodedBranch}`;
  if (typedProvider === 'bitbucket') return `${base}/src/${encodedBranch}`;
  return `${base}/tree/${encodedBranch}`;
};

// A git provider and its issue-tracker share one OAuth app/connection, so each
// git provider maps to exactly one tracker-provider id. Centralized here so the
// association lives in one place instead of being re-derived with inline
// ternaries at every call site. Code-host-only providers (Bitbucket has no
// issues tracker implemented, CodeCommit has no issues at all) map to null.
export type GitTrackerProviderId =
  | 'github-issues'
  | 'gitlab-issues'
  | 'bitbucket-issues'
  | 'azure-devops';

const GIT_PROVIDER_TRACKER_ID: Record<GitProvider, GitTrackerProviderId | null> = {
  github: 'github-issues',
  gitlab: 'gitlab-issues',
  bitbucket: 'bitbucket-issues',
  'azure-devops': 'azure-devops',
  codecommit: null,
};

export const trackerIdForGitProvider = (provider: GitProvider): GitTrackerProviderId | null =>
  GIT_PROVIDER_TRACKER_ID[provider];

// Providers reached through a personal OAuth connection (Connect button, OAuth
// callback round-trip). CodeCommit is reached through an IAM role the tenant
// trusts the platform with; there is nothing personal to connect.
export type OAuthGitProvider = Exclude<GitProvider, 'codecommit'>;
export const isOAuthGitProvider = (provider: GitProvider | ''): provider is OAuthGitProvider =>
  provider === 'github' ||
  provider === 'gitlab' ||
  provider === 'bitbucket' ||
  provider === 'azure-devops';

export const GIT_PROVIDERS: readonly GitProvider[] = [
  'github',
  'gitlab',
  'bitbucket',
  'azure-devops',
  'codecommit',
];
export const isGitProvider = (value: unknown): value is GitProvider =>
  typeof value === 'string' && (GIT_PROVIDERS as readonly string[]).includes(value);

export interface GitRepo {
  id: number | string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

export interface RepositoryPage {
  repos: GitRepo[];
  nextCursor: string | null;
}

const discoverRepos =
  (path: string, instance?: string) =>
  (cursor: string | null, search: string, options?: ApiGetOptions) => {
    const params = new URLSearchParams({ pagination: 'cursor' });
    if (instance) params.set('instance', instance);
    if (search) params.set('q', search);
    if (cursor) params.set('cursor', cursor);
    return api.get<RepositoryPage | GitRepo[]>(`${path}?${params}`, options);
  };

export interface GitProviderStatus {
  connected: boolean;
  // Explicitly false when the platform OAuth app is missing or incomplete.
  configured?: boolean;
  instances?: string[];
  provider?: string;
  reauthorizationRequired?: boolean;
  missingScopes?: string[];
}

// Admin-only GitHub integration config (GET/PUT /github/admin/config,
// platform-admin gated on the backend).
export interface GitHubAdminConfig {
  oauthConfigured: boolean;
  appId: string | null;
  privateKeySet: boolean;
  appConfigured: boolean;
  appConfigurationError?: string;
  appIdentity?: string | null;
}

export interface GitHubAdminConfigUpdate {
  appId?: string;
  privateKey?: string;
}

export const githubAdminService = {
  getConfig: () => api.get<GitHubAdminConfig>('/github/admin/config'),
  updateConfig: (update: GitHubAdminConfigUpdate) =>
    afterWrite(
      api.put<GitHubAdminConfig>('/github/admin/config', update),
      qk.gitRepositories('github', undefined, 'github-app'),
    ),
};

// App-credentialed discovery for the create-space GitHub App path. These
// routes authenticate with the platform App (not the caller's OAuth
// connection), so they work for users who never connected GitHub personally.
export const githubAppService = {
  getStatus: () =>
    api.get<{ configured: boolean; instances?: Record<string, boolean> }>('/github/app/status'),
  listRepos: (options?: ApiGetOptions, instance?: string) =>
    api.get<GitRepo[]>(
      `/github/app/repos${instance ? `?instance=${encodeURIComponent(instance)}` : ''}`,
      options,
    ),
  discoverRepos: (
    cursor: string | null,
    search: string,
    options?: ApiGetOptions,
    instance?: string,
  ) => discoverRepos('/github/app/repos', instance)(cursor, search, options),
};

export interface GitFile {
  path: string;
  sha: string;
  size: number;
}

export interface GitFileContent {
  path: string;
  sha: string;
  size: number;
  content: string;
}

export interface GitComment {
  id: number | string;
  type: 'review' | 'issue';
  body: string;
  user: { login: string; avatarUrl: string };
  path: string | null;
  line: number | null;
  createdAt: string;
  updatedAt: string;
}

// =============================================================================
// Provider service interface — implemented by GitHub, GitLab and Bitbucket.
//
// Every method takes the repo's canonical `repoId` (its fullName: "owner/repo"
// for GitHub, "group/project" — possibly nested — for GitLab). Each service
// adapts the repoId to its own URL shape internally, so callers stay
// provider-agnostic and never split owner/repo or build provider URLs.
// =============================================================================

export interface GitProviderService {
  discoverRepos: (
    cursor: string | null,
    search: string,
    options?: ApiGetOptions,
  ) => Promise<RepositoryPage | GitRepo[]>;
  getAuthUrl: () => Promise<{ url: string }>;
  getStatus: () => Promise<GitProviderStatus>;
  listRepos: (options?: ApiGetOptions) => Promise<GitRepo[]>;
  // Legacy search endpoint; its presence also advertises provider search (GitLab).
  searchRepos?: (q: string, options?: ApiGetOptions) => Promise<GitRepo[]>;
  // Legacy numeric pagination for existing GitHub callers.
  listReposPage?: (
    page: number,
    options?: ApiGetOptions,
  ) => Promise<{ repos: GitRepo[]; nextPage: number | null } | GitRepo[]>;
  disconnect: () => Promise<unknown>;
}

// =============================================================================
// GitHub service implementation — splits the "owner/repo" repoId into the
// two path segments the GitHub routes expect.
// =============================================================================

const githubConnectionService = (instance?: string): GitProviderService => {
  const endpoint = (path: string, page?: number) => {
    const params = new URLSearchParams();
    if (instance) params.set('instance', instance);
    if (page !== undefined) params.set('page', String(page));
    return `/github/${path}${params.size ? `?${params}` : ''}`;
  };
  return {
    discoverRepos: discoverRepos('/github/repos', instance),
    getAuthUrl: () => api.get<{ url: string }>(endpoint('auth')),
    getStatus: () => api.get<GitProviderStatus>(endpoint('status')),
    listRepos: (options) => api.get<GitRepo[]>(endpoint('repos'), options),
    listReposPage: (page, options) =>
      api.get<{ repos: GitRepo[]; nextPage: number | null } | GitRepo[]>(
        endpoint('repos', page),
        options,
      ),
    disconnect: () =>
      api.delete(endpoint('disconnect')).finally(() => clearGitRepositoryCache('github', instance)),
  };
};
export const githubService = githubConnectionService();

// =============================================================================
// GitLab service implementation — GitLab project paths are namespaced
// (group/project, often deeper). Encoded slashes in an API Gateway path
// segment are fragile, so the repoId travels as a `?project=` query string;
// the backend re-encodes it into the GitLab API path.
// =============================================================================

const gitlabConnectionService = (instance?: string): GitProviderService => {
  const endpoint = (path: string, search?: string) => {
    const params = new URLSearchParams();
    if (instance) params.set('instance', instance);
    if (search) params.set('q', search);
    return `/gitlab/${path}${params.size ? `?${params}` : ''}`;
  };
  return {
    discoverRepos: discoverRepos('/gitlab/repos', instance),
    getAuthUrl: () => api.get<{ url: string }>(endpoint('auth')),
    getStatus: () => api.get<GitProviderStatus>(endpoint('status')),
    listRepos: (options) => api.get<GitRepo[]>(endpoint('repos'), options),
    // Preserve bare-array server search for callers predating cursor discovery.
    searchRepos: (q: string, options) => api.get<GitRepo[]>(endpoint('repos', q), options),
    disconnect: () =>
      api.delete(endpoint('disconnect')).finally(() => clearGitRepositoryCache('gitlab', instance)),
  };
};
export const gitlabService = gitlabConnectionService();

// =============================================================================
// Bitbucket service implementation — Bitbucket Cloud addresses repositories by
// a two-segment "workspace/repo_slug" path, the same shape as GitHub's
// "owner/repo", so it splits the repoId into two path segments exactly like
// the GitHub service (not GitLab's ?project= query string).
// =============================================================================

const oauthService = (provider: 'bitbucket' | 'azure-devops'): GitProviderService => ({
  discoverRepos: discoverRepos(`/${provider}/repos`),
  getAuthUrl: () => api.get<{ url: string }>(`/${provider}/auth`),
  getStatus: () => api.get<GitProviderStatus>(`/${provider}/status`),
  listRepos: (options) => api.get<GitRepo[]>(`/${provider}/repos`, options),
  disconnect: () =>
    api.delete(`/${provider}/disconnect`).finally(() => clearGitRepositoryCache(provider)),
});
export const bitbucketService = oauthService('bitbucket');
const azureService = oauthService('azure-devops');

// =============================================================================
// Provider lookup — given a `gitProvider` field, return the matching service.
// =============================================================================

export const getGitProviderService = (
  provider: GitProvider,
  instance?: string,
): GitProviderService => {
  if (provider === 'github') return instance ? githubConnectionService(instance) : githubService;
  if (provider === 'gitlab') return instance ? gitlabConnectionService(instance) : gitlabService;
  if (provider === 'azure-devops') return azureService;
  if (provider === 'bitbucket') return bitbucketService;
  if (provider === 'codecommit') return codecommitStatusService;
  return githubService;
};

// =============================================================================
// CodeCommit — no personal connection. One platform connection, set by a
// platform admin (services/codecommit.ts). The status route reports only
// whether that connection exists and its region; it never carries platform
// principals or the external ID (those are admin-only). The repo list goes
// through the generic listRepos path, like GitLab and Bitbucket. The
// auth/disconnect members exist to satisfy the shared interface and reject
// deliberately: the UI never renders a Connect button for this provider.
// =============================================================================

export interface CodeCommitStatus {
  configured: boolean;
  region: string | null;
}

// Raw CodeCommit connection status (configured + region) for callers that need
// the region, e.g. the create-space step-3 summary. The generic
// GitProviderService.getStatus below maps this to the provider-agnostic shape.
export const codecommitStatus = () => api.get<CodeCommitStatus>('/codecommit/status');

export const codecommitStatusService: GitProviderService = {
  discoverRepos: discoverRepos('/codecommit/repos'),
  getAuthUrl: () =>
    Promise.reject(new Error(uiI18n.t('gitProvider.codecommitHasNoOAuthConnection'))),
  getStatus: async () => {
    const status = await codecommitStatus();
    // "connected" here means "this deployment has a CodeCommit connection"; the
    // platform admin owns it, space creators just pick repositories.
    return { connected: status.configured, provider: 'codecommit' };
  },
  // Lists the repositories the platform role can read in the configured region,
  // as a bare GitRepo[] for legacy callers. Cursor discovery above uses the
  // same access filtering while scanning a bounded number of candidates.
  listRepos: (options) => api.get<GitRepo[]>('/codecommit/repos', options),
  disconnect: () => Promise.resolve(),
};

// =============================================================================
// Provider display terminology — centralizes user-facing wording so UI copy
// stays correct per provider. GitHub uses "Pull Request" (PR); GitLab uses
// "Merge Request" (MR). `label` is the brand name for buttons/headings.
// =============================================================================

export interface GitProviderTerminology {
  label: string;
  // The change-request term, e.g. "Pull Request" / "Merge Request".
  changeRequest: string;
  // The short form, e.g. "PR" / "MR".
  changeRequestShort: string;
}

const GIT_PROVIDER_TERMINOLOGY: Record<GitProvider, GitProviderTerminology> = {
  github: {
    label: 'GitHub',
    get changeRequest() {
      return uiI18n.t('graphNodePanel.pullRequest');
    },
    changeRequestShort: 'PR',
  },
  gitlab: {
    label: 'GitLab',
    get changeRequest() {
      return uiI18n.t('gitProvider.mergeRequest');
    },
    changeRequestShort: 'MR',
  },
  'azure-devops': {
    label: 'Azure Repos',
    get changeRequest() {
      return uiI18n.t('graphNodePanel.pullRequest');
    },
    changeRequestShort: 'PR',
  },
  bitbucket: {
    label: 'Bitbucket',
    get changeRequest() {
      return uiI18n.t('graphNodePanel.pullRequest');
    },
    changeRequestShort: 'PR',
  },
  codecommit: {
    label: 'AWS CodeCommit',
    get changeRequest() {
      return uiI18n.t('graphNodePanel.pullRequest');
    },
    changeRequestShort: 'PR',
  },
};

export const gitProviderTerminology = (provider: GitProvider): GitProviderTerminology =>
  GIT_PROVIDER_TERMINOLOGY[provider] ?? GIT_PROVIDER_TERMINOLOGY.github;

// =============================================================================
// Repository identity. GitHub/GitLab/Bitbucket ids are "owner/repo" paths; a
// CodeCommit id is the repository ARN (region and account are part of the
// identity). These helpers keep that difference out of the components.
// =============================================================================

const CODECOMMIT_ARN =
  /^arn:(aws|aws-cn|aws-us-gov):codecommit:([a-z]{2}(?:-[a-z]+)+-\d):(\d{12}):([\w.-]{1,100})$/;

export interface CodeCommitRepoRef {
  arn: string;
  partition: string;
  region: string;
  accountId: string;
  name: string;
}

export const parseCodeCommitRepo = (repoId: string): CodeCommitRepoRef | null => {
  const m = CODECOMMIT_ARN.exec(repoId ?? '');
  return m ? { arn: repoId, partition: m[1], region: m[2], accountId: m[3], name: m[4] } : null;
};

// Human label for a repository id: "owner/repo" as-is, an ARN as "name (region)".
export const repoDisplayName = (provider: GitProvider, repoId: string): string => {
  if (provider === 'azure-devops' && repoId.startsWith('azure-devops:')) {
    try {
      return decodeURIComponent(repoId.slice('azure-devops:'.length));
    } catch {
      return repoId;
    }
  }
  if (provider === 'github' && githubInstanceForRepo(repoId)) return repoId.slice('github:'.length);
  if (provider === 'gitlab' && gitlabInstanceForRepo(repoId)) return repoId.slice('gitlab:'.length);
  if (provider !== 'codecommit') return repoId;
  const ref = parseCodeCommitRepo(repoId);
  return ref ? `${ref.name} (${ref.region})` : repoId;
};

const consoleHost = (partition: string, region: string) =>
  partition === 'aws-cn'
    ? `https://${region}.console.amazonaws.cn`
    : `https://${region}.console.aws.amazon.com`;

// Web URL of a repository (its home page, or a path within a branch). The
// branch is taken raw; SaaS hosts get it URL-encoded segment by segment (a "/"
// in a branch name stays a path separator), the CodeCommit console takes it
// verbatim under refs/heads/.
export const repoWebUrl = (
  provider: GitProvider,
  repoId: string,
  opts: RepoWebUrlOptions = {},
): string | null => {
  if (provider === 'azure-devops') return azureRepoWebUrl(repoId, opts);
  const enc = opts.branch ? opts.branch.split('/').map(encodeURIComponent).join('/') : '';
  const sub = opts.path ? `/${opts.path}` : '';
  if (provider === 'codecommit') {
    const ref = parseCodeCommitRepo(repoId);
    if (!ref) return null;
    const base = `${consoleHost(ref.partition, ref.region)}/codesuite/codecommit/repositories/${ref.name}`;
    const where = opts.branch ? `/browse/refs/heads/${opts.branch}/--${sub || '/'}` : '/browse';
    return `${base}${where}?region=${ref.region}`;
  }
  if (provider === 'gitlab')
    return `${gitlabRepoWebUrl(repoId)}${enc ? `/-/tree/${enc}${sub}` : ''}`;
  if (provider === 'bitbucket')
    return `https://bitbucket.org/${repoId}${enc ? `/src/${enc}${sub}` : ''}`;
  return `${githubRepoWebUrl(repoId)}${enc ? `/tree/${enc}${sub}` : ''}`;
};
