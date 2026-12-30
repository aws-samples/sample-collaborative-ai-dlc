import path from 'node:path';
import {
  assertUniqueCheckoutPaths,
  isValidRepoPath,
  repoCheckoutPath,
} from '../shared/repo-validation.js';

// Use the same layout for checkout, recovery, lane operations and traceability.
// Validate before path resolution so dot segments cannot collapse onto another
// checkout or the workspace root, which failed-clone cleanup may remove. A
// CodeCommit ARN checks out under codecommit/<partition>/<region>/<account>/<name>.
export const repoTargetDir = ({ url, workspaceDir, multi }) => {
  if (!isValidRepoPath(url)) throw new Error('Invalid repository path');
  return multi ? path.resolve(workspaceDir, repoCheckoutPath(url)) : path.resolve(workspaceDir);
};

// Resolve every target of a batch, refusing the batch when two repositories
// would share (or nest) a directory. Callers run this before creating any
// directory or touching any remote.
//
// One repository is the workspace itself, several lie below it. `nested` puts
// a single repository below the workspace as well: the workspace of a native
// intent keeps files of the platform beside its repositories, never in one.
export const repoTargetDirs = ({ repos, workspaceDir, nested = repos.length > 1 }) => {
  const urls = repos.map((repo) => (typeof repo === 'string' ? repo : repo?.url));
  const multi = Boolean(nested);
  if (multi) assertUniqueCheckoutPaths(urls);
  return repos.map((repo, index) => ({
    repo,
    url: urls[index],
    targetDir: repoTargetDir({ url: urls[index], workspaceDir, multi }),
  }));
};

// Where each repository lies relative to the workspace root, for the prompts of
// the agent sessions that start there. Empty unless there are several: one
// repository is the workspace root itself.
export const relativeRepoDirs = (repos) => {
  if (!(repos?.length > 1)) return [];
  return repos.map((repo) => {
    const url = typeof repo === 'string' ? repo : repo?.url;
    return { url, dir: repoCheckoutPath(url) };
  });
};

// Git reports changed paths RELATIVE TO THE REPO it ran in, but the sensor
// runner globs paths relative to the WORKSPACE root. In multi-repo mode those
// two spaces differ by the repo directory, so a `fire_on: write` sensor matching
// `**/*.ts` would silently match nothing. Project a repo-relative path into the
// workspace space using the same layout `repoTargetDir` produces.
export const workspaceRelativePath = ({ repo, file, multi }) => {
  if (typeof file !== 'string' || file === '') return null;
  if (!multi) return file;
  if (!isValidRepoPath(repo)) return null;
  return `${repoCheckoutPath(repo)}/${file}`;
};
