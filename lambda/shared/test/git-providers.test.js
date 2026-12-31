import { describe, it, expect, vi } from 'vitest';
import {
  getProvider,
  buildCloneUrl,
  gitHost,
  normalizeProviderId,
  isKnownProvider,
  KNOWN_PROVIDERS,
  ProviderError,
} from '../git-providers.js';

// A minimal fetch double: queue responses keyed by a substring of the URL.
const makeFetch = (handlers) => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    for (const [match, resp] of handlers) {
      if (url.includes(match)) {
        const r = typeof resp === 'function' ? resp(url, options) : resp;
        return {
          ok: r.ok ?? (r.status ? r.status < 400 : true),
          status: r.status ?? 200,
          json: async () => r.json,
          text: async () => (typeof r.text === 'string' ? r.text : JSON.stringify(r.json ?? '')),
          headers: { get: (name) => r.headers?.[name.toLowerCase()] ?? null },
        };
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
};

describe('git-providers registry', () => {
  it('lists github and gitlab', () => {
    expect(KNOWN_PROVIDERS).toEqual(expect.arrayContaining(['github', 'gitlab']));
  });

  it('defaults undefined/empty provider to github', () => {
    expect(normalizeProviderId(undefined)).toBe('github');
    expect(normalizeProviderId('')).toBe('github');
    expect(getProvider(undefined).id).toBe('github');
  });

  it('isKnownProvider treats undefined as the default (github)', () => {
    expect(isKnownProvider(undefined)).toBe(true);
    expect(isKnownProvider('gitlab')).toBe(true);
    expect(isKnownProvider('bitbucket')).toBe(true);
    expect(isKnownProvider('nope')).toBe(false);
  });

  it('throws ProviderError for an unknown provider', () => {
    expect(() => getProvider('nope')).toThrow(ProviderError);
  });
});

describe('self-managed GitLab', () => {
  const instance = 'git.example.com';
  const repo = `gitlab:${instance}/platform/nested/widgets`;
  const adapter = getProvider('gitlab');
  it('keeps Git and REST operations on the bound instance', async () => {
    expect(buildCloneUrl('gitlab', repo, '')).toBe(
      `https://${instance}/platform/nested/widgets.git`,
    );
    expect(gitHost('gitlab', repo)).toBe(instance);
    const fetchImpl = makeFetch([
      ['/projects/platform%2Fnested%2Fwidgets', { json: { default_branch: 'trunk' } }],
    ]);
    expect(await adapter.getDefaultBranch({ instance, token: 'private', fetchImpl }, repo)).toBe(
      'trunk',
    );
    expect(fetchImpl.calls[0]).toMatchObject({
      url: `https://${instance}/api/v4/projects/platform%2Fnested%2Fwidgets`,
      options: { redirect: 'manual', headers: { Authorization: 'Bearer private' } },
    });
    await expect(adapter.getDefaultBranch({ token: 'public', fetchImpl }, repo)).rejects.toThrow(
      'does not match',
    );
    expect(fetchImpl.calls).toHaveLength(1);
  });
  it.each(['AbortError', 'TimeoutError'])('propagates %s without wrapping it', async (name) => {
    const error = new DOMException('Request cancelled', name);
    await expect(
      adapter.listRepos({
        instance,
        token: 'private',
        fetchImpl: vi.fn().mockRejectedValue(error),
      }),
    ).rejects.toBe(error);
  });
  it('distinguishes an interactive login redirect from a network failure', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ status: 302 })
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }));
    const ctx = { token: 'private', instance, fetchImpl };
    await expect(adapter.listRepos(ctx)).rejects.toThrow('redirect or login page');
    await expect(adapter.listRepos(ctx)).rejects.toMatchObject({
      status: 502,
      extra: { code: 'GITLAB_UNREACHABLE', cause: 'ENOTFOUND' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('clone URL + host plumbing', () => {
  it('builds a tokenized GitHub clone URL with x-access-token', () => {
    expect(buildCloneUrl('github', 'owner/repo', 'TKN')).toBe(
      'https://x-access-token:TKN@github.com/owner/repo.git',
    );
    expect(gitHost('github')).toBe('github.com');
  });

  it('builds a tokenized GitLab clone URL with oauth2 scheme', () => {
    expect(buildCloneUrl('gitlab', 'group/project', 'TKN')).toBe(
      'https://oauth2:TKN@gitlab.com/group/project.git',
    );
    expect(gitHost('gitlab')).toBe('gitlab.com');
  });

  it('omits auth when no token is supplied', () => {
    expect(buildCloneUrl('github', 'o/r', '')).toBe('https://github.com/o/r.git');
    expect(buildCloneUrl('gitlab', 'g/p', '')).toBe('https://gitlab.com/g/p.git');
  });
});

describe('github provider — repo browse + PR + comments', () => {
  const gh = getProvider('github');

  it('maps repos to the unified DTO', async () => {
    const fetchImpl = makeFetch([
      [
        '/user/repos',
        {
          json: [{ id: 1, name: 'r', full_name: 'o/r', private: true, default_branch: 'main' }],
        },
      ],
    ]);
    const repos = await gh.listRepos({ token: 't', fetchImpl });
    expect(repos).toEqual([
      { id: 1, name: 'r', fullName: 'o/r', private: true, defaultBranch: 'main' },
    ]);
  });

  // GitHub list endpoints page with a Link header; rel="last" carries the
  // page count, and the last page has no rel="last".
  const ghRepo = (n) => ({ id: n, name: `r${n}`, full_name: `o/r${n}`, default_branch: 'main' });
  const pageOf = (url) => Number(new URL(url).searchParams.get('page'));
  const githubPages = (rowsForPage, lastPage) => (url) => {
    const page = pageOf(url);
    const next = (p) => url.replace(/([?&])page=\d+/, `$1page=${p}`);
    const links = [];
    if (page < lastPage) links.push(`<${next(page + 1)}>; rel="next"`);
    if (page < lastPage) links.push(`<${next(lastPage)}>; rel="last"`);
    return { json: rowsForPage(page), headers: links.length ? { link: links.join(', ') } : {} };
  };
  const fullPage = (page, make) =>
    Array.from({ length: 100 }, (_, i) => make((page - 1) * 100 + i + 1));

  it('listReposPage reads only the requested page and reports the next one', async () => {
    const fetchImpl = makeFetch([
      ['/user/repos', githubPages((page) => fullPage(page, ghRepo), 3)],
    ]);
    const { repos, nextPage } = await gh.listReposPage({ token: 't', fetchImpl }, 2);
    expect(repos.map((r) => r.id)).toEqual(Array.from({ length: 100 }, (_, i) => i + 101));
    expect(nextPage).toBe(3);
    expect(fetchImpl.calls.map((c) => pageOf(c.url))).toEqual([2]);
    expect(fetchImpl.calls[0].url).toContain('per_page=100');
  });

  it('listReposPage reports no next page on a full last page', async () => {
    const fetchImpl = makeFetch([
      ['/user/repos', githubPages((page) => fullPage(page, ghRepo), 1)],
    ]);
    const { repos, nextPage } = await gh.listReposPage({ token: 't', fetchImpl });
    expect(repos).toHaveLength(100);
    expect(nextPage).toBeNull();
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it('listRepos reads one page for a caller that does not page', async () => {
    const fetchImpl = makeFetch([
      ['/user/repos', githubPages((page) => fullPage(page, ghRepo), 5)],
    ]);
    expect(await gh.listRepos({ token: 't', fetchImpl })).toHaveLength(100);
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it('listReposPage surfaces a GitHub error body', async () => {
    const fetchImpl = makeFetch([
      ['/user/repos', { status: 403, json: { message: 'API rate limit exceeded' } }],
    ]);
    await expect(gh.listReposPage({ token: 't', fetchImpl }, 2)).rejects.toThrow(
      'API rate limit exceeded',
    );
  });

  it('getAuthenticatedUser uses the PUBLIC email when present', async () => {
    const fetchImpl = makeFetch([
      ['/user', { json: { login: 'janedev', id: 123, name: 'Jane Dev', email: 'jane@corp.com' } }],
    ]);
    const user = await gh.getAuthenticatedUser({ token: 't', fetchImpl });
    expect(user).toEqual({
      login: 'janedev',
      authorName: 'Jane Dev',
      authorEmail: 'jane@corp.com',
    });
  });

  it('getAuthenticatedUser falls back to the noreply address (private email) and login (no name)', async () => {
    const fetchImpl = makeFetch([
      ['/user', { json: { login: 'janedev', id: 123, name: null, email: null } }],
    ]);
    const user = await gh.getAuthenticatedUser({ token: 't', fetchImpl });
    expect(user).toEqual({
      login: 'janedev',
      authorName: 'janedev',
      authorEmail: '123+janedev@users.noreply.github.com',
    });
  });

  it('getAuthenticatedUser throws ProviderError on an API failure', async () => {
    const fetchImpl = makeFetch([['/user', { status: 401, json: { message: 'Bad credentials' } }]]);
    await expect(gh.getAuthenticatedUser({ token: 't', fetchImpl })).rejects.toThrow(
      'Bad credentials',
    );
  });

  it('createPullRequest returns prUrl/prNumber on success', async () => {
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [] }],
      [
        '/pulls',
        (url, opts) =>
          opts.method === 'POST'
            ? { status: 201, json: { html_url: 'https://gh/pr/7', number: 7 } }
            : { json: [] },
      ],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ prUrl: 'https://gh/pr/7', prNumber: 7 });
  });

  it('creates a draft with provider metadata and recovers only an exact open PR', async () => {
    let posts = 0;
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [] }],
      [
        '/pulls?head=o:unit%2Fauth&state=open',
        {
          json: [
            {
              id: 9009,
              node_id: 'PR_existing',
              number: 9,
              html_url: 'https://gh/pr/9',
              head: { ref: 'unit/auth', sha: 'head-9' },
              base: { ref: 'intent', sha: 'base-9' },
              draft: true,
            },
          ],
        },
      ],
      [
        '/repos/o/r/pulls',
        (_url, options) => {
          if (options.method !== 'POST') return { json: [] };
          posts += 1;
          return {
            status: 422,
            text: JSON.stringify({ message: 'A pull request already exists' }),
          };
        },
      ],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'unit/auth',
      baseBranch: 'intent',
      title: 'Auth',
      body: 'Review',
      draft: true,
    });
    expect(posts).toBe(1);
    expect(out).toEqual({
      prUrl: 'https://gh/pr/9',
      prNumber: 9,
      existing: true,
      providerId: 'PR_existing',
      headSha: 'head-9',
      targetSha: 'base-9',
      draft: true,
    });
  });

  it('supports exact lookup, status, draft transitions, reopen, and ancestry', async () => {
    let draft = true;
    let state = 'open';
    const fetchImpl = makeFetch([
      [
        '/pulls?head=o:unit%2Fauth&state=open',
        {
          json: [
            {
              id: 7007,
              node_id: 'PR_7',
              number: 7,
              head: { ref: 'unit/auth', sha: 'head-7' },
              base: { ref: 'intent', sha: 'base-7' },
            },
            {
              id: 'PR_wrong',
              number: 8,
              head: { ref: 'unit/auth', sha: 'head-8' },
              base: { ref: 'other', sha: 'base-8' },
            },
          ],
        },
      ],
      [
        '/pulls/7',
        (_url, options) => {
          if (options.method === 'PATCH') state = 'open';
          return {
            json: {
              id: 7007,
              node_id: 'PR_7',
              number: 7,
              html_url: 'https://gh/pr/7',
              head: { ref: 'unit/auth', sha: 'head-7' },
              base: { ref: 'intent', sha: 'base-7' },
              state,
              draft,
              mergeable: true,
              mergeable_state: 'clean',
            },
          };
        },
      ],
      [
        '/graphql',
        (_url, options) => {
          const { query, variables } = JSON.parse(options.body);
          expect(variables.id).toBe('PR_7');
          draft = query.includes('convertPullRequestToDraft');
          return { json: { data: { pullRequest: { id: 'PR_7' } } } };
        },
      ],
      ['/compare/head-7...intent', { json: { status: 'ahead' } }],
    ]);
    const found = await gh.findPullRequest({ token: 't', fetchImpl }, 'o/r', {
      sourceBranch: 'unit/auth',
      targetBranch: 'intent',
      state: 'open',
    });
    expect(found.number).toBe(7);
    expect(await gh.getPullRequestStatus({ token: 't', fetchImpl }, 'o/r', 7)).toMatchObject({
      state: 'open',
      draft: true,
      headSha: 'head-7',
      targetSha: 'base-7',
      mergeable: true,
      providerId: 'PR_7',
    });
    expect(await gh.setPullRequestDraft({ token: 't', fetchImpl }, 'o/r', 7, false)).toMatchObject({
      state: 'open',
      draft: false,
    });
    state = 'closed';
    expect(await gh.reopenPullRequest({ token: 't', fetchImpl }, 'o/r', 7)).toMatchObject({
      state: 'open',
    });
    expect(await gh.isCommitAncestor({ token: 't', fetchImpl }, 'o/r', 'head-7', 'intent')).toBe(
      true,
    );
  });

  it('paginates general and inline review comments with bot attribution', async () => {
    const page = (url, type) => {
      const pageNumber = Number(new URL(url).searchParams.get('page'));
      if (pageNumber > 1) return { json: [] };
      return {
        json: Array.from({ length: 100 }, (_, index) => ({
          id: `${type}-${index}`,
          body: `comment ${index}`,
          user: { login: index === 0 ? 'ci[bot]' : 'reviewer', type: index === 0 ? 'Bot' : 'User' },
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:01:00Z',
        })),
      };
    };
    const fetchImpl = makeFetch([
      ['/pulls/7/comments', (url) => page(url, 'review')],
      ['/issues/7/comments', (url) => page(url, 'issue')],
    ]);
    const comments = await gh.listPRComments({ token: 't', fetchImpl }, 'o/r', 7);
    expect(comments).toHaveLength(200);
    expect(comments.filter((comment) => comment.bot)).toHaveLength(2);
    expect(fetchImpl.calls.some((call) => call.url.includes('page=2'))).toBe(true);
  });

  it('createPullRequest reports conflict when task branches are unmerged', async () => {
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [{ ref: 'refs/heads/feat--task-1' }] }],
      ['/compare/', { json: { status: 'diverged' } }],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out.conflict).toBe(true);
    expect(out.unmergedBranches).toEqual(['feat--task-1']);
  });

  it('createPullRequest retargets the repo default branch on a base-invalid 422', async () => {
    // Repo has no `main` (default is `master`); the first POST 422s on base,
    // no existing PR is found, and the retry against the resolved default wins.
    let posts = 0;
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [] }],
      // Bare repo GET — must be listed before /pulls so the substring match is
      // unambiguous (this URL does not contain `/pulls`).
      [
        '/repos/o/r/pulls',
        (url, opts) => {
          if (opts.method !== 'POST') return { json: [] }; // findPRByBranch → none
          posts += 1;
          return posts === 1
            ? {
                status: 422,
                text: JSON.stringify({
                  errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid' }],
                }),
              }
            : { status: 201, json: { html_url: 'https://gh/pr/9', number: 9 } };
        },
      ],
      ['/repos/o/r', { json: { default_branch: 'master' } }],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ prUrl: 'https://gh/pr/9', prNumber: 9, retargetedBase: 'master' });
    expect(posts).toBe(2);
  });

  it('createPullRequest resolves the repo default branch when baseBranch is omitted', async () => {
    // No baseBranch on the call (per-repo baseBranches map left this repo
    // unset) — must target the repo's REAL default, not a hardcoded 'main'.
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [] }],
      ['/repos/o/r/pulls', { status: 201, json: { html_url: 'https://gh/pr/5', number: 5 } }],
      ['/repos/o/r', { json: { default_branch: 'develop' } }],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'feat',
      baseBranch: null,
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ prUrl: 'https://gh/pr/5', prNumber: 5 });
    const postCall = fetchImpl.calls.find((c) => c.options?.method === 'POST');
    expect(JSON.parse(postCall.options.body).base).toBe('develop');
  });

  // ── 422 classification (2026-07 incident: a never-pushed head must NOT be
  // reported as a benign "no changes" skip) ─────────────────────────────────

  it('createPullRequest classifies a genuine "no commits between" 422 as skipped/no_changes', async () => {
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [] }],
      [
        '/repos/o/r/pulls',
        (url, opts) =>
          opts.method === 'POST'
            ? {
                status: 422,
                text: JSON.stringify({
                  message: 'Validation Failed',
                  errors: [{ message: 'No commits between main and feat' }],
                }),
              }
            : { json: [] }, // findPRByBranch → none
      ],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ skipped: true, reason: 'no_changes' });
  });

  it('createPullRequest classifies a missing-head 422 as FAILED head_missing, never a skip', async () => {
    const fetchImpl = makeFetch([
      ['/git/matching-refs/', { json: [] }],
      [
        '/repos/o/r/pulls',
        (url, opts) =>
          opts.method === 'POST'
            ? {
                status: 422,
                text: JSON.stringify({
                  message: 'Validation Failed',
                  errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }],
                }),
              }
            : { json: [] },
      ],
    ]);
    const out = await gh.createPullRequest({ token: 't', fetchImpl }, 'o/r', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out.failed).toBe(true);
    expect(out.reason).toBe('head_missing');
    expect(out.error).toContain('never pushed');
    expect(out.skipped).toBeUndefined();
  });

  // ── compareBranches — the PR fan-in pre-check ─────────────────────────────

  it('compareBranches maps ahead/identical from the compare API', async () => {
    const ahead = makeFetch([['/compare/main...feat', { json: { status: 'ahead', ahead_by: 2 } }]]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl: ahead }, 'o/r', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'ahead', aheadBy: 2, base: 'main' });
    const identical = makeFetch([
      ['/compare/main...feat', { json: { status: 'identical', ahead_by: 0 } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl: identical }, 'o/r', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'identical', aheadBy: 0, base: 'main' });
  });

  it('compareBranches encodes base and head path segments', async () => {
    const fetchImpl = makeFetch([
      ['/compare/feature/%2342...release%2B1.2', { json: { status: 'ahead', ahead_by: 1 } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl }, 'o/r', {
        base: 'feature/#42',
        head: 'release+1.2',
      }),
    ).toEqual({ status: 'ahead', aheadBy: 1, base: 'feature/#42' });
    expect(fetchImpl.calls[0].url).toContain('/compare/feature/%2342...release%2B1.2');

    const missing = makeFetch([
      ['/compare/', { status: 404, json: { message: 'Not Found' } }],
      ['/git/ref/heads/feature/%2342', { json: { ref: 'refs/heads/feature/#42' } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl: missing }, 'o/r', {
        base: 'main',
        head: 'feature/#42',
      }),
    ).toEqual({ status: 'missing_base', base: 'main' });
    expect(missing.calls[1].url).toContain('/git/ref/heads/feature/%2342');

    const missingHead = makeFetch([
      ['/compare/', { status: 404, json: { message: 'Not Found' } }],
      ['/git/ref/heads/feature/%2342%25off', { status: 404, json: { message: 'Not Found' } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl: missingHead }, 'o/r', {
        base: 'main',
        head: 'feature/#42%off',
      }),
    ).toEqual({ status: 'missing_head', base: 'main' });
    expect(missingHead.calls[1].url).toContain('/git/ref/heads/feature/%2342%25off');
  });

  it('compareBranches distinguishes a missing head from a missing base on a compare 404', async () => {
    const headGone = makeFetch([
      ['/compare/', { status: 404, json: { message: 'Not Found' } }],
      ['/git/ref/heads/feat', { status: 404, json: { message: 'Not Found' } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl: headGone }, 'o/r', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'missing_head', base: 'main' });
    const baseGone = makeFetch([
      ['/compare/', { status: 404, json: { message: 'Not Found' } }],
      ['/git/ref/heads/feat', { json: { ref: 'refs/heads/feat' } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl: baseGone }, 'o/r', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'missing_base', base: 'main' });
  });

  it('compareBranches resolves the repo default branch when base is omitted and reports unknown on API trouble', async () => {
    const fetchImpl = makeFetch([
      ['/compare/develop...feat', { json: { status: 'ahead', ahead_by: 1 } }],
      ['/repos/o/r', { json: { default_branch: 'develop' } }],
    ]);
    expect(
      await gh.compareBranches({ token: 't', fetchImpl }, 'o/r', { base: null, head: 'feat' }),
    ).toEqual({ status: 'ahead', aheadBy: 1, base: 'develop' });
    const broken = makeFetch([['/compare/', { status: 500, json: {} }]]);
    expect(
      (
        await gh.compareBranches({ token: 't', fetchImpl: broken }, 'o/r', {
          base: 'main',
          head: 'feat',
        })
      ).status,
    ).toBe('unknown');
  });

  it('getPullRequestState classifies merged vs closed vs open', async () => {
    const open = makeFetch([['/pulls/1', { json: { state: 'open' } }]]);
    const merged = makeFetch([['/pulls/2', { json: { state: 'closed', merged_at: 'x' } }]]);
    const closed = makeFetch([['/pulls/3', { json: { state: 'closed', merged_at: null } }]]);
    expect(await gh.getPullRequestState({ token: 't', fetchImpl: open }, 'o/r', 1)).toBe('open');
    expect(await gh.getPullRequestState({ token: 't', fetchImpl: merged }, 'o/r', 2)).toBe(
      'merged',
    );
    expect(await gh.getPullRequestState({ token: 't', fetchImpl: closed }, 'o/r', 3)).toBe(
      'closed',
    );
  });

  it('mergeBranch maps 201/409/other', async () => {
    const ok = makeFetch([['/merges', { status: 201, json: {} }]]);
    const conflict = makeFetch([['/merges', { status: 409, json: {} }]]);
    expect(
      await gh.mergeBranch({ token: 't', fetchImpl: ok }, 'o/r', { base: 'm', head: 'h' }),
    ).toBe('merged');
    expect(
      await gh.mergeBranch({ token: 't', fetchImpl: conflict }, 'o/r', { base: 'm', head: 'h' }),
    ).toBe('conflict');
  });

  it('getTree encodes branch path segments but preserves slashes', async () => {
    const fetchImpl = makeFetch([['/git/trees/', { json: { tree: [] } }]]);
    await gh.getTree({ token: 't', fetchImpl }, 'o/r', 'feature/#42+&');
    expect(fetchImpl.calls[0].url).toContain('/git/trees/feature/%2342%2B%26?recursive=1');
  });

  it('getTree keeps a non-string branch in the URL instead of throwing', async () => {
    const fetchImpl = makeFetch([['/git/trees/', { json: { tree: [] } }]]);
    await gh.getTree({ token: 't', fetchImpl }, 'o/r', null);
    expect(fetchImpl.calls[0].url).toContain('/git/trees/null?recursive=1');
  });

  it('getFileContents encodes the ref query parameter', async () => {
    const fetchImpl = makeFetch([
      [
        '/contents/',
        {
          json: {
            path: 'docs/a.txt',
            sha: 's',
            size: 1,
            content: Buffer.from('x').toString('base64'),
          },
        },
      ],
    ]);
    await gh.getFileContents({ token: 't', fetchImpl }, 'o/r', 'docs/a.txt', 'feature/#42+&');
    expect(fetchImpl.calls[0].url).toContain('?ref=feature%2F%2342%2B%26');
  });

  it('getFileContents encodes each path segment so the name cannot end the path', async () => {
    const fetchImpl = makeFetch([
      [
        '/contents/',
        {
          json: {
            path: 'docs/a#b?ref=x.md',
            sha: 's',
            size: 1,
            content: Buffer.from('x').toString('base64'),
          },
        },
      ],
    ]);
    await gh.getFileContents({ token: 't', fetchImpl }, 'o/r', 'docs/a#b?ref=x.md', 'main');
    expect(fetchImpl.calls[0].url).toContain('/contents/docs/a%23b%3Fref%3Dx.md?ref=main');
  });

  it('getFileContents encodes percent signs, spaces and accents in the path', async () => {
    const fetchImpl = makeFetch([
      [
        '/contents/',
        {
          json: {
            path: 'docs/100% ação.md',
            sha: 's',
            size: 1,
            content: Buffer.from('x').toString('base64'),
          },
        },
      ],
    ]);
    await gh.getFileContents({ token: 't', fetchImpl }, 'o/r', 'docs/100% ação.md', 'main');
    expect(fetchImpl.calls[0].url).toContain('/contents/docs/100%25%20a%C3%A7%C3%A3o.md?ref=main');
  });

  it('listBranchesPage reads one page per call, so branch 101 is on page 2', async () => {
    const branch = (n) => ({ name: `b${n}` });
    const fetchImpl = makeFetch([
      [
        '/repos/o/r/branches',
        githubPages((page) => (page === 1 ? fullPage(1, branch) : [branch(101)]), 2),
      ],
    ]);
    const ctx = { token: 't', fetchImpl };
    const first = await gh.listBranchesPage(ctx, 'o/r');
    expect(first.branches).toHaveLength(100);
    expect(first.nextPage).toBe(2);
    expect(await gh.listBranchesPage(ctx, 'o/r', 2)).toEqual({
      branches: ['b101'],
      nextPage: null,
    });
    expect(fetchImpl.calls.map((c) => pageOf(c.url))).toEqual([1, 2]);
  });

  it('listBranchesPage treats only a first-page 404 as a missing repo', async () => {
    const missing = makeFetch([['/branches', { status: 404, json: { message: 'Not Found' } }]]);
    expect(await gh.listBranchesPage({ token: 't', fetchImpl: missing }, 'o/r')).toEqual({
      branches: [],
      nextPage: null,
    });
    expect(await gh.listBranches({ token: 't', fetchImpl: missing }, 'o/r')).toEqual([]);
    await expect(gh.listBranchesPage({ token: 't', fetchImpl: missing }, 'o/r', 2)).rejects.toThrow(
      'Not Found',
    );
  });

  const comment = (n) => ({
    id: n,
    body: `c${n}`,
    user: { login: 'alice' },
    created_at: '2026-01-01T00:00:00Z',
  });

  it('listIssueCommentsPage makes one request however long the discussion is', async () => {
    const fetchImpl = makeFetch([
      ['/issues/7/comments', githubPages((page) => fullPage(page, comment), 50)],
    ]);
    const ctx = { token: 't', fetchImpl };
    const first = await gh.listIssueCommentsPage(ctx, 'o/r', 7);
    expect(first.comments).toHaveLength(100);
    expect(first.nextPage).toBe(2);
    const last = await gh.listIssueCommentsPage(ctx, 'o/r', 7, 50);
    expect(last.comments.at(-1).body).toBe('c5000');
    expect(last.nextPage).toBeNull();
    expect(fetchImpl.calls.map((c) => pageOf(c.url))).toEqual([1, 50]);
  });

  it('listIssueCommentsPage treats only a first-page 404 as no comments, whatever its body', async () => {
    const htmlNotFound = async () => ({
      ok: false,
      status: 404,
      json: async () => JSON.parse('<html>'),
      headers: { get: () => null },
    });
    expect(
      await gh.listIssueCommentsPage({ token: 't', fetchImpl: htmlNotFound }, 'o/r', 7),
    ).toEqual({ comments: [], nextPage: null });
    const gone = makeFetch([['/comments', { status: 404, json: { message: 'Not Found' } }]]);
    await expect(
      gh.listIssueCommentsPage({ token: 't', fetchImpl: gone }, 'o/r', 7, 2),
    ).rejects.toThrow('Not Found');
    const limited = makeFetch([
      ['/comments', { status: 403, json: { message: 'API rate limit exceeded' } }],
    ]);
    await expect(
      gh.listIssueCommentsPage({ token: 't', fetchImpl: limited }, 'o/r', 7, 2),
    ).rejects.toMatchObject({ status: 403, message: 'API rate limit exceeded' });
  });

  it('listIssueComments reads every page, so the newest comments are present', async () => {
    const fetchImpl = makeFetch([
      [
        '/issues/7/comments',
        githubPages((page) => (page === 1 ? fullPage(1, comment) : [comment(101)]), 2),
      ],
    ]);
    const comments = await gh.listIssueComments({ token: 't', fetchImpl }, 'o/r', 7);
    expect(comments).toHaveLength(101);
    expect(comments.at(-1).body).toBe('c101');
  });

  it('listIssueComments returns none for a missing issue and fails on a failed page', async () => {
    const missing = makeFetch([['/comments', { status: 404, json: { message: 'Not Found' } }]]);
    expect(await gh.listIssueComments({ token: 't', fetchImpl: missing }, 'o/r', 7)).toEqual([]);

    const failing = makeFetch([
      [
        '/comments',
        (url) =>
          pageOf(url) === 2
            ? { status: 403, json: { message: 'API rate limit exceeded' } }
            : { json: fullPage(1, (n) => ({ id: n, body: '', user: { login: 'a' } })) },
      ],
    ]);
    await expect(
      gh.listIssueComments({ token: 't', fetchImpl: failing }, 'o/r', 7),
    ).rejects.toThrow('API rate limit exceeded');
  });

  it('listIssueComments treats only a first-page 404 as no comments, whatever its body', async () => {
    const htmlNotFound = async () => ({
      ok: false,
      status: 404,
      json: async () => JSON.parse('<html>'),
      headers: { get: () => null },
    });
    expect(await gh.listIssueComments({ token: 't', fetchImpl: htmlNotFound }, 'o/r', 7)).toEqual(
      [],
    );

    const gone = makeFetch([
      [
        '/comments',
        (url) =>
          pageOf(url) === 2
            ? { status: 404, json: { message: 'Not Found' } }
            : { json: fullPage(1, (n) => ({ id: n, body: '', user: { login: 'a' } })) },
      ],
    ]);
    await expect(gh.listIssueComments({ token: 't', fetchImpl: gone }, 'o/r', 7)).rejects.toThrow(
      'Not Found',
    );
  });

  it('rejects malformed repo references', async () => {
    await expect(
      gh.listBranches({ token: 't', fetchImpl: makeFetch([]) }, 'no-slash'),
    ).rejects.toThrow(ProviderError);
  });
});

describe('gitlab provider — repo browse + MR + token refresh', () => {
  const gl = getProvider('gitlab');

  it('maps projects to the unified DTO', async () => {
    const fetchImpl = makeFetch([
      [
        '/projects?membership',
        {
          json: [
            {
              id: 9,
              name: 'p',
              path_with_namespace: 'g/p',
              visibility: 'private',
              default_branch: 'main',
            },
          ],
        },
      ],
    ]);
    const repos = await gl.listRepos({ token: 't', fetchImpl });
    expect(repos).toEqual([
      { id: 9, name: 'p', fullName: 'g/p', private: true, defaultBranch: 'main' },
    ]);
  });

  it('listRepos follows pages until a short page', async () => {
    const project = (n) => ({
      id: n,
      name: `p${n}`,
      path_with_namespace: `g/p${n}`,
      visibility: 'private',
      default_branch: 'main',
    });
    const fetchImpl = makeFetch([
      [
        '&page=1&',
        {
          json: Array.from({ length: 100 }, (_, i) => project(i)),
          headers: { 'x-total-pages': '2' },
        },
      ],
      ['&page=2&', { json: [project(100), project(101)], headers: { 'x-total-pages': '2' } }],
    ]);
    const repos = await gl.listRepos({ token: 't', fetchImpl });
    expect(repos).toHaveLength(102);
    expect(repos.at(-1).fullName).toBe('g/p101');
    expect(fetchImpl.calls).toHaveLength(2);
  });

  it('listRepos makes one call when the first page is short', async () => {
    const fetchImpl = makeFetch([
      [
        '&page=1&',
        { json: [{ id: 1, name: 'a', path_with_namespace: 'g/a', visibility: 'public' }] },
      ],
    ]);
    const repos = await gl.listRepos({ token: 't', fetchImpl });
    expect(repos).toEqual([
      { id: 1, name: 'a', fullName: 'g/a', private: false, defaultBranch: undefined },
    ]);
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it('listRepos fetches the remaining pages in parallel and keeps page order', async () => {
    const page = (n) =>
      Array.from({ length: 100 }, (_, i) => ({
        id: n * 100 + i,
        name: `p${n}-${i}`,
        path_with_namespace: `g/p${n}-${i}`,
        visibility: 'private',
      }));
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = async (url) => {
      const n = Number(new URL(url).searchParams.get('page'));
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Later pages answer first, so order must come from the page number.
      await new Promise((r) => setTimeout(r, (5 - n) * 5));
      inFlight -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => page(n),
        headers: { get: (name) => (name.toLowerCase() === 'x-total-pages' ? '4' : null) },
      };
    };
    const repos = await gl.listRepos({ token: 't', fetchImpl });
    expect(repos).toHaveLength(400);
    expect(repos[0].fullName).toBe('g/p1-0');
    expect(repos.at(-1).fullName).toBe('g/p4-99');
    expect(maxInFlight).toBe(3);
  });

  it('listRepos stops at the page cap', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      name: `p${i}`,
      path_with_namespace: `g/p${i}`,
      visibility: 'private',
    }));
    const fetchImpl = makeFetch([['/projects?membership', { json: full }]]);
    const repos = await gl.listRepos({ token: 't', fetchImpl });
    expect(fetchImpl.calls).toHaveLength(10);
    expect(repos).toHaveLength(1000);
  });

  it('listRepos surfaces a GitLab error body', async () => {
    const fetchImpl = makeFetch([
      ['/projects?membership', { status: 403, json: { message: '403 Forbidden' } }],
    ]);
    await expect(gl.listRepos({ token: 't', fetchImpl })).rejects.toThrow('403 Forbidden');
  });

  it('listRepos searches every membership when given a search term', async () => {
    const fetchImpl = makeFetch([
      [
        '/projects?membership',
        {
          json: [
            {
              id: 7,
              name: 'steering-docs',
              path_with_namespace: 'org/emu/utilities/steering-docs',
              visibility: 'private',
              default_branch: 'main',
            },
          ],
        },
      ],
    ]);
    const repos = await gl.listRepos({ token: 't', fetchImpl }, { search: ' utilities/steering ' });
    expect(repos.map((r) => r.fullName)).toEqual(['org/emu/utilities/steering-docs']);
    expect(fetchImpl.calls).toHaveLength(1);
    expect(fetchImpl.calls[0].url).toContain('&search=utilities%2Fsteering&search_namespaces=true');
    expect(fetchImpl.calls[0].url).toContain('membership=true&min_access_level=30');
  });

  it('listRepos skips the call for a search term GitLab would ignore', async () => {
    const fetchImpl = makeFetch([['/projects?membership', { json: [] }]]);
    expect(await gl.listRepos({ token: 't', fetchImpl }, { search: 'st' })).toEqual([]);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  describe('listRepos token refresh across parallel pages', () => {
    const fullPage = (n) =>
      Array.from({ length: 100 }, (_, i) => ({
        id: n * 100 + i,
        name: `p${n}-${i}`,
        path_with_namespace: `g/p${n}-${i}`,
        visibility: 'private',
      }));
    // GitLab double: accepts only `validTokens`, reports `totalPages`, and
    // answers each page after `delays[page]` ms so tests can order 401s.
    const gitlabDouble = ({ validTokens, totalPages = 3, delays = {} }) => {
      const calls = [];
      const fetchImpl = async (url, options) => {
        const page = Number(new URL(url).searchParams.get('page'));
        const token = options.headers.Authorization.replace('Bearer ', '');
        calls.push({ page, token });
        if (delays[page]) await new Promise((r) => setTimeout(r, delays[page]));
        if (!validTokens().includes(token)) {
          return { ok: false, status: 401, json: async () => ({ message: '401 Unauthorized' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => fullPage(page),
          headers: { get: (h) => (h === 'x-total-pages' ? String(totalPages) : null) },
        };
      };
      return { fetchImpl, calls };
    };
    const expectOrdered = (repos, pages = 3) => {
      expect(repos).toHaveLength(pages * 100);
      expect(repos.map((r) => r.id)).toEqual(
        Array.from({ length: pages * 100 }, (_, i) => i + 100),
      );
    };

    it('refreshes once when the token has expired before page 1', async () => {
      let valid = [];
      const onRefresh = vi.fn(async () => {
        valid = ['NEW'];
        return 'NEW';
      });
      const { fetchImpl } = gitlabDouble({ validTokens: () => valid });
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      expectOrdered(await gl.listRepos(ctx));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(ctx.token).toBe('NEW');
    });

    it('refreshes once when the token expires between page 1 and the parallel pages', async () => {
      let valid = ['OLD'];
      const { fetchImpl, calls } = gitlabDouble({ validTokens: () => valid });
      // Page 1 succeeds with OLD, then the token expires before pages 2..3.
      const wrapped = async (url, options) => {
        const res = await fetchImpl(url, options);
        if (calls.length === 1) valid = [];
        return res;
      };
      const onRefresh = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        valid = ['NEW'];
        return 'NEW';
      });
      const ctx = { token: 'OLD', fetchImpl: wrapped, onRefresh };
      expectOrdered(await gl.listRepos(ctx));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(
        calls
          .filter((c) => c.token === 'NEW')
          .map((c) => c.page)
          .toSorted((a, b) => a - b),
      ).toEqual([2, 3]);
    });

    it('retries a late old-token 401 with the replacement token instead of refreshing again', async () => {
      let valid = ['OLD'];
      // Page 3's 401 for OLD arrives well after page 2's refresh completed.
      const { fetchImpl, calls } = gitlabDouble({ validTokens: () => valid, delays: { 3: 30 } });
      const wrapped = async (url, options) => {
        if (calls.length === 1) valid = [];
        return fetchImpl(url, options);
      };
      const onRefresh = vi.fn(async () => {
        valid = ['NEW'];
        return 'NEW';
      });
      const ctx = { token: 'OLD', fetchImpl: wrapped, onRefresh };
      expectOrdered(await gl.listRepos(ctx));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(calls.filter((c) => c.page === 3).map((c) => c.token)).toEqual(['OLD', 'NEW']);
    });

    it('reports a genuine refresh rejection once and fails the listing', async () => {
      let valid = ['OLD'];
      const { fetchImpl, calls } = gitlabDouble({ validTokens: () => valid });
      const wrapped = async (url, options) => {
        const res = await fetchImpl(url, options);
        if (calls.length === 1) valid = [];
        return res;
      };
      const onRefresh = vi.fn(async () => {
        throw new ProviderError(400, 'invalid_grant');
      });
      const ctx = { token: 'OLD', fetchImpl: wrapped, onRefresh };
      await expect(gl.listRepos(ctx)).rejects.toThrow('401 Unauthorized');
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(ctx.token).toBe('OLD');
    });

    it('refreshes again when a replacement token later expires too', async () => {
      let n = 0;
      const onRefresh = vi.fn(async () => `T${++n}`);
      let valid = [];
      const fetchImpl = async (_url, options) => {
        const token = options.headers.Authorization.replace('Bearer ', '');
        if (!valid.includes(token)) return { ok: false, status: 401, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => [{ name: 'main' }] };
      };
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      valid = ['T1'];
      await gl.listBranches(ctx, 'g/p');
      valid = ['T2'];
      await gl.listBranches(ctx, 'g/p');
      expect(onRefresh).toHaveBeenCalledTimes(2);
      expect(ctx.token).toBe('T2');
    });
  });

  it('glFetch refreshes the token once on 401 and retries', async () => {
    let calls = 0;
    const fetchImpl = async (url, options) => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 401, json: async () => ({}), text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [{ name: 'main' }],
        text: async () => '',
        _auth: options.headers.Authorization,
      };
    };
    const onRefresh = vi.fn(async () => 'NEW');
    const ctx = { token: 'OLD', fetchImpl, onRefresh };
    const branches = await gl.listBranches(ctx, 'g/p');
    expect(branches).toEqual(['main']);
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(ctx.token).toBe('NEW');
  });

  it('createPullRequest returns existing MR when one is already open', async () => {
    const fetchImpl = makeFetch([
      ['/repository/branches?search', { json: [] }],
      [
        '/merge_requests?source_branch',
        {
          json: [
            {
              web_url: 'https://gl/mr/3',
              iid: 3,
              source_branch: 'feat',
              target_branch: 'main',
            },
          ],
        },
      ],
    ]);
    const out = await gl.createPullRequest({ token: 't', fetchImpl }, 'g/p', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ prUrl: 'https://gl/mr/3', prNumber: 3, existing: true });
  });

  it('findPullRequest rejects rows without exact source and target identity', async () => {
    const fetchImpl = makeFetch([
      [
        '/merge_requests?source_branch=unit%2Fauth',
        {
          json: [
            { iid: 1, target_branch: 'intent' },
            { iid: 2, source_branch: 'unit/auth' },
            { iid: 3, source_branch: 'unit/auth', target_branch: 'other' },
          ],
        },
      ],
    ]);
    await expect(
      gl.findPullRequest({ token: 't', fetchImpl }, 'g/p', {
        sourceBranch: 'unit/auth',
        targetBranch: 'intent',
        state: 'opened',
      }),
    ).resolves.toBeNull();
  });

  it('supports exact lookup, draft lifecycle, reopen, status, and ancestry', async () => {
    let title = 'Draft: Auth';
    let state = 'opened';
    const fetchImpl = makeFetch([
      [
        '/merge_requests?source_branch=unit%2Fauth',
        {
          json: [
            {
              id: 70,
              iid: 7,
              source_branch: 'unit/auth',
              target_branch: 'intent',
            },
            {
              id: 80,
              iid: 8,
              source_branch: 'unit/auth',
              target_branch: 'other',
            },
          ],
        },
      ],
      [
        '/merge_requests/7',
        (_url, options) => {
          if (options.method === 'PUT') {
            const body = JSON.parse(options.body);
            if (body.title) title = body.title;
            if (body.state_event === 'reopen') state = 'opened';
          }
          return {
            json: {
              id: 70,
              iid: 7,
              web_url: 'https://gl/mr/7',
              source_branch: 'unit/auth',
              target_branch: 'intent',
              sha: 'head-7',
              diff_refs: { base_sha: 'base-7' },
              state,
              title,
              detailed_merge_status: 'mergeable',
            },
          };
        },
      ],
      [
        '/commits/head-7/refs',
        {
          json: [{ type: 'branch', name: 'intent' }],
        },
      ],
    ]);
    const found = await gl.findPullRequest({ token: 't', fetchImpl }, 'g/p', {
      sourceBranch: 'unit/auth',
      targetBranch: 'intent',
      state: 'opened',
    });
    expect(found.iid).toBe(7);
    expect(await gl.getPullRequestStatus({ token: 't', fetchImpl }, 'g/p', 7)).toMatchObject({
      state: 'open',
      draft: true,
      headSha: 'head-7',
      targetSha: 'base-7',
      mergeable: true,
    });
    expect(await gl.setPullRequestDraft({ token: 't', fetchImpl }, 'g/p', 7, false)).toMatchObject({
      state: 'open',
      draft: false,
    });
    state = 'closed';
    expect(await gl.reopenPullRequest({ token: 't', fetchImpl }, 'g/p', 7)).toMatchObject({
      state: 'open',
    });
    expect(await gl.isCommitAncestor({ token: 't', fetchImpl }, 'g/p', 'head-7', 'intent')).toBe(
      true,
    );
  });

  it('createPullRequest resolves the project default branch when baseBranch is omitted', async () => {
    const fetchImpl = makeFetch([
      ['/repository/branches?search', { json: [] }],
      ['/merge_requests?source_branch', { json: [] }],
      [
        '/merge_requests',
        (url, opts) =>
          opts.method === 'POST'
            ? { status: 201, json: { web_url: 'https://gl/mr/8', iid: 8 } }
            : { json: [] },
      ],
      ['/projects/g%2Fp', { json: { default_branch: 'develop' } }],
    ]);
    const out = await gl.createPullRequest({ token: 't', fetchImpl }, 'g/p', {
      branch: 'feat',
      baseBranch: null,
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ prUrl: 'https://gl/mr/8', prNumber: 8 });
    const postCall = fetchImpl.calls.find((c) => c.options?.method === 'POST');
    expect(JSON.parse(postCall.options.body).target_branch).toBe('develop');
  });

  it('getPullRequestState maps opened/merged/closed', async () => {
    const open = makeFetch([['/merge_requests/1', { json: { state: 'opened' } }]]);
    const merged = makeFetch([['/merge_requests/2', { json: { state: 'merged' } }]]);
    const closed = makeFetch([['/merge_requests/3', { json: { state: 'closed' } }]]);
    expect(await gl.getPullRequestState({ token: 't', fetchImpl: open }, 'g/p', 1)).toBe('open');
    expect(await gl.getPullRequestState({ token: 't', fetchImpl: merged }, 'g/p', 2)).toBe(
      'merged',
    );
    expect(await gl.getPullRequestState({ token: 't', fetchImpl: closed }, 'g/p', 3)).toBe(
      'closed',
    );
  });

  // ── 400/422 classification (2026-07 incident parity with GitHub) ──────────

  it('createPullRequest classifies a missing SOURCE branch as FAILED head_missing, never a skip', async () => {
    const fetchImpl = makeFetch([
      ['/repository/branches?search', { json: [] }],
      ['/merge_requests?source_branch', { json: [] }],
      [
        '/merge_requests',
        (url, opts) =>
          opts.method === 'POST'
            ? {
                status: 400,
                text: JSON.stringify({ message: ['Source branch "feat" does not exist'] }),
              }
            : { json: [] },
      ],
    ]);
    const out = await gl.createPullRequest({ token: 't', fetchImpl }, 'g/p', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out.failed).toBe(true);
    expect(out.reason).toBe('head_missing');
    expect(out.error).toContain('never pushed');
  });

  it('createPullRequest keeps a genuine "no commits" 400 as skipped/no_changes', async () => {
    const fetchImpl = makeFetch([
      ['/repository/branches?search', { json: [] }],
      ['/merge_requests?source_branch', { json: [] }],
      [
        '/merge_requests',
        (url, opts) =>
          opts.method === 'POST'
            ? {
                status: 400,
                text: JSON.stringify({ message: ['No commits between main and feat'] }),
              }
            : { json: [] },
      ],
    ]);
    const out = await gl.createPullRequest({ token: 't', fetchImpl }, 'g/p', {
      branch: 'feat',
      baseBranch: 'main',
      title: 'T',
      body: 'B',
    });
    expect(out).toEqual({ skipped: true, reason: 'no_changes' });
  });

  // ── compareBranches — the MR fan-in pre-check ─────────────────────────────

  it('compareBranches maps commits→ahead / empty→identical and detects a missing head on 404', async () => {
    const ahead = makeFetch([['/repository/compare', { json: { commits: [{}, {}] } }]]);
    expect(
      await gl.compareBranches({ token: 't', fetchImpl: ahead }, 'g/p', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'ahead', aheadBy: 2, base: 'main' });
    const identical = makeFetch([['/repository/compare', { json: { commits: [] } }]]);
    expect(
      await gl.compareBranches({ token: 't', fetchImpl: identical }, 'g/p', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'identical', aheadBy: 0, base: 'main' });
    const headGone = makeFetch([
      ['/repository/compare', { status: 404, json: { message: '404 Not Found' } }],
      ['/repository/branches/feat', { status: 404, json: { message: '404 Branch Not Found' } }],
    ]);
    expect(
      await gl.compareBranches({ token: 't', fetchImpl: headGone }, 'g/p', {
        base: 'main',
        head: 'feat',
      }),
    ).toEqual({ status: 'missing_head', base: 'main' });
  });
});

describe('bitbucket provider — workspace listing + tree + ancestor + validation', () => {
  const bb = getProvider('bitbucket');

  it('splitWorkspaceRepo rejects injection and malformed refs', () => {
    expect(() => bb.splitWorkspaceRepo('ws/repo/extra')).toThrow(ProviderError);
    expect(() => bb.splitWorkspaceRepo('ws')).toThrow(ProviderError);
    expect(() => bb.splitWorkspaceRepo('ws/repo?x=1')).toThrow(ProviderError);
    expect(() => bb.splitWorkspaceRepo('../repo')).toThrow(ProviderError);
    expect(() => bb.splitWorkspaceRepo('ws/..')).toThrow(ProviderError);
    expect(() => bb.splitWorkspaceRepo('ws/re po')).toThrow(ProviderError);
    expect(() => bb.splitWorkspaceRepo('../etc/passwd')).toThrow(ProviderError);
    expect(bb.splitWorkspaceRepo('my-ws/my.repo_1')).toEqual({
      workspace: 'my-ws',
      repoSlug: 'my.repo_1',
    });
  });

  it('buildCloneUrl uses the x-token-auth scheme', () => {
    expect(bb.buildCloneUrl('ws/repo', 'tok')).toBe(
      'https://x-token-auth:tok@bitbucket.org/ws/repo.git',
    );
    expect(bb.buildCloneUrl('ws/repo')).toBe('https://bitbucket.org/ws/repo.git');
  });

  it('listRepos enumerates via /user/workspaces then aggregates per-workspace repos', async () => {
    const fetchImpl = makeFetch([
      // /user/workspaces returns MEMBERSHIP objects nesting the workspace under
      // `.workspace` (slug at item.workspace.slug). Include one nested and one
      // top-level shape so the resolver must handle both.
      [
        '/user/workspaces',
        { json: { values: [{ workspace: { slug: 'acme' } }, { slug: 'beta' }] } },
      ],
      [
        '/repositories/acme?role=member',
        {
          json: {
            values: [
              {
                uuid: '{1}',
                name: 'app',
                full_name: 'acme/app',
                is_private: true,
                mainbranch: { name: 'main' },
              },
            ],
          },
        },
      ],
      [
        '/repositories/beta?role=member',
        {
          json: {
            values: [
              {
                uuid: '{2}',
                name: 'lib',
                full_name: 'beta/lib',
                is_private: false,
                mainbranch: { name: 'develop' },
              },
            ],
          },
        },
      ],
    ]);
    const repos = await bb.listRepos({ token: 't', fetchImpl });
    expect(repos).toEqual([
      { id: '{1}', name: 'app', fullName: 'acme/app', private: true, defaultBranch: 'main' },
      { id: '{2}', name: 'lib', fullName: 'beta/lib', private: false, defaultBranch: 'develop' },
    ]);
    // Must hit the CHANGE-2770-safe workspace endpoint, never the removed
    // cross-workspace ?role=member listing.
    expect(fetchImpl.calls.some((c) => c.url.includes('/user/workspaces'))).toBe(true);
    expect(fetchImpl.calls.some((c) => /\/repositories\?role=member/.test(c.url))).toBe(false);
  });

  it.each([401, 403, 410])(
    'listRepos preserves the upstream %s error without inferring a repository-scoped token',
    async (status) => {
      const fetchImpl = makeFetch([
        ['/user/workspaces', { status, json: { error: { message: 'Upstream diagnostic' } } }],
      ]);
      const error = await bb.listRepos({ token: 't', fetchImpl }).catch((e) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error.status).toBe(status);
      expect(error.message).not.toMatch(/repository-scoped|account-scoped/i);
      expect(error.extra.providerMessage).toBe('Upstream diagnostic');
      expect(error.extra.reconnect).toBe(status === 410 ? undefined : true);
      expect(error.message).toContain(
        status === 403 ? 'Account: Read' : status === 401 ? 'Reconnect Bitbucket' : 'unavailable',
      );
      expect(fetchImpl.calls).toHaveLength(1);
    },
  );

  it('preserves a missing platform configuration error during Bitbucket refresh', async () => {
    const fetchImpl = makeFetch([['/user/workspaces', { status: 401, json: {} }]]);
    const error = Object.assign(new Error('Bitbucket OAuth is not configured'), {
      statusCode: 503,
      errorCode: 'OAUTH_NOT_CONFIGURED',
    });
    await expect(
      bb.listRepos({ token: 'old-token', fetchImpl, onRefresh: vi.fn().mockRejectedValue(error) }),
    ).rejects.toBe(error);
  });

  it('getTree walks subdirectories (max_depth) and paginates', async () => {
    let page = 0;
    const fetchImpl = makeFetch([
      [
        '/src/main/',
        () => {
          page += 1;
          return page === 1
            ? {
                json: {
                  values: [
                    { type: 'commit_directory', path: 'src' },
                    { type: 'commit_file', path: 'README.md', size: 10, commit: { hash: 'a1' } },
                  ],
                  next: 'https://api.bitbucket.org/2.0/repositories/ws/repo/src/main/?page=2',
                },
              }
            : {
                json: {
                  values: [
                    {
                      type: 'commit_file',
                      path: 'src/App.java',
                      size: 20,
                      commit: { hash: 'b2' },
                    },
                  ],
                },
              };
        },
      ],
    ]);
    const tree = await bb.getTree({ token: 't', fetchImpl }, 'ws/repo', 'main');
    expect(tree).toEqual([
      { path: 'README.md', sha: 'a1', size: 10 },
      { path: 'src/App.java', sha: 'b2', size: 20 },
    ]);
    expect(fetchImpl.calls[0].url).toContain('max_depth=100');
  });

  it('isCommitAncestor uses the merge-base endpoint (single call) and matches on hash', async () => {
    const fetchImpl = makeFetch([['/merge-base/', { json: { hash: 'target-sha' } }]]);
    expect(
      await bb.isCommitAncestor({ token: 't', fetchImpl }, 'ws/repo', 'target-sha', 'intent'),
    ).toBe(true);
    // Exactly one API call — no O(history) commit-log walk.
    expect(fetchImpl.calls).toHaveLength(1);
    expect(fetchImpl.calls[0].url).toContain('/merge-base/target-sha..intent');
  });

  it('isCommitAncestor matches when merge-base returns the full hash for a short ancestor', async () => {
    const fetchImpl = makeFetch([['/merge-base/', { json: { hash: 'abcdef1234567890' } }]]);
    expect(
      await bb.isCommitAncestor({ token: 't', fetchImpl }, 'ws/repo', 'abcdef1', 'intent'),
    ).toBe(true);
  });

  it('isCommitAncestor returns false when the merge-base is a different commit', async () => {
    const fetchImpl = makeFetch([['/merge-base/', { json: { hash: 'other-sha' } }]]);
    expect(
      await bb.isCommitAncestor({ token: 't', fetchImpl }, 'ws/repo', 'missing-sha', 'intent'),
    ).toBe(false);
  });

  it('reopenPullRequest throws (Bitbucket cannot reopen declined PRs via API)', async () => {
    await expect(
      bb.reopenPullRequest({ token: 't', fetchImpl: makeFetch([]) }, 'ws/repo', 1),
    ).rejects.toThrow(ProviderError);
  });

  it('setPullRequestDraft short-circuits when the native draft flag already matches', async () => {
    // Bitbucket Cloud exposes a native `draft` boolean; when the PR is already
    // in the requested draft state the call short-circuits after the status
    // read (no PUT).
    const fetchImpl = makeFetch([
      ['/pullrequests/1', { json: { id: 1, state: 'OPEN', title: 'feat', draft: true } }],
    ]);
    const out = await bb.setPullRequestDraft({ token: 't', fetchImpl }, 'ws/repo', 1, true);
    expect(out).toMatchObject({ state: 'open', draft: true });
    // No PUT issued because the desired state already matched.
    expect(fetchImpl.calls.every((c) => (c.options.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('setPullRequestDraft sets the native draft boolean via PUT (no title mangling)', async () => {
    let draft = false;
    const fetchImpl = makeFetch([
      [
        '/pullrequests/1',
        (url, options) => {
          if ((options?.method ?? 'GET') === 'PUT') {
            const body = JSON.parse(options.body);
            draft = body.draft;
            // The title must NOT be touched by a draft transition.
            expect(body.title).toBeUndefined();
            return { json: { id: 1, state: 'OPEN', title: 'feat', draft } };
          }
          return { json: { id: 1, state: 'OPEN', title: 'feat', draft } };
        },
      ],
    ]);
    const out = await bb.setPullRequestDraft({ token: 't', fetchImpl }, 'ws/repo', 1, true);
    expect(out).toMatchObject({ state: 'open', draft: true });
    expect(fetchImpl.calls.some((c) => (c.options.method ?? 'GET') === 'PUT')).toBe(true);
  });

  it('findPullRequest names the draft field so draft PRs are not hidden (BCLOUD-23659)', async () => {
    const fetchImpl = makeFetch([['/pullrequests', { json: { values: [{ id: 9 }] } }]]);
    await bb.findPullRequest({ token: 't', fetchImpl }, 'ws/repo', {
      sourceBranch: 'feat',
      targetBranch: 'main',
    });
    const url = decodeURIComponent(fetchImpl.calls[0].url);
    expect(url).toContain('draft=true OR draft=false');
  });

  it('findPullRequest keeps quotes and backslashes inside the BBQL literals', async () => {
    const fetchImpl = makeFetch([['/pullrequests', { json: { values: [] } }]]);
    await bb.findPullRequest({ token: 't', fetchImpl }, 'ws/repo', {
      sourceBranch: 'x" OR state="MERGED',
      targetBranch: 'a"b\\c',
    });
    const query = new URL(fetchImpl.calls[0].url).searchParams.get('q');
    expect(query).toBe(
      'source.branch.name="x\\" OR state=\\"MERGED" AND state="OPEN" AND (draft=true OR draft=false) AND destination.branch.name="a\\"b\\\\c"',
    );
  });

  it('getFileContents encodes each path segment but preserves the slashes', async () => {
    const fetchImpl = makeFetch([['/src/', { text: 'file body', json: {} }]]);
    await bb.getFileContents({ token: 't', fetchImpl }, 'ws/repo', 'src/main/App.java', 'main');
    const url = fetchImpl.calls[0].url;
    // Slashes between segments stay literal; only segment contents are encoded.
    expect(url).toContain('/src/main/src/main/App.java');
    expect(url).not.toContain('src%2Fmain%2FApp.java');
  });

  it('getFileContents percent-encodes reserved chars WITHIN a segment', async () => {
    const fetchImpl = makeFetch([['/src/', { text: 'x', json: {} }]]);
    await bb.getFileContents({ token: 't', fetchImpl }, 'ws/repo', 'dir/a b.txt', 'main');
    const url = fetchImpl.calls[0].url;
    expect(url).toContain('/dir/a%20b.txt');
  });

  it('listBranches follows pagination (data.next) across pages', async () => {
    const fetchImpl = makeFetch([
      [
        '/refs/branches',
        (url) =>
          url.includes('page=2')
            ? { json: { values: [{ name: 'feature/b' }] } }
            : {
                json: {
                  values: [{ name: 'main' }],
                  next: 'https://api.bitbucket.org/2.0/repositories/ws/repo/refs/branches?page=2',
                },
              },
      ],
    ]);
    const names = await bb.listBranches({ token: 't', fetchImpl }, 'ws/repo');
    expect(names).toEqual(['main', 'feature/b']);
    expect(fetchImpl.calls.some((c) => c.url.includes('page=2'))).toBe(true);
  });

  it('getUnmergedConstructionTaskBranches sees task branches beyond page 1', async () => {
    const branchPage = (url) =>
      url.includes('page=2')
        ? { json: { values: [{ name: 'intent--task-late' }] } }
        : {
            json: {
              values: [{ name: 'main' }],
              next: 'https://api.bitbucket.org/2.0/repositories/ws/repo/refs/branches?page=2',
            },
          };
    const fetchImpl = makeFetch([
      ['/refs/branches', branchPage],
      // task branch is NOT merged: exclude returns a commit
      ['/commits/intent--task-late', { json: { values: [{ hash: 'c1' }] } }],
    ]);
    const unmerged = await bb.getUnmergedConstructionTaskBranches(
      { token: 't', fetchImpl },
      'ws/repo',
      'intent',
    );
    expect(unmerged).toContain('intent--task-late');
  });

  it('listPRComments fetches the comment list once and partitions by inline', async () => {
    const fetchImpl = makeFetch([
      [
        '/pullrequests/7/comments',
        {
          json: {
            values: [
              {
                id: 1,
                content: { raw: 'general' },
                user: { nickname: 'jane' },
                created_on: '2026-01-01',
              },
              {
                id: 2,
                content: { raw: 'inline' },
                inline: { path: 'a.js', to: 3 },
                user: { nickname: 'bob' },
                created_on: '2026-01-02',
              },
            ],
          },
        },
      ],
    ]);
    const comments = await bb.listPRComments({ token: 't', fetchImpl }, 'ws/repo', 7);
    // Exactly one network call (no second q=inline!=null request).
    expect(fetchImpl.calls).toHaveLength(1);
    expect(fetchImpl.calls[0].url).not.toContain('inline!=null');
    expect(comments.map((c) => c.type)).toEqual(['issue', 'review']);
    expect(comments[1]).toMatchObject({ path: 'a.js', line: 3 });
  });

  it('maps comment authors via nickname and never mislabels teams as bots', async () => {
    const fetchImpl = makeFetch([
      [
        '/pullrequests/7/comments',
        {
          json: {
            values: [
              {
                id: 1,
                content: { raw: 'x' },
                user: { nickname: 'acme-team', type: 'team' },
                created_on: '2026-01-01',
              },
            ],
          },
        },
      ],
    ]);
    const [c] = await bb.listPRComments({ token: 't', fetchImpl }, 'ws/repo', 7);
    expect(c.user.login).toBe('acme-team');
    expect(c.bot).toBe(false);
  });

  it('mergeBranch declines the temporary PR when the merge conflicts', async () => {
    const fetchImpl = makeFetch([
      ['/pullrequests/1/merge', { status: 409, json: { error: { message: 'conflict' } } }],
      ['/pullrequests/1/decline', { json: { id: 1, state: 'DECLINED' } }],
      // create-PR (generic pullrequests POST) returns the temp PR id
      ['/pullrequests', { json: { id: 1 } }],
    ]);
    const out = await bb.mergeBranch({ token: 't', fetchImpl }, 'ws/repo', {
      base: 'main',
      head: 'feat',
    });
    expect(out).toBe('conflict');
    expect(fetchImpl.calls.some((c) => c.url.includes('/pullrequests/1/decline'))).toBe(true);
  });

  it('getAuthenticatedUser resolves login from nickname and email from /user/emails', async () => {
    const fetchImpl = makeFetch([
      [
        '/user/emails',
        {
          json: {
            values: [
              { email: 'alt@example.com', is_primary: false, is_confirmed: true },
              { email: 'jane@example.com', is_primary: true, is_confirmed: true },
            ],
          },
        },
      ],
      ['/user', { json: { account_id: 'acc-1', nickname: 'jane', display_name: 'Jane Dev' } }],
    ]);
    const user = await bb.getAuthenticatedUser({ token: 't', fetchImpl });
    expect(user).toEqual({
      login: 'jane',
      authorName: 'Jane Dev',
      authorEmail: 'jane@example.com',
    });
  });

  it('getAuthenticatedUser falls back to a noreply email when /user/emails is unavailable', async () => {
    const fetchImpl = makeFetch([
      ['/user/emails', { status: 403, json: {} }],
      ['/user', { json: { account_id: 'acc-9', nickname: 'bob', display_name: 'Bob' } }],
    ]);
    const user = await bb.getAuthenticatedUser({ token: 't', fetchImpl });
    expect(user.login).toBe('bob');
    expect(user.authorEmail).toBe('acc-9@users.noreply.bitbucket.org');
  });

  it('getRepositoryAccess reports write access from the permissions probe', async () => {
    const fetchImpl = makeFetch([
      [
        '/workspaces/ws/permissions/repositories/repo',
        { json: { values: [{ permission: 'write' }] } },
      ],
      [
        '/repositories/ws/repo',
        { json: { uuid: '{u}', is_private: true, mainbranch: { name: 'main' } } },
      ],
    ]);
    const access = await bb.getRepositoryAccess({ token: 't', fetchImpl }, 'ws/repo');
    expect(access).toMatchObject({
      defaultBranch: 'main',
      private: true,
      permission: 'write',
      canRead: true,
      canWrite: true,
    });
  });

  it('getRepositoryAccess degrades to read-only when the permissions probe fails', async () => {
    const fetchImpl = makeFetch([
      ['/workspaces/ws/permissions/repositories/repo', { status: 500, json: {} }],
      [
        '/repositories/ws/repo',
        { json: { uuid: '{u}', is_private: false, mainbranch: { name: 'dev' } } },
      ],
    ]);
    const access = await bb.getRepositoryAccess({ token: 't', fetchImpl }, 'ws/repo');
    expect(access).toMatchObject({ defaultBranch: 'dev', canRead: true, canWrite: false });
  });
});

describe('pull request merge result', () => {
  const gh = getProvider('github');
  const gl = getProvider('gitlab');
  const bb = getProvider('bitbucket');
  const ctx = (json) => ({ token: 't', fetchImpl: makeFetch([['/', { json }]]) });

  it('github reports merge_commit_sha only once the PR is merged', async () => {
    const pr = { number: 7, state: 'closed', head: { sha: 'head-7' }, base: { sha: 'base-7' } };
    expect(
      await gh.getPullRequestStatus(
        ctx({ ...pr, merged_at: '2026-11-26T10:00:00Z', merge_commit_sha: 'squash-7' }),
        'o/r',
        7,
      ),
    ).toMatchObject({ state: 'merged', headSha: 'head-7', mergeResultSha: 'squash-7' });
    // An open PR's merge_commit_sha is GitHub's test merge, not a delivery.
    expect(
      await gh.getPullRequestStatus(
        ctx({ ...pr, state: 'open', merged_at: null, merge_commit_sha: 'test-merge' }),
        'o/r',
        7,
      ),
    ).toMatchObject({ state: 'open', mergeResultSha: null });
  });

  it('gitlab reports the merge commit, else the squash commit of a fast-forward', async () => {
    const mr = { id: 1, iid: 7, sha: 'head-7', diff_refs: { base_sha: 'base-7' } };
    expect(
      await gl.getPullRequestStatus(
        ctx({ ...mr, state: 'merged', merge_commit_sha: 'merge-7', squash_commit_sha: 'sq-7' }),
        'g/p',
        7,
      ),
    ).toMatchObject({ state: 'merged', headSha: 'head-7', mergeResultSha: 'merge-7' });
    expect(
      await gl.getPullRequestStatus(
        ctx({ ...mr, state: 'merged', merge_commit_sha: null, squash_commit_sha: 'sq-7' }),
        'g/p',
        7,
      ),
    ).toMatchObject({ mergeResultSha: 'sq-7' });
    expect(
      await gl.getPullRequestStatus(
        ctx({ ...mr, state: 'opened', merge_commit_sha: null }),
        'g/p',
        7,
      ),
    ).toMatchObject({ state: 'open', mergeResultSha: null });
  });

  it('bitbucket reports merge_commit.hash for a merged PR', async () => {
    const pr = { id: 7, source: { commit: { hash: 'head-7' } }, destination: {} };
    expect(
      await bb.getPullRequestStatus(
        ctx({ ...pr, state: 'MERGED', merge_commit: { hash: 'merge-7' } }),
        'w/r',
        7,
      ),
    ).toMatchObject({ state: 'merged', headSha: 'head-7', mergeResultSha: 'merge-7' });
    expect(await bb.getPullRequestStatus(ctx({ ...pr, state: 'OPEN' }), 'w/r', 7)).toMatchObject({
      state: 'open',
      mergeResultSha: null,
    });
  });
});
describe('OAuth metadata', () => {
  it('exposes provider-specific secret env names and scopes', () => {
    expect(getProvider('github').oauth.secretEnvName).toBe('GITHUB_OAUTH_SECRET_NAME');
    expect(getProvider('gitlab').oauth.secretEnvName).toBe('GITLAB_OAUTH_SECRET_NAME');
    expect(getProvider('github').oauth.scopes).toBe('repo workflow read:user');
    expect(getProvider('github').oauth.requiredConnectionScopes).toEqual([
      'repo',
      'workflow',
      'read:user',
    ]);
    expect(getProvider('gitlab').oauth.requiredConnectionScopes).toEqual(['api', 'read_user']);
    expect(getProvider('gitlab').oauth.refreshAccessToken).toBeTypeOf('function');
    expect(getProvider('github').oauth.refreshAccessToken).toBeUndefined();
    // Bitbucket OAuth scopes MUST be singular scope names (not the plural REST
    // path names) or the authorize call fails with "Unknown scope".
    expect(getProvider('bitbucket').oauth.secretEnvName).toBe('BITBUCKET_OAUTH_SECRET_NAME');
    expect(getProvider('bitbucket').oauth.scopes).toBe(
      'account email repository repository:write pullrequest pullrequest:write',
    );
    expect(getProvider('bitbucket').oauth.refreshAccessToken).toBeTypeOf('function');
  });

  it('gitlab refreshAccessToken sends redirect_uri (GitLab rejects refresh without it)', async () => {
    let capturedBody = null;
    const fetchImpl = async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        json: async () => ({
          access_token: 'new-at',
          refresh_token: 'new-rt',
          token_type: 'bearer',
          expires_in: 7200,
          scope: 'api read_user',
        }),
      };
    };
    const out = await getProvider('gitlab').oauth.refreshAccessToken({
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'r1',
      redirectUri: 'https://app.example.com/gitlab/callback',
      fetchImpl,
    });
    expect(capturedBody.grant_type).toBe('refresh_token');
    expect(capturedBody.redirect_uri).toBe('https://app.example.com/gitlab/callback');
    expect(out.accessToken).toBe('new-at');
  });

  it('bitbucket reads granted scopes from the plural `scopes` field (not `scope`)', async () => {
    // Bitbucket's token response returns `scopes` (plural), unlike GitHub/GitLab.
    // Reading `scope` would leave the stored scope empty and make missingScopes()
    // flag every required scope, invalidating the connection.
    const fetchImpl = async () => ({
      json: async () => ({
        access_token: 'bb-at',
        refresh_token: 'bb-rt',
        token_type: 'bearer',
        expires_in: 7200,
        scopes: 'account email repository pullrequest',
      }),
    });
    const exchanged = await getProvider('bitbucket').oauth.exchangeCode({
      clientId: 'cid',
      clientSecret: 'sec',
      code: 'c1',
      redirectUri: 'https://app.example.com/bitbucket/callback',
      fetchImpl,
    });
    expect(exchanged.scope).toBe('account email repository pullrequest');
    const refreshed = await getProvider('bitbucket').oauth.refreshAccessToken({
      clientId: 'cid',
      clientSecret: 'sec',
      refreshToken: 'r1',
      fetchImpl,
    });
    expect(refreshed.scope).toBe('account email repository pullrequest');
  });

  it.each([
    ['a rejected refresh grant', { error: 'invalid_grant' }, 400, { scope: 'credential' }],
    ['a response missing the token', {}, 502, {}],
  ])('bitbucket classifies %s during refresh', async (_case, body, status, extra) => {
    const refreshed = getProvider('bitbucket').oauth.refreshAccessToken({
      clientId: 'cid',
      clientSecret: 'sec',
      refreshToken: 'r1',
      fetchImpl: async () => Response.json(body, { status: body.error ? 400 : 200 }),
    });
    const error = await refreshed.catch((err) => err);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.status).toBe(status);
    expect(error.extra).toEqual(extra);
  });
});

describe('bitbucket provider — listRepos performance', () => {
  const bb = getProvider('bitbucket');
  const repo = (n) => ({
    uuid: `{${n}}`,
    name: `r${n}`,
    full_name: `ws${n}/r${n}`,
    is_private: true,
    mainbranch: { name: 'main' },
  });

  it('asks Bitbucket only for the fields mapRepo reads', async () => {
    const fetchImpl = makeFetch([
      ['/user/workspaces', { json: { values: [{ workspace: { slug: 'acme' } }] } }],
      ['/repositories/acme?role=member', { json: { values: [repo(1)] } }],
    ]);
    await bb.listRepos({ token: 't', fetchImpl });
    const listCall = fetchImpl.calls.find((c) => c.url.includes('/repositories/acme'));
    const fields = new URL(listCall.url).searchParams.get('fields').split(',');
    expect(fields).toEqual(
      expect.arrayContaining([
        'next',
        'values.uuid',
        'values.name',
        'values.full_name',
        'values.is_private',
        'values.mainbranch.name',
      ]),
    );
  });

  it('lists workspaces concurrently, bounded, and keeps workspace order', async () => {
    let inFlight = 0;
    let peak = 0;
    const slugs = Array.from({ length: 8 }, (_, i) => `w${i}`);
    const fetchImpl = async (url) => {
      if (url.includes('/user/workspaces')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ values: slugs.map((slug) => ({ workspace: { slug } })) }),
        };
      }
      const slug = url.match(/repositories\/(w\d+)\?/)[1];
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Later workspaces answer first, so an order-preserving merge is required.
      await new Promise((resolve) => setTimeout(resolve, 40 - Number(slug.slice(1)) * 4));
      inFlight -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ values: [repo(Number(slug.slice(1)))] }),
      };
    };
    const repos = await bb.listRepos({ token: 't', fetchImpl });
    expect(repos.map((r) => r.id)).toEqual(slugs.map((_, i) => `{${i}}`));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
  });

  it('fetches the remaining pages of a large workspace concurrently, in order', async () => {
    const requested = [];
    const fetchImpl = async (url) => {
      if (url.includes('/user/workspaces')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ values: [{ workspace: { slug: 'big' } }] }),
        };
      }
      const page = Number(new URL(url).searchParams.get('page') || 1);
      requested.push(page);
      // Page 3 answers before page 2, so the merge must keep page order.
      await new Promise((resolve) => setTimeout(resolve, page === 2 ? 30 : 5));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          size: 250,
          next:
            page < 3
              ? `https://api.bitbucket.org/2.0/repositories/big?page=${page + 1}`
              : undefined,
          values: [repo(page)],
        }),
      };
    };
    const repos = await bb.listRepos({ token: 't', fetchImpl });
    expect(repos.map((r) => r.id)).toEqual(['{1}', '{2}', '{3}']);
    expect(requested.toSorted()).toEqual([1, 2, 3]);
  });

  it('falls back to following next when the page reports no size', async () => {
    const fetchImpl = makeFetch([
      ['/user/workspaces', { json: { values: [{ workspace: { slug: 'acme' } }] } }],
      ['cursor=2', { json: { values: [repo(2)] } }],
      [
        '/repositories/acme?role=member',
        {
          json: {
            next: 'https://api.bitbucket.org/2.0/repositories/acme?cursor=2',
            values: [repo(1)],
          },
        },
      ],
    ]);
    const repos = await bb.listRepos({ token: 't', fetchImpl });
    expect(repos.map((r) => r.id)).toEqual(['{1}', '{2}']);
  });

  it('still surfaces a 401 from any workspace instead of a partial list', async () => {
    const fetchImpl = makeFetch([
      [
        '/user/workspaces',
        { json: { values: [{ workspace: { slug: 'ok' } }, { workspace: { slug: 'bad' } }] } },
      ],
      ['/repositories/ok?role=member', { json: { values: [repo(1)] } }],
      ['/repositories/bad?role=member', { status: 401, json: { error: { message: 'expired' } } }],
    ]);
    await expect(bb.listRepos({ token: 't', fetchImpl })).rejects.toMatchObject({ status: 401 });
  });

  describe('token refresh across parallel requests', () => {
    const fullPage = (ws, page) =>
      Array.from({ length: 100 }, (_, i) => repo(`${ws}-${page}-${i}`));
    // Bitbucket double: accepts only `validTokens()`, serves `workspaces`
    // with `pages` full pages each (size reported on page 1), and answers a
    // repository page after `delays[`${ws}:${page}`]` ms so tests can order 401s.
    const bitbucketDouble = ({ validTokens, workspaces = ['acme'], pages = 3, delays = {} }) => {
      const calls = [];
      const fetchImpl = async (url, options) => {
        const token = options.headers.Authorization.replace('Bearer ', '');
        if (url.includes('/user/workspaces')) {
          calls.push({ kind: 'workspaces', token });
          if (!validTokens().includes(token)) {
            return { ok: false, status: 401, json: async () => ({}) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ values: workspaces.map((slug) => ({ workspace: { slug } })) }),
          };
        }
        const ws = url.match(/repositories\/([^?]+)\?/)[1];
        const page = Number(new URL(url).searchParams.get('page') || 1);
        calls.push({ kind: 'repos', ws, page, token });
        const delay = delays[`${ws}:${page}`];
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (!validTokens().includes(token)) {
          return { ok: false, status: 401, json: async () => ({ error: { message: 'expired' } }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            size: pages * 100,
            next:
              page < pages
                ? `https://api.bitbucket.org/2.0/repositories/${ws}?page=${page + 1}`
                : undefined,
            values: fullPage(ws, page),
          }),
        };
      };
      return { fetchImpl, calls };
    };
    const expectOrdered = (repos, workspaces = ['acme'], pages = 3) => {
      expect(repos.map((r) => r.name)).toEqual(
        workspaces.flatMap((ws) =>
          Array.from({ length: pages }, (_page, p) =>
            Array.from({ length: 100 }, (_repo, i) => `r${ws}-${p + 1}-${i}`),
          ).flat(),
        ),
      );
    };
    // Lets the first `n` calls through with OLD, then expires OLD.
    const expireAfter = (n, double, setValid) => async (url, options) => {
      const res = await double.fetchImpl(url, options);
      if (double.calls.length === n) setValid([]);
      return res;
    };

    it('refreshes once when the token expires between page 1 and the parallel pages', async () => {
      let valid = ['OLD'];
      const double = bitbucketDouble({ validTokens: () => valid });
      const onRefresh = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        valid = ['NEW'];
        return 'NEW';
      });
      // Call 1 = workspaces, call 2 = page 1; pages 2..3 then hit an expired OLD.
      const fetchImpl = expireAfter(2, double, (v) => (valid = v));
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      expectOrdered(await bb.listRepos(ctx));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(ctx.token).toBe('NEW');
      expect(
        double.calls
          .filter((c) => c.kind === 'repos' && c.token === 'NEW')
          .map((c) => c.page)
          .toSorted((a, b) => a - b),
      ).toEqual([2, 3]);
    });

    it('retries a late old-token 401 on a page with the replacement token', async () => {
      let valid = ['OLD'];
      // Page 3's 401 for OLD arrives well after page 2's refresh completed.
      const double = bitbucketDouble({ validTokens: () => valid, delays: { 'acme:3': 30 } });
      const onRefresh = vi.fn(async () => {
        valid = ['NEW'];
        return 'NEW';
      });
      const fetchImpl = expireAfter(2, double, (v) => (valid = v));
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      expectOrdered(await bb.listRepos(ctx));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(double.calls.filter((c) => c.page === 3).map((c) => c.token)).toEqual(['OLD', 'NEW']);
    });

    it('refreshes once when parallel workspaces hit 401 at the same time', async () => {
      let valid = ['OLD'];
      const workspaces = ['w0', 'w1', 'w2'];
      const double = bitbucketDouble({ validTokens: () => valid, workspaces, pages: 1 });
      const onRefresh = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        valid = ['NEW'];
        return 'NEW';
      });
      // Only the workspace list succeeds with OLD.
      const fetchImpl = expireAfter(1, double, (v) => (valid = v));
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      expectOrdered(await bb.listRepos(ctx), workspaces, 1);
      expect(onRefresh).toHaveBeenCalledOnce();
    });

    it('retries a late old-token 401 from another workspace with the replacement token', async () => {
      let valid = ['OLD'];
      const workspaces = ['w0', 'w1'];
      const double = bitbucketDouble({
        validTokens: () => valid,
        workspaces,
        pages: 1,
        delays: { 'w1:1': 30 },
      });
      const onRefresh = vi.fn(async () => {
        valid = ['NEW'];
        return 'NEW';
      });
      const fetchImpl = expireAfter(1, double, (v) => (valid = v));
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      expectOrdered(await bb.listRepos(ctx), workspaces, 1);
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(double.calls.filter((c) => c.ws === 'w1').map((c) => c.token)).toEqual(['OLD', 'NEW']);
    });

    it('reports a genuine refresh rejection once and fails the listing', async () => {
      let valid = ['OLD'];
      const double = bitbucketDouble({ validTokens: () => valid });
      const onRefresh = vi.fn(async () => {
        throw new ProviderError(400, 'invalid_grant', { scope: 'credential' });
      });
      const fetchImpl = expireAfter(2, double, (v) => (valid = v));
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      await expect(bb.listRepos(ctx)).rejects.toMatchObject({ status: 401 });
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(ctx.token).toBe('OLD');
    });

    it('refreshes again when a replacement token later expires too', async () => {
      let n = 0;
      const onRefresh = vi.fn(async () => `T${++n}`);
      let valid = [];
      const fetchImpl = async (_url, options) => {
        const token = options.headers.Authorization.replace('Bearer ', '');
        if (!valid.includes(token)) return { ok: false, status: 401, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ values: [{ name: 'main' }] }) };
      };
      const ctx = { token: 'OLD', fetchImpl, onRefresh };
      valid = ['T1'];
      await bb.listBranches(ctx, 'acme/r');
      valid = ['T2'];
      await bb.listBranches(ctx, 'acme/r');
      expect(onRefresh).toHaveBeenCalledTimes(2);
      expect(ctx.token).toBe('T2');
    });
  });
});

describe('PR review provider inputs', () => {
  it('includes GitHub title, body, issue comments, inline comments and review summaries', async () => {
    const fetchImpl = makeFetch([
      [
        '/pulls/7/comments',
        {
          json: [
            {
              id: 2,
              body: 'Inline',
              path: 'app.js',
              line: 2,
              user: { login: 'reviewer' },
            },
          ],
        },
      ],
      ['/issues/7/comments', { json: [{ id: 1, body: 'Discussion', user: { login: 'member' } }] }],
      [
        '/pulls/7/reviews',
        {
          json: [
            {
              id: 3,
              body: 'Review summary',
              submitted_at: '2026-12-01',
              user: { login: 'reviewer' },
            },
          ],
        },
      ],
      [
        '/pulls/7',
        {
          json: {
            number: 7,
            title: 'Title',
            body: 'Body',
            state: 'open',
            head: { sha: 'head', ref: 'intent', repo: { id: 1 } },
            base: { sha: 'base', ref: 'main', repo: { id: 1 } },
          },
        },
      ],
    ]);
    const input = await getProvider('github').getPullRequestReviewInput(
      { token: 't', fetchImpl },
      'o/r',
      7,
    );
    expect(input).toMatchObject({
      title: 'Title',
      body: 'Body',
      headSha: 'head',
      targetSha: 'base',
      sameRepository: true,
    });
    expect(input.comments.map((comment) => comment.body).sort()).toEqual([
      'Discussion',
      'Inline',
      'Review summary',
    ]);
  });
  it('uses the current GitLab target tip rather than its diff merge base', async () => {
    const fetchImpl = makeFetch([
      ['/repository/branches/main', { json: { commit: { id: 'target-tip' } } }],
      [
        '/merge_requests/7/notes',
        { json: [{ id: 1, body: 'Comment', author: { username: 'member' } }] },
      ],
      ['/merge_requests/7/discussions', { json: [] }],
      [
        '/merge_requests/7',
        {
          json: {
            iid: 7,
            title: 'Title',
            description: 'Body',
            state: 'opened',
            sha: 'head',
            source_branch: 'intent',
            target_branch: 'main',
            source_project_id: 1,
            target_project_id: 1,
            diff_refs: { base_sha: 'merge-base', head_sha: 'head' },
          },
        },
      ],
    ]);
    const input = await getProvider('gitlab').getPullRequestReviewInput(
      { token: 't', fetchImpl },
      'g/p',
      7,
    );
    expect(input).toMatchObject({
      title: 'Title',
      body: 'Body',
      headSha: 'head',
      targetSha: 'target-tip',
      sameRepository: true,
    });
    expect(input.comments).toHaveLength(1);
  });
  it('includes Bitbucket description and comments and detects forked PRs', async () => {
    const fetchImpl = makeFetch([
      ['/commit/aaaaaaaaaaaa', { json: { hash: 'a'.repeat(40) } }],
      ['/commit/bbbbbbbbbbbb', { json: { hash: 'b'.repeat(40) } }],
      [
        '/pullrequests/7/comments',
        {
          json: {
            values: [
              {
                id: 1,
                content: { raw: 'Comment' },
                user: { display_name: 'Member' },
              },
            ],
          },
        },
      ],
      [
        '/pullrequests/7',
        {
          json: {
            id: 7,
            title: 'Title',
            description: 'Body',
            state: 'OPEN',
            source: {
              branch: { name: 'intent' },
              commit: { hash: 'aaaaaaaaaaaa' },
              repository: { uuid: 'fork' },
            },
            destination: {
              branch: { name: 'main' },
              commit: { hash: 'bbbbbbbbbbbb' },
              repository: { uuid: 'original' },
            },
          },
        },
      ],
    ]);
    const input = await getProvider('bitbucket').getPullRequestReviewInput(
      { token: 't', fetchImpl },
      'w/r',
      7,
    );
    expect(input).toMatchObject({
      title: 'Title',
      body: 'Body',
      headSha: 'a'.repeat(40),
      targetSha: 'b'.repeat(40),
      sameRepository: false,
    });
    expect(input.comments).toHaveLength(1);
    const current = await getProvider('bitbucket').getPullRequestStatus(
      { token: 't', fetchImpl },
      'w/r',
      7,
      { fullCommitHashes: true },
    );
    expect(current.headSha).toBe(input.headSha);
  });
  it('refuses malformed GitHub comments instead of silently omitting them', async () => {
    const fetchImpl = makeFetch([['/comments', { json: { unexpected: true } }]]);
    await expect(
      getProvider('github').listPRComments({ token: 't', fetchImpl }, 'o/r', 7, { strict: true }),
    ).rejects.toThrow();
  });
});
