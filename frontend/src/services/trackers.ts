import { api } from './api';
import { queryClient, type FetchMode } from '../lib/queryClient';
import { afterWrite } from '../lib/afterWrite';
import { queryOptions, type QueryKey } from '@tanstack/react-query';
import { qk, type TrackerIssuesRequest } from '../lib/queryKeys';
import { trackerConnectionsQuery, trackerProvidersQuery } from '../lib/settingsQueries';
import type { TrackerBinding } from './projects';
import { collectListPages } from './pagination';

// Provider-agnostic tracker resources. The polymorphic shapes here mirror
// the backend's normalized DTOs (lambda/trackers/providers/*). GitHub-specific
// numeric issue numbers are stringified into resourceId.

export interface TrackerLabel {
  name: string;
  color?: string;
}

export interface TrackerIssue {
  externalProjectId?: string;
  resourceId: string;
  resourceUrl: string;
  resourceType: 'issue';
  // Provider-specific subtype displayed as a chip in the issue list
  // (e.g. Jira's Epic / Story / Task / Bug / Sub-task). null when the
  // provider doesn't expose a per-issue type (GitHub Issues today).
  entityType?: string | null;
  entityIconUrl?: string | null;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels: TrackerLabel[];
  author: { handle: string; avatarUrl?: string };
  createdAt: string;
  updatedAt: string;
  // Jira: the issue's parent (Epic, Initiative, ...). Absent elsewhere.
  parent?: { resourceId: string; title: string; entityType: string | null } | null;
}

// An issue type listed for the picker's type filter.
export interface TrackerIssueType {
  name: string;
  iconUrl: string | null;
  // 2 Initiative, 1 Epic, 0 Story/Task/Bug/Idea, -1 Sub-task.
  hierarchyLevel: number;
  subtask: boolean;
}

// Filters for trackers with hierarchy.
export interface IssueFilters {
  // Comma-separated issue type names, e.g. "Epic,Story".
  type?: string;
  // Only the children (software) or linked items (Product Discovery) of this key.
  parent?: string;
  // Return the project's issue types with the first page.
  withTypes?: boolean;
}

export interface TrackerIssuePage {
  items: TrackerIssue[];
  page: number;
  perPage: number;
  hasNext: boolean;
  hasPrev: boolean;
  totalCount: number | null;
  // Opaque cursor used by providers that require token-based pagination
  // (Jira Cloud since Atlassian's CHANGE-2046 deprecated `startAt`/`total`).
  // Page-number providers like GitHub leave this null.
  nextPageToken?: string | null;
  // First page only, when requested with withTypes.
  issueTypes?: TrackerIssueType[];
  // software, business, service_desk or product_discovery.
  projectTypeKey?: string | null;
}

export interface TrackerComment {
  id: string;
  author: { handle: string; avatarUrl?: string };
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface TrackerConnection {
  provider: string;
  instance: string | null;
  connectedAt: string | null;
  scope: string | null;
}

export interface AddTrackerInput {
  bindingId?: string;
  confirmDelegation?: boolean;
  provider: string;
  instance: string;
  externalProjectKey: string;
  displayName?: string;
}

// Provider-agnostic shape returned by /trackers/external-projects/{p}/{i}.
// Today only jira-cloud implements it (Phase 3); github-issues uses
// free-form repo input rather than a picker.
export interface ExternalProject {
  id?: string;
  key: string;
  name: string;
  displayKey?: string;
  // Jira: software, business, service_desk or product_discovery.
  projectTypeKey?: string;
}

// Operator-side OAuth-app config status, exposed by `GET /trackers/providers`.
// Drives the Admin "Tracker OAuth Apps" form and the project-level Connect-
// button gating: when a provider isn't `configured`, the operator hasn't
// populated the Secrets-Manager slot yet, so the user-facing OAuth flow
// can't run.
export interface TrackerProviderStatus {
  id: string;
  label: string;
  instances: string[];
  configured: boolean;
}

// Multi-site Jira callback payload — when the user has access to >1 Atlassian
// site, the callback returns the list and a signed `ticket` to finalize with.
export interface JiraPendingChoice {
  ticket: string;
  resources: { cloudId: string; name: string; host: string | null; url: string }[];
}

export interface JiraCallbackResult {
  success?: boolean;
  pendingChoice?: JiraPendingChoice;
  error?: string;
}

const CACHE_TTL_MS = 60_000;

export type IssueStateFilter = 'open' | 'closed' | 'all';

// Issue pages live in the shared query cache (bounded LRU, session-isolated)
// under qk.trackerIssues: concurrent callers share one request.
const issuesPrefix = (projectId: string, bindingId: string): QueryKey => [
  'project',
  projectId,
  'tracker',
  bindingId,
  'issues',
];

export interface IssuePageResult {
  items: TrackerIssue[];
  totalCount: number | null;
  done: boolean;
  issueTypes?: TrackerIssueType[];
  projectTypeKey?: string | null;
}

// One issues page as a query descriptor: listIssues reads through it, and the
// new-intent route warms the picker's first page under the same key.
export const trackerIssuesQuery = (
  projectId: string,
  bindingId: string,
  request: TrackerIssuesRequest,
) => {
  const params = new URLSearchParams({
    state: request.state ?? 'open',
    page: String(request.page ?? 1),
    perPage: String(request.pageSize ?? 30),
  });
  if (request.query) params.set('q', request.query);
  if (request.cursor) params.set('pageToken', request.cursor);
  if (request.issueType) params.set('type', request.issueType);
  if (request.parent) params.set('parent', request.parent);
  if (request.withTypes) params.set('withTypes', '1');
  const path = `/projects/${projectId}/trackers/${bindingId}/issues?${params.toString()}`;
  return queryOptions({
    queryKey: qk.trackerIssues(projectId, bindingId, request),
    staleTime: CACHE_TTL_MS,
    gcTime: CACHE_TTL_MS,
    queryFn: ({ signal }) => api.get<TrackerIssuePage>(path, { signal }),
  });
};

// The first page IntentSourcePicker reads for a binding: open issues, no
// search, with the Jira project's issue types alongside.
export const trackerIssuesFirstPageQuery = (
  projectId: string,
  binding: Pick<TrackerBinding, 'id' | 'provider'>,
) =>
  trackerIssuesQuery(
    projectId,
    binding.id,
    binding.provider === 'jira-cloud' ? { withTypes: true } : {},
  );

const connectionWrite = <T>(write: Promise<T>): Promise<T> =>
  afterWrite(write, qk.trackerConnections());

// A binding shows in the source-control status, and adding one can use (or
// delegate) the caller's connection.
const bindingWrite = <T>(projectId: string, write: Promise<T>): Promise<T> =>
  afterWrite(write, qk.sourceControlStatus(projectId), qk.trackerConnections());

export const trackersService = {
  // Connection-level — across all providers
  listConnections: (mode?: FetchMode) =>
    queryClient.fetchQuery({ ...trackerConnectionsQuery(), ...mode }),
  disconnect: (provider: string, instance: string) =>
    connectionWrite(api.delete(`/trackers/${provider}/${instance}`)),
  getAuthUrl: (provider: string) => api.get<{ url: string }>(`/trackers/auth/${provider}`),
  // Finalize a multi-site Jira flow. The OAuth callback page calls this
  // with the signed ticket from the previous step.
  finalizeJiraConnection: (ticket: string, cloudId: string) =>
    connectionWrite(
      api.post<{ success: true }>('/trackers/connections/jira-cloud/cloud', { ticket, cloudId }),
    ),
  listExternalProjects: (provider: string, instance: string) =>
    api.get<ExternalProject[]>(`/trackers/external-projects/${provider}/${instance}`),

  // Operator OAuth-app config (Admin → Tracker OAuth Apps).
  listProviders: (mode?: FetchMode) =>
    queryClient.fetchQuery({ ...trackerProvidersQuery(), ...mode }),
  setOAuthConfig: (providerId: string, clientId: string, clientSecret: string, tenant?: string) =>
    afterWrite(
      api.put<{ success: true }>(`/trackers/providers/${providerId}/oauth-config`, {
        clientId,
        clientSecret,
        ...(tenant && { tenant }),
      }),
      qk.trackerProviders(),
    ),

  // Project-binding lifecycle
  listForProject: (projectId: string) =>
    api.get<TrackerBinding[]>(`/projects/${projectId}/trackers`),
  listAvailableAzureBoardsProjects: (projectId: string) =>
    api.get<ExternalProject[]>(`/projects/${projectId}/trackers?available=azure-boards`),
  getAzureBoardsProjectForRepo: (repo: string) =>
    api.get<{ boards: ExternalProject | null }>(
      `/azure-devops/repos?${new URLSearchParams({ metadataFor: repo })}`,
    ),
  addToProject: (projectId: string, input: AddTrackerInput) =>
    bindingWrite(projectId, api.post<TrackerBinding>(`/projects/${projectId}/trackers`, input)),
  removeFromProject: (projectId: string, bindingId: string) =>
    bindingWrite(projectId, api.delete(`/projects/${projectId}/trackers/${bindingId}`)),

  // Resources scoped to a binding
  async listIssues(
    projectId: string,
    bindingId: string,
    state: IssueStateFilter = 'open',
    q?: string,
    page = 1,
    perPage = 30,
    pageToken: string | null = null,
    filters: IssueFilters = {},
  ): Promise<TrackerIssuePage> {
    return queryClient.fetchQuery(
      trackerIssuesQuery(projectId, bindingId, {
        state,
        query: q,
        page,
        pageSize: perPage,
        cursor: pageToken,
        issueType: filters.type,
        parent: filters.parent,
        withTypes: filters.withTypes,
      }),
    );
  },

  async *listIssuePages(
    projectId: string,
    bindingId: string,
    state: IssueStateFilter = 'open',
    q?: string,
    perPage = 30,
    signal?: AbortSignal,
    filters: IssueFilters = {},
  ): AsyncGenerator<IssuePageResult> {
    let page = 1;
    let hasNext = true;
    let pageToken: string | null = null;
    // Page 1 puts an exact key match first; Jira's search may return it again later.
    const seen = new Set<string>();
    while (hasNext) {
      if (signal?.aborted) return;
      const result = await this.listIssues(
        projectId,
        bindingId,
        state,
        q,
        page,
        perPage,
        pageToken,
        filters,
      );
      // Aborted while the request was in flight: the caller has moved on.
      if (signal?.aborted) return;
      hasNext = result.hasNext;
      pageToken = result.nextPageToken ?? null;
      page++;
      const items = result.items.filter((i) => !seen.has(i.resourceId));
      for (const i of items) seen.add(i.resourceId);
      yield {
        items,
        totalCount: result.totalCount,
        done: !hasNext,
        issueTypes: result.issueTypes,
        projectTypeKey: result.projectTypeKey,
      };
    }
  },

  invalidate(projectId: string, bindingId: string) {
    void queryClient.invalidateQueries({ queryKey: issuesPrefix(projectId, bindingId) });
  },

  getIssue: (projectId: string, bindingId: string, resourceId: string) =>
    api.get<TrackerIssue>(`/projects/${projectId}/trackers/${bindingId}/issues/${resourceId}`),

  // One request per page of the discussion, so a long or slow one does not
  // wait behind the API Gateway timeout; a page after the first that fails
  // keeps the comments already read.
  async listComments(projectId: string, bindingId: string, resourceId: string) {
    let nextPageToken: string | null = null;
    const { rows } = await collectListPages(async (page) => {
      const query = new URLSearchParams({ page: String(page) });
      if (nextPageToken) query.set('pageToken', nextPageToken);
      const result = await api.get<
        | { comments: TrackerComment[]; nextPage: number | null; nextPageToken?: string }
        | TrackerComment[]
      >(`/projects/${projectId}/trackers/${bindingId}/issues/${resourceId}/comments?${query}`);
      // A server that predates paging answers with the bare first page.
      if (Array.isArray(result)) return { rows: result };
      nextPageToken = result.nextPageToken ?? null;
      return { rows: result.comments, nextPage: result.nextPage };
    });
    return rows;
  },
};
