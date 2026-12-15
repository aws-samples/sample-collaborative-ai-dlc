import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultGitlabAuthType,
  getGitlabPlatformToken,
  gitlabPlatformCredentialRef,
  gitlabPlatformIdentityConfigured,
  gitlabPlatformIdentityStatus,
  platformAccountChanged,
  platformIdentityError,
} from '../gitlab-platform-identity.js';

const SAAS_ARN = 'arn:aws:secretsmanager:us-east-1:111122223333:secret:gitlab-platform-saas';
const HOST_ARN = 'arn:aws:secretsmanager:us-east-1:111122223333:secret:gitlab-platform-host';

const secretsReturning = (...values) => {
  const send = vi.fn();
  for (const value of values) send.mockResolvedValueOnce({ SecretString: value });
  return { send };
};

describe('GitLab platform identity configuration', () => {
  beforeEach(() => {
    vi.stubEnv(
      'GITLAB_PLATFORM_IDENTITY_SECRETS',
      JSON.stringify({ 'gitlab.com': SAAS_ARN, 'gitlab.example.com': HOST_ARN }),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is configured per host, with gitlab.com for repositories without an instance', () => {
    expect(gitlabPlatformIdentityConfigured(undefined)).toBe(true);
    expect(gitlabPlatformIdentityConfigured('gitlab.example.com')).toBe(true);
    expect(gitlabPlatformIdentityConfigured('other.example.com')).toBe(false);
  });

  it('is off when the setting is missing or malformed', () => {
    vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', '');
    expect(gitlabPlatformIdentityConfigured(undefined)).toBe(false);
    vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', '{not json');
    expect(gitlabPlatformIdentityConfigured(undefined)).toBe(false);
    vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', '["gitlab.com"]');
    expect(gitlabPlatformIdentityConfigured(undefined)).toBe(false);
  });

  it('defaults new bindings to the platform identity only where the host has one', () => {
    expect(defaultGitlabAuthType(undefined)).toBe('gitlab-oauth');
    vi.stubEnv('GITLAB_DEFAULT_AUTH_TYPE', 'gitlab-platform');
    expect(defaultGitlabAuthType(undefined)).toBe('gitlab-platform');
    expect(defaultGitlabAuthType('other.example.com')).toBe('gitlab-oauth');
    expect(gitlabPlatformIdentityStatus('other.example.com')).toEqual({
      configured: false,
      defaultAuthType: 'gitlab-oauth',
    });
  });

  it('names the host, not the token, in the credential reference', () => {
    expect(gitlabPlatformCredentialRef(undefined)).toBe('gitlab-platform#gitlab.com');
    expect(gitlabPlatformCredentialRef('gitlab.example.com')).toBe(
      'gitlab-platform#gitlab.example.com',
    );
  });
});

describe('getGitlabPlatformToken', () => {
  beforeEach(() => {
    vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', JSON.stringify({ 'gitlab.com': SAAS_ARN }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('reads a plain token, or the accessToken or token field of a JSON secret', async () => {
    expect(await getGitlabPlatformToken(secretsReturning(' plain-token \n'), undefined)).toBe(
      'plain-token',
    );
    const json = secretsReturning(JSON.stringify({ username: 'bot', accessToken: 'json-token' }));
    expect(await getGitlabPlatformToken(json, undefined)).toBe('json-token');
    expect(json.send.mock.calls[0][0].input).toEqual({ SecretId: SAAS_ARN });
    const alt = secretsReturning(JSON.stringify({ token: 'alt-token' }));
    expect(await getGitlabPlatformToken(alt, undefined)).toBe('alt-token');
  });

  it('reads the secret on every call, so a rotation shows at once', async () => {
    const secrets = secretsReturning('first', 'second');
    expect(await getGitlabPlatformToken(secrets, undefined)).toBe('first');
    expect(await getGitlabPlatformToken(secrets, undefined)).toBe('second');
    expect(secrets.send).toHaveBeenCalledTimes(2);
  });

  it('turns a failed secret read into a fixed message with no AWS details', async () => {
    const secrets = {
      send: vi.fn().mockRejectedValue(
        Object.assign(new Error(`not authorized to perform GetSecretValue on ${SAAS_ARN}`), {
          name: 'AccessDeniedException',
        }),
      ),
    };
    const error = await getGitlabPlatformToken(secrets, undefined).catch((e) => e);
    expect(error.code).toBe('GITLAB_PLATFORM_UNAVAILABLE');
    expect(error.message).not.toContain('arn:');
  });

  it('refuses an unconfigured host and an empty secret', async () => {
    const secrets = secretsReturning('', JSON.stringify({ username: 'bot' }));
    await expect(getGitlabPlatformToken(secrets, 'other.example.com')).rejects.toMatchObject({
      code: 'GITLAB_PLATFORM_NOT_CONFIGURED',
    });
    await expect(getGitlabPlatformToken(secrets, undefined)).rejects.toMatchObject({
      code: 'GITLAB_PLATFORM_NOT_CONFIGURED',
    });
    await expect(getGitlabPlatformToken(secrets, undefined)).rejects.toMatchObject({
      code: 'GITLAB_PLATFORM_NOT_CONFIGURED',
    });
  });
});

describe('platformIdentityError', () => {
  it('names a rejected token as the platform identity fault', () => {
    const error = platformIdentityError(
      Object.assign(new Error('401'), { status: 401 }),
      undefined,
    );
    expect(error).toMatchObject({ code: 'GITLAB_PLATFORM_UNAUTHORIZED' });
    expect(error.message).toContain('platform administrator');
    expect(error.status).toBeUndefined();
  });

  it('reads a 404 from a repository probe as lost access, and nothing else as one', () => {
    const notFound = Object.assign(new Error('404'), { status: 404 });
    expect(platformIdentityError(notFound, undefined, { repositoryProbe: true })).toMatchObject({
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
    });
    expect(platformIdentityError(notFound, undefined)).toBe(notFound);
    const other = Object.assign(new Error('500'), { status: 500 });
    expect(platformIdentityError(other, undefined, { repositoryProbe: true })).toBe(other);
  });
});

describe('platformAccountChanged', () => {
  it('compares account ids, and usernames for bindings without one', () => {
    expect(platformAccountChanged({ actorId: 42 }, { id: 42, login: 'renamed' })).toBe(false);
    expect(platformAccountChanged({ actorId: 42 }, { id: 7, login: 'bot' })).toBe(true);
    expect(platformAccountChanged({ actorLogin: 'bot' }, { id: 7, login: 'bot' })).toBe(false);
    expect(platformAccountChanged({ actorLogin: 'bot' }, { id: 7, login: 'other' })).toBe(true);
  });
});
