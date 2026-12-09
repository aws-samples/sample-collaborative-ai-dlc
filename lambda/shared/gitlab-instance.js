import { ProviderError } from './git-providers/errors.js';
import { validGitInstance } from './git-instance.js';

// Self-managed repository IDs carry their host through existing bindings, intent
// snapshots, tracker keys and git commands. Unqualified paths retain SaaS identity.
export const parseGitlabRepo = (repo) => {
  if (typeof repo !== 'string' || !repo.startsWith('gitlab:'))
    return { instance: undefined, path: repo };
  const match = /^gitlab:([^/]+)\/(.+)$/.exec(repo);
  if (
    !match ||
    !validInstance(match[1]) ||
    !match[2].split('/').every(validSegment) ||
    !match[2].includes('/')
  ) {
    throw new ProviderError(400, 'Invalid self-managed GitLab repository');
  }
  return { instance: match[1], path: match[2] };
};

const validSegment = (part) => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..';
export const validInstance = (host) => validGitInstance(host, 'gitlab.com');
