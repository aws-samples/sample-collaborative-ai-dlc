import {
  repositoryCursor,
  pageNumber,
  offsetNumber,
  discoveryJson,
} from './repository-discovery.js';
// GitHub provider — encapsulates GitHub.com and GitHub Enterprise Server behind the
// uniform git-provider contract (see ./index.js for the contract docs).
//
// Pure of AWS SDK: callers pass an already-resolved access token. OAuth-secret
// and SSM-token plumbing live in the handler/shared layers; this module only
// knows how to talk to GitHub once it has a token.

import { Logger } from '@aws-lambda-powertools/logger';
import { ProviderError } from './errors.js';
import { parseGithubRepo } from '../github-instance.js';
import {
  assertGithubInstance,
  githubApiBase,
  githubFetch,
  githubInstanceSecrets,
  githubSecretName,
} from './github-instance.js';
import {
  discoverLinkedAttachments,
  githubAttachmentPath,
  transferTrackerAttachment,
} from '../tracker-attachments.js';

const logger = new Logger({ persistentKeys: { component: 'git-provider', module: 'github' } });

const API_BASE = 'https://api.github.com';
const apiRoot = (ctx) => githubApiBase(ctx.instance);
const graphqlUrl = (ctx) =>
  ctx.instance ? `https://${ctx.instance}/api/graphql` : `${API_BASE}/graphql`;

// ---------------------------------------------------------------------------
// Identity / git plumbing
// ---------------------------------------------------------------------------

const id = 'github';
const displayName = 'GitHub';
const gitHost = 'github.com';
const instanceFor = (repo) => parseGithubRepo(repo).instance;
const gitHostFor = (repo) => instanceFor(repo) ?? gitHost;

// Repo reference for GitHub is the canonical "owner/repo" fullName. The clone
// URL embeds the token via the x-access-token scheme.
const buildCloneUrl = (repoId, token) => {
  const auth = token ? `x-access-token:${token}@` : '';
  const { instance, path } = parseGithubRepo(repoId);
  return `https://${auth}${instance ?? gitHost}/${path}.git`;
};

const splitOwnerRepo = (repoId, ctx = {}) => {
  if (!repoId || typeof repoId !== 'string') {
    throw new ProviderError(400, 'Invalid repository reference for GitHub');
  }
  const { instance, path } = parseGithubRepo(repoId);
  if (instance !== ctx.instance)
    throw new ProviderError(400, 'GitHub repository does not match the connection instance');
  const parts = path.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ProviderError(400, `Invalid gitRepo "${repoId}": expected "owner/repo"`);
  }
  return { owner: parts[0], repo: parts[1] };
};

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const apiHeaders = (token, extra = {}) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  ...extra,
});

// ctx = { token, fetchImpl }. GitHub has no token-refresh, so fetch is a thin
// wrapper that keeps the same signature as the GitLab provider's gitFetch.
const ghFetch = (ctx, url, options = {}) => {
  if (ctx.instance !== undefined) assertGithubInstance(ctx.instance);
  return githubFetch(
    ctx.fetchImpl || fetch,
    url,
    {
      ...options,
      headers: { ...apiHeaders(ctx.token), ...options.headers },
    },
    ctx.instance,
  );
};

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

const oauth = {
  secretEnvName: 'GITHUB_OAUTH_SECRET_NAME',
  secretNameFor: githubSecretName,
  redirectUriEnvName: 'GITHUB_REDIRECT_URI',
  scopes: 'repo workflow read:user',
  requiredConnectionScopes: ['repo', 'workflow', 'read:user'],
  // GitHub normalizes away scopes that a broader granted scope includes.
  impliedScopes: { user: ['read:user', 'user:email'] },
  scopesFor: (instance) => (instance ? `${oauth.scopes} user:email` : oauth.scopes),
  requiredConnectionScopesFor: (instance) =>
    instance ? [...oauth.requiredConnectionScopes, 'user:email'] : oauth.requiredConnectionScopes,

  buildAuthorizeUrl({ clientId, redirectUri, state, instance }) {
    return `https://${instance ?? gitHost}/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(
      redirectUri,
    )}&scope=${encodeURIComponent(oauth.scopesFor(instance))}&state=${encodeURIComponent(state)}`;
  },

  async exchangeCode({ clientId, clientSecret, code, redirectUri, instance, fetchImpl = fetch }) {
    const res = await githubFetch(
      fetchImpl,
      `https://${instance ?? gitHost}/login/oauth/access_token`,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        }),
      },
      instance,
    );
    const data = await res.json();
    if (data.error) {
      throw new ProviderError(400, data.error_description || data.error);
    }
    if (!res.ok || !data.access_token)
      throw new ProviderError(502, 'GitHub did not return an OAuth access token');
    return {
      accessToken: data.access_token,
      tokenType: data.token_type,
      scope: data.scope,
    };
  },
  // No refreshToken — GitHub OAuth App tokens do not expire.
};

// ---------------------------------------------------------------------------
// Authenticated user (commit attribution)
// ---------------------------------------------------------------------------

// The identity behind an OAuth token — used to attribute engine commits to the
// user ("on behalf of": author = user, committer = AI-DLC Engine). The OAuth
// scope (`read:user`) covers GET /user. GitHub.com keeps its existing noreply
// fallback; GHES requests user:email to obtain the account's own email address.
const getAuthenticatedUser = async (ctx) => {
  const res = await ghFetch(ctx, `${apiRoot(ctx)}/user`);
  const data = await res.json();
  if (!res.ok || !data?.login) {
    throw new ProviderError(res.status || 400, data?.message || 'Failed to fetch user');
  }
  let authorEmail = data.email;
  if (ctx.instance && !authorEmail) {
    // GHES does not use GitHub.com's noreply addresses. Read the account's
    // verified primary email with the GHES-only user:email scope instead.
    const emails = await ghFetch(ctx, `${apiRoot(ctx)}/user/emails`);
    const rows = await emails.json();
    if (emails.ok && Array.isArray(rows))
      authorEmail = rows.find((email) => email.primary && email.verified)?.email;
    if (!authorEmail)
      throw new ProviderError(
        400,
        'Set a verified primary email on GitHub Enterprise Server before delegating access',
      );
  }
  return {
    login: data.login,
    authorName: data.name || data.login,
    authorEmail: authorEmail || `${data.id}+${data.login}@users.noreply.github.com`,
  };
};

// ---------------------------------------------------------------------------
// Repo browse
// ---------------------------------------------------------------------------

const mapRepo = (r, instance) => ({
  id: r.id,
  name: r.name,
  fullName: instance ? `github:${instance}/${r.full_name}` : r.full_name,
  private: r.private,
  defaultBranch: r.default_branch,
});

const PAGE_SIZE = 100;

// One page of a GitHub list per call. The caller asks for `nextPage` in a
// separate request, so no request waits on a whole list behind the API
// Gateway timeout. GitHub's Link header announces rel="next" only when
// another page exists, so a full last page costs no extra request.
const readListPage = async (ctx, url, page, readRows) => {
  const separator = url.includes('?') ? '&' : '?';
  const res = await ghFetch(ctx, `${url}${separator}per_page=${PAGE_SIZE}&page=${page}`);
  const rows = await readRows(res, page);
  const hasNext = /rel="next"/.test(res.headers?.get?.('link') ?? '');
  return { rows, nextPage: hasNext ? page + 1 : null };
};

const readRepoRows = async (res, instance) => {
  const data = await res.json();
  if (!Array.isArray(data)) {
    throw new ProviderError(400, data?.message || 'Failed to fetch repos');
  }
  return data.map((repo) => mapRepo(repo, instance));
};

// The picker filters client-side and /user/repos has no search, so it asks
// for every page in turn.
const listReposPage = async (ctx, page = 1) => {
  const { rows, nextPage } = await readListPage(
    ctx,
    `${apiRoot(ctx)}/user/repos?sort=updated`,
    page,
    (res) => readRepoRows(res, ctx.instance),
  );
  return { repos: rows, nextPage };
};

// Explicit cursor opt-in; numeric page callers retain their existing contract.
const listReposProgressive = async (ctx, options = {}) => {
  const cursor = repositoryCursor(ctx, 'github', options, { page: 1 }, (s) => pageNumber(s?.page));
  const { page } = cursor.state;
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/user/repos?sort=updated&per_page=100&page=${page}`,
  );
  const data = await discoveryJson(res);
  const next = /rel="next"/.test(res.headers?.get?.('link') ?? '');
  return cursor.result(
    data.map((repo) => mapRepo(repo, ctx.instance)),
    next ? { page: page + 1 } : null,
  );
};

const listRepos = async (ctx) => (await listReposPage(ctx)).repos;

// App-mode repo discovery: the repos the GitHub App installation can access
// (GET /installation/repositories — requires an installation token, not a
// user token). Replaces /user/repos in the picker when the platform auth mode
// is 'app': installation scoping IS the allowlist.
const listInstallationRepos = async (ctx) => {
  const repos = [];
  let page = 1;
  // Defensive page cap — an installation with >1000 repos gets truncated
  // rather than looping forever on a misbehaving mock/endpoint.
  while (page <= 10) {
    const res = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/installation/repositories?per_page=100&page=${page}`,
    );
    const data = await res.json();
    if (!res.ok || !Array.isArray(data.repositories)) {
      throw new ProviderError(400, data.message || 'Failed to fetch installation repos');
    }
    repos.push(...data.repositories.map((repo) => mapRepo(repo, ctx.instance)));
    if (data.repositories.length < 100) break;
    page += 1;
  }
  return repos;
};

const listAppReposProgressive = async (ctx, options = {}) => {
  const cursor = repositoryCursor(
    ctx,
    'github-app',
    options,
    { installationsPage: 1, index: 0, repoPage: 1 },
    (s) =>
      pageNumber(s?.installationsPage) &&
      offsetNumber(s?.index) &&
      s.index < 100 &&
      pageNumber(s?.repoPage),
  );
  const { installationsPage, index, repoPage } = cursor.state;
  const { installations, nextPage } = await ctx.listInstallations(installationsPage);
  const installation = installations[index];
  if (!installation) {
    if (index !== 0)
      throw new ProviderError(409, 'Installation inventory changed; restart discovery');
    return cursor.result(
      [],
      nextPage ? { installationsPage: nextPage, index: 0, repoPage: 1 } : null,
    );
  }
  const token = await ctx.installationToken(installation.installationId);
  const res = await ghFetch(
    { ...ctx, token },
    `${apiRoot(ctx)}/installation/repositories?per_page=100&page=${repoPage}`,
  );
  const data = await discoveryJson(res, 'repositories');
  const more =
    /rel="next"/.test(res.headers?.get?.('link') ?? '') || data.repositories.length === 100;
  const next = more
    ? { installationsPage, index, repoPage: repoPage + 1 }
    : index + 1 < installations.length
      ? { installationsPage, index: index + 1, repoPage: 1 }
      : nextPage
        ? { installationsPage: nextPage, index: 0, repoPage: 1 }
        : null;
  const repos = [
    ...new Map(data.repositories.map((r) => [r.full_name, mapRepo(r, ctx.instance)])).values(),
  ];
  return cursor.result(repos, next);
};

const listBranchesPage = async (ctx, repoId, page = 1) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const { rows, nextPage } = await readListPage(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/branches`,
    page,
    async (res) => {
      // A missing repo has no branches; a 404 after page 1 cut the list short.
      if (res.status === 404 && page === 1) return [];
      const data = await res.json();
      if (!Array.isArray(data)) {
        throw new ProviderError(400, data?.message || 'Failed to fetch branches');
      }
      return data.map((b) => b.name);
    },
  );
  return { branches: rows, nextPage };
};

const listBranches = async (ctx, repoId) => (await listBranchesPage(ctx, repoId)).branches;

// The repo's real default branch (`main`, `master`, or whatever HEAD points at).
// Needed because init-ws `git clone` checks out the repo's actual default HEAD
// regardless of the intent's configured `baseBranch`, so a repo without a `main`
// branch still clones fine — but a PR targeting `base: 'main'` then 422s. Returns
// null if the repo can't be read (caller falls back to its configured base).
const getDefaultBranch = async (ctx, repoId) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}`);
  if (!res.ok) return null;
  const data = await res.json();
  return data?.default_branch ?? null;
};

const getRepositoryAccess = async (ctx, repoId) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status || 400, data?.message || 'Failed to access repository');
  }
  return {
    defaultBranch: data.default_branch ?? null,
    private: Boolean(data.private),
    permissions: data.permissions ?? {},
    canRead: data.permissions?.pull !== false,
    canWrite: Boolean(data.permissions?.push || data.permissions?.admin),
  };
};

const getTree = async (ctx, repoId, branch = 'main') => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/git/trees/${encodeRefPath(branch)}?recursive=1`,
  );
  const data = await res.json();
  if (data.message) throw new ProviderError(400, data.message);
  return (data.tree || [])
    .filter((item) => item.type === 'blob')
    .map((item) => ({ path: item.path, sha: item.sha, size: item.size }));
};

const getFileContents = async (ctx, repoId, filePath, branch = 'main') => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/contents/${encodeRefPath(filePath)}?ref=${encodeURIComponent(branch)}`,
  );
  const data = await res.json();
  if (data.message) throw new ProviderError(400, data.message);
  return {
    path: data.path,
    sha: data.sha,
    size: data.size,
    content: Buffer.from(data.content, 'base64').toString('utf-8'),
  };
};

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

const mapIssue = (issue) => ({
  resourceId: String(issue.number),
  resourceUrl: issue.html_url,
  resourceType: 'issue',
  entityType: null,
  entityIconUrl: null,
  title: issue.title,
  body: issue.body ?? null,
  state: issue.state === 'closed' ? 'closed' : 'open',
  labels: Array.isArray(issue.labels)
    ? issue.labels.map((label) => ({ name: label.name, color: label.color }))
    : [],
  author: {
    handle: issue.user?.login || '',
    avatarUrl: issue.user?.avatar_url || '',
  },
  createdAt: issue.created_at,
  updatedAt: issue.updated_at,
});

const mapIssueDiscussionComment = (comment) => ({
  id: String(comment.id),
  author: {
    handle: comment.user?.login || '',
    avatarUrl: comment.user?.avatar_url || '',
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

const linkRelations = (header) => {
  const relations = {};
  for (const part of String(header || '').split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
    if (match) relations[match[2]] = match[1];
  }
  return relations;
};

const listIssues = async (ctx, repoId, options = {}) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const state = ['open', 'closed', 'all'].includes(options.state) ? options.state : 'open';
  const page = issuePageNumber(options.page);
  const perPage = issuePageSize(options.perPage);
  const query = String(options.q || '').trim();
  const params = new URLSearchParams({ per_page: String(perPage), page: String(page) });
  let url;
  let search = false;
  if (query) {
    search = true;
    params.set('q', `repo:${owner}/${repo} state:${state} is:issue ${query}`);
    url = `${apiRoot(ctx)}/search/issues?${params.toString()}`;
  } else {
    params.set('state', state);
    url = `${apiRoot(ctx)}/repos/${owner}/${repo}/issues?${params.toString()}`;
  }
  const res = await ghFetch(ctx, url);
  if (res.status === 404) {
    return { items: [], page, perPage, hasNext: false, hasPrev: false, totalCount: null };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to fetch issues');
  }
  const rawItems = search ? data.items : data;
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .filter((issue) => !issue.pull_request)
    .map(mapIssue);
  const links = linkRelations(res.headers?.get?.('link'));
  return {
    items,
    page,
    perPage,
    hasNext: Boolean(links.next),
    hasPrev: Boolean(links.prev),
    totalCount: search && Number.isFinite(data.total_count) ? data.total_count : null,
  };
};

const getIssue = async (ctx, repoId, issueNumber, { includeRenderedBody = false } = {}) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${issueNumber}`,
    includeRenderedBody ? { headers: { Accept: 'application/vnd.github.full+json' } } : {},
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.pull_request) {
    throw new ProviderError(
      data?.pull_request ? 404 : res.status || 404,
      data?.message || (data?.pull_request ? 'Not found' : 'Failed to fetch issue'),
    );
  }
  return {
    ...mapIssue(data),
    ...(includeRenderedBody ? { bodyHtml: data.body_html || '' } : {}),
  };
};

// One page of an issue discussion, for a caller that waits behind the API
// Gateway timeout and asks for the next page in a new request.
const listIssueCommentsPage = async (ctx, repoId, issueNumber, page = 1) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const { rows, nextPage } = await readListPage(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
    page,
    async (res) => {
      // A missing issue has no comments; a 404 after page 1 cut the list short.
      if (res.status === 404 && page === 1) return [];
      const data = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(data)) {
        throw new ProviderError(
          res.ok ? 400 : res.status,
          data?.message || 'Failed to fetch issue comments',
        );
      }
      return data.map(mapIssueDiscussionComment);
    },
  );
  return { comments: rows, nextPage };
};

// Every page, for callers without a request deadline (delivery sync, agents).
const listIssueComments = async (ctx, repoId, issueNumber) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  // Comments come oldest first, so reading only page 1 dropped the newest.
  const comments = await listPaginated(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
    { emptyWhenMissing: true },
  );
  return comments.map(mapIssueDiscussionComment);
};

// App installation tokens can read a private issue but receive 404 for its raw
// github.com/user-attachments image URL. The full issue/comment representation
// contains a short-lived signed image URL; match its asset UUID, never its order.
const renderedImageUrl = (attachment, documents) => {
  const source = new URL(attachment.url);
  if (source.hostname !== 'github.com' || !source.pathname.includes('/assets/')) return null;
  const assetId = source.pathname.split('/').pop();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(assetId)) return null;
  for (const document of documents) {
    for (const match of (document.bodyHtml || '').matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/gi)) {
      try {
        const url = new URL(match[1].replaceAll('&amp;', '&'));
        const renderedId = url.pathname.match(
          /-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.[a-z0-9]+$/i,
        )?.[1];
        if (
          url.protocol === 'https:' &&
          url.hostname === 'private-user-images.githubusercontent.com' &&
          !url.username &&
          !url.password &&
          !url.port &&
          renderedId?.toLowerCase() === assetId.toLowerCase()
        ) {
          return url.href;
        }
      } catch {
        // Ignore malformed references without preventing other file imports.
      }
    }
  }
  return null;
};

// Only substitute the very same GHES upload from the authenticated rendered
// issue/comment. A signed URL stays inside the download, never in stored
// provenance or the browser's attachment listing.
const renderedEnterpriseAttachmentUrl = (attachment, documents, repository, origin) => {
  const path = githubAttachmentPath(new URL(attachment.url), repository, origin);
  if (!path) return null;
  for (const document of documents) {
    for (const match of (document.bodyHtml || '').matchAll(
      /<(?:img|a)\b[^>]*?\b(?:src|href)="([^"]+)"/gi,
    )) {
      try {
        const url = new URL(match[1].replaceAll('&amp;', '&'), origin);
        if (
          !url.username &&
          !url.password &&
          githubAttachmentPath(url, repository, origin) === path
        )
          return url.href;
      } catch {
        // One malformed link does not prevent importing other attachments.
      }
    }
  }
  return null;
};

const issueAttachments = async (ctx, repoId, args) => {
  if (!/^[1-9]\d*$/.test(String(args.number))) {
    throw new ProviderError(400, 'Invalid issue number');
  }
  const includeRenderedBody = Boolean(args.attachmentId);
  const issue = await getIssue(ctx, repoId, args.number, { includeRenderedBody });
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const comments = [];
  let page = 1;
  for (;;) {
    const response = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${args.number}/comments?per_page=100&page=${page}`,
      {
        signal: AbortSignal.timeout(10_000),
        ...(includeRenderedBody ? { headers: { Accept: 'application/vnd.github.full+json' } } : {}),
      },
    );
    if (!response.ok)
      throw new ProviderError(response.status, 'Could not read issue attachments in comments');
    comments.push(
      ...(await response.json()).map((comment) => ({
        ...mapIssueDiscussionComment(comment),
        ...(includeRenderedBody ? { bodyHtml: comment.body_html || '' } : {}),
      })),
    );
    if (!response.headers.get('link')?.includes('rel="next"')) break;
    page += 1;
  }
  const origin = `https://${ctx.instance ?? gitHost}`;
  const repository = `${owner}/${repo}`;
  const attachments = discoverLinkedAttachments({
    provider: id,
    repository,
    githubOrigin: origin,
    issue,
    comments,
  });
  if (!args.attachmentId) return { attachments };
  const attachment = attachments.find((item) => item.id === args.attachmentId);
  if (!attachment)
    return { status: 'failed', reason: 'The attachment is no longer referenced by the issue.' };
  const renderedUrl = ctx.instance
    ? renderedEnterpriseAttachmentUrl(attachment, [issue, ...comments], repository, origin)
    : renderedImageUrl(attachment, [issue, ...comments]);
  const downloadUrl = renderedUrl || attachment.url;
  return transferTrackerAttachment({
    attachment,
    uploadUrl: args.uploadUrl,
    maxBytes: args.maxBytes,
    fetchImpl: ctx.fetchImpl || fetch,
    requestUrl: downloadUrl,
    request: (options) =>
      githubFetch(
        ctx.fetchImpl || fetch,
        downloadUrl,
        {
          ...options,
          ...(new URL(downloadUrl).origin === origin
            ? { headers: { Authorization: `Bearer ${ctx.token}` } }
            : {}),
        },
        ctx.instance,
      ),
    ...(ctx.instance
      ? { allowRedirect: (target) => githubAttachmentPath(target, repository, origin) !== null }
      : {}),
    allowedRedirectHosts: [
      'github.com',
      'user-images.githubusercontent.com',
      'private-user-images.githubusercontent.com',
      // Observed redirect target for an authenticated github.com/user-attachments asset.
      'github-production-user-asset-6210df.s3.amazonaws.com',
    ],
  });
};

const addIssueComment = async (ctx, repoId, issueNumber, body) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  await getIssue(ctx, repoId, issueNumber);
  const res = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${issueNumber}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: 'closed' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to close issue');
  }
  return mapIssue(data);
};

// ---------------------------------------------------------------------------
// PR comments
// ---------------------------------------------------------------------------

const mapReviewComment = (c) => ({
  id: c.id,
  type: 'review',
  body: c.body,
  user: { login: c.user?.login, avatarUrl: c.user?.avatar_url },
  bot: c.user?.type === 'Bot' || String(c.user?.login ?? '').endsWith('[bot]'),
  system: false,
  path: c.path || null,
  line: c.line || c.original_line || null,
  createdAt: c.created_at,
  updatedAt: c.updated_at,
  version: c.updated_at || c.created_at,
});

const mapIssueComment = (c) => ({
  id: c.id,
  type: 'issue',
  body: c.body,
  user: { login: c.user?.login, avatarUrl: c.user?.avatar_url },
  bot: c.user?.type === 'Bot' || String(c.user?.login ?? '').endsWith('[bot]'),
  system: false,
  path: null,
  line: null,
  createdAt: c.created_at,
  updatedAt: c.updated_at,
  version: c.updated_at || c.created_at,
});

// `emptyWhenMissing`: a 404 on page 1 means no rows; on a later page the
// listing was cut short, so it still fails.
const listPaginated = async (ctx, url, { emptyWhenMissing = false, strict = false } = {}) => {
  const rows = [];
  for (let page = 1; page <= 100; page += 1) {
    const separator = url.includes('?') ? '&' : '?';
    const res = await ghFetch(ctx, `${url}${separator}per_page=100&page=${page}`);
    if (emptyWhenMissing && page === 1 && res.status === 404) return [];
    const data = await res.json().catch(() => null);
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

const listPRComments = async (
  ctx,
  repoId,
  prNumber,
  { includeReviewBodies = false, strict = false } = {},
) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const [reviewComments, issueComments] = await Promise.all([
    listPaginated(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls/${prNumber}/comments`, {
      strict,
    }),
    listPaginated(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
      strict,
    }),
  ]);
  const reviews = includeReviewBodies
    ? (
        await listPaginated(
          ctx,
          `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls/${prNumber}/reviews`,
          { strict },
        )
      )
        .filter((review) => review.body?.trim())
        .map((review) => ({
          ...mapIssueComment(review),
          id: `review-${review.id}`,
          createdAt: review.submitted_at,
          type: 'review-summary',
        }))
    : [];
  return [
    ...reviewComments.map(mapReviewComment),
    ...issueComments.map(mapIssueComment),
    ...reviews,
  ].toSorted((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
};

const addPRComment = async (ctx, repoId, prNumber, { body, path, line, side }) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  let result;
  if (path && line) {
    const prRes = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls/${prNumber}`);
    const prData = await prRes.json();
    const commitId = prData.head?.sha;
    if (!commitId) throw new ProviderError(400, 'Could not determine commit SHA');
    const commentRes = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls/${prNumber}/comments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body, commit_id: commitId, path, line, side: side || 'RIGHT' }),
      },
    );
    result = await commentRes.json();
  } else {
    const commentRes = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/issues/${prNumber}/comments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      },
    );
    result = await commentRes.json();
  }
  if (result.message) throw new ProviderError(400, result.message);
  return {
    id: result.id,
    body: result.body,
    user: { login: result.user?.login, avatarUrl: result.user?.avatar_url },
    url: result.html_url || null,
    createdAt: result.created_at,
  };
};

// ---------------------------------------------------------------------------
// PR creation + construction-task-branch helpers (used by the v2 orchestrator)
// and PR-state / server-side merge.
//
// These methods take a plain { token, fetchImpl? } ctx and operate via the
// GitHub REST API. The construction-task-branch guard is GitHub-specific (it
// relies on the git/matching-refs + compare endpoints).
// ---------------------------------------------------------------------------

const encodeRefPath = (ref) => String(ref).split('/').map(encodeURIComponent).join('/');

const constructionBranchPrefix = (branch) => `refs/heads/${branch}--task-`;

const branchNameFromRef = (refName) => refName.replace(/^refs\/heads\//, '');

const listConstructionTaskRefs = async (ctx, repoId, branch) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const refPrefix = constructionBranchPrefix(branch);
  const matchingRefsPath = encodeRefPath(`heads/${branch}--task-`);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/git/matching-refs/${matchingRefsPath}`,
  );
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to list construction task branches: ${errorText}`);
  }
  const refs = await res.json();
  return refs.filter((ref) => ref?.ref?.startsWith(refPrefix));
};

const isBranchMergedInto = async (ctx, repoId, sourceBranch, targetBranch) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/compare/${encodeURIComponent(
      sourceBranch,
    )}...${encodeURIComponent(targetBranch)}`,
  );
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to compare ${sourceBranch} against ${targetBranch}: ${errorText}`);
  }
  const comparison = await res.json();
  return comparison.status === 'identical' || comparison.status === 'ahead';
};

const getUnmergedConstructionTaskBranches = async (ctx, repoId, branch) => {
  const refs = await listConstructionTaskRefs(ctx, repoId, branch);
  const unmerged = [];
  for (const ref of refs) {
    const taskBranch = branchNameFromRef(ref.ref);
    const merged = await isBranchMergedInto(ctx, repoId, taskBranch, branch);
    if (!merged) unmerged.push(taskBranch);
  }
  return unmerged;
};

const cleanupConstructionTaskBranches = async (ctx, repoId, branch) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  let refs;
  try {
    refs = await listConstructionTaskRefs(ctx, repoId, branch);
  } catch (err) {
    logger.error('Failed to list construction task branches', err);
    return { deleted: 0, failed: 1, skipped: 0 };
  }
  let deleted = 0;
  let failed = 0;
  let skipped = 0;
  for (const ref of refs) {
    const refName = ref.ref;
    const taskBranch = branchNameFromRef(refName);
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
    const deletePath = encodeRefPath(refName.replace(/^refs\//, ''));
    const deleteRes = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/git/refs/${deletePath}`,
      { method: 'DELETE' },
    );
    if (deleteRes.ok) {
      deleted += 1;
    } else {
      failed += 1;
      const errorText = await deleteRes.text();
      logger.error('Failed to delete construction task branch', { refName, errorText });
    }
  }
  if (deleted || failed || skipped) {
    logger.info('Construction task branch cleanup complete', { deleted, failed, skipped });
  }
  return { deleted, failed, skipped };
};

// Every branch whose name starts with `prefix`; throws instead of returning a
// partial list.
const listBranchesWithPrefix = async (ctx, repoId, prefix) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/git/matching-refs/${encodeRefPath(`heads/${prefix}`)}`,
  );
  if (!res.ok) throw new ProviderError(res.status, 'Branch listing failed');
  const refs = await res.json();
  if (!Array.isArray(refs)) throw new ProviderError(502, 'Invalid branch listing response');
  return refs
    .map((ref) => (typeof ref?.ref === 'string' ? branchNameFromRef(ref.ref) : null))
    .filter((name) => name?.startsWith(prefix));
};

// Delete a branch. Returns false when it no longer exists.
const deleteBranch = async (ctx, repoId, branch) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/git/refs/${encodeRefPath(`heads/${branch}`)}`,
    { method: 'DELETE' },
  );
  if (res.ok) return true;
  if (res.status === 404 || res.status === 422) return false;
  throw new ProviderError(res.status, 'Branch deletion failed');
};

// A 422 from POST /pulls is benign ONLY when the branches genuinely hold no
// commits between them (normal in multi-repo projects). "Head does not exist"
// used to be classified here too — that conflation masked the 2026-07 lost-work
// incident (a never-pushed intent branch reported as benign "no changes"), so
// missing-head is now its own NON-benign classification below.
const isNoChanges422 = (errorText) =>
  (errorText || '').toLowerCase().includes('no commits between');

// A 422 whose cause is a head branch that does not exist on the remote — the
// intent branch was never pushed. This is a FAILURE (work may be stranded on
// the session workspace), never a benign skip.
const isMissingHead422 = (errorText) => {
  const text = (errorText || '').toLowerCase();
  if (/head sha can't be blank|head ref.*(does not|doesn't) exist/.test(text)) return true;
  try {
    const errors = Array.isArray(JSON.parse(errorText)?.errors) ? JSON.parse(errorText).errors : [];
    return errors.some((e) => e?.field === 'head' && e?.code === 'invalid');
  } catch {
    return false;
  }
};

// A 422 with `field: base, code: invalid` means the base branch we asked to
// merge into does not exist in the repo (e.g. the repo's default is `master`, or
// some `ai-dlc/...` scaffold branch, and we defaulted to `main`). Distinct from
// the benign no-changes 422 — this one is recoverable by retargeting the PR at
// the repo's real default branch.
const isBaseInvalid422 = (errorText) => {
  try {
    const errors = Array.isArray(JSON.parse(errorText)?.errors) ? JSON.parse(errorText).errors : [];
    return errors.some((e) => e?.field === 'base' && e?.code === 'invalid');
  } catch {
    return false;
  }
};

// GitHub's REST `id` is a numeric database identifier, while GraphQL
// mutations require the opaque `node_id`. Keep the provider contract on the
// GraphQL-safe identity and retain `id` only for reduced test/API payloads.
const pullRequestProviderId = (pr) => pr?.node_id ?? pr?.id ?? null;

// Find an existing PR for a branch. Tries the owner-qualified head filter first,
// then falls back to listing PRs and matching on head.ref (fork/org mismatch).
const findPullRequest = async (
  ctx,
  repoId,
  { sourceBranch, targetBranch = null, state = 'open' },
) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const headRes = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls?head=${owner}:${encodeURIComponent(
      sourceBranch,
    )}&state=${state}&per_page=100`,
  );
  if (headRes.ok) {
    const headPrs = await headRes.json();
    const match = Array.isArray(headPrs)
      ? headPrs.find(
          (pr) =>
            pr.head?.ref === sourceBranch &&
            (targetBranch === null || pr.base?.ref === targetBranch),
        )
      : null;
    if (match) return match;
  }
  for (let page = 1; page <= 10; page += 1) {
    const listRes = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls?state=${state}&per_page=100&page=${page}`,
    );
    if (!listRes.ok) break;
    const prs = await listRes.json();
    const match = Array.isArray(prs)
      ? prs.find(
          (pr) =>
            pr.head?.ref === sourceBranch &&
            (targetBranch === null || pr.base?.ref === targetBranch),
        )
      : null;
    if (match) return match;
    if (!Array.isArray(prs) || prs.length < 100) break;
  }
  return null;
};

// Every pull request from `sourceBranch` in any state, across all pages, for
// final-delivery ownership checks. Strict: a failed, malformed or truncated
// listing throws instead of reporting none.
const listPullRequests = async (ctx, repoId, { sourceBranch }) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const prs = [];
  for (let page = 1; page <= 10; page++) {
    const res = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls?head=${owner}:${encodeURIComponent(sourceBranch)}&state=all&per_page=100&page=${page}`,
    );
    if (!res.ok) throw new ProviderError(res.status, 'Pull-request lookup failed');
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new ProviderError(502, 'Invalid pull-request lookup');
    // `head=owner:branch` also matches a fork the same owner holds; delivery
    // publishes only from this repository.
    const self = `${owner}/${repo}`.toLowerCase();
    const fromHere = (row) =>
      !row.head?.repo?.full_name || row.head.repo.full_name.toLowerCase() === self;
    for (const pr of rows.filter((row) => row.head?.ref === sourceBranch && fromHere(row)))
      prs.push({
        number: pr.number,
        url: pr.html_url,
        sourceBranch: pr.head.ref,
        targetBranch: pr.base?.ref ?? null,
        headSha: pr.head.sha ?? null,
        state: pr.state === 'open' ? 'open' : pr.merged_at ? 'merged' : 'closed',
        body: pr.body ?? '',
      });
    if (rows.length < 100) return prs;
  }
  throw new ProviderError(409, 'Pull-request lookup truncated');
};

// Create a PR. Enforces the unmerged-construction-task-branch guard. Returns
// { prUrl, prNumber } on success, { skipped, reason } for a no-change repo,
// { unmergedBranches } (409-equivalent) when task branches remain unmerged.
const createPullRequest = async (
  ctx,
  repoId,
  { branch, baseBranch, title, body, draft = false, allowRetarget = true },
) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);

  const unmergedBranches = await getUnmergedConstructionTaskBranches(ctx, repoId, branch);
  if (unmergedBranches.length) {
    return {
      conflict: true,
      error: `Cannot create PR: ${unmergedBranches.length} construction task branch(es) are not merged into ${branch}`,
      unmergedBranches,
    };
  }

  const postPr = (base) =>
    ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, body, head: branch, base, draft }),
    });

  // No explicit base (project-wide legacy default, or a repo the caller left
  // unset in a per-repo baseBranches map) — resolve the repo's REAL default
  // branch rather than assuming `main` (a repo whose default is `master`/
  // `develop`/… must not 422 here just because the caller didn't specify one).
  const resolvedBase = baseBranch || (await getDefaultBranch(ctx, repoId)) || 'main';
  let res = await postPr(resolvedBase);

  if (!res.ok) {
    let errorText = await res.text();
    if (res.status === 422) {
      const openPr = await findPullRequest(ctx, repoId, {
        sourceBranch: branch,
        targetBranch: resolvedBase,
        state: 'open',
      });
      if (openPr) {
        await cleanupConstructionTaskBranches(ctx, repoId, branch);
        return {
          prUrl: openPr.html_url,
          prNumber: openPr.number,
          existing: true,
          ...(draft
            ? {
                providerId: pullRequestProviderId(openPr),
                headSha: openPr.head?.sha ?? null,
                targetSha: openPr.base?.sha ?? null,
                draft: Boolean(openPr.draft),
              }
            : {}),
        };
      }
      if (isNoChanges422(errorText)) {
        return { skipped: true, reason: 'no_changes' };
      }
      if (isMissingHead422(errorText)) {
        return {
          failed: true,
          reason: 'head_missing',
          error: `Head branch "${branch}" does not exist on the remote — the intent branch was never pushed`,
        };
      }
      // The base branch we asked for does not exist (e.g. a caller-supplied
      // base was mistyped or deleted since). Resolve the repo's real default
      // branch and retry once against it — the intent branch was cut from
      // that HEAD at clone time, so it is a reasonable merge target.
      if (allowRetarget && isBaseInvalid422(errorText)) {
        const defaultBranch = await getDefaultBranch(ctx, repoId);
        if (defaultBranch && defaultBranch !== resolvedBase) {
          res = await postPr(defaultBranch);
          if (res.ok) {
            const pr = await res.json();
            await cleanupConstructionTaskBranches(ctx, repoId, branch);
            return {
              prUrl: pr.html_url,
              prNumber: pr.number,
              retargetedBase: defaultBranch,
              ...(draft
                ? {
                    providerId: pullRequestProviderId(pr),
                    headSha: pr.head?.sha ?? null,
                    targetSha: pr.base?.sha ?? null,
                    draft: Boolean(pr.draft),
                  }
                : {}),
            };
          }
          errorText = await res.text();
        }
      }
    }
    // This direct POST response is GitHub's validation refusal: no PR was
    // created. Preserve that fact across source-control's error-code boundary.
    // Transport errors, failed response reads and server failures remain
    // unknown outcomes; callers must retain their recorded create request.
    if (res.status === 422)
      throw new ProviderError(422, 'GitHub refused pull-request creation', {
        code: 'PR_CREATE_REJECTED',
      });
    throw new Error(`Failed to create PR: ${res.status} ${errorText}`); // nosemgrep: tainted-sql-string
  }

  const pr = await res.json();
  await cleanupConstructionTaskBranches(ctx, repoId, branch);
  return {
    prUrl: pr.html_url,
    prNumber: pr.number,
    ...(draft
      ? {
          providerId: pullRequestProviderId(pr),
          headSha: pr.head?.sha ?? null,
          targetSha: pr.base?.sha ?? null,
          draft: Boolean(pr.draft),
        }
      : {}),
  };
};

// Compare base...head — the PR fan-in's pre-check that the intent branch
// actually exists and carries commits (the 2026-07 incident finished a run
// whose branch was identical to base and reported it as a benign skip).
// Returns { status, aheadBy?, base }:
//   'ahead' | 'diverged'  — head has commits base lacks (a PR is meaningful)
//   'identical'|'behind'  — head brings nothing (PR would 422 "no commits")
//   'missing_head'        — head branch does not exist on the remote
//   'missing_base'        — base branch does not exist
//   'unknown'             — comparison unavailable (caller falls through to
//                           the POST /pulls behavior; never blocks on this)
const getBranchHead = async (ctx, repoId, branch) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new ProviderError(res.status, 'Branch lookup failed');
  const data = await res.json();
  if (!data.object?.sha) throw new ProviderError(502, 'Invalid branch response');
  return data.object.sha;
};

const compareBranches = async (ctx, repoId, { base, head }) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const resolvedBase = base || (await getDefaultBranch(ctx, repoId)) || 'main';
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/compare/${encodeRefPath(resolvedBase)}...${encodeRefPath(head)}`,
  );
  if (res.status === 404) {
    // Which side is missing? Probe the head ref (slashes are legal in the
    // git/ref path). A readable head means the BASE side caused the 404.
    const headRes = await ghFetch(
      ctx,
      `${apiRoot(ctx)}/repos/${owner}/${repo}/git/ref/heads/${encodeRefPath(head)}`,
    );
    if (headRes.status === 404) return { status: 'missing_head', base: resolvedBase };
    if (headRes.ok) return { status: 'missing_base', base: resolvedBase };
    return { status: 'unknown', base: resolvedBase, detail: `head probe ${headRes.status}` };
  }
  if (!res.ok) {
    return { status: 'unknown', base: resolvedBase, detail: `compare ${res.status}` };
  }
  const data = await res.json();
  const known = ['ahead', 'behind', 'identical', 'diverged'];
  return {
    status: known.includes(data.status) ? data.status : 'unknown',
    aheadBy: data.ahead_by ?? 0,
    base: resolvedBase,
  };
};

// Get the live state of a PR ('open' | 'closed' | 'merged' | null if not found).
const getPullRequestState = async (ctx, repoId, prNumber) => {
  const status = await getPullRequestStatus(ctx, repoId, prNumber);
  return status?.state ?? null;
};

const getPullRequestStatus = async (ctx, repoId, prNumber, { review = false } = {}) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls/${prNumber}`);
  if (!res.ok) return null;
  const pr = await res.json();
  return {
    ...(review
      ? {
          title: pr.title ?? '',
          body: pr.body ?? '',
          sameRepository: Boolean(pr.head?.repo?.id && pr.head.repo.id === pr.base?.repo?.id),
        }
      : {}),
    providerId: pullRequestProviderId(pr),
    number: pr.number,
    url: pr.html_url,
    sourceBranch: pr.head?.ref ?? null,
    targetBranch: pr.base?.ref ?? null,
    headSha: pr.head?.sha ?? null,
    targetSha: pr.base?.sha ?? null,
    state: pr.state === 'open' ? 'open' : pr.merged_at ? 'merged' : 'closed',
    draft: Boolean(pr.draft),
    mergeable: pr.mergeable ?? null,
    mergeableState: pr.mergeable_state ?? null,
    mergedAt: pr.merged_at ?? null,
    // Before a merge, merge_commit_sha names a test merge, so it only counts
    // as the merge result once the PR is merged.
    mergeResultSha: pr.merged_at ? (pr.merge_commit_sha ?? null) : null,
    closedAt: pr.closed_at ?? null,
    updatedAt: pr.updated_at ?? null,
  };
};
const getPullRequestReviewInput = async (ctx, repoId, number) => {
  const pr = await getPullRequestStatus(ctx, repoId, number, { review: true });
  return pr
    ? {
        ...pr,
        comments: await listPRComments(ctx, repoId, number, {
          includeReviewBodies: true,
          strict: true,
        }),
      }
    : null;
};

const setPullRequestDraft = async (ctx, repoId, prNumber, draft) => {
  splitOwnerRepo(repoId, ctx);
  const current = await getPullRequestStatus(ctx, repoId, prNumber);
  if (!current || current.state !== 'open') return current;
  if (current.draft === draft) return current;
  const operation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
  const mutation = `mutation($id:ID!){${operation}(input:{pullRequestId:$id}){pullRequest{id}}}`;
  const res = await ghFetch(ctx, graphqlUrl(ctx), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: mutation, variables: { id: current.providerId } }),
  });
  const data = await res.json();
  if (!res.ok || data?.errors?.length) {
    throw new ProviderError(
      res.status || 400,
      data?.errors?.[0]?.message ||
        (draft ? 'Failed to convert PR to draft' : 'Failed to mark PR ready'),
    );
  }
  return getPullRequestStatus(ctx, repoId, prNumber);
};

const reopenPullRequest = async (ctx, repoId, prNumber) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/pulls/${prNumber}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: 'open' }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ProviderError(res.status, data?.message || 'Failed to reopen pull request');
  }
  return getPullRequestStatus(ctx, repoId, prNumber);
};

const isCommitAncestor = async (ctx, repoId, ancestorSha, descendantRef) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  const res = await ghFetch(
    ctx,
    `${apiRoot(ctx)}/repos/${owner}/${repo}/compare/${encodeURIComponent(
      ancestorSha,
    )}...${encodeURIComponent(descendantRef)}`,
  );
  if (!res.ok) return false;
  const data = await res.json();
  return data.status === 'ahead' || data.status === 'identical';
};

// Server-side merge of a task branch into the sprint branch (used to reconcile
// unmerged task branches in non-primary repos). Returns 'merged' | 'conflict'
// | { error }.
const mergeBranch = async (ctx, repoId, { base, head, message }) => {
  const { owner, repo } = splitOwnerRepo(repoId, ctx);
  let res;
  try {
    res = await ghFetch(ctx, `${apiRoot(ctx)}/repos/${owner}/${repo}/merges`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base,
        head,
        commit_message: message || `Merge ${head} into ${base} (auto)`,
      }),
    });
  } catch (e) {
    return { error: e.message };
  }
  if (res.status === 201 || res.status === 204) return 'merged';
  if (res.status === 409) return 'conflict';
  const text = await res.text().catch(() => '');
  return { error: `GitHub merges API returned ${res.status}: ${text.slice(0, 300)}` };
};

const apiBase = API_BASE;
// No `capabilities` export: GitHub supports the full contract, which is exactly
// git-providers.js DEFAULT_CAPABILITIES (getCapabilities merges it in).

export {
  id,
  displayName,
  gitHost,
  apiBase,
  buildCloneUrl,
  splitOwnerRepo,
  apiHeaders,
  ghFetch,
  oauth,
  getAuthenticatedUser,
  mapRepo,
  listRepos,
  listReposPage,
  listReposProgressive,
  listInstallationRepos,
  listAppReposProgressive,
  listBranches,
  listBranchesPage,
  getDefaultBranch,
  getRepositoryAccess,
  getTree,
  getFileContents,
  listIssues,
  getIssue,
  listIssueComments,
  listIssueCommentsPage,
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
  repoPathFor: (repo) => parseGithubRepo(repo).path,
  listInstances: () => Object.keys(githubInstanceSecrets()),
  gitHostFor,
  id,
  displayName,
  gitHost,
  apiBase,
  buildCloneUrl,
  splitOwnerRepo,
  apiHeaders,
  ghFetch,
  oauth,
  getAuthenticatedUser,
  mapRepo,
  listRepos,
  listReposPage,
  listReposProgressive,
  listInstallationRepos,
  listAppReposProgressive,
  listBranches,
  listBranchesPage,
  getDefaultBranch,
  getRepositoryAccess,
  getTree,
  getFileContents,
  listIssues,
  getIssue,
  listIssueComments,
  listIssueCommentsPage,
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
