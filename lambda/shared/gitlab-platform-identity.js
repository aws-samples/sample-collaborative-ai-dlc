import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

// GitLab platform identity (#1210): one GitLab account the platform delivers
// as, per GitLab host, instead of a Space Owner's personal OAuth connection.
// The account is usually a GitLab service account; a group or project access
// token works too. The token lives in an existing Secrets Manager secret the
// operator keeps current, named per host in GITLAB_PLATFORM_IDENTITY_SECRETS:
//   { "gitlab.com": "<secret ARN>", "gitlab.example.com": "<secret ARN>" }
// The secret holds the token itself, or JSON with an `accessToken` or `token`
// field (the shape an external rotation job commonly writes).

const SAAS_HOST = 'gitlab.com';
const TOKEN_CACHE_MS = 5 * 60 * 1000;

export const GITLAB_PLATFORM_AUTH_TYPE = 'gitlab-platform';

const hostKey = (instance) => instance ?? SAAS_HOST;

const registry = () => {
  try {
    const parsed = JSON.parse(process.env.GITLAB_PLATFORM_IDENTITY_SECRETS || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const secretIdFor = (instance) => {
  const entries = registry();
  const key = hostKey(instance);
  return Object.hasOwn(entries, key) && typeof entries[key] === 'string' && entries[key]
    ? entries[key]
    : null;
};

export const gitlabPlatformIdentityConfigured = (instance) => secretIdFor(instance) !== null;

// The auth type a new GitLab binding preselects on this deployment. Anything
// but the platform identity, or a platform identity this host lacks, keeps
// personal OAuth as the default.
export const defaultGitlabAuthType = (instance) =>
  process.env.GITLAB_DEFAULT_AUTH_TYPE === GITLAB_PLATFORM_AUTH_TYPE &&
  gitlabPlatformIdentityConfigured(instance)
    ? GITLAB_PLATFORM_AUTH_TYPE
    : 'gitlab-oauth';

// What GET /gitlab/status reports about the platform identity for a host.
export const gitlabPlatformIdentityStatus = (instance) => ({
  configured: gitlabPlatformIdentityConfigured(instance),
  defaultAuthType: defaultGitlabAuthType(instance),
});

// Bindings name the host's identity, not the token value: rotating the secret
// keeps every binding, and one ref covers every binding on the host.
export const gitlabPlatformCredentialRef = (instance) =>
  `${GITLAB_PLATFORM_AUTH_TYPE}#${hostKey(instance)}`;

const notConfigured = () =>
  Object.assign(new Error('The GitLab platform identity is not configured for this host'), {
    code: 'GITLAB_PLATFORM_NOT_CONFIGURED',
  });

const parseToken = (secretString) => {
  const raw = String(secretString ?? '').trim();
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const token = parsed?.accessToken ?? parsed?.token;
      return typeof token === 'string' ? token.trim() : '';
    } catch {
      return '';
    }
  }
  return raw;
};

const cache = new Map();

// The token for a host. Cached briefly per container, so a run does not read
// the secret on every git operation; `fresh` skips the cache, which is how a
// 401 after a rotation picks up the new token.
export const getGitlabPlatformToken = async (
  secrets,
  instance,
  { fresh = false, now = Date.now() } = {},
) => {
  const secretId = secretIdFor(instance);
  if (!secretId) throw notConfigured();
  const cached = cache.get(secretId);
  if (!fresh && cached && cached.expiresAt > now) return cached.token;
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  const token = parseToken(result?.SecretString);
  if (!token) {
    cache.delete(secretId);
    throw Object.assign(new Error('The GitLab platform identity secret holds no token'), {
      code: 'GITLAB_PLATFORM_NOT_CONFIGURED',
    });
  }
  cache.set(secretId, { token, expiresAt: now + TOKEN_CACHE_MS });
  return token;
};

export const resetGitlabPlatformTokenCache = () => cache.clear();
