import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { adfToMarkdown } from './adf-to-markdown.js';
import { ProviderError } from './errors.js';
import { transferTrackerAttachment } from '../../shared/tracker-attachments.js';
import { mapWithConcurrency } from '../../shared/concurrency.js';

export { ProviderError };

// Provider for Atlassian's Jira Cloud (OAuth 2.0 3LO). Mirrors the shape
// established by the github-issues provider in Phase 2 — same DTOs, same
// ProviderError class, same `code: 'NOT_CONNECTED'` for missing-token paths
// so the route layer keeps a single error-handling branch.

const JIRA_TOKEN_PARAM_PATTERN = /^\/[\w-]+\/[\w-]+\/[\w-]+\/[\w-]+$/;
const PROVIDER_INSTANCE = 'jira-cloud#cloud';
const REFRESH_SAFETY_MARGIN_MS = 60_000;
const JIRA_WRITE_SCOPE = 'write:jira-work';
const JIRA_OAUTH_SCOPES = ['read:jira-work', 'read:jira-user', JIRA_WRITE_SCOPE, 'offline_access'];

const normalizeScopes = (scopes) =>
  (Array.isArray(scopes) ? scopes : String(scopes || '').split(/[,\s]+/))
    .map((scope) => String(scope).trim())
    .filter(Boolean);

const requireEnv = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} env var is required`);
  return v;
};

// ---------------------------------------------------------------------------
// OAuth helpers — used by the trackers handler during /trackers/auth and
// /trackers/callback. Pulled out of the provider object because they don't
// depend on a connection ctx (no token yet).
// ---------------------------------------------------------------------------

export const buildAuthorizeUrl = ({ clientId, redirectUri, state }) => {
  const params = new URLSearchParams({
    audience: 'api.atlassian.com',
    client_id: clientId,
    scope: JIRA_OAUTH_SCOPES.join(' '),
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
    prompt: 'consent',
  });
  return `https://auth.atlassian.com/authorize?${params.toString()}`;
};

export const exchangeCode = async ({ clientId, clientSecret, redirectUri, code }) => {
  const r = await fetch('https://auth.atlassian.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(
      r.status,
      data.error_description || data.error || 'Token exchange failed',
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number(data.expires_in) || 3600,
  };
};

export const refreshAccessToken = async ({ clientId, clientSecret, refreshToken }) => {
  const r = await fetch('https://auth.atlassian.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    // Only an invalid grant needs user authorization. An upstream outage or
    // invalid app secret must not send the browser through an OAuth loop.
    const reconnect = data.error === 'invalid_grant';
    const err = new ProviderError(reconnect ? 401 : r.status, 'Jira token refresh failed', {
      reconnect,
    });
    err.code = 'REFRESH_FAILED';
    throw err;
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresIn: Number(data.expires_in) || 3600,
  };
};

export const listAccessibleResources = async (accessToken) => {
  const r = await fetch('https://api.atlassian.com/oauth/token/accessible-resources', {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  const data = await r.json().catch(() => []);
  if (!r.ok) {
    throw new ProviderError(r.status, 'Failed to list Atlassian sites');
  }
  if (!Array.isArray(data)) return [];
  return data.map((s) => ({
    cloudId: s.id,
    name: s.name,
    url: s.url,
    host: (() => {
      try {
        return new URL(s.url).host;
      } catch {
        return null;
      }
    })(),
    scopes: s.scopes || [],
  }));
};

// Persist the connection row + SSM token. Used by both the single-resource
// and the multi-resource finalize paths in the trackers handler.
export const persistConnection = async ({ ddb, ssm, userId, clientId, resource, tokens }) => {
  if (!clientId) throw new Error('Jira OAuth client ID is required');
  const parameterName = `/${requireEnv('JIRA_TOKEN_SSM_PREFIX')}/${userId}`;
  if (!JIRA_TOKEN_PARAM_PATTERN.test(parameterName)) {
    throw new Error('Invalid SSM parameter name format');
  }
  const expiresAt = Date.now() + tokens.expiresIn * 1000;
  await ssm.send(
    new PutParameterCommand({
      Name: parameterName,
      Value: JSON.stringify({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt,
      }),
      Type: 'SecureString',
      // Atlassian access tokens are JWTs that routinely exceed the
      // 4 KB standard-tier cap. Intelligent-Tiering keeps small values
      // on the free standard tier and auto-promotes anything larger
      // to the advanced tier instead of failing with ValidationException.
      Tier: 'Intelligent-Tiering',
      Overwrite: true,
    }),
  );
  await ddb.send(
    new PutCommand({
      TableName: requireEnv('TRACKER_CONNECTIONS_TABLE'),
      Item: {
        userId,
        providerInstance: PROVIDER_INSTANCE,
        oauthClientId: clientId,
        parameterName,
        cloudId: resource.cloudId,
        baseUrl: `https://api.atlassian.com/ex/jira/${resource.cloudId}`,
        siteHost: resource.host || '',
        siteName: resource.name || '',
        scope: normalizeScopes(resource.scopes).join(' '),
        createdAt: new Date().toISOString(),
        expiresAt,
      },
    }),
  );
};

// ---------------------------------------------------------------------------
// Connection resolution + auto-refresh, used by every resource call.
// ---------------------------------------------------------------------------

export const getConnectionRow = async (ddb, userId) => {
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: requireEnv('TRACKER_CONNECTIONS_TABLE'),
      Key: { userId, providerInstance: PROVIDER_INSTANCE },
      ConsistentRead: true,
    }),
  );
  if (!Item) {
    const err = new ProviderError(400, 'Jira Cloud not connected', { reconnect: true });
    err.code = 'NOT_CONNECTED';
    throw err;
  }
  if (!Item.parameterName || !JIRA_TOKEN_PARAM_PATTERN.test(Item.parameterName)) {
    const err = new Error('Invalid SSM parameter name');
    err.code = 'NOT_CONNECTED';
    throw err;
  }
  return Item;
};

const readTokens = async (ssm, parameterName) => {
  const param = await ssm.send(
    new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
  );
  return JSON.parse(param.Parameter.Value);
};

const writeTokens = async (ssm, parameterName, tokens) =>
  ssm.send(
    new PutParameterCommand({
      Name: parameterName,
      Value: JSON.stringify(tokens),
      Type: 'SecureString',
      // Atlassian access tokens are JWTs that routinely exceed the
      // 4 KB standard-tier cap. Intelligent-Tiering keeps small values
      // on the free standard tier and auto-promotes anything larger
      // to the advanced tier instead of failing with ValidationException.
      Tier: 'Intelligent-Tiering',
      Overwrite: true,
    }),
  );

const updateRowExpiresAt = async (ddb, row, expiresAt) =>
  ddb.send(
    new PutCommand({
      TableName: requireEnv('TRACKER_CONNECTIONS_TABLE'),
      Item: { ...row, expiresAt },
    }),
  );

const getOAuthCredentials = async (secrets) => {
  const result = await secrets.send(
    new GetSecretValueCommand({ SecretId: requireEnv('JIRA_OAUTH_SECRET_NAME') }),
  );
  if (!result.SecretString) throw new Error('Jira OAuth secret is empty');
  const parsed = JSON.parse(result.SecretString);
  if (!parsed.client_id || !parsed.client_secret) {
    throw new Error('Jira OAuth secret missing client_id / client_secret');
  }
  return { clientId: parsed.client_id, clientSecret: parsed.client_secret };
};

const requireCurrentOAuthClient = (row, clientId, requireRecordedClientId = false) => {
  // Only project discovery requires legacy connections to authorize once.
  // Existing issue/comment operations can keep using and refreshing their grant.
  if (row.oauthClientId !== clientId && (row.oauthClientId || requireRecordedClientId)) {
    const error = new ProviderError(401, 'Jira account authorization required for this OAuth app', {
      reconnect: true,
    });
    error.code = 'OAUTH_CLIENT_CHANGED';
    throw error;
  }
};

const usableTokens = (tokens) =>
  !!tokens.accessToken && Date.now() < tokens.expiresAt - REFRESH_SAFETY_MARGIN_MS;

// Atlassian allows refresh-token reuse for ten minutes to tolerate concurrent
// exchanges. If an exchange nevertheless rejects our grant, check SSM before
// declaring it revoked: another invocation may already have rotated it.
// https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/#use-a-refresh-token-to-get-another-access-token-and-refresh-token
const refreshStoredTokens = async ({ ddb, ssm, row }, creds, initialTokens) => {
  let tokens = initialTokens;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fresh;
    try {
      fresh = await refreshAccessToken({ ...creds, refreshToken: tokens.refreshToken });
    } catch (error) {
      if (error.code !== 'REFRESH_FAILED' || !error.extra?.reconnect) throw error;
      const latest = await readTokens(ssm, row.parameterName);
      if (
        latest.refreshToken === tokens.refreshToken &&
        latest.accessToken === tokens.accessToken
      ) {
        error.code = 'JIRA_GRANT_REVOKED';
        throw error;
      }
      if (usableTokens(latest)) return latest;
      tokens = latest;
      continue;
    }
    const stored = {
      accessToken: fresh.accessToken,
      refreshToken: fresh.refreshToken,
      expiresAt: Date.now() + fresh.expiresIn * 1000,
    };
    await writeTokens(ssm, row.parameterName, stored);
    await updateRowExpiresAt(ddb, row, stored.expiresAt);
    return stored;
  }
  // Repeated concurrent changes are inconclusive, not evidence of revocation.
  throw new ProviderError(503, 'Jira credentials changed during refresh; retry the operation');
};

// Returns { accessToken, baseUrl, siteHost, row, parameterName, ddb, ssm }.
// Refreshes proactively if the cached access token is within the safety
// margin of expiry. Reactive refresh-on-401 happens inside `jiraFetch`.
const buildContext = async ({
  ddb,
  ssm,
  secrets,
  userId,
  resolveConnection,
  externalProjectId,
  requireRecordedClientId = false,
}) => {
  const row = resolveConnection ? await resolveConnection() : await getConnectionRow(ddb, userId);
  const creds = await getOAuthCredentials(secrets);
  requireCurrentOAuthClient(row, creds.clientId, requireRecordedClientId);
  const tokens = await readTokens(ssm, row.parameterName);
  let accessToken = tokens.accessToken;

  if (!usableTokens(tokens)) {
    const fresh = await refreshStoredTokens({ ddb, ssm, row }, creds, tokens);
    accessToken = fresh.accessToken;
  }

  return {
    userId,
    accessToken,
    delegated: !!resolveConnection,
    externalProjectId,
    baseUrl: row.baseUrl,
    siteHost: row.siteHost,
    row,
    ddb,
    ssm,
    secrets,
  };
};

const requireWriteScope = (ctx) => {
  if (normalizeScopes(ctx.row.scope).includes(JIRA_WRITE_SCOPE)) return;
  const error = new ProviderError(
    403,
    'Jira connection is missing write:jira-work; reconnect Jira to continue',
    { reconnect: true },
  );
  error.code = 'MISSING_SCOPES';
  throw error;
};

const jiraFetch = async (ctx, path, init = {}) => {
  const url = path.startsWith('http') ? path : `${ctx.baseUrl}${path}`;
  const headers = {
    Authorization: `Bearer ${ctx.accessToken}`,
    Accept: 'application/json',
    ...init.headers,
  };
  let r = await fetch(url, { ...init, headers });
  if (r.status !== 401) return r;

  // Reactive refresh-and-retry once. If the proactive refresh in
  // buildContext already happened, this still covers the rare case where
  // Atlassian invalidates a token mid-flight (revoked at server).
  const creds = await getOAuthCredentials(ctx.secrets);
  requireCurrentOAuthClient(ctx.row, creds.clientId);
  const tokens = await readTokens(ctx.ssm, ctx.row.parameterName);
  const refreshed =
    tokens.accessToken !== ctx.accessToken && usableTokens(tokens)
      ? tokens
      : await refreshStoredTokens(ctx, creds, tokens);
  ctx.accessToken = refreshed.accessToken;

  r = await fetch(url, {
    ...init,
    headers: { ...headers, Authorization: `Bearer ${refreshed.accessToken}` },
  });
  if (r.status === 401) {
    throw new ProviderError(401, 'Jira authentication expired', { reconnect: true });
  }
  return r;
};

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

const resolveMediaFilenames = async (ctx, resourceId, documents, attachments) => {
  const mediaIds = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if ((node.type === 'media' || node.type === 'mediaInline') && node.attrs?.id) {
      mediaIds.add(node.attrs.id);
    }
    if (Array.isArray(node.content)) node.content.forEach(visit);
  };
  documents.forEach(visit);
  const filenames = new Map();
  if (!mediaIds.size) return filenames;

  // Jira attachment IDs differ from ADF Media Services IDs. Inspect the
  // documented content redirect without following it or downloading the file.
  // Only an exact media ID in the returned path establishes a match; a missing
  // or ambiguous mapping leaves the renderer's placeholder intact.
  const signal = AbortSignal.timeout(10_000);
  try {
    if (!attachments) {
      const response = await jiraFetch(
        ctx,
        `/rest/api/3/issue/${encodeURIComponent(resourceId)}?fields=attachment`,
        { signal },
      );
      if (!response.ok) return filenames;
      attachments = (await response.json()).fields?.attachment;
    }
    await mapWithConcurrency(Array.isArray(attachments) ? attachments : [], 4, async (file) => {
      if (signal.aborted || !file.id || typeof file.filename !== 'string') return;
      let response;
      try {
        response = await jiraFetch(
          ctx,
          `/rest/api/3/attachment/content/${encodeURIComponent(file.id)}?redirect=true`,
          { redirect: 'manual', signal, headers: { Accept: '*/*', Range: 'bytes=0-0' } },
        );
        if (response.status !== 303) return;
        const location = response.headers.get('location');
        if (!location) return;
        const segments = new URL(location, ctx.baseUrl).pathname.split('/').map(decodeURIComponent);
        for (const id of mediaIds) {
          if (!segments.includes(id)) continue;
          filenames.set(
            id,
            filenames.has(id) && filenames.get(id) !== file.filename ? null : file.filename,
          );
        }
      } catch {
        // Filename enrichment must not prevent importing the issue's text.
      } finally {
        await response?.body?.cancel().catch(() => {});
      }
    });
  } catch {
    // Attachment metadata may be unavailable while the issue remains readable.
  }
  return filenames;
};

const stateFromStatus = (fields) => {
  const cat = fields?.status?.statusCategory?.key;
  return cat === 'done' ? 'closed' : 'open';
};

const mapIssueToTrackerIssue = (i, siteHost, mediaFilenames) => {
  const fields = i.fields || {};
  const reporter = fields.reporter || {};
  const url = `https://${siteHost}/browse/${i.key}`;
  // entityType surfaces Jira's per-issue type (Epic / Story / Task / Bug /
  // Sub-task) so the UI can show what kind of resource the user is looking
  // at. iconUrl is Atlassian's per-type icon (16×16 PNG hosted by the
  // Jira instance); the frontend renders it inline next to the title.
  const issueType = fields.issuetype || {};
  return {
    resourceId: i.key,
    externalProjectId: fields.project?.id,
    resourceUrl: url,
    resourceType: 'issue',
    entityType: issueType.name || null,
    entityIconUrl: issueType.iconUrl || null,
    // Subtasks describe children of base-level issues, not Epic/Initiative
    // children. Leave those higher levels unknown instead of marking them leaves.
    ...(issueType.subtask === true
      ? { hasChildren: false }
      : issueType.hierarchyLevel === 0 && Array.isArray(fields.subtasks)
        ? { hasChildren: fields.subtasks.length > 0 }
        : {}),
    title: fields.summary || '',
    body: fields.description ? adfToMarkdown(fields.description, mediaFilenames) : null,
    state: stateFromStatus(fields),
    labels: Array.isArray(fields.labels) ? fields.labels.map((name) => ({ name })) : [],
    author: {
      handle: reporter.displayName || reporter.accountId || '',
      avatarUrl: reporter.avatarUrls?.['48x48'] || '',
    },
    createdAt: fields.created || '',
    updatedAt: fields.updated || '',
    // Where the issue sits in the hierarchy (Epic, Initiative, ...), so the
    // picker can show it. JPD items have no parent; they use issue links.
    parent: fields.parent?.key
      ? {
          resourceId: fields.parent.key,
          title: fields.parent.fields?.summary || '',
          entityType: fields.parent.fields?.issuetype?.name || null,
        }
      : null,
  };
};

const mapCommentToTrackerComment = (c, mediaFilenames) => ({
  id: String(c.id),
  author: {
    handle: c.author?.displayName || c.author?.accountId || '',
    avatarUrl: c.author?.avatarUrls?.['48x48'] || '',
  },
  body: c.body ? adfToMarkdown(c.body, mediaFilenames) : '',
  createdAt: c.created || '',
  updatedAt: c.updated || '',
});

// Jira comment writes require Atlassian Document Format (ADF), so convert the
// small Markdown subset used by delivery comments: links, inline code, and
// one-level nested bullet lists.
// https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
const markdownLineToAdf = (line) => {
  const content = [];
  const tokenPattern = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)|`([^`]+)`|(https?:\/\/\S+)/g;
  let cursor = 0;
  for (const match of line.matchAll(tokenPattern)) {
    if (match.index > cursor) content.push({ type: 'text', text: line.slice(cursor, match.index) });
    if (match[1]) {
      const text =
        match[1].startsWith('`') && match[1].endsWith('`') ? match[1].slice(1, -1) : match[1];
      content.push({
        type: 'text',
        text,
        marks: [{ type: 'link', attrs: { href: match[2] } }],
      });
    } else if (match[3]) {
      content.push({
        type: 'text',
        text: match[3],
        marks: [{ type: 'code' }],
      });
    } else {
      content.push({
        type: 'text',
        text: match[4],
        marks: [{ type: 'link', attrs: { href: match[4] } }],
      });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < line.length) content.push({ type: 'text', text: line.slice(cursor) });
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
};

const markdownListItemToAdf = (line) => ({
  type: 'listItem',
  content: [markdownLineToAdf(line)],
});

const markdownToAdf = (body) => {
  const content = [];
  let bulletList = null;
  let lastListItem = null;

  const flushBulletList = () => {
    if (bulletList) content.push(bulletList);
    bulletList = null;
    lastListItem = null;
  };

  for (const line of String(body).split('\n')) {
    if (line.startsWith('  - ')) {
      bulletList ??= { type: 'bulletList', content: [] };
      if (!lastListItem) {
        lastListItem = markdownListItemToAdf(line.slice(4));
        bulletList.content.push(lastListItem);
        continue;
      }
      let nested = lastListItem.content.find((node) => node.type === 'bulletList');
      if (!nested) {
        nested = { type: 'bulletList', content: [] };
        lastListItem.content.push(nested);
      }
      nested.content.push(markdownListItemToAdf(line.slice(4)));
      continue;
    }
    if (line.startsWith('- ')) {
      bulletList ??= { type: 'bulletList', content: [] };
      lastListItem = markdownListItemToAdf(line.slice(2));
      bulletList.content.push(lastListItem);
      continue;
    }
    flushBulletList();
    content.push(markdownLineToAdf(line));
  }
  flushBulletList();

  return { version: 1, type: 'doc', content };
};

// ---------------------------------------------------------------------------
// JQL helpers
// ---------------------------------------------------------------------------

const escapeJqlString = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// Characters Jira's text search treats as syntax. Stripped from the
// prefix-match term only; the plain `text ~` term keeps the user's input.
const TEXT_SEARCH_SYNTAX = /[+\-&|!(){}[\]^~*?\\:"/]/g;

// Matches an issue key such as PROJ-1341 (Jira keys start with a letter).
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

// Search terms. `text ~` matches whole words only, so "auth" never found
// "authentication" and part-typed words found nothing. A trailing-wildcard
// summary match covers what the user is still typing.
const buildSearchClause = (q) => {
  const raw = q.trim();
  const clauses = [`text ~ "${escapeJqlString(raw)}"`];
  const words = raw.replace(TEXT_SEARCH_SYNTAX, ' ').split(/\s+/).filter(Boolean);
  if (words.length > 0) clauses.push(`summary ~ "${escapeJqlString(`${words.join(' ')}*`)}"`);
  return `(${clauses.join(' OR ')})`;
};

// Children of an issue. Software projects use the parent field (Initiative >
// Epic > Story > Sub-task), within the bound project. Product Discovery items
// are joined by issue links (an idea and the work items that deliver it), and
// that delivery work usually sits in other projects, so linked items are not
// limited to the bound project; Jira still applies the user's permissions.
const scopeClauses = (projectKey, parentKey, projectTypeKey) => {
  const project = `project = "${escapeJqlString(projectKey)}"`;
  if (!parentKey) return [project];
  if (projectTypeKey === 'product_discovery') {
    return [`issue in linkedIssues("${escapeJqlString(parentKey)}")`];
  }
  return [project, `parent = "${escapeJqlString(parentKey)}"`];
};

const stateClause = (state) =>
  state === 'closed' ? 'statusCategory = Done' : state !== 'all' ? 'statusCategory != Done' : null;

const buildJql = (projectKey, { state, q, types, parentKey, projectTypeKey }) => {
  const parts = scopeClauses(projectKey, parentKey, projectTypeKey);
  if (stateClause(state)) parts.push(stateClause(state));
  if (types && types.length > 0) {
    parts.push(`issuetype in (${types.map((t) => `"${escapeJqlString(t)}"`).join(', ')})`);
  }
  if (q && q.trim()) parts.push(buildSearchClause(q));
  // Without an order Jira returns key order, oldest first, so the tickets
  // people are working on sat pages deep behind the scroll box.
  return `${parts.join(' AND ')} ORDER BY updated DESC`;
};

// Issue types are per project, and JQL rejects the whole query if it names a
// type the site doesn't have. Requested types are matched against the
// project's own, case-insensitively; cached so paging doesn't refetch them.
const ISSUE_TYPE_TTL_MS = 10 * 60 * 1000;
const issueTypeCache = new Map();

const projectMeta = async (ctx, projectKey) => {
  const cacheKey = `${ctx.baseUrl}|${projectKey}`;
  const hit = issueTypeCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.meta;
  const r = await jiraFetch(ctx, `/rest/api/3/project/${encodeURIComponent(projectKey)}`);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to load Jira issue types');
  }
  // Highest level first (Initiative, Epic, ..., Sub-task), then by name.
  const issueTypes = (Array.isArray(data.issueTypes) ? data.issueTypes : [])
    .filter((t) => typeof t?.name === 'string' && t.name)
    .map((t) => ({
      name: t.name,
      iconUrl: t.iconUrl || null,
      hierarchyLevel: Number.isFinite(t.hierarchyLevel) ? t.hierarchyLevel : 0,
      subtask: t.subtask === true,
    }))
    .toSorted((a, b) => b.hierarchyLevel - a.hierarchyLevel || a.name.localeCompare(b.name));
  const meta = { projectTypeKey: data.projectTypeKey || null, issueTypes };
  issueTypeCache.set(cacheKey, { meta, expiresAt: Date.now() + ISSUE_TYPE_TTL_MS });
  return meta;
};

const parseTypes = (raw) =>
  typeof raw === 'string'
    ? [
        ...new Set(
          raw
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ].slice(0, 10)
    : [];

// Issue fields every list call asks for.
const ISSUE_LIST_FIELDS =
  'summary,status,labels,reporter,created,updated,description,issuetype,parent,project,subtasks';

const DEFAULT_PER_PAGE = 30;
const MAX_PER_PAGE = 100;

const parsePerPage = (raw) => {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PER_PAGE;
  return Math.min(n, MAX_PER_PAGE);
};

const parsePageNumber = (raw) => {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return n;
};

// ---------------------------------------------------------------------------
// Provider methods
// ---------------------------------------------------------------------------

// The project picker filters this list client-side, so it must hold every
// project the user can see, not just the first page: a large site has
// hundreds. Capped on both results and requests so a huge site still answers
// inside the API Gateway 29s limit.
const PROJECT_PAGE_SIZE = 100;
const PROJECT_MAX_RESULTS = 2000;
const PROJECT_MAX_REQUESTS = 40;

const fetchProjectPage = async (ctx, startAt) => {
  const params = new URLSearchParams({
    startAt: String(startAt),
    maxResults: String(PROJECT_PAGE_SIZE),
    orderBy: 'name',
  });
  const r = await jiraFetch(ctx, `/rest/api/3/project/search?${params.toString()}`);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to list Jira projects');
  }
  const values = Array.isArray(data.values) ? data.values : [];
  // Jira may apply a smaller limit than requested and may omit isLast, so
  // completion comes from this response's own metadata.
  const pageStart = Number.isFinite(data.startAt) ? data.startAt : startAt;
  const next = pageStart + values.length;
  const total = Number.isFinite(data.total) ? data.total : null;
  const limit = Number.isFinite(data.maxResults) ? data.maxResults : PROJECT_PAGE_SIZE;
  let isLast;
  if (values.length === 0) isLast = true;
  else if (typeof data.isLast === 'boolean') isLast = data.isLast;
  else if (total !== null) isLast = next >= total;
  else if (data.nextPage) isLast = false;
  else isLast = values.length < limit;
  return {
    projects: values.map((p) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      displayKey: p.key,
      // software, business, service_desk or product_discovery.
      projectTypeKey: p.projectTypeKey,
    })),
    next,
    isLast,
  };
};

// Pages are fetched one at a time, each continuing from where the previous
// response ended. Sequential requests also keep any 401 token refresh single
// (Atlassian rotates refresh tokens, so parallel refreshes would race).
const listExternalProjects = async ({ ddb, ssm, secrets, userId }) => {
  const ctx = await buildContext({ ddb, ssm, secrets, userId, requireRecordedClientId: true });
  const projects = [];
  const seen = new Set();
  let startAt = 0;
  for (let request = 0; request < PROJECT_MAX_REQUESTS; request += 1) {
    const page = await fetchProjectPage(ctx, startAt);
    for (const project of page.projects) {
      if (seen.has(project.key)) continue;
      seen.add(project.key);
      projects.push(project);
    }
    if (page.isLast || projects.length >= PROJECT_MAX_RESULTS || page.next <= startAt) break;
    startAt = page.next;
  }
  return projects.slice(0, PROJECT_MAX_RESULTS);
};

const matchesProject = (ctx, projectKey, project) =>
  ctx.externalProjectId ? project?.id === ctx.externalProjectId : project?.key === projectKey;

// The issue with this key, if it is in the bound project and passes the
// list's state and type filters; otherwise null.
const findIssueByKey = async (ctx, projectKey, key, { state, types }) => {
  const params = new URLSearchParams({ fields: ISSUE_LIST_FIELDS });
  const r = await jiraFetch(ctx, `/rest/api/3/issue/${encodeURIComponent(key)}?${params}`);
  if (!r.ok) return null;
  const data = await r.json().catch(() => null);
  if (!data || !matchesProject(ctx, projectKey, data.fields?.project)) return null;
  const issue = mapIssueToTrackerIssue(data, ctx.siteHost);
  if (state === 'open' && issue.state !== 'open') return null;
  if (state === 'closed' && issue.state !== 'closed') return null;
  if (types.length > 0 && !types.includes(issue.entityType)) return null;
  return issue;
};

// Check a page together, without downloading child cards. Exclude parents as
// soon as a match proves they have children: one large Epic must not force us
// to page through all its children to discover the other parents.
const checkChildAvailability = async (ctx, projectKey, items, state, linkedItems) => {
  const pending = new Set(
    items
      .filter((issue) =>
        linkedItems
          ? matchesProject(ctx, projectKey, {
              id: issue.externalProjectId,
              key: issue.resourceId.replace(/-\d+$/, ''),
            })
          : issue.hasChildren !== false,
      )
      .map((issue) => issue.resourceId),
  );
  const found = new Set();
  let pageToken = null;
  const seenTokens = new Set();
  while (pending.size) {
    const queried = new Set(pending);
    const keys = [...pending].map((key) => `"${escapeJqlString(key)}"`);
    const scope = linkedItems
      ? `(${keys.map((key) => `issue in linkedIssues(${key})`).join(' OR ')})`
      : `project = "${escapeJqlString(projectKey)}" AND parent in (${keys.join(', ')})`;
    const params = new URLSearchParams({
      jql: [scope, stateClause(state)].filter(Boolean).join(' AND '),
      maxResults: '100',
      fields: linkedItems ? 'issuelinks' : 'parent',
    });
    if (pageToken) params.set('nextPageToken', pageToken);
    const r = await jiraFetch(ctx, `/rest/api/3/search/jql?${params}`);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to check Jira children');
    }
    if (!Array.isArray(data.issues)) {
      throw new ProviderError(502, 'Invalid Jira child availability response');
    }
    const before = pending.size;
    for (const issue of data.issues) {
      const parents = linkedItems
        ? (issue.fields?.issuelinks ?? []).flatMap((link) => [
            link.inwardIssue?.key,
            link.outwardIssue?.key,
          ])
        : [issue.fields?.parent?.key];
      if (!parents.some((key) => queried.has(key))) {
        throw new ProviderError(502, 'Jira omitted matching child relationships');
      }
      for (const key of parents) {
        if (pending.delete(key)) found.add(key);
      }
    }
    if (data.isLast === true || !data.nextPageToken || !pending.size) break;
    if (pending.size < before) {
      pageToken = null;
      seenTokens.clear();
    } else {
      if (seenTokens.has(data.nextPageToken)) {
        throw new ProviderError(502, 'Repeated Jira child availability page');
      }
      pageToken = data.nextPageToken;
      seenTokens.add(pageToken);
    }
  }
  const field = linkedItems ? 'hasLinkedItems' : 'hasChildren';
  return items.map((issue) => ({ ...issue, [field]: found.has(issue.resourceId) }));
};

const listIssues = async (connection, projectKey, opts = {}) => {
  if (!projectKey) {
    throw new ProviderError(400, 'Invalid externalProjectKey for jira-cloud');
  }
  const ctx = await buildContext(connection);
  projectKey = ctx.externalProjectId || projectKey;
  const state = ['open', 'closed', 'all'].includes(opts.state) ? opts.state : 'open';
  const page = parsePageNumber(opts.page);
  const perPage = parsePerPage(opts.perPage);
  const pageToken = typeof opts.pageToken === 'string' && opts.pageToken ? opts.pageToken : null;

  // Atlassian deprecated `/rest/api/3/search` (CHANGE-2046). The replacement
  // `/rest/api/3/search/jql` uses cursor pagination (`nextPageToken`) and
  // doesn't return a total by default. We thread an opaque `pageToken`
  // through the provider DTO so the frontend's sequential `listIssuePages`
  // generator can drive paging without knowing it's cursor-based; the
  // user-visible `page` is still incremented in the generator and is just
  // a counter on this side.
  const hasPrev = page > 1;
  const empty = {
    items: [],
    page,
    perPage,
    hasNext: false,
    hasPrev,
    totalCount: 0,
    nextPageToken: null,
  };

  const parentKey =
    typeof opts.parent === 'string' && ISSUE_KEY.test(opts.parent.trim())
      ? opts.parent.trim().toUpperCase()
      : null;
  if (opts.parent && !parentKey) throw new ProviderError(400, 'Invalid parent issue key');
  if (parentKey) await requireIssueScope(ctx, projectKey, parentKey, null, false);

  const requestedTypes = parseTypes(opts.type);
  const withTypes = opts.withTypes === '1' || opts.withTypes === true;
  const withChildren = opts.withChildren === '1' || opts.withChildren === true;
  // The project's issue types feed the picker's type filter, and the project
  // type decides how children are found. Fetched only when needed; cached.
  const meta =
    requestedTypes.length > 0 || parentKey || withTypes || withChildren
      ? await projectMeta(ctx, projectKey)
      : null;
  const firstPageExtras =
    withTypes && !pageToken
      ? { issueTypes: meta.issueTypes, projectTypeKey: meta.projectTypeKey }
      : {};

  let types = [];
  if (requestedTypes.length > 0) {
    const byLower = new Map(meta.issueTypes.map((t) => [t.name.toLowerCase(), t.name]));
    types = requestedTypes.map((t) => byLower.get(t.toLowerCase())).filter(Boolean);
    // The project has none of the requested types (say, Ideas in a software
    // project): that is an empty list, not a JQL error.
    if (types.length === 0) return { ...empty, ...firstPageExtras };
  }

  const q = typeof opts.q === 'string' ? opts.q.trim() : '';
  const jql = buildJql(projectKey, {
    state,
    q,
    types,
    parentKey,
    projectTypeKey: meta?.projectTypeKey ?? null,
  });
  const params = new URLSearchParams({
    jql,
    maxResults: String(perPage),
    fields: ISSUE_LIST_FIELDS,
  });
  if (pageToken) params.set('nextPageToken', pageToken);
  const url = `/rest/api/3/search/jql?${params.toString()}`;

  const r = await jiraFetch(ctx, url);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to fetch Jira issues');
  }

  const rawItems = Array.isArray(data.issues) ? data.issues : [];
  let items = rawItems.map((i) => mapIssueToTrackerIssue(i, ctx.siteHost));

  // Typing a key (PROJ-1341) should find that issue. Text search doesn't index
  // keys, and `key = X` fails the whole JQL query when X doesn't exist, so
  // look it up directly and put it first. Only on the first page.
  if (!pageToken && !parentKey && ISSUE_KEY.test(q)) {
    const exact = await findIssueByKey(ctx, projectKey, q.toUpperCase(), { state, types });
    if (exact) items = [exact, ...items.filter((i) => i.resourceId !== exact.resourceId)];
  }
  if (withChildren) {
    items = await checkChildAvailability(
      ctx,
      projectKey,
      items,
      state,
      meta.projectTypeKey === 'product_discovery',
    );
  }

  const nextPageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : null;
  const hasNext = data.isLast === true ? false : !!nextPageToken;

  return {
    items,
    page,
    perPage,
    hasNext,
    hasPrev,
    totalCount: null,
    nextPageToken,
    ...firstPageExtras,
  };
};

const requireIssueScope = async (ctx, projectKey, resourceId, issue, allowLinked = true) => {
  if (!ctx.delegated) return;
  if (!issue) {
    const r = await jiraFetch(
      ctx,
      `/rest/api/3/issue/${encodeURIComponent(resourceId)}?fields=project`,
    );
    if (!r.ok) throw new ProviderError(r.status, 'Unable to verify Jira issue scope');
    issue = await r.json();
  }
  if (matchesProject(ctx, projectKey, issue.fields?.project)) return;
  projectKey = ctx.externalProjectId || projectKey;
  if (allowLinked && (await projectMeta(ctx, projectKey)).projectTypeKey === 'product_discovery') {
    const params = new URLSearchParams({
      jql: `project = "${escapeJqlString(projectKey)}" AND issue in linkedIssues("${escapeJqlString(resourceId)}")`,
      maxResults: '1',
      fields: 'key',
    });
    const r = await jiraFetch(ctx, `/rest/api/3/search/jql?${params}`);
    if (!r.ok) throw new ProviderError(r.status, 'Unable to verify linked Jira issue');
    const data = await r.json();
    if (data.issues?.length) return;
  }
  throw new ProviderError(404, 'Issue is outside this tracker binding');
};

// Binding creation verifies the selected project using the same authenticated
// context that supplies its site identity. Never trust a client-supplied site.
export const verifyProject = async (connection, projectKey, expectedProject) => {
  const ctx = await buildContext({ ...connection, requireRecordedClientId: true });
  // Bypass the metadata cache when authorizing a new delegation.
  const r = await jiraFetch(ctx, `/rest/api/3/project/${encodeURIComponent(projectKey)}`);
  if (!r.ok) throw new ProviderError(r.status, 'Jira project is not accessible');
  const project = await r.json();
  if (!project.id) throw new ProviderError(502, 'Jira project identity is missing');
  // Existing bindings retain identity even after a key rename. For legacy
  // bindings, Jira resolves the saved key alias during this first delegation.
  if (expectedProject && expectedProject !== project.id && expectedProject !== projectKey) {
    const expected = await jiraFetch(
      ctx,
      `/rest/api/3/project/${encodeURIComponent(expectedProject)}`,
    );
    if (!expected.ok || (await expected.json()).id !== project.id) {
      throw new ProviderError(400, 'Reconnection must preserve the bound Jira project');
    }
  }
  return {
    connectionUserId: ctx.row.userId,
    cloudId: ctx.row.cloudId,
    externalProjectId: project.id,
  };
};

const getIssue = async (connection, projectKey, resourceId) => {
  if (!resourceId) throw new ProviderError(400, 'Missing resourceId');
  const ctx = await buildContext(connection);
  const r = await jiraFetch(ctx, `/rest/api/3/issue/${encodeURIComponent(resourceId)}`);
  if (r.status === 404) throw new ProviderError(404, 'Not found');
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to fetch Jira issue');
  }
  await requireIssueScope(ctx, projectKey, resourceId, data);
  const mediaFilenames = await resolveMediaFilenames(
    ctx,
    resourceId,
    [data.fields?.description],
    data.fields?.attachment || [],
  );
  return mapIssueToTrackerIssue(data, ctx.siteHost, mediaFilenames);
};

const getIssueDiscussion = async (connection, projectKey, resourceId) => {
  if (!resourceId) throw new ProviderError(400, 'Missing resourceId');
  const ctx = await buildContext(connection);
  await requireIssueScope(ctx, projectKey, resourceId);
  const r = await jiraFetch(
    ctx,
    `/rest/api/3/issue/${encodeURIComponent(resourceId)}/comment?maxResults=100`,
  );
  if (r.status === 404) return [];
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to fetch Jira comments');
  }
  const comments = Array.isArray(data.comments) ? data.comments : [];
  const mediaFilenames = await resolveMediaFilenames(
    ctx,
    resourceId,
    comments.map((c) => c.body),
  );
  return comments.map((comment) => mapCommentToTrackerComment(comment, mediaFilenames));
};

const addIssueComment = async (connection, projectKey, resourceId, body) => {
  if (!resourceId) throw new ProviderError(400, 'Missing resourceId');
  const ctx = await buildContext(connection);
  requireWriteScope(ctx);
  await requireIssueScope(ctx, projectKey, resourceId);
  const r = await jiraFetch(ctx, `/rest/api/3/issue/${encodeURIComponent(resourceId)}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: markdownToAdf(body) }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new ProviderError(r.status, data.errorMessages?.[0] || 'Failed to add Jira comment');
  }
  return mapCommentToTrackerComment(data);
};

const issueAttachments = async (dependencies, projectKey, resourceId, options = {}) => {
  const ctx = await buildContext(dependencies);
  const response = await jiraFetch(
    ctx,
    `/rest/api/3/issue/${encodeURIComponent(resourceId)}?fields=attachment,project`,
    { signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok)
    throw new ProviderError(response.status, 'Could not read Jira issue attachments');
  const issue = await response.json();
  await requireIssueScope(ctx, projectKey, resourceId, issue);
  // Jira's attachment field includes files embedded in the description and
  // comments as well as files added through the issue's Attachments control.
  const attachments = (issue.fields?.attachment || []).map((file) => ({
    id: String(file.id),
    filename: file.filename,
    mimeType: file.mimeType,
    size: file.size,
    url: `https://${ctx.siteHost}/secure/attachment/${encodeURIComponent(file.id)}/${encodeURIComponent(file.filename)}`,
    commentId: null,
  }));
  if (!options.attachmentId) return { attachments };
  const attachment = attachments.find((file) => file.id === options.attachmentId);
  if (!attachment) return { status: 'failed', reason: 'The attachment is no longer on the issue.' };
  if (attachment.size > options.maxBytes) {
    return { status: 'skipped', reason: 'The attachment exceeds the 5 MB per-file limit.' };
  }
  return transferTrackerAttachment({
    attachment,
    uploadUrl: options.uploadUrl,
    maxBytes: options.maxBytes,
    request: (init) =>
      jiraFetch(
        ctx,
        `/rest/api/3/attachment/content/${encodeURIComponent(attachment.id)}?redirect=false`,
        { ...init, headers: { Accept: '*/*' } },
      ),
    allowedRedirectHosts: ['api.media.atlassian.com', 'api.atlassian.com'],
  });
};

const withConnectionErrors =
  (operation) =>
  async (connection, ...args) => {
    try {
      return await operation(connection, ...args);
    } catch (error) {
      if (connection.onConnectionError) return connection.onConnectionError(error);
      throw error;
    }
  };

export const provider = {
  id: 'jira-cloud',
  listExternalProjects,
  listIssues: withConnectionErrors(listIssues),
  getIssue: withConnectionErrors(getIssue),
  getIssueDiscussion: withConnectionErrors(getIssueDiscussion),
  issueAttachments: withConnectionErrors(issueAttachments),
  addIssueComment: withConnectionErrors(addIssueComment),
};
