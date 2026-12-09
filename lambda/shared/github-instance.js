import { ProviderError } from './git-providers/errors.js';
import { validGitInstance } from './git-instance.js';

// Carry the GHES host through bindings, snapshots, trackers and Git commands.
// Unqualified owner/repo identifiers keep their existing GitHub.com identity.
export const parseGithubRepo = (repo) => {
  if (typeof repo !== 'string' || !repo.startsWith('github:'))
    return { instance: undefined, path: repo };
  const match = /^github:([^/]+)\/([^/]+\/[^/]+)$/.exec(repo);
  if (
    !match ||
    !validGitInstance(match[1], 'github.com') ||
    !match[2]
      .split('/')
      .every((part) => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')
  ) {
    throw new ProviderError(400, 'Invalid GitHub Enterprise Server repository');
  }
  return { instance: match[1], path: match[2] };
};
