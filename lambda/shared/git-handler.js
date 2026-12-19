import { withRepositoryDiscovery } from './git-providers/repository-discovery.js';
import { missingConnectionScopes } from './git-scopes.js';
// Shared API-Gateway handler for the git-provider connection lambdas
// (lambda/github, lambda/gitlab). Both providers expose the same logical routes
// — OAuth connect/callback, status, repo list, disconnect, branches, tree,
// contents, PR/MR comments — differing only in URL shape and the provider's
// REST mapping (already abstracted in shared/git-providers). This factory holds
// the AWS plumbing (DynamoDB connection rows, SSM token storage, Secrets
// Manager OAuth credentials) once; each lambda passes its provider + a small
// route-shape descriptor that says how to extract a repoId from the path.

import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient, PutParameterCommand, DeleteParameterCommand } from '@aws-sdk/client-ssm';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from './response.js';
import { redactEventForLogging } from './safe-event-logger.js';
import {
  OAUTH_ACCOUNT_MISMATCH_ERROR,
  OAUTH_STATE_USED_ERROR,
  decodeOAuthState,
  getOAuthCredentials,
  createSignedState,
  verifySignedState,
  resolveGitTokenFull,
  getUserId,
} from './git-oauth.js';
import { getGitConnection, putGitConnection, deleteGitConnection } from './git-connection-store.js';
import { consumeOAuthStateNonce, issueOAuthStateNonce } from './oauth-state-store.js';
import { INVALID_PAGE_ERROR, parsePageParam } from './list-page.js';
import {
  invalidateBindingsByCredentialRef,
  oauthCredentialRef,
} from './source-control-bindings.js';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secrets = new SecretsManagerClient({});
const ssm = new SSMClient({});
const logger = new Logger({ persistentKeys: { component: 'git-handler' } });

// Build a handler bound to a single provider.
//
// provider: the shared/git-providers entry (github or gitlab).
// routes: {
//   branches: (path) => repoId | null,       // GET .../branches
//   tree:     (path) => repoId | null,        // GET .../tree
//   contents: (path) => repoId | null,        // GET .../contents
//   comments: (path) => { repoId, prRef } | null, // GET/POST PR/MR comments
// }
// `options.statusDetails(instance)` adds provider-specific, non-secret fields
// to GET /status (GitLab: whether a platform identity is configured).
export const createGitHandler = (provider, routes, instance, options = {}) => {
  const providerLabel = provider.displayName;
  const secretName = () =>
    provider.oauth.secretNameFor
      ? provider.oauth.secretNameFor(instance)
      : process.env[provider.oauth.secretEnvName];
  const redirectUri = () => process.env[provider.oauth.redirectUriEnvName];

  // Resolve the caller's connection row for THIS provider. Backed by the
  // composite-key git-provider-connections table; a user can hold a GitHub and
  // a GitLab connection at once. Connections written before the cutover are
  // lazily migrated out of the legacy single-key table on first read (see
  // git-connection-store). Returns null when this provider isn't connected.
  const getConnection = async (userId) => getGitConnection(ddb, userId, provider.id, instance);

  // Build a provider ctx that refreshes (and persists) the token on 401 when
  // the provider supports it (GitLab). GitHub's oauth has no refreshAccessToken
  // so onRefresh stays undefined and glFetch/ghFetch behave identically.
  const buildCtx = async (item, discovery = {}) => {
    const tokens = await resolveGitTokenFull(ssm, item);
    const ctx = {
      token: tokens.accessToken,
      instance,
      ...discovery,
      discoveryScope: [item.userId, item.parameterName, item.createdAt],
    };
    if (typeof provider.oauth.refreshAccessToken === 'function') {
      ctx.onRefresh = async () => {
        let refreshed;
        try {
          // Valid access tokens do not need the app secret. Resolve it only
          // when refreshing, so ordinary requests do not depend on Secrets Manager.
          const creds = await getOAuthCredentials(secrets, secretName(), providerLabel);
          refreshed = await provider.oauth.refreshAccessToken({
            clientId: creds.client_id,
            ...(creds.tenant && { tenant: creds.tenant }),
            clientSecret: creds.client_secret,
            refreshToken: tokens.refreshToken,
            ...(ctx.fetchImpl && { fetchImpl: ctx.fetchImpl }),
            instance,
            redirectUri: redirectUri(),
          });
        } catch (error) {
          if (error.extra?.scope !== 'credential') throw error;
          await invalidateBindingsByCredentialRef(
            ddb,
            oauthCredentialRef(provider.id, item.userId, instance),
            'oauth_refresh_failed',
          ).catch(() => {});
          throw error;
        }
        await ssm.send(
          new PutParameterCommand({
            Name: item.parameterName,
            Value: JSON.stringify({
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken,
              tokenType: refreshed.tokenType,
              // Record expiry so the construction path (ensureFreshGitToken)
              // can tell whether an API-refreshed token is still valid.
              ...(refreshed.expiresIn
                ? { expiresAt: Date.now() + Number(refreshed.expiresIn) * 1000 }
                : {}),
            }),
            Type: 'SecureString',
            // Bitbucket access/refresh tokens are JWTs (~2800+ chars) that
            // exceed the SSM Standard-tier 4096-char cap. Intelligent-Tiering
            // promotes to Advanced only when needed (no-op for short tokens).
            Tier: 'Intelligent-Tiering',
            Overwrite: true,
          }),
        );
        await putGitConnection(ddb, {
          ...item,
          scope: refreshed.scope ?? item.scope,
          updatedAt: new Date().toISOString(),
        });
        return refreshed.accessToken;
      };
    }
    return ctx;
  };

  // Personal endpoints always resolve the caller's OAuth identity. Project
  // workflows use /projects/{id}/source-control and never reach this path.
  const resolveRouteCtx = async (userId) => {
    const Item = await getConnection(userId);
    return Item ? buildCtx(Item) : null;
  };

  const handleOAuthCallback = async (userId, params, response) => {
    const { code, state } = params || {};
    if (!code) return response(400, { error: 'Missing code parameter' });
    if (!state) return response(400, { error: 'Missing state parameter' });

    const { client_id, client_secret, tenant } = await getOAuthCredentials(
      secrets,
      secretName(),
      providerLabel,
    );
    const statePayload = verifySignedState(decodeOAuthState(state), client_secret);
    if (!statePayload || !statePayload.userId || statePayload.instance !== instance) {
      return response(400, { error: 'Invalid or tampered state parameter' });
    }
    // A state is presented once: the first presentation uses it up, also when
    // the checks below then refuse it. The same state gets no second code
    // redeemed, for the account that started the authorization either. This
    // is about the state only; a code is not tied to the state it came with.
    if (!(await consumeOAuthStateNonce(ddb, statePayload.nonce))) {
      return response(400, { error: OAUTH_STATE_USED_ERROR });
    }
    // The state names the account that asked for the authorize URL, but the
    // person who approves at the provider can be somebody else: an authorize
    // URL can be passed on. The grant belongs to whoever approved it, so it is
    // stored only when that person is signed in as the account in the state.
    // Checked before the exchange, so a foreign code is never redeemed.
    if (statePayload.userId !== userId) {
      return response(403, { error: OAUTH_ACCOUNT_MISMATCH_ERROR });
    }
    if (Date.now() - statePayload.ts > 10 * 60 * 1000) {
      return response(400, { error: 'OAuth state expired, please try again' });
    }

    const tokens = await provider.oauth.exchangeCode({
      clientId: client_id,
      ...(tenant && { tenant }),
      clientSecret: client_secret,
      code,
      instance,
      redirectUri: redirectUri(),
    });

    // Per-provider SSM token path. The 5th `provider.id` segment keeps a
    // user's GitHub and GitLab tokens from colliding (both used to write to
    // /PREFIX/userId). Legacy connections kept the 4-segment path; their
    // parameterName is read from the stored row, so they remain valid.
    const slot = instance
      ? `${provider.id}-${createHash('sha256').update(instance).digest('hex')}`
      : provider.id;
    const parameterName = `/${process.env.GIT_TOKEN_SSM_PREFIX}/${statePayload.userId}/${slot}`;
    // GitLab stores a refresh token (+ expiry so the construction path can
    // refresh just-in-time); GitHub does not. Match each provider's
    // historical SSM value shape (key order matters for existing assertions).
    const ssmValue = tokens.refreshToken
      ? {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenType: tokens.tokenType,
          ...(tokens.expiresIn ? { expiresAt: Date.now() + Number(tokens.expiresIn) * 1000 } : {}),
        }
      : { accessToken: tokens.accessToken, tokenType: tokens.tokenType };
    await ssm.send(
      new PutParameterCommand({
        Name: parameterName,
        Value: JSON.stringify(ssmValue),
        Type: 'SecureString',
        // Bitbucket access/refresh tokens are JWTs (~2800+ chars) that
        // exceed the SSM Standard-tier 4096-char cap. Intelligent-Tiering
        // promotes to Advanced only when needed (no-op for short tokens).
        Tier: 'Intelligent-Tiering',
        Overwrite: true,
      }),
    );
    // Commit-attribution identity ("on behalf of": author = user,
    // committer = engine). Best-effort — a failed /user lookup must never
    // break the connect flow; the orchestrator lazily backfills later.
    let authorFields = {};
    if (typeof provider.getAuthenticatedUser === 'function') {
      try {
        const user = await provider.getAuthenticatedUser({
          token: tokens.accessToken,
          instance,
        });
        authorFields = {
          githubLogin: user.login,
          authorName: user.authorName,
          authorEmail: user.authorEmail,
        };
      } catch (e) {
        logger.error(`Failed to fetch ${providerLabel} user for attribution`, e);
      }
    }
    await putGitConnection(ddb, {
      userId: statePayload.userId,
      provider: provider.id,
      ...(instance ? { instance } : {}),
      parameterName,
      scope: tokens.scope,
      createdAt: new Date().toISOString(),
      ...authorFields,
    });
    return response(200, { success: true, ...(instance ? { instance } : {}) });
  };

  const handleConnectionStatus = async (userId, response) => {
    const instances = provider.listInstances?.() ?? [];
    const statusDetails = {
      ...(instances.length ? { instances } : {}),
      ...options.statusDetails?.(instance),
    };
    try {
      await getOAuthCredentials(secrets, secretName(), providerLabel);
    } catch (error) {
      if (error.errorCode !== 'OAUTH_NOT_CONFIGURED') throw error;
      return response(200, {
        connected: false,
        configured: false,
        provider: provider.id,
        ...statusDetails,
      });
    }
    const Item = await getConnection(userId);
    const missingScopes = missingConnectionScopes(Item?.scope, provider.oauth, instance);
    if (Item && missingScopes.length > 0) {
      await invalidateBindingsByCredentialRef(
        ddb,
        oauthCredentialRef(provider.id, userId, instance),
        'oauth_scopes_missing',
      ).catch(() => {});
      return response(200, {
        connected: false,
        provider: Item.provider,
        ...statusDetails,
        reauthorizationRequired: true,
        missingScopes,
      });
    }
    return response(200, { connected: !!Item, provider: Item?.provider, ...statusDetails });
  };

  const handleAuthorize = async (userId, response) => {
    const { client_id, client_secret, tenant } = await getOAuthCredentials(
      secrets,
      secretName(),
      providerLabel,
    );
    const nonce = await issueOAuthStateNonce(ddb);
    const state = createSignedState({ userId, ts: Date.now(), instance, nonce }, client_secret);
    const url = provider.oauth.buildAuthorizeUrl({
      clientId: client_id,
      ...(tenant && { tenant }),
      redirectUri: redirectUri(),
      state,
      instance,
    });
    return response(200, { url });
  };

  // pagination=cursor opts into resumable discovery. Legacy requests below
  // retain their response shape and limits.
  // GET /{provider}/repos[?q=search][&page=N] — providers that support
  // server-side search (GitLab) filter by q; the others ignore it. With page,
  // one provider page comes back as { repos, nextPage }; a provider that lists
  // everything in one call answers with nextPage null.
  const handleListRepos = async (userId, queryStringParameters, response) => {
    if (queryStringParameters?.pagination === 'cursor') {
      return withRepositoryDiscovery(
        async (discovery) => {
          const item = await getConnection(userId);
          if (!item) return response(400, { error: `${providerLabel} not connected` });
          const ctx = await buildCtx(item, discovery);
          return response(
            200,
            await provider.listReposProgressive(ctx, {
              cursor: queryStringParameters.cursor,
              search: queryStringParameters.q,
            }),
          );
        },
        { githubOrigin: provider.id === 'github' && instance ? `https://${instance}` : undefined },
      );
    }
    const page = parsePageParam(queryStringParameters?.page);
    if (page === null) return response(400, { error: INVALID_PAGE_ERROR });
    const ctx = await resolveRouteCtx(userId);
    if (!ctx) return response(400, { error: `${providerLabel} not connected` });
    if (page !== undefined && provider.listReposPage) {
      return response(200, await provider.listReposPage(ctx, page));
    }
    if (routes.repositoryMetadata && queryStringParameters?.metadataFor) {
      return response(200, await routes.repositoryMetadata(ctx, queryStringParameters.metadataFor));
    }
    const repos = await provider.listRepos(ctx, { search: queryStringParameters?.q });
    return response(200, page === undefined ? repos : { repos, nextPage: null });
  };

  const handleDisconnect = async (userId, response) => {
    const Item = await getConnection(userId);
    // getConnection scopes by provider, so a null Item means "nothing of
    // ours to disconnect".
    if (!Item) return response(200, { success: true });
    if (Item.parameterName) {
      try {
        await ssm.send(new DeleteParameterCommand({ Name: Item.parameterName }));
      } catch (e) {
        logger.error('Failed to delete git token parameter', e);
      }
    }
    // Delete from BOTH the new and legacy tables so a stale legacy row
    // can't resurrect this connection via migrate-on-read.
    await deleteGitConnection(ddb, userId, provider.id, instance);
    await invalidateBindingsByCredentialRef(
      ddb,
      oauthCredentialRef(provider.id, userId, instance),
      'oauth_disconnected',
      { actor: userId },
    );
    return response(200, { success: true });
  };

  const handleListBranches = async (userId, branchRepo, response) => {
    const ctx = await resolveRouteCtx(userId);
    if (!ctx) return response(400, { error: `${providerLabel} not connected` });
    const branches = await provider.listBranches(ctx, branchRepo);
    // Best-effort: also surface the repo's actual default branch so a
    // base-branch picker can preselect it instead of assuming `main`.
    // Never fail the request over this — the picker just falls back to
    // showing no preselection.
    const defaultBranch = await provider.getDefaultBranch(ctx, branchRepo).catch(() => null);
    return response(200, defaultBranch ? { branches, defaultBranch } : { branches });
  };

  const handleTree = async (userId, treeRepo, queryStringParameters, response) => {
    const ctx = await resolveRouteCtx(userId);
    if (!ctx) return response(400, { error: `${providerLabel} not connected` });
    const branch = queryStringParameters?.branch || 'main';
    const tree = await provider.getTree(ctx, treeRepo, branch);
    return response(200, { tree });
  };

  const handleFileContents = async (userId, contentsRepo, queryStringParameters, response) => {
    const filePath = queryStringParameters?.path;
    if (!filePath) return response(400, { error: 'Missing path parameter' });
    const ctx = await resolveRouteCtx(userId);
    if (!ctx) return response(400, { error: `${providerLabel} not connected` });
    const branch = queryStringParameters?.branch || 'main';
    const file = await provider.getFileContents(ctx, contentsRepo, filePath, branch);
    return response(200, file);
  };

  const handleListComments = async (userId, commentRef, response) => {
    const ctx = await resolveRouteCtx(userId);
    if (!ctx) return response(400, { error: `${providerLabel} not connected` });
    const comments = await provider.listPRComments(ctx, commentRef.repoId, commentRef.prRef);
    return response(200, { comments });
  };

  const handleAddComment = async (userId, commentRef, body, response) => {
    const ctx = await resolveRouteCtx(userId);
    if (!ctx) return response(400, { error: `${providerLabel} not connected` });
    const data = JSON.parse(body || '{}');
    if (!data.body) return response(400, { error: 'Comment body is required' });
    const created = await provider.addPRComment(ctx, commentRef.repoId, commentRef.prRef, {
      body: data.body,
      path: data.path,
      line: data.line,
      side: data.side,
    });
    return response(201, created);
  };

  return async (event) => {
    const response = buildResponse(event, { methods: 'GET,POST,DELETE,OPTIONS' });
    logger.info('Request', { event: redactEventForLogging(event) });

    if (event.httpMethod === 'OPTIONS') return response(200, {});

    const { httpMethod, path, queryStringParameters, body } = event;

    try {
      const userId = getUserId(event);
      if (!userId) return response(401, { error: 'Unauthorized' });

      // The provider redirects the browser to the application's callback
      // page, and that page calls this route with the session of whoever is
      // signed in. The callback compares that caller with the signed state.
      if (httpMethod === 'GET' && path.endsWith('/callback')) {
        return await handleOAuthCallback(userId, queryStringParameters, response);
      }
      // Only a dedicated API Gateway callback resource accepts an OAuth form.
      if (httpMethod === 'POST' && event.resource?.endsWith('/callback')) {
        return await handleOAuthCallback(
          userId,
          Object.fromEntries(new URLSearchParams(body)),
          response,
        );
      }

      if (httpMethod === 'GET' && path.endsWith('/auth')) {
        return await handleAuthorize(userId, response);
      }

      if (httpMethod === 'GET' && path.endsWith('/status')) {
        return await handleConnectionStatus(userId, response);
      }

      if (httpMethod === 'GET' && path.endsWith('/repos')) {
        return await handleListRepos(userId, queryStringParameters, response);
      }

      if (httpMethod === 'DELETE' && path.endsWith('/disconnect')) {
        return await handleDisconnect(userId, response);
      }

      const branchRepo = routes.branches?.(path, queryStringParameters);
      if (httpMethod === 'GET' && branchRepo) {
        return await handleListBranches(userId, branchRepo, response);
      }

      const treeRepo = routes.tree?.(path, queryStringParameters);
      if (httpMethod === 'GET' && treeRepo) {
        return await handleTree(userId, treeRepo, queryStringParameters, response);
      }

      const contentsRepo = routes.contents?.(path, queryStringParameters);
      if (httpMethod === 'GET' && contentsRepo) {
        return await handleFileContents(userId, contentsRepo, queryStringParameters, response);
      }

      const commentRef = routes.comments?.(path, queryStringParameters);
      if (httpMethod === 'GET' && commentRef) {
        return await handleListComments(userId, commentRef, response);
      }
      if (httpMethod === 'POST' && commentRef) {
        return await handleAddComment(userId, commentRef, body, response);
      }

      return response(404, { error: 'Not found' });
    } catch (err) {
      logger.error('Error', err);
      if (err.status && err.name === 'ProviderError') {
        return response(err.status, { error: err.message, ...err.extra });
      }
      if (err.statusCode) {
        return response(err.statusCode, { error: err.message, code: err.errorCode });
      }
      return response(500, { error: 'Internal server error' });
    }
  };
};
