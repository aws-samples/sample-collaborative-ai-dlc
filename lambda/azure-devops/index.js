import provider from '../shared/git-providers/azure-devops.js';
import { createGitHandler } from '../shared/git-handler.js';

// API Gateway supplies decoded query values. Preserve the component escapes
// inside the repository ID until the provider resolves it.
const repoAt = (suffix) => (path, query) =>
  path.endsWith(`/repos/${suffix}`) ? query?.repo : null;
export const handler = createGitHandler(provider, {
  branches: repoAt('branches'),
  tree: repoAt('tree'),
  contents: repoAt('contents'),
  comments: (path, query) => {
    const match = path.match(/\/pulls\/(\d+)\/comments$/);
    return match && query?.repo ? { repoId: query.repo, prRef: match[1] } : null;
  },
});
