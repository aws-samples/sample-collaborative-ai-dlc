import { ProviderError } from './git-providers/errors.js';
import { getOAuthCredentials } from './git-oauth.js';
import { oauth as azureOAuth } from './git-providers/azure-devops-oauth.js';
import { gitlabFetch, gitlabSecretName } from './git-providers/gitlab-instance.js';
import crypto from 'crypto';
import { Logger } from '@aws-lambda-powertools/logger';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { putGitConnection } from './git-connection-store.js';
import {
  clearGitHubAuthConfigCache,
  getGitHubInstanceAppCredentials,
  normalizeGitHubAppPrivateKey,
  parseGitHubAppSecret,
} from './github-auth-config.js';
import { parseGithubRepo } from './github-instance.js';
import {
  githubApiBase,
  githubAppSecretName,
  githubFetch,
} from './git-providers/github-instance.js';

const logger = new Logger({ persistentKeys: { component: 'git-token' } });

// Matches the git-token SSM parameter path. Legacy connections used a
// 4-segment path (/PREFIX/env/git-token/userId); per-provider connections add a
// 5th provider segment. Both are valid: migrated rows keep their 4-segment path.
const GIT_TOKEN_PARAM_PATTERN = /^\/[\w-]+\/[\w-]+\/[\w-]+\/[\w-]+(\/[\w-]+)?$/;

// Refresh a GitLab access token when it is within this many ms of expiry (or
// has no recorded expiry). GitLab access tokens live ~2h; refreshing a little
// early avoids handing a token to a clone/push/MR that outlives it.
const REFRESH_SAFETY_MARGIN_MS = 5 * 60 * 1000;

const validateParamName = (parameterName) => {
  if (!GIT_TOKEN_PARAM_PATTERN.test(parameterName)) {
    throw new Error('Invalid SSM parameter name format');
  }
};

const readTokenValue = async (ssm, parameterName) => {
  validateParamName(parameterName);
  const param = await ssm.send(
    new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
  );
  return JSON.parse(param.Parameter.Value);
};

// Back-compat: resolve just the access token from the stored SSM value.
const resolveGitToken = async (ssm, item) => {
  if (!item?.parameterName) throw new Error('No SSM parameter name set');
  const value = await readTokenValue(ssm, item.parameterName);
  return value.accessToken;
};

const getGitlabOAuthCredentials = async (secrets, instance) => {
  const secretName = gitlabSecretName(instance);
  if (!secretName) throw new Error('GITLAB_OAUTH_SECRET_NAME env var is required');
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretName }));
  const parsed = JSON.parse(result.SecretString || '{}');
  if (!parsed.client_id || !parsed.client_secret) {
    throw new Error('GitLab OAuth is not configured');
  }
  return parsed;
};

const getBitbucketOAuthCredentials = async (secrets) => {
  const secretName = process.env.BITBUCKET_OAUTH_SECRET_NAME;
  if (!secretName) throw new Error('BITBUCKET_OAUTH_SECRET_NAME env var is required');
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretName }));
  const parsed = JSON.parse(result.SecretString || '{}');
  if (!parsed.client_id || !parsed.client_secret) {
    throw new Error('Bitbucket OAuth is not configured');
  }
  return parsed;
};

const refreshGitlabToken = async ({ ssm, secrets, ddb, item, tokens }) => {
  if (!tokens.refreshToken) {
    // No refresh token (e.g. very old row) — nothing we can do; return as-is.
    return tokens.accessToken;
  }
  const { client_id, client_secret } = await getGitlabOAuthCredentials(secrets, item.instance);
  // GitLab requires redirect_uri on the refresh_token grant, matching the one
  // used at authorization time — without it GitLab returns `invalid_grant`.
  const redirectUri = process.env.GITLAB_REDIRECT_URI;
  const res = await gitlabFetch(
    fetch,
    `https://${item.instance ?? 'gitlab.com'}/oauth/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tokens.refreshToken,
        client_id,
        client_secret,
        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
      }),
    },
    item.instance,
  );
  const data = await res.json();
  if (data.error) {
    // GitLab refresh tokens are one-time-use: a concurrent request (possibly
    // in another Lambda container — parallel construction lanes each ask the
    // credential broker separately) may have already refreshed and persisted a
    // new token pair, leaving OUR refresh token burned. Before treating the
    // connection as broken, re-read the stored pair: if it rotated since we
    // read it, the race was lost, not the connection — use the winner's token.
    if (data.error === 'invalid_grant') {
      const stored = await readTokenValue(ssm, item.parameterName).catch(() => null);
      if (stored?.refreshToken && stored.refreshToken !== tokens.refreshToken) {
        logger.info('refresh race lost, using rotated token', {
          userId: item?.userId,
        });
        return stored.accessToken;
      }
    }
    logger.error('refresh failed', {
      httpStatus: res.status,
      error: data.error,
      errorDescription: data.error_description,
      userId: item?.userId,
      hasRedirectUri: Boolean(redirectUri),
    });
    throw Object.assign(new Error(data.error_description || data.error), {
      code: 'CREDENTIAL_REFRESH_FAILED',
      status: res.status || 401,
    });
  }
  if (!data.access_token) throw new Error('GitLab did not return an OAuth access token');
  logger.info('refresh ok', { userId: item?.userId, expiresIn: data.expires_in });
  const expiresAt = data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : undefined;
  const newValue = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    tokenType: data.token_type,
    ...(expiresAt ? { expiresAt } : {}),
  };
  await ssm.send(
    new PutParameterCommand({
      Name: item.parameterName,
      Value: JSON.stringify(newValue),
      Type: 'SecureString',
      Overwrite: true,
    }),
  );
  // Persist the rotated refresh-token metadata (the access token itself lives
  // in SSM, written above). Use putGitConnection so the row lands in the
  // authoritative composite-key table (userId + providerInstance) — writing the
  // raw item to the legacy single-key table would mismatch its schema. The SSM
  // parameterName never changes, so the stored token reference stays valid.
  if (ddb && item?.userId && item?.provider) {
    try {
      await putGitConnection(ddb, {
        ...item,
        scope: data.scope,
        updatedAt: new Date().toISOString(),
      });
    } catch (e) {
      // Best-effort: the access token is already persisted in SSM, so a failure
      // here only loses the metadata refresh, not the token itself.
      logger.error('Failed to persist refreshed git connection metadata', e);
    }
  }
  return data.access_token;
};

// Refresh a Bitbucket access token via the OAuth refresh-token grant. Mirrors
// refreshGitlabToken but for Bitbucket's specifics:
//   - endpoint https://bitbucket.org/site/oauth2/access_token
//   - application/x-www-form-urlencoded body (NOT JSON)
//   - NO redirect_uri on the refresh grant (Bitbucket rejects unknown params)
//   - Bitbucket often omits a rotated refresh_token in the response, so we
//     KEEP the existing one when the response has none.
//   - tokens are JWTs (~2800+ chars) → SSM Intelligent-Tiering (4096 std cap).
const refreshBitbucketToken = async ({ ssm, secrets, ddb, item, tokens }) => {
  if (!tokens.refreshToken) {
    return tokens.accessToken;
  }
  const { client_id, client_secret } = await getBitbucketOAuthCredentials(secrets);
  const res = await fetch('https://bitbucket.org/site/oauth2/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id,
      client_secret,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || !data.access_token) {
    logger.error('bitbucket refresh failed', {
      httpStatus: res.status,
      error: data.error,
      errorDescription: data.error_description,
      userId: item?.userId,
    });
    throw new Error(data.error_description || data.error || `HTTP ${res.status}`);
  }
  logger.info('bitbucket refresh ok', {
    userId: item?.userId,
    expiresIn: data.expires_in,
  });
  return persistRefresh(
    { ssm, ddb, item, tokens },
    {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in,
      tokenType: data.token_type,
      scope: data.scopes ?? data.scope,
    },
  );
};

const refreshAzureToken = async ({ ssm, secrets, ddb, item, tokens }) => {
  const { client_id, client_secret, tenant } = await getOAuthCredentials(
    secrets,
    process.env[azureOAuth.secretEnvName],
    'Azure Repos',
  );
  const refreshed = await azureOAuth.refreshAccessToken({
    clientId: client_id,
    clientSecret: client_secret,
    tenant,
    refreshToken: tokens.refreshToken,
  });
  return persistRefresh({ ssm, ddb, item, tokens }, refreshed);
};

const persistRefresh = async ({ ssm, ddb, item, tokens }, data) => {
  const expiresAt = data.expiresIn ? Date.now() + Number(data.expiresIn) * 1000 : undefined;
  const newValue = {
    accessToken: data.accessToken,
    // Bitbucket may not return a new refresh token — keep the current one.
    refreshToken: data.refreshToken || tokens.refreshToken,
    tokenType: data.tokenType,
    ...(expiresAt ? { expiresAt } : {}),
  };
  await ssm.send(
    new PutParameterCommand({
      Name: item.parameterName,
      Value: JSON.stringify(newValue),
      Type: 'SecureString',
      // Bitbucket access/refresh JWTs exceed the SSM Standard-tier 4096 cap.
      Tier: 'Intelligent-Tiering',
      Overwrite: true,
    }),
  );
  if (ddb && item?.userId && item?.provider) {
    try {
      await putGitConnection(ddb, {
        ...item,
        scope: data.scope ?? item.scope,
        updatedAt: new Date().toISOString(),
      });
    } catch (e) {
      logger.error('Failed to persist refreshed git connection metadata', e);
    }
  }
  return data.accessToken;
};

// Single-flight refresh guard, keyed by SSM parameter name (one entry per
// GitLab connection). GitLab refresh tokens are one-time-use, so two
// concurrent refreshes of the same connection burn each other: the loser gets
// invalid_grant and (via the credential broker) would invalidate the project
// binding. Within a warm container, concurrent callers share one refresh
// promise; cross-container races are handled by the invalid_grant re-read in
// refreshGitlabToken.
const _refreshInFlight = new Map();

// Return a valid access token for a connection, refreshing GitLab tokens
// just-in-time when they are expired or near expiry. GitHub OAuth-App tokens
// never expire, so this is a passthrough for GitHub (and for any provider
// without a refresh token). Used by shared/git-handler.js and the GitLab
// issues tracker so long-running jobs don't push/MR with a stale GitLab token.
// `staleToken` (401 retry paths) forces a refresh even when the recorded
// expiry looks fine — the provider has already rejected that token (clock
// skew, early revocation). If the stored pair has ALREADY rotated past the
// rejected token (a concurrent refresh won), the rotated token is returned
// without burning another refresh.
const ensureFreshGitToken = async ({ ssm, secrets, ddb, item, gitProvider, staleToken = null }) => {
  if (!item?.parameterName) throw new Error('No SSM parameter name set');
  const tokens = await readTokenValue(ssm, item.parameterName);
  // Only GitLab and Bitbucket issue expiring OAuth tokens with refresh tokens.
  // GitHub OAuth-App tokens never expire (passthrough); a provider without a
  // stored refresh token can't be refreshed either.
  const refresh = {
    gitlab: refreshGitlabToken,
    bitbucket: refreshBitbucketToken,
    'azure-devops': refreshAzureToken,
  }[gitProvider];
  if (!refresh || !tokens.refreshToken) {
    return tokens.accessToken;
  }
  if (staleToken && tokens.accessToken !== staleToken) {
    return tokens.accessToken;
  }
  const expiresAt = Number(tokens.expiresAt) || 0;
  const isStale = !expiresAt || expiresAt - Date.now() <= REFRESH_SAFETY_MARGIN_MS;
  if (!isStale && !staleToken) {
    return tokens.accessToken;
  }
  // Single-flight guard (see _refreshInFlight above): GitLab refresh tokens are
  // one-time-use, so concurrent refreshes of the same connection burn each other.
  const key = item.parameterName;
  const inFlight = _refreshInFlight.get(key);
  if (inFlight) return inFlight;
  const refreshing = refresh({ ssm, secrets, ddb, item, tokens }).finally(() => {
    _refreshInFlight.delete(key);
  });
  _refreshInFlight.set(key, refreshing);
  return refreshing;
};

// GitHub App installation tokens (GitHub-only): used platform-wide when the
// admin-controlled auth mode is 'app' (see shared/github-auth-config.js)
// instead of per-user OAuth connections. The App private key never expires
// (unlike OAuth refresh tokens, there is nothing to rotate or revoke
// server-side), so minting is stateless and dependency-free. Each MINTED
// installation token still has GitHub's hard ~1h TTL; we cache per repo-scope
// and re-mint on demand. A single agent phase running >1h is the only edge case
// — the orchestrator re-mints per phase on re-dispatch.
let _appPrivateKeyPem = null;
let _appPrivateKeyPemFetchedAt = 0;
// Include host, App and repository/permission scope: installation IDs can
// coincide across independent GHES hosts.
const _installationTokenCache = new Map();

// Installation detail cache: avoids re-fetching account + permission metadata
// on every mint/status check. Keyed by host, App and installation.
const _installationAccountCache = new Map();
const PEM_CACHE_TTL_MS = 15 * 60 * 1000;
const REQUIRED_GITHUB_APP_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  metadata: 'read',
});
// Recommended but not blocking: an installation without workflows:write can
// still bind — the agent just cannot touch files under .github/workflows/.
// Reported back so the binding stores the reduced capability and the UI warns.
const OPTIONAL_GITHUB_APP_PERMISSIONS = Object.freeze({
  workflows: 'write',
});
const PERMISSION_RANK = Object.freeze({ read: 1, write: 2 });

const permissionShortfalls = (granted, wanted) =>
  Object.entries(wanted)
    .filter(
      ([permission, required]) =>
        (PERMISSION_RANK[granted[permission]] ?? 0) < (PERMISSION_RANK[required] ?? 0),
    )
    .map(([permission, required]) => `${permission}:${required}`);

// Drop all App-auth caches. Called by the admin config endpoint after the
// private key / App config changes so the validation probe (and subsequent
// mints in this container) use the fresh values instead of a 15-min-stale PEM.
const clearAppAuthCaches = () => {
  _appPrivateKeyPem = null;
  _appPrivateKeyPemFetchedAt = 0;
  _installationTokenCache.clear();
  _installationAccountCache.clear();
  clearGitHubAuthConfigCache();
};

const base64url = (buf) => Buffer.from(buf).toString('base64url');

// Build a short-lived RS256 JWT signed with the App private key. Per GitHub's
// requirements: iat backdated 60s for clock skew, exp <= 10min (we use 9), and
// iss set to the App ID. The token is opaque — do not parse or store it.
const buildAppJwt = (appId, privateKeyPem) => {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = base64url(
    crypto.createSign('RSA-SHA256').update(signingInput).sign(privateKeyPem),
  );
  return `${signingInput}.${signature}`;
};

// Secret may be a raw PEM or JSON ({ privateKey | private_key | pem }), with
// literal or escaped newlines, or line breaks flattened during paste.
const getAppPrivateKey = async (secrets, instance) => {
  if (instance !== undefined) {
    return (await getGitHubInstanceAppCredentials(secrets, instance)).privateKey;
  }
  if (_appPrivateKeyPem && Date.now() - _appPrivateKeyPemFetchedAt < PEM_CACHE_TTL_MS) {
    return _appPrivateKeyPem;
  }
  const secretId = process.env.GITHUB_APP_PRIVATE_KEY_SECRET_NAME;
  if (!secretId) throw new Error('GITHUB_APP_PRIVATE_KEY_SECRET_NAME env var is required');
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  const raw = result.SecretString || '';
  let pem = raw;
  if (raw.trim().startsWith('{')) {
    const parsed = parseGitHubAppSecret(raw);
    pem = parsed.privateKey || parsed.private_key || parsed.pem || '';
  }
  _appPrivateKeyPem = normalizeGitHubAppPrivateKey(pem);
  _appPrivateKeyPemFetchedAt = Date.now();
  return _appPrivateKeyPem;
};

const appScope = (appId, installationId, instance) =>
  `${githubAppSecretName(instance)}|${instance ?? 'github.com'}|${appId}|${installationId}`;

const appFetch = (instance, path, options, fetchImpl = fetch) => {
  githubAppSecretName(instance);
  return githubFetch(fetchImpl, `${githubApiBase(instance)}${path}`, options, instance);
};

const appRepositoryPath = (repository, instance) => {
  const parsed = parseGithubRepo(repository);
  if (parsed.instance !== instance)
    throw new Error('GitHub App repository does not match the connection instance');
  return parsed.path;
};

const getInstallationDetails = async (secrets, appId, installationId, instance) => {
  const cacheKey = appScope(appId, installationId, instance);
  const cached = _installationAccountCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < PEM_CACHE_TTL_MS) {
    return cached;
  }
  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(appId, privateKeyPem);
  const res = await appFetch(instance, `/app/installations/${encodeURIComponent(installationId)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'collaborative-ai-dlc',
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.account?.login) {
    throw Object.assign(
      new Error(
        `Failed to resolve installation account (HTTP ${res.status}): ${data.message || 'unknown'}`,
      ),
      {
        code: res.status === 404 ? 'APP_INSTALLATION_UNAVAILABLE' : 'APP_CREDENTIAL_FAILED',
        status: res.status,
      },
    );
  }
  const details = {
    login: data.account.login,
    permissions: data.permissions ?? {},
    fetchedAt: Date.now(),
  };
  _installationAccountCache.set(cacheKey, details);
  return details;
};

const getInstallationAccountLogin = async (secrets, appId, installationId, instance) =>
  (await getInstallationDetails(secrets, appId, installationId, instance)).login;

const githubAppHeaders = (jwt) => ({
  Authorization: `Bearer ${jwt}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'collaborative-ai-dlc',
});

const discoverGitHubInstallation = async ({
  secrets,
  appId,
  repository,
  instance,
  fetchImpl = fetch,
}) => {
  if (!appId || !repository) throw new Error('appId and repository are required');
  const parts = String(appRepositoryPath(repository, instance)).split('/');
  if (parts.length !== 2 || parts.some((part) => !part)) {
    throw new Error(`Invalid GitHub repository "${repository}"`);
  }
  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(appId, privateKeyPem);
  const res = await appFetch(
    instance,
    `/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/installation`,
    { headers: githubAppHeaders(jwt) },
    fetchImpl,
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(
      data.message || `GitHub App is not installed for ${repository} (HTTP ${res.status})`,
    );
  }
  return {
    installationId: String(data.id),
    installationAccount: data.account?.login || parts[0],
  };
};

const getGitHubAppIdentity = async ({ secrets, appId, instance, fetchImpl = fetch }) => {
  if (!appId) throw new Error('appId is required');
  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(appId, privateKeyPem);
  const res = await appFetch(
    instance,
    '/app',
    {
      headers: githubAppHeaders(jwt),
    },
    fetchImpl,
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.slug) {
    throw new Error(data.message || `Failed to resolve GitHub App identity (HTTP ${res.status})`);
  }
  return {
    login: `${data.slug}[bot]`,
    name: data.name || data.slug,
    // GHES does not expose a bot email in GET /app. Let the engine use its
    // neutral committer rather than inventing a GitHub.com identity.
    email: instance ? null : `${data.id}+${data.slug}[bot]@users.noreply.github.com`,
  };
};

// Every installation of the configured App (paginated). Used by repo
// DISCOVERY in the create-space flow: the App path must list candidate
// repositories without any personal OAuth connection.
const listAppInstallationsPage = async ({
  secrets,
  appId,
  instance,
  page = 1,
  fetchImpl = fetch,
}) => {
  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(appId, privateKeyPem);
  const res = await appFetch(
    instance,
    `/app/installations?per_page=100&page=${page}`,
    { headers: githubAppHeaders(jwt) },
    fetchImpl,
  );
  if (!res.ok) throw new ProviderError(res.status, 'Failed to list App installations');
  const data = await res.json();
  if (!Array.isArray(data)) throw new ProviderError(502, 'Invalid App installation list');
  return {
    installations: data.map((i) => ({ installationId: String(i.id) })),
    nextPage: data.length === 100 ? page + 1 : null,
  };
};

const listAppInstallations = async ({ secrets, appId, instance, fetchImpl = fetch }) => {
  if (!appId) throw new Error('appId is required');
  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(appId, privateKeyPem);
  const installations = [];
  let page = 1;
  // Defensive page cap — mirrors listInstallationRepos.
  while (page <= 10) {
    const res = await appFetch(
      instance,
      `/app/installations?per_page=100&page=${page}`,
      { headers: githubAppHeaders(jwt) },
      fetchImpl,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(data)) {
      throw new Error(data.message || `Failed to list App installations (HTTP ${res.status})`);
    }
    installations.push(
      ...data.map((installation) => ({
        installationId: String(installation.id),
        account: installation.account?.login || null,
      })),
    );
    if (data.length < 100) break;
    page += 1;
  }
  return installations;
};

// Metadata-read installation token for repo DISCOVERY (the app-path repo
// picker calls GET /installation/repositories, which must not be repo-scoped
// or GitHub would only return the scoped repos). The deliberate exception to
// getInstallationToken's fail-closed repo requirement: permissions are pinned
// to metadata:read — the least GitHub grants any installation token — so this
// token can list repos and branches but never touch contents.
const getInstallationReadToken = async ({
  secrets,
  appId,
  installationId,
  instance,
  fetchImpl = fetch,
}) => {
  if (!appId || !installationId) {
    throw new Error('appId and installationId are required');
  }
  const cacheKey = `${appScope(appId, installationId, instance)}|__all__|metadata=read`;
  const cached = _installationTokenCache.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > REFRESH_SAFETY_MARGIN_MS) {
    return cached.token;
  }
  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(appId, privateKeyPem);
  const res = await appFetch(
    instance,
    `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    {
      method: 'POST',
      headers: { ...githubAppHeaders(jwt), 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: { metadata: 'read' } }),
    },
    fetchImpl,
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    throw new Error(data.message || `Failed to mint installation read token (HTTP ${res.status})`);
  }
  const expiresAt = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 60 * 60 * 1000;
  _installationTokenCache.set(cacheKey, { token: data.token, expiresAt });
  return data.token;
};

const validateGitHubAppInstallation = async (secrets, appId, installationId, instance) => {
  const details = await getInstallationDetails(secrets, appId, installationId, instance);
  const missingPermissions = permissionShortfalls(
    details.permissions,
    REQUIRED_GITHUB_APP_PERMISSIONS,
  );
  if (missingPermissions.length > 0) {
    throw new Error(
      `GitHub App installation is missing required permissions: ${missingPermissions.join(', ')}`,
    );
  }
  return {
    accountLogin: details.login,
    permissions: details.permissions,
    missingOptionalPermissions: permissionShortfalls(
      details.permissions,
      OPTIONAL_GITHUB_APP_PERMISSIONS,
    ),
  };
};

const getInstallationToken = async ({
  secrets,
  appId,
  installationId,
  instance,
  repositories,
  permissions,
} = {}) => {
  const resolvedAppId = appId;
  const resolvedInstallationId = installationId;
  if (!resolvedAppId || !resolvedInstallationId) {
    throw new Error('appId and installationId are required for GitHub App auth');
  }

  // SECURITY: fail closed — never mint an installation-wide token.
  if (!Array.isArray(repositories) || repositories.filter(Boolean).length === 0) {
    throw new Error('repositories array is required and must not be empty');
  }

  // Normalize: callers pass full owner/repo slugs; we validate the owner below
  // and extract short names for the GitHub mint API.
  const fullSlugs = [
    ...new Set(repositories.filter(Boolean).map((repo) => appRepositoryPath(repo, instance))),
  ];

  // SECURITY: bind to the installation account. Reject any slug whose
  // owner does not match the installation's account login.
  const accountLogin = await getInstallationAccountLogin(
    secrets,
    resolvedAppId,
    resolvedInstallationId,
    instance,
  );
  for (const slug of fullSlugs) {
    const owner = slug.split('/')[0];
    if (!owner || owner.toLowerCase() !== accountLogin.toLowerCase()) {
      throw new Error(
        `Repository "${slug}" owner does not match installation account "${accountLogin}"`,
      );
    }
  }

  const scopedRepos = fullSlugs.map((s) => s.split('/').pop()).toSorted();
  // SECURITY: default down-scoped permissions when caller omits them.
  const resolvedPermissions =
    permissions && Object.keys(permissions).length
      ? permissions
      : { contents: 'write', pull_requests: 'write', workflows: 'write' };
  // Cache key includes the permission set so a token minted for one permission
  // profile is never served to a caller requesting a different one.
  const permKey = Object.entries(resolvedPermissions)
    .map(([k, v]) => `${k}=${v}`)
    .toSorted()
    .join(',');
  const cacheKey = `${appScope(resolvedAppId, resolvedInstallationId, instance)}|${scopedRepos.join(',')}|${permKey}`;

  const cached = _installationTokenCache.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > REFRESH_SAFETY_MARGIN_MS) {
    return cached.token;
  }

  const privateKeyPem = await getAppPrivateKey(secrets, instance);
  const jwt = buildAppJwt(resolvedAppId, privateKeyPem);
  const mintBody = { repositories: scopedRepos, permissions: resolvedPermissions };
  const res = await appFetch(
    instance,
    `/app/installations/${encodeURIComponent(resolvedInstallationId)}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'collaborative-ai-dlc',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(mintBody),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    logger.error('installation token mint failed', {
      httpStatus: res.status,
      message: data.message,
      installationId: resolvedInstallationId,
      scopedRepos,
    });
    throw Object.assign(
      new Error(data.message || `Failed to mint installation token (HTTP ${res.status})`),
      {
        code: res.status === 404 ? 'APP_INSTALLATION_UNAVAILABLE' : 'APP_CREDENTIAL_FAILED',
        status: res.status,
      },
    );
  }

  const expiresAt = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 60 * 60 * 1000;
  _installationTokenCache.set(cacheKey, { token: data.token, expiresAt });
  logger.info('minted installation token', {
    installationId: resolvedInstallationId,
    scopedRepos,
    expiresAt: new Date(expiresAt).toISOString(),
  });
  return data.token;
};

export {
  GIT_TOKEN_PARAM_PATTERN,
  resolveGitToken,
  ensureFreshGitToken,
  getInstallationToken,
  getInstallationReadToken,
  getInstallationAccountLogin,
  discoverGitHubInstallation,
  getGitHubAppIdentity,
  listAppInstallations,
  listAppInstallationsPage,
  validateGitHubAppInstallation,
  REQUIRED_GITHUB_APP_PERMISSIONS,
  OPTIONAL_GITHUB_APP_PERMISSIONS,
  buildAppJwt,
  getAppPrivateKey,
  clearAppAuthCaches,
  REFRESH_SAFETY_MARGIN_MS,
  PEM_CACHE_TTL_MS,
};
export default {
  GIT_TOKEN_PARAM_PATTERN,
  resolveGitToken,
  ensureFreshGitToken,
  getInstallationToken,
  getInstallationReadToken,
  getInstallationAccountLogin,
  discoverGitHubInstallation,
  getGitHubAppIdentity,
  listAppInstallations,
  listAppInstallationsPage,
  validateGitHubAppInstallation,
  REQUIRED_GITHUB_APP_PERMISSIONS,
  OPTIONAL_GITHUB_APP_PERMISSIONS,
  buildAppJwt,
  getAppPrivateKey,
  clearAppAuthCaches,
  REFRESH_SAFETY_MARGIN_MS,
  PEM_CACHE_TTL_MS,
};
