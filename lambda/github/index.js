import { buildResponse } from '../shared/response.js';
import { createGitHandler } from '../shared/git-handler.js';
import githubProvider from '../shared/git-providers/github.js';
import { handleGitHubAdminConfig } from '../shared/github-admin.js';
import { handleGitHubAppDiscovery } from '../shared/github-app-discovery.js';
import { assertGithubInstance } from '../shared/git-providers/github-instance.js';

// Route-shape descriptors: how to recognise repo-scoped routes and extract the
// repoId ("owner/repo") from the GitHub URL layout. All provider-agnostic
// plumbing lives in shared/git-handler.js.
const routesFor = (instance) => {
  const repository = (owner, repo) => `${instance ? `github:${instance}/` : ''}${owner}/${repo}`;
  return {
    branches: (path) => {
      const m = path.match(/\/repos\/([^/]+)\/([^/]+)\/branches$/);
      return m ? repository(m[1], m[2]) : null;
    },
    tree: (path) => {
      if (!path.includes('/tree')) return null;
      const m = path.match(/\/repos\/([^/]+)\/([^/]+)\/tree/);
      return m ? repository(m[1], m[2]) : null;
    },
    contents: (path) => {
      if (!path.includes('/contents')) return null;
      const m = path.match(/\/repos\/([^/]+)\/([^/]+)\/contents/);
      return m ? repository(m[1], m[2]) : null;
    },
    comments: (path) => {
      if (!path.includes('/pulls/') || !path.endsWith('/comments')) return null;
      const m = path.match(/\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments/);
      return m ? { repoId: repository(m[1], m[2]), prRef: m[3] } : null;
    },
  };
};

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return createGitHandler(githubProvider, routesFor())(event);
  const query = event.queryStringParameters ?? {};
  let instance;
  try {
    if (event.path?.endsWith('/callback') && query.code && query.state) {
      // Only a routing hint: the shared handler verifies the signed state
      // against this registered host's secret before exchanging the code.
      const [state, signature] = decodeURIComponent(query.state).split('.');
      if (!/^[a-f0-9]{64}$/.test(signature ?? '')) throw new Error('Invalid OAuth state');
      instance = JSON.parse(Buffer.from(state, 'base64').toString()).instance;
    } else {
      instance = query.instance;
    }
    if (instance !== undefined) assertGithubInstance(instance);
    // GHES credentials are configured through Terraform's secret registries.
    if (instance && event.path?.endsWith('/admin/config'))
      return buildResponse(event)(400, { error: 'Configure GHES credentials through Terraform' });
  } catch {
    return buildResponse(event)(400, {
      error: event.path?.endsWith('/callback')
        ? 'Invalid or tampered state parameter'
        : 'Unregistered GitHub instance',
    });
  }
  // Platform-admin config routes are GitHub-specific (auth mode + App
  // config), so they are intercepted here instead of living in the shared
  // provider-agnostic git handler.
  if (event.path?.endsWith('/admin/config')) {
    return handleGitHubAdminConfig(event);
  }
  // App-credentialed repo discovery for the create-space App path — works
  // without a personal OAuth connection.
  if (event.path?.endsWith('/app/status') || event.path?.endsWith('/app/repos')) {
    return handleGitHubAppDiscovery(event);
  }
  return createGitHandler(githubProvider, routesFor(instance), instance)(event);
};
