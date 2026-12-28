// The unused-branch cleanup on the IAM-only operate path, against a GitHub
// repository held in memory. The naming rule the caller sends decides which
// names are the family of the intent branch. Only repository and credential
// reads and the HTTP transport are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

const chain = () =>
  new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'then') return undefined;
        if (prop === 'toList') return async () => [{ provider: 'github', repo: 'owner/api' }];
        return chain;
      },
    },
  );
vi.mock('gremlin', () => ({
  default: {
    process: {
      AnonymousTraversalSource: { traversal: () => ({ withRemote: chain }) },
      statics: chain(),
    },
    driver: {
      DriverRemoteConnection: class {
        async close() {}
      },
    },
  },
}));
vi.mock('@aws-sdk/credential-providers', () => ({
  fromNodeProviderChain: () => async () => ({}),
}));
vi.mock('gremlin-aws-sigv4/lib/utils.js', () => ({
  getUrlAndHeaders: () => ({ url: 'wss://neptune.invalid/gremlin', headers: {} }),
}));
vi.mock('../../shared/source-control-credentials.js', () => ({
  resolveBindingCredential: async () => ({ token: 'test' }),
  verifyBindingCredential: vi.fn(),
}));
const { handler } = await import('../index.js');

const BASE_SHA = 'base-sha';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

// A GitHub repository: `heads` maps a branch to its head; a head other than
// BASE_SHA is a commit the base branch lacks.
const githubRepository = (heads) => {
  const calls = [];
  const root = '/repos/owner/api';
  const fetchImpl = async (url, init = {}) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const method = init.method ?? 'GET';
    calls.push(`${method} ${path}`);
    if (path === root) return json({ default_branch: 'main' });
    const listed = path.match(/\/git\/matching-refs\/heads\/(.*)$/);
    if (listed)
      return json(
        [...heads.keys()]
          .filter((name) => name.startsWith(listed[1]))
          .map((name) => ({ ref: `refs/heads/${name}` })),
      );
    const one = path.match(/\/git\/ref\/heads\/(.+)$/);
    if (one)
      return heads.has(one[1]) ? json({ object: { sha: heads.get(one[1]) } }) : json({}, 404);
    const compared = path.match(/\/compare\/(.+)\.\.\.(.+)$/);
    if (compared) return json({ status: compared[1] === BASE_SHA ? 'identical' : 'diverged' });
    if (path === `${root}/pulls`) return json([]);
    const removed = method === 'DELETE' && path.match(/\/git\/refs\/heads\/(.+)$/);
    if (removed)
      return heads.delete(removed[1]) ? new Response(null, { status: 204 }) : json({}, 404);
    return json({}, 404);
  };
  return { calls, fetchImpl, heads };
};

const repositoryOf = (...names) => new Map(names.map((name) => [name, BASE_SHA]));

const operate = (args) => ({
  action: 'operate',
  projectId: 'project',
  provider: 'github',
  repo: 'owner/api',
  operation: 'delete-unused-branches',
  args,
});

const NAMED = 'feat/aidlc-add-login';
const OTHER_INTENT = [`${NAMED}-screen`, `${NAMED}-screen-s1-unit-api`];

describe('source-control unused branch cleanup', () => {
  beforeEach(() => {
    vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockResolvedValue({
      Item: {
        projectId: 'project',
        provider: 'github',
        repo: 'owner/api',
        authType: 'github-oauth',
        status: 'active',
      },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('with rule 2, deletes the unit branches and the intent branch, and no other intent', async () => {
    const units = [`${NAMED}-s1-unit-api`, `${NAMED}-s2-unit-web`];
    const github = githubRepository(
      repositoryOf('main', NAMED, ...units, ...OTHER_INTENT, `${NAMED}--task-1`),
    );
    vi.stubGlobal('fetch', github.fetchImpl);

    const out = await handler(operate({ branch: NAMED, baseBranch: 'main', branchNaming: 2 }));

    expect(out).toEqual({
      ok: true,
      result: { baseBranch: 'main', deleted: [...units, NAMED], kept: [] },
    });
    expect(github.calls).toContain(`GET /repos/owner/api/git/matching-refs/heads/${NAMED}-s`);
    expect([...github.heads.keys()]).toEqual(['main', ...OTHER_INTENT, `${NAMED}--task-1`]);
    // The intent branch goes last.
    expect(github.calls.filter((call) => call.startsWith('DELETE')).at(-1)).toBe(
      `DELETE /repos/owner/api/git/refs/heads/${NAMED}`,
    );
  });

  it('with rule 2, keeps the whole family when a unit branch carries work', async () => {
    const github = githubRepository(
      new Map([
        ['main', BASE_SHA],
        [NAMED, BASE_SHA],
        [`${NAMED}-s1-unit-api`, 'unit-work'],
      ]),
    );
    vi.stubGlobal('fetch', github.fetchImpl);

    const out = await handler(operate({ branch: NAMED, baseBranch: 'main', branchNaming: 2 }));

    expect(out.ok).toBe(true);
    expect(out.result.deleted).toEqual([]);
    expect(out.result.kept).toEqual([
      { branch: `${NAMED}-s1-unit-api`, reason: 'has_commits' },
      { branch: NAMED, reason: 'family_has_work' },
    ]);
    expect(github.calls.some((call) => call.startsWith('DELETE'))).toBe(false);
  });

  it('without a rule, deletes the names under the doubled hyphen as before', async () => {
    const intent = 'aidlc/add-login';
    const family = [`${intent}--s1-unit-api`, `${intent}--task-1`];
    const github = githubRepository(
      repositoryOf('main', intent, ...family, `${intent}-s1-unit-api`),
    );
    vi.stubGlobal('fetch', github.fetchImpl);

    const out = await handler(operate({ branch: intent, baseBranch: 'main' }));

    expect(out).toEqual({
      ok: true,
      result: { baseBranch: 'main', deleted: [...family, intent], kept: [] },
    });
    expect(github.calls).toContain(`GET /repos/owner/api/git/matching-refs/heads/${intent}--`);
    expect([...github.heads.keys()]).toEqual(['main', `${intent}-s1-unit-api`]);
  });

  it.each([[1], [3], ['2']])(
    'refuses the rule %j: nothing is listed, read or deleted',
    async (branchNaming) => {
      const github = githubRepository(repositoryOf('main', NAMED, `${NAMED}-s1-unit-api`));
      vi.stubGlobal('fetch', github.fetchImpl);

      const out = await handler(operate({ branch: NAMED, baseBranch: 'main', branchNaming }));

      expect(out).toEqual({ ok: false, code: 'SOURCE_CONTROL_OPERATION_FAILED' });
      expect(github.calls).toEqual([]);
      expect(github.heads.size).toBe(3);
    },
  );
});
