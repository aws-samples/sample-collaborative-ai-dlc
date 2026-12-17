import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { normalizeCredentialLease } from '../agent-credential-lease.js';
import { PlatformError, requireIdentifier } from './contracts.js';

const hash = (text) => createHash('sha256').update(text).digest('base64url');
const reconnect = () =>
  new PlatformError(
    'COPILOT_RECONNECT_REQUIRED',
    'Reconnect your own Copilot account; no other credential will be selected',
    403,
  );
const publicBinding = (connection) => ({
  version: 1,
  provider: 'copilot',
  source: 'user',
  userId: connection.userId,
  connectionId: connection.connectionId,
  revision: connection.bindingRevision ?? connection.revision,
  githubUserId: connection.githubUserId,
  oauthClientId: connection.oauthClientId,
});

/**
 * Per-user GitHub OAuth is independent of Entra and source-control OAuth.
 * Only an explicit application-owned OAuth client is accepted. No ambient
 * CLI sign-in, repository token, installation token or service account.
 */
export function createCopilotAuthorization({
  clientId,
  clientSecretReference,
  redirectUri,
  repository,
  secrets,
  fetcher = fetch,
  now = Date.now,
  authorizeInvocation,
}) {
  requireIdentifier(clientId, 'Copilot OAuth clientId');
  const redirect = new URL(redirectUri);
  if (
    redirect.protocol !== 'https:' ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash ||
    !clientSecretReference ||
    !repository ||
    !secrets
  )
    throw new PlatformError(
      'COPILOT_CONFIGURATION_REQUIRED',
      'An application-owned OAuth client, pinned secret and HTTPS callback are required',
    );
  const request = async (url, options) => {
    let response;
    try {
      response = await fetcher(url, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new PlatformError(
        'COPILOT_AUTH_UNAVAILABLE',
        'GitHub authorization could not be completed; start a new authorization',
        502,
      );
    }
    if (!response.ok)
      throw new PlatformError(
        'COPILOT_AUTH_REFUSED',
        `GitHub refused authorization (${response.status})`,
        403,
      );
    try {
      const value = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      throw new PlatformError(
        'COPILOT_AUTH_RESPONSE_INVALID',
        'GitHub returned an invalid authorization response',
        502,
      );
    }
  };
  return {
    async status(userId) {
      const current = await repository.get(requireIdentifier(userId, 'userId'));
      if (!current) return { status: 'not-connected', revision: 0 };
      if (!['connected', 'revoked'].includes(current.status))
        throw new PlatformError(
          'COPILOT_AUTH_STATE_INVALID',
          'Stored Copilot authorization state is unsupported',
          503,
        );
      return {
        status:
          current.status === 'revoked'
            ? 'revoked'
            : current.expiresAt && current.expiresAt <= now()
              ? 'reconnect-required'
              : 'connected',
        revision: current.revision,
        ...(current.githubUserId ? { githubUserId: current.githubUserId } : {}),
      };
    },
    async begin(userId) {
      requireIdentifier(userId, 'userId');
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const verifierReference = await secrets.put(`copilot-consent-${randomUUID()}`, verifier, {
        expiresAt: now() + 10 * 60_000,
      });
      const previous = await repository.get(userId);
      try {
        await repository.begin({
          stateHash: hash(state),
          userId,
          expiresAt: now() + 10 * 60_000,
          verifierReference,
          previousRevision: previous?.revision ?? 0,
        });
      } catch (error) {
        if (error.code === 'USER_DELETING') await secrets.discard(verifierReference);
        throw error;
      }
      const url = new URL('https://github.com/login/oauth/authorize');
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'read:user',
        state,
        code_challenge: hash(verifier),
        code_challenge_method: 'S256',
      }).toString();
      return { authorizationUrl: url.href };
    },
    async complete(userId, { code, state }) {
      requireIdentifier(userId, 'userId');
      if (
        !/^[A-Za-z0-9_-]{43}$/.test(state ?? '') ||
        typeof code !== 'string' ||
        !code ||
        code.length > 512
      )
        throw new PlatformError('INVALID_OAUTH_CALLBACK', 'Invalid authorization callback');
      const consent = await repository.consume({ stateHash: hash(state), userId });
      const clientSecret = await secrets.get(clientSecretReference);
      const verifier = await secrets.get(consent.verifierReference);
      const token = await request('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      if (
        token.error ||
        token.token_type?.toLowerCase() !== 'bearer' ||
        !/^(gho_|ghu_)[A-Za-z0-9_]+$/.test(token.access_token ?? '')
      )
        throw new PlatformError(
          'COPILOT_AUTH_REFUSED',
          'GitHub did not return a supported user authorization token',
          403,
        );
      const account = await request('https://api.github.com/user', {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token.access_token}`,
        },
      });
      if (!Number.isSafeInteger(account.id) || account.id <= 0 || account.type !== 'User')
        throw new PlatformError(
          'COPILOT_USER_REQUIRED',
          'Copilot must be authorized by an individual GitHub user',
          403,
        );
      const expiresAt =
        token.expires_in === undefined
          ? null
          : Number.isSafeInteger(token.expires_in) && token.expires_in > 0
            ? now() + token.expires_in * 1000
            : NaN;
      if (Number.isNaN(expiresAt))
        throw new PlatformError(
          'INVALID_TOKEN_EXPIRY',
          'GitHub returned an invalid authorization lifetime',
          502,
        );
      const connectionId = randomUUID();
      // Refresh tokens are intentionally not persisted until rotating-refresh
      // recovery is implemented. Expired/ambiguous authorization requires consent.
      const secretReference = await secrets.put(
        `copilot-user-${connectionId}`,
        token.access_token,
        expiresAt ? { expiresAt } : {},
      );
      try {
        const connected = await repository.connect({
          userId,
          expectedRevision: consent.previousRevision,
          connection: {
            connectionId,
            githubUserId: String(account.id),
            oauthClientId: clientId,
            secretReference,
            expiresAt,
            status: 'connected',
          },
        });
        return publicBinding(connected);
      } catch (error) {
        // A lost commit response must not disable a secret the committed row uses.
        let committed;
        try {
          committed = await repository.get(userId);
        } catch (readError) {
          throw new AggregateError(
            [error, readError],
            'Authorization outcome is uncertain; pinned secret retained',
          );
        }
        if (
          committed?.status === 'connected' &&
          committed.secretReference?.name === secretReference.name &&
          committed.secretReference?.version === secretReference.version
        )
          return publicBinding(committed);
        if (error.name === 'ConditionalCheckFailedException' || error.code === 'USER_DELETING')
          await secrets.discard(secretReference);
        throw error;
      }
    },
    async binding(userId) {
      const current = await repository.get(requireIdentifier(userId, 'userId'));
      if (
        !current ||
        current.status !== 'connected' ||
        (current.expiresAt && current.expiresAt <= now())
      )
        throw reconnect();
      return publicBinding(current);
    },
    async lease(invocationGrant) {
      if (typeof authorizeInvocation !== 'function')
        throw new PlatformError(
          'COPILOT_BROKER_NOT_CONFIGURED',
          'Verified invocation authorization is required',
          503,
        );
      const {
        binding,
        userId: authorizedUserId,
        expiresAt: authorizationExpiresAt,
      } = await authorizeInvocation(invocationGrant);
      if (
        !binding ||
        binding.version !== 1 ||
        binding.provider !== 'copilot' ||
        binding.source !== 'user' ||
        binding.userId !== authorizedUserId ||
        typeof binding.oauthClientId !== 'string' ||
        !Number.isSafeInteger(authorizationExpiresAt) ||
        authorizationExpiresAt <= now()
      )
        throw reconnect();
      const current = await repository.get(binding.userId);
      if (
        !current ||
        current.status !== 'connected' ||
        Object.entries(publicBinding(current)).some(([name, value]) => binding[name] !== value) ||
        (current.expiresAt && current.expiresAt <= now())
      )
        throw reconnect();
      const token = await secrets.get(current.secretReference);
      const latest = await repository.get(binding.userId);
      if (!latest || latest.status !== 'connected' || latest.revision !== current.revision)
        throw reconnect();
      if (!/^(gho_|ghu_)[A-Za-z0-9_]+$/.test(token)) throw reconnect();
      const expiresAt = Math.min(
        now() + 300_000,
        authorizationExpiresAt,
        current.expiresAt ?? Infinity,
      );
      if (expiresAt <= now()) throw reconnect();
      return normalizeCredentialLease({
        version: 1,
        material: { type: 'github-user-token', value: token },
        expiresAt,
        authorizationExpiresAt,
      });
    },
    async revoke(userId, expectedRevision) {
      await repository.revoke({ userId: requireIdentifier(userId, 'userId'), expectedRevision });
    },
  };
}
