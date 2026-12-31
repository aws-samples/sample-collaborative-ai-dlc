import { describe, expect, it, vi } from 'vitest';
import provider from '../../shared/git-providers/azure-devops.js';
import { azureRepoId } from '../../shared/git-providers/azure-devops-repo.js';
import { isSafeRepo, isValidRepoPath, repoCheckoutPath } from '../../shared/repo-validation.js';
import { canonicalRepo } from '../../shared/source-control-bindings.js';
import { withDeliveryMarker } from '../../shared/delivery-marker.js';

const repo = azureRepoId('example', 'Test Project', 'App & Tools');
const marker = 'aidlc-delivery-' + 'a'.repeat(32);
const pr = {
  pullRequestId: 7,
  status: 'active',
  sourceRefName: 'refs/heads/build',
  targetRefName: 'refs/heads/main',
  isDraft: true,
};
const response = (data, status = 200, headers = {}) => Response.json(data, { status, headers });
function sequence(...responses) {
  const fetchImpl = vi.fn();
  for (const res of responses) fetchImpl.mockResolvedValueOnce(res);
  return { token: 'fixture', fetchImpl };
}
describe('Azure Repos', () => {
  it('keeps shell-safe qualified IDs distinct, including a literal percent escape', () => {
    expect(provider.buildCloneUrl(repo)).toBe(
      'https://dev.azure.com/example/Test%20Project/_git/App%20%26%20Tools',
    );
    expect(isSafeRepo(repo)).toBe(true);
    expect(canonicalRepo(provider.id, repo)).toBe(
      'azure-devops:example/test%20project/app%20%26%20tools',
    );
    expect(repoCheckoutPath(repo)).toBe('azure-devops/example/Test_20Project/App_20_26_20Tools');
    for (const invalid of ['../', '%2F', '%2e%2e', 'a b', '.git', '%00']) {
      const id = `azure-devops:example/project/${invalid}`;
      expect(isSafeRepo(id)).toBe(false);
      expect(isValidRepoPath(id)).toBe(false);
    }
    expect(repoCheckoutPath(azureRepoId('example', 'a b', 'x'))).not.toBe(
      repoCheckoutPath(azureRepoId('example', 'a_20b', 'x')),
    );
    expect(repoCheckoutPath(azureRepoId('example', 'a b', 'x'))).not.toBe(
      repoCheckoutPath(azureRepoId('example', 'a%20b', 'x')),
    );
  });
  it('uses the tenant-specific web authorization flow and permits an existing Entra browser session', () => {
    const url = new URL(
      provider.oauth.buildAuthorizeUrl({
        clientId: 'app',
        tenant: '11111111-2222-3333-4444-555555555555',
        redirectUri: 'https://collab.example/azure-devops/callback',
        state: 'signed',
      }),
    );
    expect(url.hostname).toBe('login.microsoftonline.com');
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.get('scope')).toContain(
      '499b84ac-1321-427f-aa17-267ca6975798/vso.work_write',
    );
    expect(url.searchParams.get('state')).toBe('signed');
    expect(url.searchParams.get('scope')).toContain('offline_access');
  });
  it('discovers repositories by authenticated membership and retries explicit throttling', async () => {
    const ctx = sequence(
      response({}, 429, { 'retry-after': '0' }),
      response({ id: 'member' }),
      response({ value: [{ accountName: 'example' }] }),
      response({
        value: [
          {
            id: 'repository-guid',
            name: 'App & Tools',
            project: { name: 'Test Project' },
            defaultBranch: 'refs/heads/trunk',
          },
        ],
      }),
    );
    expect(await provider.listRepos(ctx)).toEqual([
      {
        id: 'repository-guid',
        name: 'App & Tools',
        fullName: repo,
        private: true,
        defaultBranch: 'trunk',
      },
    ]);
    expect(new URL(ctx.fetchImpl.mock.calls[2][0]).searchParams.get('memberId')).toBe('member');
  });
  it('uses a refreshed credential once and surfaces long throttle delays', async () => {
    const ctx = sequence(response({}, 401), response({}, 429, { 'retry-after': '60' }));
    ctx.onRefresh = vi.fn().mockResolvedValue('renewed');
    await expect(provider.getAuthenticatedUser(ctx)).rejects.toMatchObject({
      status: 429,
      extra: { retryAfter: 60 },
    });
    expect(ctx.onRefresh).toHaveBeenCalledTimes(1);
    expect(ctx.fetchImpl.mock.calls[1][1].headers.Authorization).toBe('Bearer renewed');
  });
  it('requires effective Git Contribute and treats an explicit deny as read only', async () => {
    const ctx = sequence(
      response({ id: 'repo-guid', project: { id: 'project-guid' } }),
      response({ value: [false] }),
    );
    expect(await provider.getRepositoryAccess(ctx, repo)).toMatchObject({
      canRead: true,
      canWrite: false,
    });
    const check = new URL(ctx.fetchImpl.mock.calls[1][0]);
    expect(check.pathname).toMatch(/\/permissions\/[^/]+\/4$/);
    expect(check.searchParams.get('tokens')).toBe('repoV2/project-guid/repo-guid');
  });
  it('reads complete branch pages and uses raw branch names for tree and content', async () => {
    const ctx = sequence(
      response({ value: [{ name: 'refs/heads/a' }] }, 200, { 'x-ms-continuationtoken': 'next' }),
      response({ value: [{ name: 'refs/heads/b' }] }),
      response({ value: [{ gitObjectType: 'blob', objectId: 'sha', path: '/a.txt' }] }),
      response({ content: 'é', objectId: 'sha' }),
    );
    expect(await provider.listBranches(ctx, repo)).toEqual(['a', 'b']);
    expect(await provider.getTree(ctx, repo, 'feature/x')).toEqual([
      { path: 'a.txt', sha: 'sha', size: 0 },
    ]);
    expect(await provider.getFileContents(ctx, repo, 'a.txt', 'feature/x')).toEqual({
      path: 'a.txt',
      sha: 'sha',
      size: 2,
      content: 'é',
    });
    expect(
      new URL(ctx.fetchImpl.mock.calls[3][0]).searchParams.get('versionDescriptor.version'),
    ).toBe('feature/x');
  });
  describe('createPullRequest', () => {
    const options = {
      branch: 'build',
      baseBranch: 'main',
      title: 'Deliver build',
    };
    const list = (...value) => response({ value });
    const head = { name: 'refs/heads/build', objectId: 'head-sha' };
    const base = { name: 'refs/heads/main', objectId: 'base-sha' };
    const fork = { ...pr, pullRequestId: 9, forkSource: { repository: { id: 'fork' } } };
    const writes = (ctx) => ctx.fetchImpl.mock.calls.filter(([, opts]) => opts.method !== 'GET');
    const createRequest = [
      expect.stringMatching(/\/pullrequests\?/),
      expect.objectContaining({ method: 'POST' }),
    ];
    const lookups = (ctx) =>
      ctx.fetchImpl.mock.calls
        .filter(
          ([url, opts]) => opts.method === 'GET' && new URL(url).pathname.endsWith('/pullrequests'),
        )
        .map(([url]) => url);

    function rejectedCreate(status, ...followUp) {
      return sequence(
        list(), // No task branches.
        list(), // No open PR at the first lookup.
        list(head),
        list(base),
        response({ aheadCount: 1 }),
        response({}, status),
        ...followUp,
      );
    }

    it('reuses the open PR for the repository default branch on retry', async () => {
      const ctx = sequence(
        list(),
        response({ defaultBranch: 'refs/heads/trunk' }),
        list({ ...fork, targetRefName: 'refs/heads/trunk' }),
        list({ ...pr, targetRefName: 'refs/heads/trunk' }),
        list(),
      );
      const result = await provider.createPullRequest(ctx, repo, {
        branch: 'build',
        title: options.title,
      });
      expect(result).toMatchObject({
        existing: true,
        prNumber: pr.pullRequestId,
        draft: true,
      });
      const [lookup] = lookups(ctx);
      expect(lookups(ctx).map((url) => new URL(url).searchParams.get('$skip'))).toEqual(['0', '1']);
      expect(Object.fromEntries(new URL(lookup).searchParams)).toMatchObject({
        'searchCriteria.sourceRefName': 'refs/heads/build',
        'searchCriteria.targetRefName': 'refs/heads/trunk',
        'searchCriteria.status': 'active',
      });
      expect(writes(ctx)).toEqual([]);
    });

    it('recovers the matching PR when another caller creates it first', async () => {
      const ctx = rejectedCreate(409, list(pr), list());
      await expect(provider.createPullRequest(ctx, repo, options)).resolves.toMatchObject({
        existing: true,
        prNumber: pr.pullRequestId,
        prUrl: 'https://dev.azure.com/example/Test%20Project/_git/App%20%26%20Tools/pullrequest/7',
      });
      const [original] = lookups(ctx);
      expect(lookups(ctx)).toEqual([original, original]);
      expect(writes(ctx)).toEqual([createRequest]);
    });

    it('creates a PR when the only match comes from a fork', async () => {
      const ctx = sequence(
        list(),
        list(fork),
        list(),
        list(head),
        list(base),
        response({ aheadCount: 1 }),
        response(pr),
        list(),
      );
      await expect(provider.createPullRequest(ctx, repo, options)).resolves.toMatchObject({
        existing: false,
        prNumber: pr.pullRequestId,
      });
      expect(writes(ctx)).toEqual([createRequest]);
    });

    it.each([
      [409, 'the conflict has no matching open PR', 2],
      [503, 'Azure is unavailable', 1],
    ])(
      'propagates HTTP %i without repeating the create when %s',
      async (status, _, expectedLookups) => {
        const ctx = rejectedCreate(status, list());
        await expect(provider.createPullRequest(ctx, repo, options)).rejects.toMatchObject({
          status,
        });
        expect(lookups(ctx)).toHaveLength(expectedLookups);
        expect(writes(ctx)).toEqual([createRequest]);
      },
    );

    it.each([
      ['missing source', () => [list()], { failed: true, reason: 'head_missing' }],
      ['missing target', () => [list(head), list()], { failed: true, reason: 'missing_base' }],
      [
        'no changes',
        () => [list(head), list(base), response({ aheadCount: 0 })],
        { skipped: true, reason: 'no_changes' },
      ],
    ])('returns the delivery outcome for %s without writing', async (_, comparison, expected) => {
      const ctx = sequence(list(), list(), ...comparison());
      await expect(provider.createPullRequest(ctx, repo, options)).resolves.toEqual(expected);
      expect(writes(ctx)).toEqual([]);
    });

    it('reports the unmerged task branch before opening a PR or deleting any refs', async () => {
      const ctx = sequence(
        list({ name: 'refs/heads/build--task-a', objectId: 'task-sha' }),
        response({ commonCommit: 'older-sha' }),
      );
      await expect(provider.createPullRequest(ctx, repo, options)).resolves.toMatchObject({
        conflict: true,
        unmergedBranches: ['build--task-a'],
      });
      expect(writes(ctx)).toEqual([]);
    });
  });
  it('preserves the ownership marker when creating a long draft and retrieves it beyond the list preview', async () => {
    let description;
    const ctx = {
      token: 'fixture',
      fetchImpl: async (url, opts) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/refs')) {
          const filter = u.searchParams.get('filter');
          return response({
            value: filter.includes('--task-') ? [] : [{ name: `refs/${filter}`, objectId: 'sha' }],
          });
        }
        if (u.pathname.endsWith('/diffs/commits')) return response({ aheadCount: 1 });
        if (opts.method === 'POST') {
          const input = JSON.parse(opts.body);
          description = input.description;
          expect(input.isDraft).toBe(true);
          return response(pr);
        }
        if (u.pathname.endsWith('/7')) return response({ ...pr, description });
        return response({
          value:
            description && u.searchParams.get('$skip') === '0'
              ? [{ ...pr, description: description.slice(0, 400) }]
              : [],
        });
      },
    };
    const created = await provider.createPullRequest(ctx, repo, {
      branch: 'build',
      baseBranch: 'main',
      title: 'Work',
      body: withDeliveryMarker('x'.repeat(5000), marker),
      draft: true,
    });
    expect(created).toMatchObject({ prNumber: 7, draft: true });
    expect(description).toHaveLength(4000);
    expect(description.endsWith(withDeliveryMarker('', marker))).toBe(true);
    expect(await provider.listPullRequests(ctx, repo, { sourceBranch: 'build' })).toMatchObject([
      { number: 7, body: description },
    ]);
  });
  it('updates draft and abandoned PRs, preserving the target merge result', async () => {
    const ctx = sequence(
      response({ ...pr, isDraft: false }),
      response(pr),
      response({ ...pr, status: 'completed', lastMergeCommit: { commitId: 'merged' } }),
    );
    expect((await provider.setPullRequestDraft(ctx, repo, 7, false)).draft).toBe(false);
    expect((await provider.reopenPullRequest(ctx, repo, 7)).state).toBe('open');
    expect(ctx.fetchImpl.mock.calls.slice(0, 2).map(([, opts]) => JSON.parse(opts.body))).toEqual([
      { isDraft: false },
      { status: 'active' },
    ]);
    expect((await provider.getPullRequestStatus(ctx, repo, 7)).mergeResultSha).toBe('merged');
  });
  it('uses thread context for inline reviews and omits system comments', async () => {
    const thread = {
      id: 4,
      threadContext: { filePath: '/file', leftFileStart: { line: 11 } },
      comments: [
        { id: 1, commentType: 'text', content: 'Review' },
        { id: 2, commentType: 'system' },
      ],
    };
    const systemThread = {
      id: 5,
      comments: [
        { id: 1, commentType: 'system' },
        { id: 2, commentType: 'text', content: 'Reply' },
      ],
    };
    const ctx = sequence(response({ value: [thread, systemThread] }), response(thread));
    expect(await provider.listPRComments(ctx, repo, 7)).toMatchObject([
      { id: '4/1', path: 'file', line: 11, body: 'Review' },
    ]);
    await provider.addPRComment(ctx, repo, 7, {
      body: 'Review',
      path: 'file',
      line: 11,
      side: 'LEFT',
    });
    expect(JSON.parse(ctx.fetchImpl.mock.calls[1][1].body).threadContext.leftFileStart.line).toBe(
      11,
    );
  });
  it('uses code-write PR completion for diverged branches and keeps the source branch', async () => {
    const ctx = sequence(
      response({ value: [{ name: 'refs/heads/main', objectId: '1'.repeat(40) }] }),
      response({ value: [{ name: 'refs/heads/build', objectId: '2'.repeat(40) }] }),
      response({ commonCommit: '3'.repeat(40) }),
      response({ commonCommit: '3'.repeat(40) }),
      response(pr),
      response({ ...pr, status: 'completed' }),
    );
    expect(await provider.mergeBranch(ctx, repo, { base: 'main', head: 'build' })).toBe('merged');
    expect(JSON.parse(ctx.fetchImpl.mock.calls.at(-1)[1].body)).toMatchObject({
      lastMergeSourceCommit: { commitId: '2'.repeat(40) },
      completionOptions: { deleteSourceBranch: false },
    });
  });
  it('deletes only a task ref whose inspected head was merged', async () => {
    const ctx = sequence(
      response({
        value: [
          { name: 'refs/heads/build--task-a', objectId: 'one' },
          { name: 'refs/heads/build--task-b', objectId: 'two' },
        ],
      }),
      response({ commonCommit: 'one' }),
      response({ value: [{ success: true }] }),
      response({ commonCommit: 'other' }),
    );
    expect(await provider.cleanupConstructionTaskBranches(ctx, repo, 'build')).toEqual({
      deleted: 1,
      failed: 0,
      skipped: 1,
    });
    expect(JSON.parse(ctx.fetchImpl.mock.calls[2][1].body)).toEqual([
      { name: 'refs/heads/build--task-a', oldObjectId: 'one', newObjectId: '0'.repeat(40) },
    ]);
  });
});

it('includes Azure PR review description, current revisions and discussion', async () => {
  const ctx = sequence(
    response({
      ...pr,
      title: 'Title',
      description: 'Body',
      lastMergeSourceCommit: { commitId: 'head' },
      lastMergeTargetCommit: { commitId: 'base' },
    }),
    response({
      value: [
        {
          id: 1,
          comments: [
            { id: 1, content: 'Comment', commentType: 'text', author: { displayName: 'Member' } },
          ],
        },
      ],
    }),
  );
  const input = await provider.getPullRequestReviewInput(ctx, repo, 7);
  expect(input).toMatchObject({
    title: 'Title',
    body: 'Body',
    headSha: 'head',
    targetSha: 'base',
    sameRepository: true,
  });
  expect(input.comments).toHaveLength(1);
});
