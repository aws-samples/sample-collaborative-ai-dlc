import { ProviderError } from './errors.js';
import { validGitInstance } from '../git-instance.js';
import { fetchGitInstance } from './instance-fetch.js';

export const githubInstanceSecrets = () => JSON.parse(process.env.GITHUB_INSTANCE_SECRETS || '{}');
export const githubInstanceAppSecrets = () =>
  JSON.parse(process.env.GITHUB_INSTANCE_APP_SECRETS || '{}');

export const assertGithubInstance = (instance) => {
  if (
    !validGitInstance(instance, 'github.com') ||
    (!Object.hasOwn(githubInstanceSecrets(), instance) &&
      !Object.hasOwn(githubInstanceAppSecrets(), instance))
  ) {
    throw new ProviderError(400, 'Unregistered GitHub Enterprise Server instance');
  }
};

export const githubApiBase = (instance) =>
  instance ? `https://${instance}/api/v3` : 'https://api.github.com';

export const githubSecretName = (instance) => {
  if (instance === undefined) return process.env.GITHUB_OAUTH_SECRET_NAME;
  assertGithubInstance(instance);
  const registry = githubInstanceSecrets();
  if (!Object.hasOwn(registry, instance)) {
    throw Object.assign(
      new ProviderError(503, 'GitHub OAuth is not configured for this instance'),
      {
        errorCode: 'OAUTH_NOT_CONFIGURED',
      },
    );
  }
  return registry[instance];
};

export const githubAppSecretName = (instance) => {
  if (instance === undefined) return process.env.GITHUB_APP_PRIVATE_KEY_SECRET_NAME;
  assertGithubInstance(instance);
  const registry = githubInstanceAppSecrets();
  if (!Object.hasOwn(registry, instance)) {
    throw new ProviderError(409, 'GitHub App is not configured for this instance', {
      code: 'APP_CONFIG_INCOMPLETE',
    });
  }
  return registry[instance];
};

export const githubFetch = (fetchImpl, url, options, instance) =>
  fetchGitInstance(fetchImpl, url, options, instance, 'GitHub', 'GITHUB');
