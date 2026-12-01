import { createHash } from 'node:crypto';
import { ProviderError } from './errors.js';

const PREFIX = 'azure-devops:';
const invalid = () => new ProviderError(400, 'Invalid Azure Repos repository reference');
const encodePart = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*~]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// A provider-qualified wire ID distinguishes Azure repositories from nested GitLab paths.
export const azureRepoId = (org, project, repo) => {
  if (
    typeof org !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,49}$/i.test(org) ||
    [project, repo].some(
      (s) =>
        typeof s !== 'string' ||
        !s ||
        s.length > 128 ||
        s.trim() !== s ||
        /[\\/\p{Cc}]/u.test(s) ||
        ['.', '..', '.git'].includes(s.toLowerCase()),
    )
  )
    throw invalid();
  return PREFIX + [org, project, repo].map(encodePart).join('/');
};
export const parseAzureRepo = (id) => {
  if (typeof id !== 'string' || !id.startsWith(PREFIX)) throw invalid();
  const encoded = id.slice(PREFIX.length).split('/');
  if (encoded.length !== 3) throw invalid();
  try {
    const parts = encoded.map(decodeURIComponent);
    if (azureRepoId(...parts) !== id) throw invalid();
    return parts;
  } catch {
    throw invalid();
  }
};
export const azureRepoUrl = (id) => {
  const [org, project, repo] = parseAzureRepo(id).map(encodePart);
  return `https://dev.azure.com/${org}/${project}/_git/${repo}`;
};
export const azureCheckoutPath = (id) => {
  const parts = parseAzureRepo(id).map((part) => {
    const encoded = encodePart(part).replaceAll('_', '%5F').replaceAll('%', '_');
    // An encoded Unicode name can exceed a filesystem's 255-byte segment limit.
    // No normal segment starts with two underscores in this encoding.
    return encoded.length <= 255 ? encoded : `__${createHash('sha256').update(part).digest('hex')}`;
  });
  return `azure-devops/${parts.join('/')}`;
};
