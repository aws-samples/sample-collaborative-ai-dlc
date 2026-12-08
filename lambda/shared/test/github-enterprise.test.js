import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getProvider, buildCloneUrl, gitHost } from '../git-providers.js';
import { parseGithubRepo } from '../github-instance.js';
import { canonicalRepo } from '../source-control-bindings.js';
import {
  repoCheckoutPath,
  findCheckoutPathCollision,
  isValidRepoPath,
} from '../repo-validation.js';
import { repositoryCloneUrl, assignNativeRepositoryDirectories } from '../native-repositories.js';
import { missingConnectionScopes } from '../git-scopes.js';

const host = 'github.example.org:8443';
const repository = `github:${host}/acme/widgets`;
const github = getProvider('github');
const response = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const context = (fetchImpl) => ({ instance: host, token: 'enterprise-token', fetchImpl });

describe('GitHub Enterprise Server', () => {
  beforeEach(() =>
    vi.stubEnv('GITHUB_INSTANCE_SECRETS', JSON.stringify({ [host]: 'enterprise-app' })),
  );
  afterEach(() => vi.unstubAllEnvs());

  it('keeps identical repository names on different hosts separate through export and checkout', () => {
    const publicRepo = 'acme/widgets';
    const otherRepo = 'github:other.example.org/acme/widgets';
    expect(canonicalRepo('github', repository)).toBe(repository);
    expect(repoCheckoutPath(repository)).toBe('github/github.example.org_8443/acme/widgets');
    expect(findCheckoutPathCollision([publicRepo, repository, otherRepo])).toBeNull();
    expect(gitHost('github', repository)).toBe(host);
    expect(buildCloneUrl('github', repository, 'token')).toBe(
      `https://x-access-token:token@${host}/acme/widgets.git`,
    );
    expect(repositoryCloneUrl(repository, 'github')).toBe(`https://${host}/acme/widgets.git`);
    const exported = assignNativeRepositoryDirectories(
      [publicRepo, repository, otherRepo].map((id) => ({ id })),
    );
    expect(new Set(exported.map((entry) => entry.directory)).size).toBe(3);
    expect(exported.map((entry) => entry.id)).toEqual([publicRepo, repository, otherRepo]);
  });

  it.each([
    'github:github.com/acme/widgets',
    'github:public/acme/widgets',
    'github:github.example.org:443/acme/widgets',
    'github:github.example.org:99999/acme/widgets',
    'github:user@github.example.org/acme/widgets',
    'github:github.example.org/acme/../widgets',
    'github:github.example.org/acme/widgets?token=secret',
    'github:github.example.org/acme/widgets#fragment',
    'github:github.example.org/acme',
  ])('rejects malformed qualified repository %s', (repo) => {
    expect(() => parseGithubRepo(repo)).toThrow();
    expect(isValidRepoPath(repo)).toBe(false);
  });

  it('uses host-specific OAuth URLs and keeps GitHub.com scopes compatible', async () => {
    const url = new URL(
      github.oauth.buildAuthorizeUrl({
        clientId: 'enterprise-client',
        redirectUri: 'https://app.example.org/github/callback',
        state: 'signed-state',
        instance: host,
      }),
    );
    expect(url.origin + url.pathname).toBe(`https://${host}/login/oauth/authorize`);
    expect(url.searchParams.get('scope')).toBe('repo workflow read:user user:email');
    expect(missingConnectionScopes('repo workflow read:user', github.oauth)).toEqual([]);
    expect(missingConnectionScopes('repo workflow read:user', github.oauth, host)).toEqual([
      'user:email',
    ]);
    expect(missingConnectionScopes('repo workflow user', github.oauth, host)).toEqual([]);
    expect(missingConnectionScopes('repo workflow user:email', github.oauth, host)).toEqual([
      'read:user',
    ]);
    const fetchImpl = vi.fn().mockResolvedValue(response({ access_token: 'enterprise-token' }));
    await github.oauth.exchangeCode({
      clientId: 'enterprise-client',
      clientSecret: 'enterprise-secret',
      code: 'code',
      redirectUri: 'https://app.example.org/github/callback',
      instance: host,
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://${host}/login/oauth/access_token`,
      expect.objectContaining({ redirect: 'manual', method: 'POST' }),
    );
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).redirect_uri).toBe(
      'https://app.example.org/github/callback',
    );
  });

  it('qualifies repository discovery on every page and routes browsing to the same host', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        response([{ id: 1, name: 'widgets', full_name: 'acme/widgets' }], 200, {
          link: '<ignored>; rel="next"',
        }),
      )
      .mockResolvedValueOnce(response([{ name: 'main' }]))
      .mockResolvedValueOnce(response({ tree: [{ type: 'blob', path: 'README.md', sha: 'sha' }] }))
      .mockResolvedValueOnce(
        response({ content: 'aGVsbG8=', encoding: 'base64', path: 'README.md' }),
      );
    const ctx = context(fetchImpl);
    expect(await github.listReposPage(ctx, 2)).toMatchObject({
      repos: [{ fullName: repository }],
      nextPage: 3,
    });
    expect(await github.listBranches(ctx, repository)).toEqual(['main']);
    await github.getTree(ctx, repository);
    await github.getFileContents(ctx, repository, 'README.md');
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(url).toMatch(new RegExp(`^https://github\\.example\\.org:8443/api/v3/`));
      expect(options.headers.Authorization).toBe('Bearer enterprise-token');
      expect(options.redirect).toBe('manual');
    }
    expect(fetchImpl.mock.calls[1][0]).toContain('/repos/acme/widgets/branches');
  });

  it('refuses a repository/connection mismatch or an unregistered host before sending a token', async () => {
    const fetchImpl = vi.fn();
    await expect(github.getTree(context(fetchImpl), 'acme/widgets')).rejects.toThrow(
      'does not match',
    );
    await expect(github.getTree({ token: 'public-token', fetchImpl }, repository)).rejects.toThrow(
      'does not match',
    );
    await expect(
      github.listRepos({ ...context(fetchImpl), instance: 'unknown.example.org' }),
    ).rejects.toThrow('Unregistered');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses the GHES GraphQL endpoint when marking a draft PR ready', async () => {
    const pr = { number: 7, node_id: 'node-7', state: 'open', draft: true };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(pr))
      .mockResolvedValueOnce(
        response({ data: { markPullRequestReadyForReview: { pullRequest: { id: 'node-7' } } } }),
      )
      .mockResolvedValueOnce(response({ ...pr, draft: false }));
    expect(
      await github.setPullRequestDraft(context(fetchImpl), repository, 7, false),
    ).toMatchObject({ draft: false });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `https://${host}/api/v3/repos/acme/widgets/pulls/7`,
      `https://${host}/api/graphql`,
      `https://${host}/api/v3/repos/acme/widgets/pulls/7`,
    ]);
  });

  it('creates a PR and reads review comments on GHES', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(
        response({ number: 7, html_url: `https://${host}/acme/widgets/pull/7` }),
      )
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([]));
    expect(
      await github.createPullRequest(context(fetchImpl), repository, {
        branch: 'aidlc/change',
        baseBranch: 'main',
        title: 'Change',
        body: 'Body',
      }),
    ).toMatchObject({ prNumber: 7, prUrl: `https://${host}/acme/widgets/pull/7` });
    await github.listPRComments(context(fetchImpl), repository, 7);
    expect(fetchImpl.mock.calls[1][0]).toBe(`https://${host}/api/v3/repos/acme/widgets/pulls`);
    expect(fetchImpl.mock.calls.every(([url]) => url.startsWith(`https://${host}/api/v3/`))).toBe(
      true,
    );
  });

  it('uses a verified primary email instead of inventing a GitHub.com noreply identity', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response({ login: 'octo', id: 42, email: null }))
      .mockResolvedValueOnce(
        response([{ email: 'octo@example.org', primary: true, verified: true }]),
      );
    expect(await github.getAuthenticatedUser(context(fetchImpl))).toMatchObject({
      authorEmail: 'octo@example.org',
    });
    expect(fetchImpl.mock.calls[1][0]).toBe(`https://${host}/api/v3/user/emails`);
  });

  it.each([
    [302, {}, 'redirect'],
    [200, { 'content-type': 'text/html' }, 'login page'],
  ])('reports interactive proxies (%s) without following them', async (status, headers) => {
    const fetchImpl = vi.fn().mockResolvedValue(response({}, status, headers));
    await expect(github.listRepos(context(fetchImpl))).rejects.toThrow(/redirect or login page/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].redirect).toBe('manual');
  });

  it('reports network failures without exposing request credentials', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('enterprise-token'));
    await expect(github.listRepos(context(fetchImpl))).rejects.toMatchObject({
      status: 502,
      message: 'Could not reach GitHub. Check DNS, routing and TLS trust.',
    });
  });
});
