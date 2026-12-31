import { refreshFor, repositoryCursor, pageNumber, discoveryJson } from './repository-discovery.js';
// GitLab provider — encapsulates GitLab-specific details behind the
// uniform git-provider contract (see ./index.js for the contract docs).
//
// Pure of AWS SDK: the handler resolves the access token (and supplies an
// optional onRefresh callback that re-mints + persists a token on 401). This
// module only knows how to talk to GitLab once it has a token.

import { Logger } from '@aws-lambda-powertools/logger';
import { ProviderError } from './errors.js';
import { discoverLinkedAttachments, transferTrackerAttachment } from '../tracker-attachments.js';

import { parseGitlabRepo } from '../gitlab-instance.js';
import { gitlabFetch, gitlabSecretName, gitlabInstanceSecrets } from './gitlab-instance.js';

const logger = new Logger({ persistentKeys: { component: 'git-provider', module: 'gitlab' } });

const apiRoot = (ctx) => `https://${ctx.instance ?? gitHost}/api/v4`;

// ---------------------------------------------------------------------------
// Identity / git plumbing
// ---------------------------------------------------------------------------

const id = 'gitlab';
const displayName = 'GitLab';
const gitHost = 'gitlab.com';
const instanceFor = (repo) => parseGitlabRepo(repo).instance;
const gitHostFor = (repo) => instanceFor(repo) ?? gitHost;

// GitLab clone URLs authenticate with the oauth2:<token> scheme.
const buildCloneUrl = (repoId, token) => {
  const auth = token ? `oauth2:${token}@` : '';
  const { instance, path } = parseGitlabRepo(repoId);
  return `https://${auth}${instance ?? gitHost}/${path}.git`;
};

// GitLab addresses projects by URL-encoded "group/project" path.
const encodeProject = (repoId, ctx = {}) => {
  if (!repoId || typeof repoId !== 'string') {
    throw new ProviderError(400, 'Invalid project reference for GitLab');
  }
  const { instance, path } = parseGitlabRepo(repoId);
  if (instance !== ctx.instance)
    throw new ProviderError(400, 'GitLab repository does not match the connection instance');
  return encodeURIComponent(path);
};

// ---------------------------------------------------------------------------
// HTTP — with optional 401 token-refresh retry
// ---------------------------------------------------------------------------

const apiHeaders = (token, extra = {}) => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  ...extra,
});

// GitLab refresh tokens are single-use, so concurrent requests sharing a ctx
// must not each spend it. Refresh at most once per rejected access token:
// - a 401 for a token ctx has already replaced retries with the current token;
// - a 401 while (or after) that token's refresh runs shares its outcome, so a
//   genuine rejection is reported, and its bindings invalidated, only once.

// ctx = { token, fetchImpl?, onRefresh? }
//   onRefresh: async () => newAccessToken  — supplied by the handler to refresh
//   an expired GitLab token (persisting to SSM/DDB) and mutate ctx.token.
const glFetch = async (ctx, url, options = {}) => {
  const doFetch = ctx.fetchImpl || fetch;
  const withAuth = (token) => ({
    ...options,
    headers: { ...apiHeaders(token), ...options.headers },
  });
  const sentToken = ctx.token;
  const res = await gitlabFetch(doFetch, url, withAuth(sentToken), ctx.instance);
  if (res.status === 401 && typeof ctx.onRefresh === 'function') {
    try {
      const newToken = await refreshFor(ctx, sentToken);
      return gitlabFetch(doFetch, url, withAuth(newToken), ctx.instance);
    } catch (e) {
      if (ctx.instance && e.status === 502) throw e;
      logger.error('token refresh failed, returning original 401', e, { url });
      return res;
    }
  }
  return res;
};

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

const oauth = {
  secretEnvName: 'GITLAB_OAUTH_SECRET_NAME',
  secretNameFor: gitlabSecretName,
  redirectUriEnvName: 'GITLAB_REDIRECT_URI',
  scopes: 'api read_user',
  requiredConnectionScopes: ['api', 'read_user'],

  buildAuthorizeUrl({ clientId, redirectUri, state, instance }) {
    return `https://${instance ?? gitHost}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(
      redirectUri,
    )}&response_type=code&scope=${encodeURIComponent(oauth.scopes)}&state=${encodeURIComponent(
      state,
    )}`;
  },

  async exchangeCode({ clientId, clientSecret, code, redirectUri, instance, fetchImpl = fetch }) {
    const res = await gitlabFetch(
      fetchImpl,
      `https://${instance ?? gitHost}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      },
      instance,
    );
    const data = await res.json();
    if (data.error) {
      throw new ProviderError(400, data.error_description || data.error);
    }
    if (!data.access_token)
      throw new ProviderError(502, 'GitLab did not return an OAuth access token');
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      tokenType: data.token_type,
      scope: data.scope,
      expiresIn: data.expires_in,
    };
  },

  // GitLab access tokens expire; refresh exchanges the refresh token for a new
  // pair. Returns the same shape as exchangeCode so the handler can persist it.
  // NOTE: GitLab REQUIRES `redirect_uri` on the refresh_token grant and it must
  // match the one used in the original authorization request — omitting it makes
  // GitLab reject the refresh with `invalid_grant` ("...does not match the
  // redirection URI..."). See https://docs.gitlab.com/api/oauth2/.
  async refreshAccessToken({
    clientId,
    clientSecret,
    refreshToken,
    redirectUri,
    instance,
    fetchImpl = fetch,
  }) {
    const res = await gitlabFetch(
      fetchImpl,
      `https://${instance ?? gitHost}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
          client_secret: clientSecret,
          ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        }),
      },
      instance,
    );
    const data = await res.json();
    if (data.error) {
      logger.error('refresh failed', {
        httpStatus: res.status,
        error: data.error,
        errorDescription: data.error_description,
        hasRedirectUri: Boolean(redirectUri),
      });
      throw new ProviderError(400, data.error_description || data.error, { scope: 'credential' });
    }
    logger.info('refresh ok', { expiresIn: data.expires_in });
    if (!data.access_token)
      throw new ProviderError(502, 'GitLab did not return an OAuth access token');
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      tokenType: data.token_type,
      scope: data.scope,
      expiresIn: data.expires_in,
    };
  },
};

const getAuthenticatedUser = async (ctx) => {
  const res = await glFetch(ctx, `${apiRoot(ctx)}/user`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.username) {
    throw new ProviderError(res.status || 400, data?.message || 'Failed to fetch user');
  }
  return {
    login: data.username,
    authorName: data.name || data.username,
    authorEmail:
      data.public_email ||
      data.commit_email ||
      `${data.id}+${data.username}@users.noreply.${ctx.instance?.split(':')[0] ?? gitHost}`,
  };
};

// ---------------------------------------------------------------------------
// Repo browse
// ---------------------------------------------------------------------------

const mapRepo = (r, instance) => ({
  id: r.id,
  name: r.name,
  fullName: instance ? `gitlab:${instance}/${r.path_with_namespace}` : r.path_with_namespace,
  private: r.visibility !== 'public',
  defaultBranch: r.default_branch,
});

// The picker filters this list client-side, so it must hold every project the
// caller can push to, not just the first page. Pages are capped so a user in
// a very large instance still answers inside the API Gateway 29s limit.
const REPO_PAGE_SIZE = 100;
const REPO_MAX_PAGES = 10;

// GitLab ignores search terms shorter than this and returns nothing.
const MIN_REPO_SEARCH_LENGTH = 3;

const fetchRepoPage = async (ctx, page, search) => {
  // search_namespaces matches the group path too, so "emu steering" or
  // "utilities/steering" find a project nested deep in a large group tree.
  const searchParams = search ? `&search=${encodeURIComponent(search)}&search_namespaces=true` : '';
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects?membership=true&min_access_level=30&per_page=${REPO_PAGE_SIZE}&page=${page}&order_by=last_activity_at${searchParams}`,
  );
  const data = await res.json();
  if (!Array.isArray(data)) {
    throw new ProviderError(400, data?.message || data?.error || 'Failed to fetch projects');
  }
  // Map straight away: a full project object is ~7KB, the mapped one ~100B.
  return {
    repos: data.map((r) => mapRepo(r, ctx.instance)),
    totalPages: Number(res.headers?.get?.('x-total-pages')) || null,
  };
};

// Page 1 goes first and alone: its X-Total-Pages header bounds the rest, and
// it settles a token that had already expired. A token that expires mid-list
// is refreshed once for all parallel pages by glFetch (see refreshFor). A full GitLab project page takes ~5s,
// so the remaining pages are fetched in parallel rather than in sequence.
// GitLab omits X-Total-Pages above 10,000 results; then fetch up to the cap.
// The cap can hide projects in a large group tree, so the picker also passes
// the typed search text, which GitLab filters across every membership.
const listRepos = async (ctx, { search } = {}) => {
  const term = String(search ?? '').trim();
  if (term && term.length < MIN_REPO_SEARCH_LENGTH) return [];
  const first = await fetchRepoPage(ctx, 1, term);
  if (first.repos.length < REPO_PAGE_SIZE) return first.repos;
  const lastPage = Math.min(first.totalPages ?? REPO_MAX_PAGES, REPO_MAX_PAGES);
  const pages = [];
  for (let page = 2; page <= lastPage; page += 1) pages.push(page);
  const rest = await Promise.all(pages.map((page) => fetchRepoPage(ctx, page, term)));
  return [first, ...rest].flatMap((p) => p.repos);
};

const listReposProgressive = async (ctx, options = {}) => {
  const cursor = repositoryCursor(ctx, 'gitlab', options, { page: 1 }, (s) => pageNumber(s?.page));
  const term = String(options.search ?? '').trim();
  if (term && term.length < MIN_REPO_SEARCH_LENGTH) return cursor.result([], null);
  const { page } = cursor.state;
  const search = term ? `&search=${encodeURIComponent(term)}&search_namespaces=true` : '';
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects?membership=true&min_access_level=30&per_page=100&page=${page}&order_by=last_activity_at${search}`,
  );
  const data = await discoveryJson(res);
  const header = res.headers?.get?.('x-next-page');
  const next =
    header == null
      ? data.length === 100
        ? page + 1
        : null
      : header === ''
        ? null
        : Number(header);
  if (next !== null && (!pageNumber(next) || next <= page))
    throw new ProviderError(502, 'Invalid GitLab continuation');
  return cursor.result(
    data.map((r) => mapRepo(r, ctx.instance)),
    next ? { page: next } : null,
  );
};

const listBranches = async (ctx, repoId) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/repository/branches?per_page=100`,
  );
  if (res.status === 404) return [];
  const data = await res.json();
  if (!Array.isArray(data)) {
    logger.error('listBranches non-array response', {
      httpStatus: res.status,
      message: data && (data.message || data.error),
    });
    throw new ProviderError(400, data.message || 'Failed to fetch branches');
  }
  return data.map((b) => b.name);
};

// The project's real default branch. Needed because init-ws `git clone` checks
// out the repo's actual default HEAD regardless of the intent's configured
// `baseBranch`, so a project whose default is not `main` still clones — but an
// MR targeting `main` then fails. Returns null if the project can't be read.
const getDefaultBranch = async (ctx, repoId) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}`);
  if (!res.ok) return null;
  const data = await res.json();
  return data?.default_branch ?? null;
};

const getRepositoryAccess = async (ctx, repoId) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(
      res.status || 400,
      data?.message || data?.error || 'Failed to access project',
    );
  }
  const projectLevel = Number(data.permissions?.project_access?.access_level || 0);
  const groupLevel = Number(data.permissions?.group_access?.access_level || 0);
  const accessLevel = Math.max(projectLevel, groupLevel);
  return {
    defaultBranch: data.default_branch ?? null,
    private: data.visibility !== 'public',
    accessLevel,
    canRead: accessLevel >= 20,
    canWrite: accessLevel >= 30,
  };
};

const getTree = async (ctx, repoId, branch = 'main') => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/repository/tree?ref=${encodeURIComponent(
      branch,
    )}&recursive=true&per_page=100`,
  );
  const data = await res.json();
  if (data.message || data.error) {
    throw new ProviderError(400, data.message || data.error);
  }
  if (!Array.isArray(data)) throw new ProviderError(400, 'Failed to fetch tree');
  return data
    .filter((item) => item.type === 'blob')
    .map((item) => ({ path: item.path, sha: item.id, size: 0 }));
};

const getFileContents = async (ctx, repoId, filePath, branch = 'main') => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/repository/files/${encodeURIComponent(
      filePath,
    )}?ref=${encodeURIComponent(branch)}`,
  );
  const data = await res.json();
  if (data.message || data.error) {
    throw new ProviderError(400, data.message || data.error);
  }
  return {
    path: data.file_path,
    sha: data.blob_id,
    size: data.size,
    content: Buffer.from(data.content, 'base64').toString('utf-8'),
  };
};

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

const mapIssue = (issue) => ({
  resourceId: String(issue.iid),
  resourceUrl: issue.web_url,
  resourceType: 'issue',
  entityType: issue.issue_type || null,
  entityIconUrl: null,
  title: issue.title,
  body: issue.description ?? null,
  state: issue.state === 'closed' ? 'closed' : 'open',
  labels: Array.isArray(issue.labels) ? issue.labels.map((name) => ({ name, color: null })) : [],
  author: {
    handle: issue.author?.username || '',
    avatarUrl: issue.author?.avatar_url || '',
  },
  createdAt: issue.created_at,
  updatedAt: issue.updated_at,
});

const mapIssueDiscussionComment = (comment) => ({
  id: String(comment.id),
  author: {
    handle: comment.author?.username || '',
    avatarUrl: comment.author?.avatar_url || '',
  },
  body: comment.body ?? '',
  createdAt: comment.created_at,
  updatedAt: comment.updated_at,
});

const issuePageSize = (raw) => {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 30;
};

const issuePageNumber = (raw) => {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
};

const listIssues = async (ctx, repoId, options = {}) => {
  const project = encodeProject(repoId, ctx);
  const state = ['open', 'closed', 'all'].includes(options.state) ? options.state : 'open';
  const page = issuePageNumber(options.page);
  const perPage = issuePageSize(options.perPage);
  const params = new URLSearchParams({
    per_page: String(perPage),
    page: String(page),
    order_by: 'updated_at',
  });
  if (state !== 'all') params.set('state', state === 'open' ? 'opened' : 'closed');
  const query = String(options.q || '').trim();
  if (query) params.set('search', query);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/issues?${params.toString()}`);
  if (res.status === 404) {
    return { items: [], page, perPage, hasNext: false, hasPrev: false, totalCount: null };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to fetch issues');
  }
  const items = Array.isArray(data) ? data.map(mapIssue) : [];
  const totalPages = Number.parseInt(res.headers?.get?.('x-total-pages') || '0', 10);
  const totalCount = Number.parseInt(res.headers?.get?.('x-total') || '', 10);
  return {
    items,
    page,
    perPage,
    hasNext: totalPages > 0 ? page < totalPages : items.length === perPage,
    hasPrev: page > 1,
    totalCount: Number.isFinite(totalCount) ? totalCount : null,
  };
};

const getIssue = async (ctx, repoId, issueNumber) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/issues/${issueNumber}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to fetch issue');
  }
  return mapIssue(data);
};

const listIssueComments = async (ctx, repoId, issueNumber) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/issues/${issueNumber}/notes?per_page=100&sort=asc`,
  );
  if (res.status === 404) return [];
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to fetch issue comments');
  }
  return Array.isArray(data)
    ? data.filter((comment) => !comment.system).map(mapIssueDiscussionComment)
    : [];
};

const issueAttachments = async (ctx, repoId, args) => {
  if (!/^[1-9]\d*$/.test(String(args.number))) {
    throw new ProviderError(400, 'Invalid issue number');
  }
  const issue = await getIssue(ctx, repoId, args.number);
  const project = encodeProject(repoId, ctx);
  const comments = [];
  let page = '1';
  while (page) {
    const response = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/issues/${args.number}/notes?per_page=100&sort=asc&page=${page}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok)
      throw new ProviderError(response.status, 'Could not read issue attachments in comments');
    comments.push(
      ...(await response.json()).filter((note) => !note.system).map(mapIssueDiscussionComment),
    );
    page = response.headers.get('x-next-page') || '';
  }
  const attachments = discoverLinkedAttachments({
    provider: id,
    repository: parseGitlabRepo(repoId).path,
    gitlabOrigin: `https://${ctx.instance ?? gitHost}`,
    issue,
    comments,
  });
  if (!args.attachmentId) return { attachments };
  const attachment = attachments.find((item) => item.id === args.attachmentId);
  if (!attachment)
    return { status: 'failed', reason: 'The attachment is no longer referenced by the issue.' };
  const uploadPath = new URL(attachment.url).pathname.slice(
    `/${parseGitlabRepo(repoId).path}/uploads/`.length,
  );
  if (!attachment.skipReason && !/^[a-f0-9]{32}\/[^/]+$/i.test(uploadPath)) {
    return { status: 'skipped', reason: 'This GitLab upload URL format is not supported.' };
  }
  return transferTrackerAttachment({
    attachment,
    uploadUrl: args.uploadUrl,
    maxBytes: args.maxBytes,
    fetchImpl: ctx.fetchImpl || fetch,
    request: (options) =>
      glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/uploads/${uploadPath}`, options),
  });
};

const addIssueComment = async (ctx, repoId, issueNumber, body) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/issues/${issueNumber}/notes`,
    {
      method: 'POST',
      body: JSON.stringify({ body }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to add issue comment');
  }
  return mapIssueDiscussionComment(data);
};

const closeIssue = async (ctx, repoId, issueNumber) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/issues/${issueNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ state_event: 'close' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to close issue');
  }
  return mapIssue(data);
};

// ---------------------------------------------------------------------------
// MR comments (notes + discussions)
// ---------------------------------------------------------------------------

const mapNote = (n) => ({
  id: n.id,
  type: 'issue',
  body: n.body,
  user: { login: n.author?.username, avatarUrl: n.author?.avatar_url },
  bot: Boolean(n.author?.bot),
  system: Boolean(n.system),
  path: null,
  line: null,
  createdAt: n.created_at,
  updatedAt: n.updated_at,
  version: n.updated_at || n.created_at,
});

const listPaginated = async (ctx, url, { strict = false } = {}) => {
  const rows = [];
  for (let page = 1; page <= 100; page += 1) {
    const separator = url.includes('?') ? '&' : '?';
    const res = await glFetch(ctx, `${url}${separator}per_page=100&page=${page}`);
    const data = await res.json();
    if (!res.ok) {
      throw new ProviderError(res.status || 400, data?.message || 'Failed to list comments');
    }
    if (!Array.isArray(data)) {
      if (strict) throw new ProviderError(502, 'Invalid comment page');
      return rows;
    }
    rows.push(...data);
    if (data.length < 100) return rows;
  }
  if (strict) throw new ProviderError(502, 'PR comments exceed the inspection limit');
  return rows;
};

const listPRComments = async (ctx, repoId, mrIid, { strict = false } = {}) => {
  const project = encodeProject(repoId, ctx);
  const [notes, discussions] = await Promise.all([
    listPaginated(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}/notes`, {
      strict,
    }),
    listPaginated(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}/discussions`, {
      strict,
    }),
  ]);

  const inlineComments = [];
  if (Array.isArray(discussions)) {
    for (const discussion of discussions) {
      if (!Array.isArray(discussion.notes)) continue;
      for (const note of discussion.notes) {
        if (note.position) {
          inlineComments.push({
            id: note.id,
            type: 'review',
            body: note.body,
            user: { login: note.author?.username, avatarUrl: note.author?.avatar_url },
            bot: Boolean(note.author?.bot),
            system: Boolean(note.system),
            path: note.position?.new_path || note.position?.old_path || null,
            line: note.position?.new_line || note.position?.old_line || null,
            createdAt: note.created_at,
            updatedAt: note.updated_at,
            version: note.updated_at || note.created_at,
          });
        }
      }
    }
  }

  const generalNotes = notes.filter((n) => !n.position).map(mapNote);

  return [...generalNotes, ...inlineComments].toSorted(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
};

const addPRComment = async (ctx, repoId, mrIid, { body, path, line }) => {
  const project = encodeProject(repoId, ctx);
  let result;
  if (path && line) {
    const mrRes = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}`);
    const mrData = await mrRes.json();
    const headSha = mrData.diff_refs?.head_sha;
    const baseSha = mrData.diff_refs?.base_sha;
    const startSha = mrData.diff_refs?.start_sha;
    if (!headSha) throw new ProviderError(400, 'Could not determine commit SHA');
    const discussionRes = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}/discussions`,
      {
        method: 'POST',
        body: JSON.stringify({
          body,
          position: {
            position_type: 'text',
            base_sha: baseSha,
            head_sha: headSha,
            start_sha: startSha,
            new_path: path,
            new_line: line,
          },
        }),
      },
    );
    result = await discussionRes.json();
    if (result.notes && result.notes.length > 0) result = result.notes[0];
  } else {
    const noteRes = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}/notes`,
      { method: 'POST', body: JSON.stringify({ body }) },
    );
    result = await noteRes.json();
  }
  if (result.message || result.error) {
    throw new ProviderError(400, result.message || result.error);
  }
  return {
    id: result.id,
    body: result.body,
    user: { login: result.author?.username, avatarUrl: result.author?.avatar_url },
    url: result.web_url || null,
    createdAt: result.created_at,
  };
};

// ---------------------------------------------------------------------------
// MR creation + construction-task-branch helpers (used by the v2 orchestrator)
// and MR-state / server-side merge.
//
// Construction task branches follow the same "<sprintBranch>--task-..." naming
// convention as GitHub; we list them via the branches API and check merge
// status with the compare API.
// ---------------------------------------------------------------------------

const constructionBranchPrefix = (branch) => `${branch}--task-`;

const listConstructionTaskBranches = async (ctx, repoId, branch) => {
  const project = encodeProject(repoId, ctx);
  const prefix = constructionBranchPrefix(branch);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/repository/branches?search=${encodeURIComponent(
      prefix,
    )}&per_page=100`,
  );
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to list construction task branches: ${errorText}`);
  }
  const branches = await res.json();
  if (!Array.isArray(branches)) return [];
  // GitLab's `search` matches substrings — keep only true prefix matches.
  return branches.map((b) => b.name).filter((name) => name.startsWith(prefix));
};

// GitLab compare with from=targetBranch, to=sourceBranch: a task branch is
// merged into the sprint branch when it adds no commits the sprint lacks.
const isBranchMergedInto = async (ctx, repoId, sourceBranch, targetBranch) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/repository/compare?from=${encodeURIComponent(
      targetBranch,
    )}&to=${encodeURIComponent(sourceBranch)}`,
  );
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to compare ${sourceBranch} against ${targetBranch}: ${errorText}`);
  }
  const comparison = await res.json();
  return Array.isArray(comparison.commits) && comparison.commits.length === 0;
};

const getUnmergedConstructionTaskBranches = async (ctx, repoId, branch) => {
  const taskBranches = await listConstructionTaskBranches(ctx, repoId, branch);
  const unmerged = [];
  for (const taskBranch of taskBranches) {
    const merged = await isBranchMergedInto(ctx, repoId, taskBranch, branch);
    if (!merged) unmerged.push(taskBranch);
  }
  return unmerged;
};

const cleanupConstructionTaskBranches = async (ctx, repoId, branch) => {
  const project = encodeProject(repoId, ctx);
  let taskBranches;
  try {
    taskBranches = await listConstructionTaskBranches(ctx, repoId, branch);
  } catch (err) {
    logger.error('Failed to list construction task branches', err);
    return { deleted: 0, failed: 1, skipped: 0 };
  }
  let deleted = 0;
  let failed = 0;
  let skipped = 0;
  for (const taskBranch of taskBranches) {
    let merged = false;
    try {
      merged = await isBranchMergedInto(ctx, repoId, taskBranch, branch);
    } catch (err) {
      failed += 1;
      logger.error('Failed to check merge status of construction task branch', err);
      continue;
    }
    if (!merged) {
      skipped += 1;
      logger.error('Skipping unmerged construction task branch', { taskBranch });
      continue;
    }
    const delRes = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/repository/branches/${encodeURIComponent(taskBranch)}`,
      { method: 'DELETE' },
    );
    if (delRes.ok || delRes.status === 204) {
      deleted += 1;
    } else {
      failed += 1;
      const errorText = await delRes.text().catch(() => '');
      logger.error('Failed to delete construction task branch', { taskBranch, errorText });
    }
  }
  if (deleted || failed || skipped) {
    logger.info('Construction task branch cleanup complete', { deleted, failed, skipped });
  }
  return { deleted, failed, skipped };
};

// Every branch whose name starts with `prefix`, from every page; throws
// instead of returning a partial list. `^` anchors GitLab's branch search.
const listBranchesWithPrefix = async (ctx, repoId, prefix) => {
  const project = encodeProject(repoId, ctx);
  const names = [];
  for (let page = 1; page <= 100; page += 1) {
    const res = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/repository/branches?search=${encodeURIComponent(
        `^${prefix}`,
      )}&per_page=100&page=${page}`,
    );
    if (!res.ok) throw new ProviderError(res.status, 'Branch listing failed');
    const branches = await res.json();
    if (!Array.isArray(branches)) throw new ProviderError(502, 'Invalid branch listing response');
    names.push(...branches.map((b) => b?.name).filter((name) => name?.startsWith(prefix)));
    if (branches.length < 100) return names;
  }
  throw new ProviderError(502, 'Branch listing exceeds the inspection limit');
};

// Delete a branch. Returns false when it no longer exists.
const deleteBranch = async (ctx, repoId, branch) => {
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${encodeProject(repoId, ctx)}/repository/branches/${encodeURIComponent(branch)}`,
    { method: 'DELETE' },
  );
  if (res.ok) return true;
  if (res.status === 404) return false;
  throw new ProviderError(res.status, 'Branch deletion failed');
};

const findPullRequest = async (
  ctx,
  repoId,
  { sourceBranch, targetBranch = null, state = 'opened' },
) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/merge_requests?source_branch=${encodeURIComponent(
      sourceBranch,
    )}&state=${state}&per_page=100`,
  );
  if (!res.ok) return null;
  const mrs = await res.json();
  return Array.isArray(mrs)
    ? (mrs.find(
        (mr) =>
          mr.source_branch === sourceBranch &&
          (targetBranch === null || mr.target_branch === targetBranch),
      ) ?? null)
    : null;
};

// Every merge request from `sourceBranch` in any state, across all pages, for
// final-delivery ownership checks. Strict: a failed, malformed or truncated
// listing throws instead of reporting none.
const listPullRequests = async (ctx, repoId, { sourceBranch }) => {
  const project = encodeProject(repoId, ctx);
  const mrs = [];
  for (let page = 1; page <= 10; page++) {
    const res = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/merge_requests?source_branch=${encodeURIComponent(sourceBranch)}&state=all&per_page=100&page=${page}`,
    );
    if (!res.ok) throw new ProviderError(res.status, 'Merge-request lookup failed');
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new ProviderError(502, 'Invalid merge-request lookup');
    // The project's list includes merge requests from forks; delivery publishes
    // only from this project.
    const fromHere = (row) =>
      row.source_project_id == null || row.source_project_id === row.target_project_id;
    for (const mr of rows.filter((row) => row.source_branch === sourceBranch && fromHere(row)))
      mrs.push({
        number: mr.iid,
        url: mr.web_url,
        sourceBranch: mr.source_branch,
        targetBranch: mr.target_branch ?? null,
        headSha: mr.sha ?? mr.diff_refs?.head_sha ?? null,
        // `locked` is an open merge request while GitLab merges it.
        state: ['opened', 'locked'].includes(mr.state)
          ? 'open'
          : mr.state === 'merged'
            ? 'merged'
            : 'closed',
        body: mr.description ?? '',
      });
    if (rows.length < 100) return mrs;
  }
  throw new ProviderError(409, 'Merge-request lookup truncated');
};

// Create a merge request. Enforces the unmerged-construction-task-branch guard
// for parity with GitHub. Returns { prUrl, prNumber } on success,
// { skipped, reason } for a no-change repo, { conflict, unmergedBranches } when
// task branches remain unmerged.
const createPullRequest = async (
  ctx,
  repoId,
  { branch, baseBranch, title, body, draft = false, allowRetarget = true },
) => {
  const project = encodeProject(repoId, ctx);

  const unmergedBranches = await getUnmergedConstructionTaskBranches(ctx, repoId, branch);
  if (unmergedBranches.length) {
    return {
      conflict: true,
      error: `Cannot create MR: ${unmergedBranches.length} construction task branch(es) are not merged into ${branch}`,
      unmergedBranches,
    };
  }

  const resolvedBase = baseBranch || (await getDefaultBranch(ctx, repoId)) || 'main';
  const existing = await findPullRequest(ctx, repoId, {
    sourceBranch: branch,
    targetBranch: resolvedBase,
    state: 'opened',
  });
  if (existing) {
    return {
      prUrl: existing.web_url,
      prNumber: existing.iid,
      existing: true,
      ...(draft
        ? {
            providerId: existing.id,
            headSha: existing.sha ?? existing.diff_refs?.head_sha ?? null,
            targetSha: existing.diff_refs?.base_sha ?? null,
            draft: Boolean(existing.draft || /^draft:/i.test(existing.title ?? '')),
          }
        : {}),
    };
  }

  const postMr = (target) =>
    glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests`, {
      method: 'POST',
      body: JSON.stringify({
        title: draft && !/^draft:/i.test(title) ? `Draft: ${title}` : title,
        description: body,
        source_branch: branch,
        target_branch: target,
      }),
    });

  // No explicit base (project-wide legacy default, or a repo the caller left
  // unset in a per-repo baseBranches map) — resolve the project's REAL default
  // branch rather than assuming `main`.
  let res = await postMr(resolvedBase);

  if (!res.ok) {
    let errorText = await res.text();
    if (res.status === 409) {
      if (errorText.toLowerCase().includes('already exists')) {
        const open = await findPullRequest(ctx, repoId, {
          sourceBranch: branch,
          targetBranch: resolvedBase,
          state: 'opened',
        });
        if (open) {
          return {
            prUrl: open.web_url,
            prNumber: open.iid,
            existing: true,
            ...(draft
              ? {
                  providerId: open.id,
                  headSha: open.sha ?? open.diff_refs?.head_sha ?? null,
                  targetSha: open.diff_refs?.base_sha ?? null,
                  draft: Boolean(open.draft || /^draft:/i.test(open.title ?? '')),
                }
              : {}),
          };
        }
      }
      return { skipped: true, reason: 'no_changes' };
    }
    if (res.status === 422 || res.status === 400) {
      const text = (errorText || '').toLowerCase();
      // A missing SOURCE branch means the intent branch was never pushed —
      // that is a FAILURE (work may be stranded on the session workspace),
      // never a benign "no changes" skip (the 2026-07 conflation).
      if (text.includes('source branch') && text.includes('exist')) {
        return {
          failed: true,
          reason: 'head_missing',
          error: `Source branch "${branch}" does not exist on the remote — the intent branch was never pushed`,
        };
      }
      if (text.includes('no commits')) {
        return { skipped: true, reason: 'no_changes' };
      }
      // Target branch does not exist (e.g. a caller-supplied base was mistyped
      // or deleted since). Retry once against the project's real default
      // branch — the source branch was cut from that HEAD at clone time, so
      // it is a reasonable merge target.
      if (text.includes('target branch')) {
        const defaultBranch = await getDefaultBranch(ctx, repoId);
        if (allowRetarget && defaultBranch && defaultBranch !== resolvedBase) {
          res = await postMr(defaultBranch);
          if (res.ok) {
            await cleanupConstructionTaskBranches(ctx, repoId, branch);
            const mr = await res.json();
            return {
              prUrl: mr.web_url,
              prNumber: mr.iid,
              retargetedBase: defaultBranch,
              ...(draft
                ? {
                    providerId: mr.id,
                    headSha: mr.sha ?? mr.diff_refs?.head_sha ?? null,
                    targetSha: mr.diff_refs?.base_sha ?? null,
                    draft: Boolean(mr.draft || /^draft:/i.test(mr.title ?? '')),
                  }
                : {}),
            };
          }
          errorText = await res.text();
        }
      }
    }
    throw new Error(`Failed to create MR: ${res.status} ${errorText}`);
  }

  await cleanupConstructionTaskBranches(ctx, repoId, branch);
  const mr = await res.json();
  return {
    prUrl: mr.web_url,
    prNumber: mr.iid,
    ...(draft
      ? {
          providerId: mr.id,
          headSha: mr.sha ?? mr.diff_refs?.head_sha ?? null,
          targetSha: mr.diff_refs?.base_sha ?? null,
          draft: Boolean(mr.draft || /^draft:/i.test(mr.title ?? '')),
        }
      : {}),
  };
};

// Compare base...head — the MR fan-in's pre-check that the intent branch
// exists and carries commits (see the GitHub provider's compareBranches for
// the incident rationale). GitLab's compare returns the commits `to` has that
// `from` lacks; an empty list means identical-or-behind — either way there is
// nothing to merge, which is all the caller needs to know.
// Returns { status: 'ahead'|'identical'|'missing_head'|'missing_base'|'unknown', aheadBy?, base }.
const getBranchHead = async (ctx, repoId, branch) => {
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${encodeProject(repoId, ctx)}/repository/branches/${encodeURIComponent(branch)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new ProviderError(res.status, 'Branch lookup failed');
  const data = await res.json();
  if (!data.commit?.id) throw new ProviderError(502, 'Invalid branch response');
  return data.commit.id;
};

const compareBranches = async (ctx, repoId, { base, head }) => {
  const project = encodeProject(repoId, ctx);
  const resolvedBase = base || (await getDefaultBranch(ctx, repoId)) || 'main';
  const res = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/repository/compare?from=${encodeURIComponent(
      resolvedBase,
    )}&to=${encodeURIComponent(head)}`,
  );
  if (res.status === 404) {
    // Which side is missing? Probe the head branch.
    const headRes = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/repository/branches/${encodeURIComponent(head)}`,
    );
    if (headRes.status === 404) return { status: 'missing_head', base: resolvedBase };
    if (headRes.ok) return { status: 'missing_base', base: resolvedBase };
    return { status: 'unknown', base: resolvedBase, detail: `head probe ${headRes.status}` };
  }
  if (!res.ok) {
    return { status: 'unknown', base: resolvedBase, detail: `compare ${res.status}` };
  }
  const data = await res.json();
  const aheadBy = Array.isArray(data.commits) ? data.commits.length : 0;
  return { status: aheadBy > 0 ? 'ahead' : 'identical', aheadBy, base: resolvedBase };
};

// Get the live state of an MR ('open' | 'closed' | 'merged' | null).
const getPullRequestState = async (ctx, repoId, mrIid) => {
  const status = await getPullRequestStatus(ctx, repoId, mrIid);
  return status?.state ?? null;
};

const getPullRequestStatus = async (ctx, repoId, mrIid, { review = false } = {}) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}`);
  if (!res.ok) return null;
  const mr = await res.json();
  return {
    ...(review
      ? {
          body: mr.description ?? '',
          sameRepository: Boolean(
            mr.source_project_id && mr.source_project_id === mr.target_project_id,
          ),
        }
      : {}),
    providerId: mr.id,
    number: mr.iid,
    url: mr.web_url,
    sourceBranch: mr.source_branch ?? null,
    targetBranch: mr.target_branch ?? null,
    headSha: mr.sha ?? mr.diff_refs?.head_sha ?? null,
    targetSha: review
      ? await getBranchHead(ctx, repoId, mr.target_branch)
      : (mr.diff_refs?.base_sha ?? null),
    state: mr.state === 'opened' ? 'open' : mr.state === 'merged' ? 'merged' : 'closed',
    draft: Boolean(mr.draft || mr.work_in_progress || /^draft:/i.test(mr.title ?? '')),
    mergeable:
      mr.merge_status === 'can_be_merged' || mr.detailed_merge_status === 'mergeable'
        ? true
        : ['cannot_be_merged', 'conflict'].includes(mr.detailed_merge_status ?? mr.merge_status)
          ? false
          : null,
    mergeableState: mr.detailed_merge_status ?? mr.merge_status ?? null,
    mergedAt: mr.merged_at ?? null,
    // The merge commit, or the squash commit when the merge fast-forwarded.
    mergeResultSha:
      mr.state === 'merged' ? (mr.merge_commit_sha ?? mr.squash_commit_sha ?? null) : null,
    closedAt: mr.closed_at ?? null,
    updatedAt: mr.updated_at ?? null,
    title: mr.title ?? '',
  };
};
const getPullRequestReviewInput = async (ctx, repoId, number) => {
  const pr = await getPullRequestStatus(ctx, repoId, number, { review: true });
  return pr
    ? { ...pr, comments: await listPRComments(ctx, repoId, number, { strict: true }) }
    : null;
};

const setPullRequestDraft = async (ctx, repoId, mrIid, draft) => {
  const project = encodeProject(repoId, ctx);
  const current = await getPullRequestStatus(ctx, repoId, mrIid);
  if (!current || current.state !== 'open') return current;
  if (current.draft === draft) return current;
  const plainTitle = String(current.title ?? '').replace(/^draft:\s*/i, '');
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}`, {
    method: 'PUT',
    body: JSON.stringify({ title: draft ? `Draft: ${plainTitle}` : plainTitle }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to change merge request draft');
  }
  return getPullRequestStatus(ctx, repoId, mrIid);
};

const reopenPullRequest = async (ctx, repoId, mrIid) => {
  const project = encodeProject(repoId, ctx);
  const res = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests/${mrIid}`, {
    method: 'PUT',
    body: JSON.stringify({ state_event: 'reopen' }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to reopen merge request');
  }
  return getPullRequestStatus(ctx, repoId, mrIid);
};

const isCommitAncestor = async (ctx, repoId, ancestorSha, descendantRef) => {
  const project = encodeProject(repoId, ctx);
  for (let page = 1; page <= 100; page += 1) {
    const res = await glFetch(
      ctx,
      `${apiRoot(ctx)}/projects/${project}/repository/commits/${encodeURIComponent(
        ancestorSha,
      )}/refs?type=branch&per_page=100&page=${page}`,
    );
    if (!res.ok) return false;
    const refs = await res.json();
    if (!Array.isArray(refs)) return false;
    if (refs.some((ref) => ref.type === 'branch' && ref.name === descendantRef)) return true;
    if (refs.length < 100) break;
  }
  return false;
};

// Server-side merge of a task branch into the sprint branch. GitLab has no
// "merge arbitrary branch" API like GitHub's /merges, so we open a transient MR
// and merge it. Returns 'merged' | 'conflict' | { error }.
const mergeBranch = async (ctx, repoId, { base, head, message }) => {
  const project = encodeProject(repoId, ctx);
  let createRes;
  try {
    createRes = await glFetch(ctx, `${apiRoot(ctx)}/projects/${project}/merge_requests`, {
      method: 'POST',
      body: JSON.stringify({
        source_branch: head,
        target_branch: base,
        title: message || `Merge ${head} into ${base} (auto)`,
      }),
    });
  } catch (e) {
    return { error: e.message };
  }
  if (!createRes.ok) {
    const text = await createRes.text().catch(() => '');
    if (createRes.status === 409) return 'merged';
    return { error: `GitLab create-MR returned ${createRes.status}: ${text.slice(0, 300)}` };
  }
  const mr = await createRes.json();
  const mergeRes = await glFetch(
    ctx,
    `${apiRoot(ctx)}/projects/${project}/merge_requests/${mr.iid}/merge`,
    { method: 'PUT' },
  );
  if (mergeRes.ok) return 'merged';
  // Per the GitLab merge API, an un-mergeable MR surfaces as 405 (cannot be
  // merged), 409 (SHA mismatch), or 422 (branch cannot be merged — e.g. a real
  // conflict). Treat all of these as a conflict so the orchestrator handles it
  // as "auto-merge couldn't complete" rather than an infrastructure error.
  if ([405, 406, 409, 422].includes(mergeRes.status)) {
    return 'conflict';
  }
  const text = await mergeRes.text().catch(() => '');
  return { error: `GitLab merge returned ${mergeRes.status}: ${text.slice(0, 300)}` };
};

const apiBase = apiRoot({});
// Declared contract gaps (none for GitLab); see git-providers.js DEFAULT_CAPABILITIES.
const capabilities = Object.freeze({
  issues: true,
  draftPullRequests: true,
  reopenPullRequest: true,
  checkStatuses: true,
  approvalRules: true,
  events: 'webhook',
});

export {
  id,
  displayName,
  capabilities,
  gitHost,
  gitHostFor,
  apiBase,
  buildCloneUrl,
  encodeProject,
  apiHeaders,
  glFetch,
  oauth,
  getAuthenticatedUser,
  mapRepo,
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getRepositoryAccess,
  getTree,
  getFileContents,
  listIssues,
  getIssue,
  listIssueComments,
  issueAttachments,
  addIssueComment,
  closeIssue,
  listPRComments,
  addPRComment,
  getUnmergedConstructionTaskBranches,
  cleanupConstructionTaskBranches,
  listBranchesWithPrefix,
  deleteBranch,
  getBranchHead,
  findPullRequest,
  listPullRequests,
  createPullRequest,
  compareBranches,
  getPullRequestState,
  getPullRequestStatus,
  getPullRequestReviewInput,
  setPullRequestDraft,
  reopenPullRequest,
  isCommitAncestor,
  mergeBranch,
  constructionBranchPrefix,
};
export default {
  instanceFor,
  repoPathFor: (repo) => parseGitlabRepo(repo).path,
  listInstances: () => Object.keys(gitlabInstanceSecrets()),
  id,
  displayName,
  capabilities,
  gitHost,
  gitHostFor,
  apiBase,
  buildCloneUrl,
  encodeProject,
  apiHeaders,
  glFetch,
  oauth,
  getAuthenticatedUser,
  mapRepo,
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getRepositoryAccess,
  getTree,
  getFileContents,
  listIssues,
  getIssue,
  listIssueComments,
  issueAttachments,
  addIssueComment,
  closeIssue,
  listPRComments,
  addPRComment,
  getUnmergedConstructionTaskBranches,
  cleanupConstructionTaskBranches,
  listBranchesWithPrefix,
  deleteBranch,
  getBranchHead,
  findPullRequest,
  listPullRequests,
  createPullRequest,
  compareBranches,
  getPullRequestState,
  getPullRequestStatus,
  getPullRequestReviewInput,
  setPullRequestDraft,
  reopenPullRequest,
  isCommitAncestor,
  mergeBranch,
  constructionBranchPrefix,
};
