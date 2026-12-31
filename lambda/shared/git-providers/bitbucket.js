import {
  refreshFor,
  repositoryCursor,
  pageNumber,
  offsetNumber,
  discoveryJson,
} from './repository-discovery.js';
// Bitbucket provider — encapsulates every Bitbucket Cloud-specific detail behind the
// uniform git-provider contract (see ../git-providers.js for the contract docs).
//
// Pure of AWS SDK: the handler resolves the access token (and supplies an
// optional onRefresh callback that re-mints + persists a token on 401). This
// module only knows how to talk to Bitbucket once it has a token.

import { Logger } from '@aws-lambda-powertools/logger';
import { ProviderError } from './errors.js';

const logger = new Logger({ persistentKeys: { component: 'git-provider', module: 'bitbucket' } });

const API_BASE = 'https://api.bitbucket.org/2.0';

// ---------------------------------------------------------------------------
// Identity / git plumbing
// ---------------------------------------------------------------------------

const id = 'bitbucket';
const displayName = 'Bitbucket';
const gitHost = 'bitbucket.org';

// Bitbucket clone URLs authenticate with the x-token-auth:<token> scheme.
const buildCloneUrl = (repoId, token) => {
  const auth = token ? `x-token-auth:${token}@` : '';
  return `https://${auth}${gitHost}/${repoId}.git`;
};

// Bitbucket addresses repositories by "workspace/repo_slug" path.
// Validate each part against safe character set to prevent path/query injection.
const splitWorkspaceRepo = (repoId) => {
  if (!repoId || typeof repoId !== 'string') {
    throw new ProviderError(400, 'Invalid repository reference for Bitbucket');
  }
  const parts = repoId.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ProviderError(400, `Invalid repoId "${repoId}": expected "workspace/repo_slug"`);
  }
  // Validate each part against safe character set to prevent injection
  const safePattern = /^[A-Za-z0-9._-]+$/;
  if (!safePattern.test(parts[0]) || !safePattern.test(parts[1])) {
    throw new ProviderError(
      400,
      `Invalid repoId "${repoId}": workspace and repo_slug must contain only alphanumeric characters, dots, underscores, and hyphens`,
    );
  }
  // Defense-in-depth: the charset above already excludes "/", but a segment of
  // "." or ".." would still pass it — reject any dot-only / traversal segment
  // so a crafted repoId can never resolve to a parent path when interpolated.
  if (['.', '..'].includes(parts[0]) || ['.', '..'].includes(parts[1])) {
    throw new ProviderError(400, `Invalid repoId "${repoId}": path traversal segment rejected`);
  }
  return { workspace: parts[0], repoSlug: parts[1] };
};

// ---------------------------------------------------------------------------
// HTTP — with optional 401 token-refresh retry
// ---------------------------------------------------------------------------

const apiHeaders = (token, extra = {}) => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  ...extra,
});

// Bitbucket rotates the refresh token on every refresh, so concurrent requests
// sharing a ctx (listRepos fetches pages and workspaces in parallel) must not
// each spend it. Refresh at most once per rejected access token, as GitLab does:
// - a 401 for a token ctx has already replaced retries with the current token;
// - a 401 while (or after) that token's refresh runs shares its outcome, so a
//   genuine rejection is reported, and its bindings invalidated, only once.

// ctx = { token, fetchImpl?, onRefresh? }
//   onRefresh: async () => newAccessToken  — supplied by the handler to refresh
//   an expired Bitbucket token (persisting to SSM/DDB) and mutate ctx.token.
const bbFetch = async (ctx, url, options = {}) => {
  const doFetch = ctx.fetchImpl || fetch;
  const withAuth = (token) => ({
    ...options,
    headers: { ...apiHeaders(token), ...options.headers },
  });
  const sentToken = ctx.token;
  const res = await doFetch(url, withAuth(sentToken));
  if (res.status === 401 && typeof ctx.onRefresh === 'function') {
    try {
      const newToken = await refreshFor(ctx, sentToken);
      return doFetch(url, withAuth(newToken));
    } catch (e) {
      if (e.errorCode === 'OAUTH_NOT_CONFIGURED') throw e;
      logger.error('bbFetch token refresh failed, returning original 401', e, { url });
      return res;
    }
  }
  return res;
};

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

const oauth = {
  secretEnvName: 'BITBUCKET_OAUTH_SECRET_NAME',
  redirectUriEnvName: 'BITBUCKET_REDIRECT_URI',
  scopes: 'account email repository repository:write pullrequest pullrequest:write',
  requiredConnectionScopes: ['account', 'email', 'repository', 'pullrequest'],

  buildAuthorizeUrl({ clientId, redirectUri, state }) {
    return `https://bitbucket.org/site/oauth2/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(
      redirectUri,
    )}&response_type=code&scope=${encodeURIComponent(oauth.scopes)}&state=${encodeURIComponent(
      state,
    )}`;
  },

  async exchangeCode({ clientId, clientSecret, code, redirectUri, fetchImpl = fetch }) {
    const res = await fetchImpl('https://bitbucket.org/site/oauth2/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    const data = await res.json();
    if (data.error) {
      throw new ProviderError(400, data.error_description || data.error);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      tokenType: data.token_type,
      // Bitbucket returns granted scopes as `scopes` (plural), unlike GitHub/GitLab
      // (`scope`). Read plural first, fall back to singular — otherwise the stored
      // scope is empty and missingScopes() flags every required scope, invalidating
      // the connection as "reauthorization required".
      scope: data.scopes ?? data.scope,
      expiresIn: data.expires_in,
    };
  },

  // Bitbucket access tokens expire; refresh exchanges the refresh token for a new
  // pair. Returns the same shape as exchangeCode so the handler can persist it.
  async refreshAccessToken({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
    const res = await fetchImpl('https://bitbucket.org/site/oauth2/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    const data = await res.json();
    if (data.error) {
      logger.error('refresh failed', {
        httpStatus: res.status,
        error: data.error,
        errorDescription: data.error_description,
      });
      throw new ProviderError(400, data.error_description || data.error, { scope: 'credential' });
    }
    if (!data.access_token)
      throw new ProviderError(502, 'Bitbucket did not return an OAuth access token');
    logger.info('refresh ok', { expiresIn: data.expires_in });
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      tokenType: data.token_type,
      // Bitbucket returns granted scopes as `scopes` (plural), unlike GitHub/GitLab
      // (`scope`). Read plural first, fall back to singular — otherwise the stored
      // scope is empty and missingScopes() flags every required scope, invalidating
      // the connection as "reauthorization required".
      scope: data.scopes ?? data.scope,
      expiresIn: data.expires_in,
    };
  },
};

// ---------------------------------------------------------------------------
// Repo browse
// ---------------------------------------------------------------------------

const mapRepo = (r) => ({
  id: r.uuid,
  name: r.name,
  fullName: r.full_name,
  private: Boolean(r.is_private),
  defaultBranch: r.mainbranch?.name || 'main',
});

// Only the fields mapRepo reads, plus `next`/`size` for pagination. Unfiltered
// repository objects carry links, owner, project and more; for a member of a
// workspace with thousands of repositories that payload, fetched one page after
// another, pushed the listing past the API Gateway 29 s limit (HTTP 504).
const REPO_LIST_FIELDS = [
  'next',
  'size',
  'values.uuid',
  'values.name',
  'values.full_name',
  'values.is_private',
  'values.mainbranch.name',
].join(',');

// Bounded so a member of many workspaces does not burst Bitbucket's rate limit.
const WORKSPACE_LIST_CONCURRENCY = 5;
// Pages of one workspace fetched at once once the first page reports `size`.
const REPO_PAGE_CONCURRENCY = 8;
const REPO_PAGE_LEN = 100;

// Run `fn` over `items` with at most `limit` calls in flight, preserving order.
// A rejection rejects the whole call, like Promise.all.
const mapWithConcurrency = async (items, limit, fn) => {
  const results = Array.from({ length: items.length });
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const workspaceReposUrl = (workspaceSlug, page) =>
  `${API_BASE}/repositories/${workspaceSlug}?role=member&pagelen=${REPO_PAGE_LEN}` +
  `${page > 1 ? `&page=${page}` : ''}&fields=${encodeURIComponent(REPO_LIST_FIELDS)}`;

// One page of a workspace's repository list. Returns null when the page could
// not be read for a reason other than auth, so the caller keeps the rest.
const fetchRepoPage = async (ctx, workspaceSlug, url) => {
  // bbFetch resolves HTTP errors to a response (it doesn't throw), so inspect
  // the status directly rather than relying on a try/catch.
  const reposRes = await bbFetch(ctx, url);
  if (!reposRes.ok) {
    // Auth/permission failures signal a bad token — every subsequent call
    // will fail too, so surface them instead of returning a partial list.
    if ([401, 403].includes(reposRes.status)) {
      const data = await reposRes.json().catch(() => ({}));
      throw new ProviderError(
        reposRes.status,
        data.error?.message || 'Not authorized to list repositories for this workspace',
      );
    }
    // Otherwise this page is flaky/forbidden — skip it, keep the rest.
    logger.warn('listRepos failed to fetch repos for workspace', {
      workspaceSlug,
      httpStatus: reposRes.status,
    });
    return null;
  }
  return reposRes.json().catch(() => ({}));
};

// Every repository of one workspace the user is a member of, so a workspace
// with >100 repos isn't truncated in the picker. The first page reports the
// total (`size`); the remaining pages are then fetched concurrently by number
// instead of walking `next` one round trip at a time. Without `size`, fall
// back to following `next`.
const listWorkspaceRepos = async (ctx, workspaceSlug) => {
  const first = await fetchRepoPage(ctx, workspaceSlug, workspaceReposUrl(workspaceSlug, 1));
  if (!first) return [];
  const pages = [first];
  if (first.next && Number.isInteger(first.size) && first.size > REPO_PAGE_LEN) {
    const numbers = Array.from(
      { length: Math.ceil(first.size / REPO_PAGE_LEN) - 1 },
      (_, i) => i + 2,
    );
    const rest = await mapWithConcurrency(numbers, REPO_PAGE_CONCURRENCY, (page) =>
      fetchRepoPage(ctx, workspaceSlug, workspaceReposUrl(workspaceSlug, page)),
    );
    pages.push(...rest.filter(Boolean));
  } else {
    let next = first.next || null;
    while (next) {
      const data = await fetchRepoPage(ctx, workspaceSlug, next);
      if (!data) break;
      pages.push(data);
      next = data.next || null;
    }
  }
  return pages.flatMap((data) => (Array.isArray(data.values) ? data.values.map(mapRepo) : []));
};

// Cross-workspace repository listing. First get user's workspaces, then list repos per workspace.
// A failed workspace request does not identify the token type. Personal OAuth
// can fail here too (revoked grant, missing consumer permission, upstream change).
const nextDiscoveryPage = (next, page) => {
  if (!next) return null;
  let number;
  try {
    number = Number(new URL(next).searchParams.get('page'));
  } catch {
    /* Invalid upstream link. */
  }
  if (!pageNumber(number) || number <= page)
    throw new ProviderError(502, 'Invalid Bitbucket continuation');
  return number;
};

// Re-read one membership page to resolve the current workspace under the
// current authorization. Cursors contain positions, never arbitrary URLs.
const listReposProgressive = async (ctx, options = {}) => {
  const cursor = repositoryCursor(
    ctx,
    'bitbucket',
    options,
    { workspacePage: 1, workspaceIndex: 0, repoPage: 1 },
    (s) =>
      pageNumber(s?.workspacePage) &&
      offsetNumber(s?.workspaceIndex) &&
      s.workspaceIndex < 100 &&
      pageNumber(s?.repoPage),
  );
  const { workspacePage, workspaceIndex, repoPage } = cursor.state;
  const workspaces = await discoveryJson(
    await bbFetch(
      ctx,
      `${API_BASE}/user/workspaces?pagelen=100&page=${workspacePage}&fields=next,values.workspace.slug,values.slug`,
    ),
    'values',
  );
  const nextWorkspacePage = nextDiscoveryPage(workspaces.next, workspacePage);
  const workspace = workspaces.values[workspaceIndex];
  if (!workspace) {
    if (workspaceIndex !== 0)
      throw new ProviderError(409, 'Workspace inventory changed; restart discovery');
    return cursor.result(
      [],
      nextWorkspacePage
        ? { workspacePage: nextWorkspacePage, workspaceIndex: 0, repoPage: 1 }
        : null,
    );
  }
  const slug = workspace.workspace?.slug ?? workspace.slug;
  if (typeof slug !== 'string' || !slug)
    throw new ProviderError(502, 'Invalid Bitbucket workspace');
  const data = await discoveryJson(
    await bbFetch(ctx, workspaceReposUrl(encodeURIComponent(slug), repoPage)),
    'values',
  );
  const nextRepoPage = nextDiscoveryPage(data.next, repoPage);
  const next = nextRepoPage
    ? { workspacePage, workspaceIndex, repoPage: nextRepoPage }
    : workspaceIndex + 1 < workspaces.values.length
      ? { workspacePage, workspaceIndex: workspaceIndex + 1, repoPage: 1 }
      : nextWorkspacePage
        ? { workspacePage: nextWorkspacePage, workspaceIndex: 0, repoPage: 1 }
        : null;
  return cursor.result(data.values.map(mapRepo), next);
};

const listRepos = async (ctx) => {
  // First, get user workspaces
  const workspacesRes = await bbFetch(ctx, `${API_BASE}/user/workspaces?pagelen=100`);
  if (!workspacesRes.ok) {
    const data = await workspacesRes.json().catch(() => ({}));
    const recovery = {
      401: 'Bitbucket rejected the saved authorization. Reconnect Bitbucket to list repositories.',
      403: 'Bitbucket denied access to workspaces. Reconnect Bitbucket. If this continues, ask an administrator to check the Account: Read permission on the Bitbucket OAuth consumer.',
      410: 'The Bitbucket workspace listing endpoint is unavailable. Reconnecting will not resolve an unavailable endpoint.',
    };
    throw new ProviderError(
      workspacesRes.status,
      recovery[workspacesRes.status] ||
        data.error?.message ||
        'Failed to fetch Bitbucket workspaces',
      {
        ...(typeof data.error?.message === 'string' && { providerMessage: data.error.message }),
        ...([401, 403].includes(workspacesRes.status) && { reconnect: true }),
      },
    );
  }

  const workspacesData = await workspacesRes.json();
  if (!Array.isArray(workspacesData.values)) {
    throw new ProviderError(400, 'Failed to fetch workspaces');
  }

  // Aggregate the full workspace list, following pagination — a member of
  // >100 workspaces would otherwise be silently truncated.
  const workspaces = [...workspacesData.values];
  let wsNext = workspacesData.next || null;
  while (wsNext) {
    const res = await bbFetch(ctx, wsNext);
    if (!res.ok) break;
    const data = await res.json().catch(() => ({}));
    if (!Array.isArray(data.values)) break;
    workspaces.push(...data.values);
    wsNext = data.next || null;
  }

  const slugs = workspaces
    // GET /2.0/user/workspaces returns membership objects that nest the
    // workspace under a `.workspace` sub-object (slug lives at
    // item.workspace.slug), NOT at the top level. Read the nested slug but
    // fall back to the top-level one so we also work against the plain
    // /2.0/workspaces shape (slug at top level).
    .map((workspace) => workspace.workspace?.slug || workspace.slug)
    .filter(Boolean);

  // Workspaces are independent, so list them concurrently; results keep the
  // workspace order. A token refresh triggered by any of these parallel
  // requests is shared by all of them (see refreshFor).
  const perWorkspace = await mapWithConcurrency(slugs, WORKSPACE_LIST_CONCURRENCY, (slug) =>
    listWorkspaceRepos(ctx, slug),
  );
  return perWorkspace.flat();
};

const listBranches = async (ctx, repoId) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const names = [];
  let url = `${API_BASE}/repositories/${workspace}/${repoSlug}/refs/branches?pagelen=100`;
  while (url) {
    const res = await bbFetch(ctx, url);
    if (res.status === 404) return [];
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      logger.error('listBranches error response', {
        httpStatus: res.status,
        message: data.error?.message,
      });
      throw new ProviderError(res.status, data.error?.message || 'Failed to fetch branches');
    }
    const data = await res.json();
    if (!Array.isArray(data.values)) break;
    names.push(...data.values.map((b) => b.name));
    url = data.next || null;
  }
  return names;
};

// The repository's real default branch.
const getDefaultBranch = async (ctx, repoId) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(ctx, `${API_BASE}/repositories/${workspace}/${repoSlug}`);
  if (!res.ok) return null;
  const data = await res.json();
  return data?.mainbranch?.name ?? null;
};

// Authenticated user identity for commit attribution ("on behalf of": author =
// user, committer = AI-DLC Engine). Bitbucket's /user payload has NO email
// (GDPR, 2019), and `username` was removed too — the stable handle is
// `nickname`. The email comes from the separate /user/emails endpoint (primary
// + confirmed), which requires the `email` scope. Falls back to the noreply
// form so attribution never blocks a run.
const getAuthenticatedUser = async (ctx) => {
  const res = await bbFetch(ctx, `${API_BASE}/user`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !(data?.nickname || data?.display_name || data?.account_id)) {
    throw new ProviderError(res.status || 400, data?.error?.message || 'Failed to fetch user');
  }
  const login = data.nickname || data.display_name || data.account_id;

  // Email lives on a separate endpoint and needs the `email` scope. Best-effort:
  // a missing/failed lookup degrades to the noreply form rather than failing.
  let email = null;
  try {
    const emailRes = await bbFetch(ctx, `${API_BASE}/user/emails?pagelen=100`);
    if (emailRes.ok) {
      const emailData = await emailRes.json().catch(() => ({}));
      const rows = Array.isArray(emailData.values) ? emailData.values : [];
      const primary = rows.find((e) => e.is_primary && e.is_confirmed);
      const confirmed = rows.find((e) => e.is_confirmed);
      email = (primary || confirmed || rows[0])?.email || null;
    }
  } catch {
    // ignore — fall through to the noreply form
  }

  const accountId = data.account_id || login;
  return {
    login,
    authorName: data.display_name || login,
    authorEmail: email || `${accountId}@users.noreply.bitbucket.org`,
  };
};

// Caller's access to a repo, used by binding verification. The repository
// object carries default branch + visibility; the caller's permission level
// comes from the workspace-scoped repository permission endpoint (values:
// admin | write | read). The former cross-workspace
// /user/permissions/repositories endpoint was deprecated and removed by
// Atlassian (CHANGE-2770) — it now returns a deprecation error instead of the
// permission, which made every bind fall through to read-only.
// https://developer.atlassian.com/cloud/bitbucket/changelog#CHANGE-2770
const getRepositoryAccess = async (ctx, repoId) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(ctx, `${API_BASE}/repositories/${workspace}/${repoSlug}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(
      res.status || 400,
      data?.error?.message || 'Failed to access repository',
    );
  }

  // Permission probe — workspace-scoped endpoint (replaces the deprecated
  // cross-workspace /user/permissions/repositories, CHANGE-2770, which now
  // returns a deprecation error instead of the permission). Filtered by the
  // authenticated user's token, so values[0] is the caller's own grant.
  // Best-effort: if it fails we assume read-only (canRead true, canWrite
  // false) rather than throwing, so a transient permissions-endpoint hiccup
  // doesn't fail an otherwise valid bind.
  let permission = null;
  try {
    const permRes = await bbFetch(
      ctx,
      `${API_BASE}/workspaces/${workspace}/permissions/repositories/${repoSlug}`,
    );
    if (permRes.ok) {
      const permData = await permRes.json().catch(() => ({}));
      permission = permData?.values?.[0]?.permission ?? null;
    }
  } catch {
    // ignore — treat as read-only below
  }

  return {
    defaultBranch: data.mainbranch?.name ?? null,
    private: Boolean(data.is_private),
    permission,
    canRead: true,
    canWrite: permission === 'write' || permission === 'admin',
  };
};

// List directory contents WITHOUT ?format=meta (which returns single dir object, not entries).
// Guard against empty bodies / 404 → "Unexpected end of JSON input".
const getTree = async (ctx, repoId, branch = 'main') => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  // Bitbucket's src listing is non-recursive by default; max_depth makes it
  // walk subdirectories (breadth-first) so we return the FULL tree, not just
  // the top level. Results are paginated via an absolute `next` URL.
  const files = [];
  let url = `${API_BASE}/repositories/${workspace}/${repoSlug}/src/${encodeURIComponent(
    branch,
  )}/?pagelen=100&max_depth=100`;

  while (url) {
    const res = await bbFetch(ctx, url);
    if (!res.ok) {
      if (res.status === 404) {
        throw new ProviderError(404, 'Branch or repository not found');
      }
      const text = await res.text().catch(() => '');
      if (!text.trim()) {
        throw new ProviderError(res.status, 'Failed to fetch tree');
      }
      let message = 'Failed to fetch tree';
      try {
        message = JSON.parse(text).error?.message || message;
      } catch {
        throw new ProviderError(res.status, 'Unexpected end of JSON input');
      }
      throw new ProviderError(res.status, message);
    }

    const text = await res.text();
    if (!text.trim()) {
      throw new ProviderError(400, 'Empty response from Bitbucket API');
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError(400, 'Unexpected end of JSON input');
    }
    if (!Array.isArray(data.values)) throw new ProviderError(400, 'Failed to fetch tree');

    for (const item of data.values) {
      // Bitbucket returns full repo-root-relative paths on every entry; only
      // commit_file entries are real files (commit_directory entries are the
      // traversed directories themselves).
      if (item.type === 'commit_file') {
        files.push({
          path: item.path,
          sha: item.commit?.hash || '',
          size: item.size || 0,
        });
      }
    }

    url = data.next || null;
  }

  return files;
};

const getFileContents = async (ctx, repoId, filePath, branch = 'main') => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/src/${encodeURIComponent(branch)}/${filePath.split('/').map(encodeURIComponent).join('/')}`,
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ProviderError(res.status, data.error?.message || 'Failed to fetch file contents');
  }
  const content = await res.text();
  return {
    path: filePath,
    sha: '', // Bitbucket doesn't provide SHA in this endpoint
    size: content.length,
    content,
  };
};

// ---------------------------------------------------------------------------
// PR comments
// ---------------------------------------------------------------------------

const mapComment = (c) => ({
  id: c.id,
  type: 'issue',
  body: c.content?.raw || '',
  user: {
    login: c.user?.nickname || c.user?.display_name || '',
    avatarUrl: c.user?.links?.avatar?.href || null,
  },
  bot: false,
  system: false,
  path: null,
  line: null,
  createdAt: c.created_on,
  updatedAt: c.updated_on,
  version: c.updated_on || c.created_on,
});

const mapInlineComment = (c) => ({
  id: c.id,
  type: 'review',
  body: c.content?.raw || '',
  user: {
    login: c.user?.nickname || c.user?.display_name || '',
    avatarUrl: c.user?.links?.avatar?.href || null,
  },
  bot: false,
  system: false,
  path: c.inline?.path || null,
  line: c.inline?.to || null,
  createdAt: c.created_on,
  updatedAt: c.updated_on,
  version: c.updated_on || c.created_on,
});

const listPaginated = async (ctx, url, { strict = false } = {}) => {
  const rows = [];
  let nextUrl = url;

  while (nextUrl && rows.length < 10000) {
    // Safety limit
    const res = await bbFetch(ctx, nextUrl);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ProviderError(res.status, data?.error?.message || 'Failed to list comments');
    }
    const data = await res.json();
    if (!Array.isArray(data.values)) {
      if (strict) throw new ProviderError(502, 'Invalid comment page');
      return rows;
    }
    rows.push(...data.values);
    nextUrl = data.next || null;
  }
  if (strict && nextUrl) throw new ProviderError(502, 'PR comments exceed the inspection limit');
  return rows;
};

const listPRComments = async (ctx, repoId, prId, { strict = false } = {}) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  // One pass returns every comment (inline ones included); partition by
  // `c.inline` rather than issuing a second q=inline!=null request.
  const all = await listPaginated(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/comments?pagelen=100`,
    { strict },
  );

  const general = all.filter((c) => !c.inline).map(mapComment);
  const inline = all.filter((c) => c.inline).map(mapInlineComment);

  return [...general, ...inline].toSorted(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
};

const addPRComment = async (ctx, repoId, prId, { body, path, line }) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  const commentPayload = { content: { raw: body } };

  // Add inline comment if path and line are specified
  if (path && line) {
    commentPayload.inline = {
      path,
      to: line,
    };
  }

  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/comments`,
    {
      method: 'POST',
      body: JSON.stringify(commentPayload),
    },
  );

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ProviderError(res.status, data.error?.message || 'Failed to add comment');
  }

  const result = await res.json();
  return {
    id: result.id,
    body: result.content?.raw || body,
    user: {
      login: result.user?.nickname || result.user?.display_name || '',
      avatarUrl: result.user?.links?.avatar?.href || null,
    },
    url: result.links?.html?.href || null,
    createdAt: result.created_on,
  };
};

// ---------------------------------------------------------------------------
// PR creation + construction-task-branch helpers (used by the v2 orchestrator)
// and PR-state / server-side merge.
//
// Construction task branches follow the same "<sprintBranch>--task-..." naming
// convention as GitHub; we list them via the branches API and check merge
// status with the commits API.
// ---------------------------------------------------------------------------

const constructionBranchPrefix = (branch) => `${branch}--task-`;

const listConstructionTaskBranches = async (ctx, repoId, branch) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const prefix = constructionBranchPrefix(branch);

  // Bitbucket has no branch-name search, so page through ALL branches and
  // filter by prefix. Must follow `next` — a task branch beyond page 1 would
  // otherwise escape the fan-in merged-completeness check.
  const names = [];
  let url = `${API_BASE}/repositories/${workspace}/${repoSlug}/refs/branches?pagelen=100`;
  while (url) {
    const res = await bbFetch(ctx, url);
    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`Failed to list construction task branches: ${errorText}`);
    }
    const data = await res.json();
    if (!Array.isArray(data.values)) break;
    names.push(...data.values.map((b) => b.name));
    url = data.next || null;
  }

  return names.filter((name) => name.startsWith(prefix));
};

const isBranchMergedInto = async (ctx, repoId, sourceBranch, targetBranch) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  // Use commits API with exclude parameter to check if source has commits not in target
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/commits/${encodeURIComponent(sourceBranch)}?exclude=${encodeURIComponent(targetBranch)}&pagelen=1`,
  );
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to compare ${sourceBranch} against ${targetBranch}: ${errorText}`);
  }
  const data = await res.json();

  // If there are no commits in source that aren't in target, it's merged
  return !Array.isArray(data.values) || data.values.length === 0;
};

// Ancestor check via the merge-base endpoint (single call, O(1) instead of
// walking the whole history of descendantRef): ancestorSha is an ancestor of
// descendantRef iff their merge-base IS ancestorSha.
const isCommitAncestor = async (ctx, repoId, ancestorSha, descendantRef) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/merge-base/${encodeURIComponent(
      ancestorSha,
    )}..${encodeURIComponent(descendantRef)}`,
  );
  if (!res.ok) return false;

  const data = await res.json().catch(() => ({}));
  const mergeBaseHash = data?.hash;
  if (!mergeBaseHash) return false;

  // ancestorSha may be a short hash; merge-base returns the full hash. Compare
  // both directions so a prefix match still counts.
  return mergeBaseHash === ancestorSha || mergeBaseHash.startsWith(ancestorSha);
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
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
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

    const delRes = await bbFetch(
      ctx,
      `${API_BASE}/repositories/${workspace}/${repoSlug}/refs/branches/${encodeURIComponent(taskBranch)}`,
      {
        method: 'DELETE',
      },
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

// Every branch whose name starts with `prefix`. listBranches follows every
// page and throws instead of returning a partial list.
const listBranchesWithPrefix = async (ctx, repoId, prefix) =>
  (await listBranches(ctx, repoId)).filter((name) => name.startsWith(prefix));

// Delete a branch. Returns false when it no longer exists.
const deleteBranch = async (ctx, repoId, branch) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/refs/branches/${encodeURIComponent(branch)}`,
    { method: 'DELETE' },
  );
  if (res.ok) return true;
  if (res.status === 404) return false;
  throw new ProviderError(res.status, 'Branch deletion failed');
};

const findPullRequest = async (
  ctx,
  repoId,
  { sourceBranch, targetBranch = null, state = 'OPEN' },
) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  const stateFilter = state === 'OPEN' ? 'OPEN' : state;
  // The List-PR endpoint excludes draft PRs unless the query names the draft
  // field explicitly (BCLOUD-23659). Without `(draft=true OR draft=false)` a
  // draft unit-PR is silently missed at fan-in, so keep the clause on every
  // lookup regardless of state.
  let query = `source.branch.name=${JSON.stringify(String(sourceBranch))} AND state="${stateFilter}" AND (draft=true OR draft=false)`;
  if (targetBranch) {
    query += ` AND destination.branch.name=${JSON.stringify(String(targetBranch))}`;
  }

  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests?q=${encodeURIComponent(query)}&pagelen=100`,
  );
  if (!res.ok) return null;

  const data = await res.json();
  return Array.isArray(data.values) && data.values.length > 0 ? data.values[0] : null;
};
// A pull request from a fork targets this repository too; delivery publishes
// only from this repository.
const isSameRepositoryPr = (row) => {
  const source = row.source?.repository?.full_name;
  const destination = row.destination?.repository?.full_name;
  return !source || !destination || source.toLowerCase() === destination.toLowerCase();
};

// Every pull request from `sourceBranch` in any state, across all pages, for
// final-delivery ownership checks. Strict: a failed, malformed or truncated
// listing throws instead of reporting none. The description is requested
// explicitly so delivery markers are read from the listing itself.
const listPullRequests = async (ctx, repoId, { sourceBranch }) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const query = `source.branch.name=${JSON.stringify(sourceBranch)} AND (state="OPEN" OR state="MERGED" OR state="DECLINED" OR state="SUPERSEDED") AND (draft=true OR draft=false)`;
  let url = `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests?q=${encodeURIComponent(query)}&pagelen=50&fields=${encodeURIComponent('+values.description')}`;
  const prs = [];
  for (let page = 0; page < 20 && url; page++) {
    const res = await bbFetch(ctx, url);
    if (!res.ok) throw new ProviderError(res.status, 'Pull-request lookup failed');
    const data = await res.json();
    if (!Array.isArray(data.values)) throw new ProviderError(502, 'Invalid pull-request lookup');
    for (const pr of data.values.filter(
      (row) => row.source?.branch?.name === sourceBranch && isSameRepositoryPr(row),
    ))
      prs.push({
        number: pr.id,
        url: pr.links?.html?.href,
        sourceBranch: pr.source.branch.name,
        targetBranch: pr.destination?.branch?.name ?? null,
        headSha: pr.source?.commit?.hash ?? null,
        state: pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed',
        body: pr.description ?? '',
      });
    if (data.next && !String(data.next).startsWith(`${API_BASE}/`))
      throw new ProviderError(502, 'Invalid pull-request page link');
    url = data.next ?? null;
  }
  if (url) throw new ProviderError(409, 'Pull-request lookup truncated');
  return prs;
};

const createPullRequest = async (
  ctx,
  repoId,
  { branch, baseBranch, title, body, draft = false },
) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  const unmergedBranches = await getUnmergedConstructionTaskBranches(ctx, repoId, branch);
  if (unmergedBranches.length) {
    return {
      conflict: true,
      error: `Cannot create PR: ${unmergedBranches.length} construction task branch(es) are not merged into ${branch}`,
      unmergedBranches,
    };
  }

  const resolvedBase = baseBranch || (await getDefaultBranch(ctx, repoId)) || 'main';
  const existing = await findPullRequest(ctx, repoId, {
    sourceBranch: branch,
    targetBranch: resolvedBase,
    state: 'OPEN',
  });

  if (existing) {
    return {
      prUrl: existing.links?.html?.href,
      prNumber: existing.id,
      existing: true,
      ...(draft
        ? {
            providerId: existing.id,
            headSha: existing.source?.commit?.hash ?? null,
            targetSha: existing.destination?.commit?.hash ?? null,
            draft: Boolean(existing.draft),
          }
        : {}),
    };
  }

  const prPayload = {
    title,
    description: body,
    source: { branch: { name: branch } },
    destination: { branch: { name: resolvedBase } },
    draft: Boolean(draft),
  };

  const res = await bbFetch(ctx, `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests`, {
    method: 'POST',
    body: JSON.stringify(prPayload),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const errorText = data.error?.message || 'Unknown error';

    if (res.status === 400) {
      const text = errorText.toLowerCase();
      if (text.includes('no commits') || text.includes('no changes')) {
        return { skipped: true, reason: 'no_changes' };
      }
      if (text.includes('source branch') && text.includes('not exist')) {
        return {
          failed: true,
          reason: 'head_missing',
          error: `Source branch "${branch}" does not exist on the remote — the intent branch was never pushed`,
        };
      }
    }

    if (res.status === 409) {
      // Check for existing PR
      const open = await findPullRequest(ctx, repoId, {
        sourceBranch: branch,
        targetBranch: resolvedBase,
        state: 'OPEN',
      });
      if (open) {
        return {
          prUrl: open.links?.html?.href,
          prNumber: open.id,
          existing: true,
        };
      }
      return { skipped: true, reason: 'no_changes' };
    }

    throw new Error(`Failed to create PR: ${res.status} ${errorText}`);
  }

  await cleanupConstructionTaskBranches(ctx, repoId, branch);
  const pr = await res.json();
  return {
    prUrl: pr.links?.html?.href,
    prNumber: pr.id,
    ...(draft
      ? {
          providerId: pr.id,
          headSha: pr.source?.commit?.hash ?? null,
          targetSha: pr.destination?.commit?.hash ?? null,
          draft: Boolean(pr.draft),
        }
      : {}),
  };
};

const getBranchHead = async (ctx, repoId, branch) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/refs/branches/${encodeURIComponent(branch)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new ProviderError(res.status, 'Branch lookup failed');
  const data = await res.json();
  if (!data.target?.hash) throw new ProviderError(502, 'Invalid branch response');
  return data.target.hash;
};

const compareBranches = async (ctx, repoId, { base, head }) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const resolvedBase = base || (await getDefaultBranch(ctx, repoId)) || 'main';

  // Check if head branch exists
  const headRes = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/refs/branches/${encodeURIComponent(head)}`,
  );
  if (headRes.status === 404) {
    return { status: 'missing_head', base: resolvedBase };
  }
  if (!headRes.ok) {
    return { status: 'unknown', base: resolvedBase, detail: `head probe ${headRes.status}` };
  }

  // Compare commits
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/commits/${encodeURIComponent(head)}?exclude=${encodeURIComponent(resolvedBase)}&pagelen=100`,
  );
  if (res.status === 404) {
    return { status: 'missing_base', base: resolvedBase };
  }
  if (!res.ok) {
    return { status: 'unknown', base: resolvedBase, detail: `compare ${res.status}` };
  }

  const data = await res.json();
  const aheadBy = Array.isArray(data.values) ? data.values.length : 0;
  return { status: aheadBy > 0 ? 'ahead' : 'identical', aheadBy, base: resolvedBase };
};

const getPullRequestState = async (ctx, repoId, prId) => {
  const status = await getPullRequestStatus(ctx, repoId, prId);
  return status?.state ?? null;
};

// PR responses can contain abbreviated commit hashes. Resolve those immutable
// commits before using them as review identities or comparing completed reviews.
const fullCommitHash = async (ctx, repoId, hash) => {
  if (/^[a-f0-9]{40}$/.test(hash ?? '')) return hash;
  if (!/^[a-f0-9]{7,39}$/.test(hash ?? '')) return null;
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/commit/${hash}`,
  );
  if (!res.ok) throw new ProviderError(res.status, 'Review commit lookup failed');
  const data = await res.json();
  if (!/^[a-f0-9]{40}$/.test(data.hash ?? '') || !data.hash.startsWith(hash))
    throw new ProviderError(502, 'Invalid review commit response');
  return data.hash;
};

const getPullRequestStatus = async (
  ctx,
  repoId,
  prId,
  { review = false, fullCommitHashes = false } = {},
) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}`,
  );
  if (!res.ok) return null;

  const pr = await res.json();
  const state = pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed';

  return {
    ...(review
      ? {
          body: pr.description ?? '',
          sameRepository: Boolean(
            pr.source?.repository?.uuid &&
            pr.source.repository.uuid === pr.destination?.repository?.uuid,
          ),
        }
      : {}),
    providerId: pr.id,
    number: pr.id,
    url: pr.links?.html?.href,
    sourceBranch: pr.source?.branch?.name ?? null,
    targetBranch: pr.destination?.branch?.name ?? null,
    headSha:
      review || fullCommitHashes
        ? await fullCommitHash(ctx, repoId, pr.source?.commit?.hash)
        : (pr.source?.commit?.hash ?? null),
    targetSha: review
      ? await fullCommitHash(ctx, repoId, pr.destination?.commit?.hash)
      : (pr.destination?.commit?.hash ?? null),
    state,
    draft: Boolean(pr.draft),
    mergeable: null, // Bitbucket doesn't expose this directly
    mergeableState: null,
    mergedAt: pr.state === 'MERGED' ? pr.updated_on : null,
    mergeResultSha: state === 'merged' ? (pr.merge_commit?.hash ?? null) : null,
    closedAt: pr.state === 'DECLINED' ? pr.updated_on : null,
    updatedAt: pr.updated_on ?? null,
    title: pr.title ?? '',
  };
};
const getPullRequestReviewInput = async (ctx, repoId, number) => {
  const pr = await getPullRequestStatus(ctx, repoId, number, { review: true });
  return pr
    ? {
        ...pr,
        comments: await listPRComments(ctx, repoId, number, { strict: true }),
      }
    : null;
};

const setPullRequestDraft = async (ctx, repoId, prId, draft) => {
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);
  const current = await getPullRequestStatus(ctx, repoId, prId);
  if (!current || current.state !== 'open') return current;
  if (current.draft === draft) return current;

  const res = await bbFetch(
    ctx,
    `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}`,
    {
      method: 'PUT',
      body: JSON.stringify({ draft: Boolean(draft) }),
    },
  );

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ProviderError(
      res.status,
      data?.error?.message || 'Failed to change pull request draft',
    );
  }

  return getPullRequestStatus(ctx, repoId, prId);
};

const reopenPullRequest = async (_ctx, _repoId, _prId) => {
  // Bitbucket doesn't have a direct reopen API, would need to create a new PR
  throw new ProviderError(400, 'Reopening pull requests is not supported by Bitbucket API');
};

// Best-effort decline of a temporary auto-merge PR (see mergeBranch). A failed
// decline must not mask the underlying merge outcome, so errors are swallowed.
const declinePullRequest = async (ctx, workspace, repoSlug, prId) => {
  try {
    await bbFetch(
      ctx,
      `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/decline`,
      { method: 'POST' },
    );
  } catch (e) {
    logger.error('mergeBranch failed to decline temp PR', e, { prId });
  }
};

const mergeBranch = async (ctx, repoId, { base, head, message }) => {
  // Bitbucket doesn't have a direct merge API like GitHub
  // We would need to create and immediately merge a PR
  const { workspace, repoSlug } = splitWorkspaceRepo(repoId);

  try {
    // Create a temporary PR
    const prRes = await bbFetch(
      ctx,
      `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: message || `Merge ${head} into ${base} (auto)`,
          source: { branch: { name: head } },
          destination: { branch: { name: base } },
        }),
      },
    );

    if (!prRes.ok) {
      const text = await prRes.text().catch(() => '');
      if (prRes.status === 400 && text.toLowerCase().includes('no changes')) {
        return 'merged'; // Already merged
      }
      return { error: `Bitbucket create-PR returned ${prRes.status}: ${text.slice(0, 300)}` };
    }

    const pr = await prRes.json();

    // Merge the PR
    const mergeRes = await bbFetch(
      ctx,
      `${API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${pr.id}/merge`,
      {
        method: 'POST',
        body: JSON.stringify({ type: 'merge' }),
      },
    );

    if (mergeRes.ok) return 'merged';

    // The merge failed — decline the temporary PR we just opened so a failed
    // engine merge doesn't leave an open "Merge X into Y (auto)" PR behind.
    await declinePullRequest(ctx, workspace, repoSlug, pr.id);

    // Handle merge conflicts
    if ([400, 409, 422].includes(mergeRes.status)) {
      return 'conflict';
    }

    const text = await mergeRes.text().catch(() => '');
    return { error: `Bitbucket merge returned ${mergeRes.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    return { error: e.message };
  }
};

const apiBase = API_BASE;
// Declared contract gaps: Bitbucket Cloud is a code host only (no issues in
// this integration) and declined PRs cannot be reopened via the API.
const capabilities = Object.freeze({
  issues: false,
  draftPullRequests: true,
  reopenPullRequest: false,
  checkStatuses: true,
  approvalRules: false,
  events: 'webhook',
});

export {
  id,
  displayName,
  capabilities,
  gitHost,
  apiBase,
  buildCloneUrl,
  splitWorkspaceRepo,
  apiHeaders,
  bbFetch,
  oauth,
  mapRepo,
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getAuthenticatedUser,
  getRepositoryAccess,
  getTree,
  getFileContents,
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
  id,
  displayName,
  capabilities,
  gitHost,
  apiBase,
  buildCloneUrl,
  splitWorkspaceRepo,
  apiHeaders,
  bbFetch,
  oauth,
  mapRepo,
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getAuthenticatedUser,
  getRepositoryAccess,
  getTree,
  getFileContents,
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
