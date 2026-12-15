import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultGitlabAuthType,
  getGitlabPlatformToken,
  gitlabPlatformCredentialRef,
  gitlabPlatformIdentityConfigured,
  gitlabPlatformIdentityStatus,
  resetGitlabPlatformTokenCache,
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
    resetGitlabPlatformTokenCache();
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
    resetGitlabPlatformTokenCache();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('reads a plain token, or the accessToken or token field of a JSON secret', async () => {
    expect(await getGitlabPlatformToken(secretsReturning(' plain-token \n'), undefined)).toBe(
      'plain-token',
    );
    resetGitlabPlatformTokenCache();
    const json = secretsReturning(JSON.stringify({ username: 'bot', accessToken: 'json-token' }));
    expect(await getGitlabPlatformToken(json, undefined)).toBe('json-token');
    expect(json.send.mock.calls[0][0].input).toEqual({ SecretId: SAAS_ARN });
    resetGitlabPlatformTokenCache();
    const alt = secretsReturning(JSON.stringify({ token: 'alt-token' }));
    expect(await getGitlabPlatformToken(alt, undefined)).toBe('alt-token');
  });

  it('caches the token briefly and re-reads it when asked for a fresh one', async () => {
    const secrets = secretsReturning('first', 'second', 'third');
    expect(await getGitlabPlatformToken(secrets, undefined, { now: 0 })).toBe('first');
    expect(await getGitlabPlatformToken(secrets, undefined, { now: 1000 })).toBe('first');
    expect(await getGitlabPlatformToken(secrets, undefined, { fresh: true, now: 2000 })).toBe(
      'second',
    );
    expect(await getGitlabPlatformToken(secrets, undefined, { now: 10 * 60 * 1000 })).toBe('third');
    expect(secrets.send).toHaveBeenCalledTimes(3);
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
