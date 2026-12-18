import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { Logger } from '@aws-lambda-powertools/logger';

// GitLab platform identity (#1210): one GitLab account the platform delivers
// as, per GitLab host, instead of a Space Owner's personal OAuth connection.
// The account is usually a GitLab service account; a group or project access
// token works too. The token lives in an existing Secrets Manager secret the
// operator keeps current, named per host in GITLAB_PLATFORM_IDENTITY_SECRETS:
//   { "gitlab.com": "<secret ARN>", "gitlab.example.com": "<secret ARN>" }
// The secret holds the token itself, or JSON with an `accessToken` or `token`
// field (the shape an external rotation job commonly writes).

const SAAS_HOST = 'gitlab.com';

const logger = new Logger({ persistentKeys: { component: 'gitlab-platform-identity' } });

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

// Faults of the platform identity itself. None of them is a Space Owner's to
// fix, so each message says who can, and none carries provider or AWS text.
const FAULTS = Object.freeze({
  GITLAB_PLATFORM_NOT_CONFIGURED:
    'The GitLab platform identity is not configured for this host. A platform administrator must set it up.',
  GITLAB_PLATFORM_UNAVAILABLE:
    'The GitLab platform identity secret could not be read. A platform administrator must check it.',
  GITLAB_PLATFORM_UNAUTHORIZED:
    "GitLab rejected the platform identity's token. A platform administrator must update its secret.",
  GITLAB_PLATFORM_ACCOUNT_CHANGED:
    'The GitLab platform identity is now a different GitLab account than when this repository was bound. Rebind the repository to deliver as the new account.',
});

export const GITLAB_PLATFORM_FAULT_CODES = Object.freeze(Object.keys(FAULTS));

// Every fault is logged with the same two fields, so an operator can alarm on
// `platformIdentityFault` (for example a CloudWatch metric filter on
// { $.platformIdentityFault = "GITLAB_PLATFORM_UNAUTHORIZED" }).
export const gitlabPlatformFault = (code, instance) => {
  logger.error('GitLab platform identity fault', {
    platformIdentityFault: code,
    gitlabHost: hostKey(instance),
  });
  return Object.assign(new Error(FAULTS[code]), { code });
};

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

// The token for a host, read from the secret every time. Not cached: Git
// operations reach it through the credential broker, which has no 401 retry,
// so a cache would keep serving a revoked token after a rotation. One
// Secrets Manager read per operation is cheap.
export const getGitlabPlatformToken = async (secrets, instance) => {
  const secretId = secretIdFor(instance);
  if (!secretId) throw gitlabPlatformFault('GITLAB_PLATFORM_NOT_CONFIGURED', instance);
  let result;
  try {
    result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  } catch (error) {
    // The AWS message names the role, account and secret ARN: keep it out of
    // responses, and log only its error name.
    logger.error('GitLab platform identity secret read failed', {
      errorName: typeof error?.name === 'string' ? error.name : 'Error',
      gitlabHost: hostKey(instance),
    });
    throw gitlabPlatformFault('GITLAB_PLATFORM_UNAVAILABLE', instance);
  }
  const token = parseToken(result?.SecretString);
  if (!token) throw gitlabPlatformFault('GITLAB_PLATFORM_NOT_CONFIGURED', instance);
  return token;
};

const statusOf = (error) =>
  Number(error?.status ?? error?.statusCode ?? error?.$metadata?.httpStatusCode ?? 0);

// What a provider error from a call made with the platform token means. The
// token is shared by every binding on the host, so:
//   - 401 is the token's fault, not the repository's;
//   - 404 on a repository probe means the identity cannot see the project
//     (GitLab answers 404, not 403, for a private project a token cannot
//     reach), the same as losing access to it.
// Anything else is returned unchanged.
export const platformIdentityError = (error, instance, { repositoryProbe = false } = {}) => {
  if (GITLAB_PLATFORM_FAULT_CODES.includes(error?.code)) return error;
  const status = statusOf(error);
  if (status === 401) return gitlabPlatformFault('GITLAB_PLATFORM_UNAUTHORIZED', instance);
  if (repositoryProbe && status === 404) {
    return Object.assign(
      new Error('The GitLab platform identity no longer has access to this repository'),
      { code: 'INSUFFICIENT_REPOSITORY_ACCESS' },
    );
  }
  return error;
};

// Whether the token now belongs to another GitLab account than the one a
// binding recorded. Bindings from before the account id was recorded compare
// by username.
export const platformAccountChanged = (binding, identity) => {
  if (binding?.actorId != null && identity?.id != null) {
    return String(binding.actorId) !== String(identity.id);
  }
  return Boolean(binding?.actorLogin && identity?.login && binding.actorLogin !== identity.login);
};
