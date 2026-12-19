import crypto from 'crypto';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand } from '@aws-sdk/client-ssm';

// Matches the git-token SSM parameter path. Legacy connections used a
// 4-segment path (/PREFIX/env/git-token/userId); per-provider connections add a
// 5th provider segment (/PREFIX/env/git-token/userId/provider). Both are valid:
// migrated rows keep their original 4-segment parameterName.
const GIT_TOKEN_PARAM_PATTERN = /^\/[\w-]+\/[\w-]+\/[\w-]+\/[\w-]+(\/[\w-]+)?$/;

/**
 * Validates an SSM parameter name against the expected pattern.
 * @param {string} parameterName
 */
const validateParamName = (parameterName) => {
  if (!GIT_TOKEN_PARAM_PATTERN.test(parameterName)) {
    throw new Error('Invalid SSM parameter name format');
  }
};

/**
 * Fetches OAuth credentials from Secrets Manager.
 *
 * @param {import('@aws-sdk/client-secrets-manager').SecretsManagerClient} secretsClient
 * @param {string} secretName - The Secrets Manager secret name (env var)
 * @param {string} providerLabel - Human-readable provider name for error messages (e.g. "GitHub", "GitLab")
 * @returns {Promise<{ client_id: string, client_secret: string }>}
 */
const getOAuthCredentials = async (secretsClient, secretName, providerLabel) => {
  class OAuthNotConfiguredError extends Error {
    constructor() {
      super(
        `${providerLabel} OAuth is not configured on this environment. Ask a platform administrator to configure it in Platform Admin → Source Control.`,
      );
      this.name = 'OAuthNotConfiguredError';
      this.statusCode = 503;
      this.errorCode = 'OAUTH_NOT_CONFIGURED';
    }
  }

  if (!secretName) throw new OAuthNotConfiguredError();

  let result;
  try {
    result = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretName }));
  } catch (e) {
    if (e.name === 'ResourceNotFoundException') {
      throw new OAuthNotConfiguredError();
    }
    throw e;
  }
  if (!result.SecretString) {
    throw new OAuthNotConfiguredError();
  }
  let parsed;
  try {
    parsed = JSON.parse(result.SecretString);
  } catch {
    throw new OAuthNotConfiguredError();
  }
  const { client_id, client_secret } = parsed || {};
  if (
    typeof client_id !== 'string' ||
    !client_id ||
    typeof client_secret !== 'string' ||
    !client_secret
  ) {
    throw new OAuthNotConfiguredError();
  }
  return { client_id, client_secret, ...(parsed.tenant && { tenant: parsed.tenant }) };
};

// Answer of an OAuth callback whose signed state names another account than
// the signed-in caller. Shared by the Git providers and the Jira Cloud tracker.
const OAUTH_ACCOUNT_MISMATCH_ERROR =
  'This authorization was started by another account. Start the connection again.';

// Answer of an OAuth callback whose state was presented before, was issued
// before states were single-use, or was never presented in time.
const OAUTH_STATE_USED_ERROR =
  'This authorization was already used or has expired. Start the connection again.';

/**
 * The state as the provider returned it. API Gateway decodes the query string,
 * so a valid state passes through unchanged; one that still carries a stray
 * percent sign is malformed and reads as no state at all.
 * @param {unknown} state
 * @returns {string|null}
 */
const decodeOAuthState = (state) => {
  if (typeof state !== 'string') return null;
  try {
    return decodeURIComponent(state);
  } catch {
    return null;
  }
};

/**
 * Create the HMAC-signed state parameter of an OAuth authorize URL. The
 * signature proves that the platform issued the state for `payload.userId`;
 * it does not prove who comes back with it. The callback must compare
 * `userId` with its authenticated caller.
 * @param {object} payload
 * @param {string} secret
 * @returns {string}
 */
const createSignedState = (payload, secret) => {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64');
  const hmac = crypto.createHmac('sha256', secret).update(data).digest('hex');
  return `${data}.${hmac}`;
};

/**
 * Verify and decode HMAC-signed state parameter.
 * @param {string|null} state
 * @param {string} secret
 * @returns {object|null} null for a state the platform did not sign, whatever its shape
 */
const verifySignedState = (state, secret) => {
  if (typeof state !== 'string') return null;
  const parts = state.split('.');
  if (parts.length !== 2) return null;
  const [data, signature] = parts;
  const provided = Buffer.from(signature, 'hex');
  const expected = crypto.createHmac('sha256', secret).update(data).digest();
  // timingSafeEqual throws for buffers of different lengths, and a signature
  // that is too short, too long or not hexadecimal decodes to another length.
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }
  return JSON.parse(Buffer.from(data, 'base64').toString());
};

/**
 * Resolve a git access token from SSM via the DynamoDB connection item.
 * Returns the full parsed SSM value (may include refreshToken for GitLab).
 *
 * @param {import('@aws-sdk/client-ssm').SSMClient} ssmClient
 * @param {{ parameterName?: string }} item - DynamoDB connection item
 * @returns {Promise<{ accessToken: string, refreshToken?: string }>}
 */
const resolveGitTokenFull = async (ssmClient, item) => {
  if (item?.parameterName) {
    validateParamName(item.parameterName);
    const param = await ssmClient.send(
      new GetParameterCommand({ Name: item.parameterName, WithDecryption: true }),
    );
    return JSON.parse(param.Parameter.Value);
  }
  throw new Error('No SSM parameter name set');
};

/**
 * Extract the user ID from an API Gateway proxy event.
 * @param {object} event
 * @returns {string|undefined}
 */
const getUserId = (event) => {
  return event.requestContext?.authorizer?.claims?.sub;
};

export {
  GIT_TOKEN_PARAM_PATTERN,
  OAUTH_ACCOUNT_MISMATCH_ERROR,
  OAUTH_STATE_USED_ERROR,
  decodeOAuthState,
  validateParamName,
  getOAuthCredentials,
  createSignedState,
  verifySignedState,
  resolveGitTokenFull,
  getUserId,
};
export default {
  GIT_TOKEN_PARAM_PATTERN,
  OAUTH_ACCOUNT_MISMATCH_ERROR,
  OAUTH_STATE_USED_ERROR,
  decodeOAuthState,
  validateParamName,
  getOAuthCredentials,
  createSignedState,
  verifySignedState,
  resolveGitTokenFull,
  getUserId,
};
