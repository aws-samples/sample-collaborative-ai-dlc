import { ProviderError } from './errors.js';
import { validInstance } from '../gitlab-instance.js';
import { fetchGitInstance } from './instance-fetch.js';

export const gitlabInstanceSecrets = () => JSON.parse(process.env.GITLAB_INSTANCE_SECRETS || '{}');
export const gitlabSecretName = (instance) => {
  if (instance === undefined) return process.env.GITLAB_OAUTH_SECRET_NAME;
  const registry = gitlabInstanceSecrets();
  if (!validInstance(instance) || !Object.hasOwn(registry, instance)) {
    throw new ProviderError(400, 'Unregistered GitLab instance');
  }
  return registry[instance];
};

// OAuth exchanges carry the application secret. Never follow a redirect with
// credentials; an identity proxy commonly redirects unattended clients to SSO.
export const gitlabFetch = (fetchImpl, url, options, instance) =>
  fetchGitInstance(fetchImpl, url, options, instance, 'GitLab', 'GITLAB');
