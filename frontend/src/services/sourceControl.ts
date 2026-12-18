import { ApiError, api } from './api';
import {
  gitInstanceForRepo,
  type GitComment,
  type GitFile,
  type GitFileContent,
  type GitProvider,
} from './gitProvider';
import { collectListPages } from './pagination';
import type { ProjectRepo } from './projects';

// A connection a space reaches repositories through: one per provider, and one
// per GitHub or GitLab instance. `key` identifies it in lists and selects.
export interface SourceControlConnection {
  provider: GitProvider;
  instance?: string;
  key: string;
}

// The connection a repository id belongs to.
export const sourceControlConnection = (
  provider: GitProvider,
  repository: string,
): SourceControlConnection => {
  const instance = gitInstanceForRepo(provider, repository);
  return { provider, instance, key: instance ? `${provider}:${instance}` : provider };
};

// The distinct connections of a space's repositories. A repository without a
// provider of its own uses the space's provider.
export const sourceControlConnections = (
  repos: ProjectRepo[] | undefined,
  fallbackProvider: GitProvider,
): SourceControlConnection[] => {
  const distinct = new Map<string, SourceControlConnection>();
  for (const repo of repos ?? []) {
    const connection = sourceControlConnection(repo.provider || fallbackProvider, repo.url);
    distinct.set(connection.key, connection);
  }
  return [...distinct.values()];
};

export type SourceControlAuthType =
  | 'github-oauth'
  | 'github-app'
  | 'gitlab-oauth'
  | 'gitlab-platform'
  | 'bitbucket-oauth'
  | 'azure-devops-oauth'
  | 'codecommit-role';
export type SourceControlBindingState = 'active' | 'invalid' | 'unbound';

// Per-provider source-control auth options + default, centralized so the
// create-project modal and the project-settings binding section consume one
// source of truth instead of hard-coding `provider === 'github' ? … : …`
// ternaries at each call site. `options` is ordered (first = preferred).
export interface SourceControlAuthOption {
  authType: SourceControlAuthType;
  label: string;
  description: string;
  // OAuth delegation requires an explicit confirmation before binding; the
  // GitHub App path does not (it uses the platform installation).
  requiresDelegationConfirmation: boolean;
}

export const SOURCE_CONTROL_AUTH_OPTIONS: Record<GitProvider, SourceControlAuthOption[]> = {
  github: [
    {
      authType: 'github-app',
      label: 'GitHub App',
      description:
        'Uses the platform GitHub App installation. No personal GitHub connection needed.',
      requiresDelegationConfirmation: false,
    },
    {
      authType: 'github-oauth',
      label: 'My GitHub OAuth identity',
      description: 'The space delegates your personal connection for repository access.',
      requiresDelegationConfirmation: true,
    },
  ],
  gitlab: [
    {
      authType: 'gitlab-oauth',
      label: 'Delegated GitLab OAuth',
      description: 'The space delegates your personal GitLab connection for repository access.',
      requiresDelegationConfirmation: true,
    },
    {
      authType: 'gitlab-platform',
      label: 'GitLab platform identity',
      description:
        'Merge requests and review replies are made as the GitLab platform identity set up by your platform admin, which also commits; the person who starts an intent stays the commit author. You and the identity both need Developer access to a repository to bind it.',
      requiresDelegationConfirmation: false,
    },
  ],
  bitbucket: [
    {
      authType: 'bitbucket-oauth',
      label: 'Delegated Bitbucket OAuth',
      description: 'The space delegates your personal Bitbucket connection for repository access.',
      requiresDelegationConfirmation: true,
    },
  ],
  'azure-devops': [
    {
      authType: 'azure-devops-oauth',
      label: 'Delegated Azure Repos OAuth',
      description:
        'The space delegates your personal Azure Repos connection for repository access.',
      requiresDelegationConfirmation: true,
    },
  ],
  codecommit: [
    {
      authType: 'codecommit-role',
      label: 'Platform CodeCommit connection',
      description:
        'Managed by your platform admin; assumed per request with a session policy scoped to the repository. No personal connection, no OAuth app.',
      requiresDelegationConfirmation: false,
    },
  ],
};

// Whether binding with an auth type needs the member's own connection to the
// provider: every OAuth delegation, and the GitLab platform identity, which
// binds only repositories the member can reach themselves.
export const needsPersonalConnection = (authType: SourceControlAuthType) =>
  authType.endsWith('-oauth') || authType === 'gitlab-platform';

// Auth types offered for a provider. The GitLab platform identity is offered
// only on hosts that have one, or where a binding already uses it.
export const availableAuthOptions = (
  provider: GitProvider,
  {
    platformIdentityConfigured = false,
    current,
  }: { platformIdentityConfigured?: boolean; current?: SourceControlAuthType | null } = {},
): SourceControlAuthOption[] =>
  SOURCE_CONTROL_AUTH_OPTIONS[provider].filter(
    (option) =>
      option.authType !== 'gitlab-platform' ||
      platformIdentityConfigured ||
      current === 'gitlab-platform',
  );

// The preferred (default) auth type for a provider — first option in the list.
// Accepts a not-yet-selected provider (empty string in the create-project
// modal before a provider is picked) and falls back to the github-app default.
export const defaultAuthTypeFor = (provider: GitProvider | ''): SourceControlAuthType =>
  (provider && SOURCE_CONTROL_AUTH_OPTIONS[provider]?.[0]?.authType) || 'github-app';

export interface SourceControlCapabilities {
  metadata?: 'read' | 'none';
  contents?: 'read' | 'write' | 'none';
  pullRequests?: 'read' | 'write' | 'none';
  issues?: 'read' | 'write' | 'none';
  workflows?: 'write' | 'none';
  repositoryWrite?: boolean;
  accessLevel?: number;
}

export interface SourceControlRepositoryStatus {
  provider: GitProvider;
  repo: string;
  authType: SourceControlAuthType | null;
  status: SourceControlBindingState;
  invalidReason: string | null;
  capabilities: SourceControlCapabilities;
  verifiedAt: string | null;
  updatedAt: string | null;
  delegatedBy?: string | null;
  installationId?: string | null;
  installationAccount?: string | null;
  // codecommit-role: the tenant's role. The external ID never leaves the server.
  roleArn?: string | null;
  roleAccountId?: string | null;
  region?: string | null;
  actor?: string | null;
}

export interface ProjectSourceControlStatus {
  ready: boolean;
  repositories: SourceControlRepositoryStatus[];
}

export type SourceControlProviderSelection = Partial<
  Record<
    GitProvider,
    {
      authType: SourceControlAuthType;
      confirmDelegation?: boolean;
      committerName?: string;
      committerEmail?: string;
    }
  >
>;

const query = (provider: GitProvider, repository: string, extra?: Record<string, string>) => {
  const params = new URLSearchParams({ provider, repository, ...extra });
  return params.toString();
};

// Which repository list a picker reads for a provider: the installations of the
// GitHub App when the space is bound through the App, otherwise the member's
// own connection. Unknown until the status has loaded, which reads as the
// member's own connection.
export const repoListSource = (
  status: ProjectSourceControlStatus | null,
  provider: GitProvider,
  instance?: string,
): 'oauth' | 'github-app' =>
  status?.repositories.find(
    (repository) =>
      repository.provider === provider &&
      repository.authType &&
      gitInstanceForRepo(provider, repository.repo) === instance,
  )?.authType === 'github-app'
    ? 'github-app'
    : 'oauth';

// The per-repository reasons of a 409 from a bind, so a refusal of the
// platform identity's access (or the member's) says which and why instead of
// only that verification failed.
export const bindFailureMessage = (error: unknown): string | null => {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const repositories = error.body?.repositories;
  if (!Array.isArray(repositories) || repositories.length === 0) return null;
  const lines = repositories
    .map((entry) => {
      const { repo, reason } = (entry ?? {}) as { repo?: unknown; reason?: unknown };
      return typeof repo === 'string' && typeof reason === 'string' ? `${repo}: ${reason}` : null;
    })
    .filter((line): line is string => line !== null);
  return lines.length ? lines.join('\n') : null;
};

export const sourceControlService = {
  getStatus: (projectId: string) =>
    api.get<ProjectSourceControlStatus>(`/projects/${projectId}/source-control`),

  bind: (projectId: string, providers: SourceControlProviderSelection) =>
    api.put<ProjectSourceControlStatus>(`/projects/${projectId}/source-control`, {
      providers,
    }),

  unbind: (projectId: string) => api.delete(`/projects/${projectId}/source-control`),

  // One request per page of branches; a page after the first that fails keeps
  // the branches already read.
  async listBranches(projectId: string, provider: GitProvider, repository: string) {
    let defaultBranch: string | undefined;
    const { rows } = await collectListPages(async (page) => {
      const result = await api.get<{
        branches: string[];
        defaultBranch?: string;
        nextPage?: number | null;
      }>(
        `/projects/${projectId}/source-control/branches?${query(provider, repository, {
          page: String(page),
        })}`,
      );
      if (page === 1) defaultBranch = result.defaultBranch;
      return { rows: result.branches, nextPage: result.nextPage };
    });
    return { branches: rows, ...(defaultBranch ? { defaultBranch } : {}) };
  },

  async getTree(projectId: string, provider: GitProvider, repository: string, branch?: string) {
    const tree = await api.get<GitFile[]>(
      `/projects/${projectId}/source-control/tree?${query(
        provider,
        repository,
        branch ? { branch } : undefined,
      )}`,
    );
    return { tree };
  },

  getFileContents(
    projectId: string,
    provider: GitProvider,
    repository: string,
    path: string,
    branch?: string,
  ) {
    return api.get<GitFileContent>(
      `/projects/${projectId}/source-control/contents?${query(provider, repository, {
        path,
        ...(branch ? { branch } : {}),
      })}`,
    );
  },

  async getReviewComments(
    projectId: string,
    provider: GitProvider,
    repository: string,
    reviewId: number,
  ) {
    const comments = await api.get<GitComment[]>(
      `/projects/${projectId}/source-control/reviews/${reviewId}/comments?${query(
        provider,
        repository,
      )}`,
    );
    return { comments };
  },
};
