import { afterEach, describe, it, expect, vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { getProvider } from '../git-providers.js';
import { azureJson } from '../git-providers/azure-devops.js';
import {
  repositoryCursor,
  withRepositoryDiscovery,
  DISCOVERY_MAX_CALLS,
} from '../git-providers/repository-discovery.js';

const response = (data, headers = {}, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => data,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
});
const githubRepo = (n) => ({
  id: n,
  name: `r${n}`,
  full_name: `org/r${n}`,
  private: true,
  default_branch: 'main',
});
const range = (start, count) => Array.from({ length: count }, (_, i) => start + i);
const pageRows = (page, size, total) =>
  range((page - 1) * size, Math.max(0, Math.min(size, total - (page - 1) * size)));

async function enumerate(read, calls, bound) {
  const repos = new Set();
  const seen = new Set();
  let cursor = null;
  do {
    const before = calls();
    const result = await read({ cursor });
    expect(calls() - before).toBeLessThanOrEqual(bound);
    result.repos.forEach((r) => repos.add(r.fullName));
    cursor = result.nextCursor;
    if (cursor) {
      expect(seen.has(cursor)).toBe(false);
      expect(cursor.length).toBeLessThan(4096);
      seen.add(cursor);
    }
    if (seen.size > 2000) throw new Error('Enumeration did not terminate');
  } while (cursor);
  return repos;
}

afterEach(() => vi.unstubAllEnvs());

describe('complete discovery with bounded work', () => {
  it.each([
    ['github', undefined],
    ['github', 'git.example.org:8443'],
    ['gitlab', 'git.example.org'],
  ])('%s on %s reaches every repository beyond 5,000', async (provider, instance) => {
    if (provider === 'github' && instance)
      vi.stubEnv('GITHUB_INSTANCE_SECRETS', JSON.stringify({ [instance]: 'private-app' }));
    const fetchImpl = vi.fn(async (url) => {
      const query = new URL(url).searchParams;
      const page = Number(query.get('page'));
      if (provider === 'github') {
        expect(new URL(url).origin).toBe(
          instance ? `https://${instance}` : 'https://api.github.com',
        );
        expect(new URL(url).pathname).toBe(instance ? '/api/v3/user/repos' : '/user/repos');
      }
      if (provider === 'gitlab') {
        expect(query.get('membership')).toBe('true');
        expect(query.get('min_access_level')).toBe('30');
        expect(query.get('search')).toBe('nested app');
        expect(query.get('search_namespaces')).toBe('true');
        expect(new URL(url).hostname).toBe('git.example.org');
      }
      const values = pageRows(page, 100, 5101).map((n) =>
        provider === 'github'
          ? githubRepo(n)
          : {
              id: n,
              name: `r${n}`,
              path_with_namespace: `group/r${n}`,
              visibility: 'private',
              default_branch: 'main',
            },
      );
      return response(
        values,
        provider === 'github'
          ? { link: page < 52 ? '<next>; rel="next"' : '' }
          : { 'x-next-page': page < 52 ? String(page + 1) : '' },
      );
    });
    const ctx = {
      token: 'test',
      fetchImpl,
      instance,
      discoveryScope: 'caller',
    };
    const repos = await enumerate(
      (options) =>
        getProvider(provider).listReposProgressive(ctx, {
          ...options,
          search: provider === 'gitlab' ? 'nested app' : '',
        }),
      () => fetchImpl.mock.calls.length,
      1,
    );
    expect(repos.size).toBe(5101);
    expect([...repos].at(-1)).toContain('r5100');
    if (provider === 'github')
      expect([...repos][0]).toBe(instance ? `github:${instance}/org/r0` : 'org/r0');
  });

  it('Bitbucket resumes workspace enumeration as well as repository pages', async () => {
    const fetchImpl = vi.fn(async (url) => {
      const u = new URL(url);
      const page = Number(u.searchParams.get('page') || 1);
      expect(u.searchParams.get('fields')).toBeTruthy();
      if (u.pathname.endsWith('/user/workspaces'))
        return response({
          values: pageRows(page, 100, 101).map((n) => ({ workspace: { slug: `w${n}` } })),
          next: page === 1 ? 'https://api.bitbucket.org/2.0/user/workspaces?page=2' : null,
        });
      const workspace = Number(u.pathname.match(/w(\d+)$/)[1]);
      expect(u.searchParams.get('role')).toBe('member');
      return response({
        values: pageRows(page, 100, workspace === 0 ? 5101 : 10).map((n) => ({
          uuid: `${workspace}-${n}`,
          name: `r${n}`,
          full_name: `w${workspace}/r${n}`,
          is_private: true,
        })),
        next:
          workspace === 0 && page < 52
            ? `https://api.bitbucket.org/2.0/repositories/w0?page=${page + 1}`
            : null,
      });
    });
    const repos = await enumerate(
      (options) =>
        getProvider('bitbucket').listReposProgressive({ token: 'test', fetchImpl }, options),
      () => fetchImpl.mock.calls.length,
      2,
    );
    expect(repos.size).toBe(6101);
    expect(repos.has('w0/r5100')).toBe(true);
    expect(repos.has('w100/r9')).toBe(true);
  });

  it('Azure resumes native organization and repository tokens, including disabled pages', async () => {
    const fetchImpl = vi.fn(async (url) => {
      const u = new URL(url);
      const token = Number(u.searchParams.get('continuationToken') || 0);
      if (u.pathname.endsWith('/profiles/me')) return response({ id: 'member' });
      if (u.pathname.endsWith('/accounts'))
        return response(
          { value: range(token, Math.min(2, 3 - token)).map((n) => ({ accountName: `org${n}` })) },
          { 'x-ms-continuationtoken': token === 0 ? '2' : null },
        );
      const org = Number(u.pathname.match(/org(\d+)/)[1]);
      return response(
        {
          value: range(token, Math.min(100, 2100 - token)).map((n) => ({
            id: `${org}-${n}`,
            name: `r${n}`,
            project: { name: 'p', visibility: 'private' },
            isDisabled: n < 100,
          })),
        },
        { 'x-ms-continuationtoken': token < 2000 ? String(token + 100) : null },
      );
    });
    const repos = await enumerate(
      (options) =>
        getProvider('azure-devops').listReposProgressive({ token: 'test', fetchImpl }, options),
      () => fetchImpl.mock.calls.length,
      3,
    );
    expect(repos.size).toBe(6000);
    expect([...repos].at(-1)).toContain('r2099');
  });

  it('App traversal reaches more than 1,000 installations and deduplicates pages', async () => {
    const listInstallations = vi.fn(async (page) => ({
      installations: pageRows(page, 100, 1001).map((n) => ({ installationId: String(n) })),
      nextPage: page < 11 ? page + 1 : null,
    }));
    const installationToken = vi.fn(async (id) => id);
    const fetchImpl = vi.fn(async (url, options) => {
      const installation = options.headers.Authorization.slice('Bearer '.length);
      const values = range(0, 6).map((n) => ({
        ...githubRepo(n),
        full_name: `i${installation}/r${n}`,
      }));
      return response({ repositories: [...values, values[0]] });
    });
    const ctx = { listInstallations, installationToken, fetchImpl };
    const repos = await enumerate(
      (options) => getProvider('github').listAppReposProgressive(ctx, options),
      () =>
        listInstallations.mock.calls.length +
        installationToken.mock.calls.length +
        fetchImpl.mock.calls.length,
      3,
    );
    expect(repos.size).toBe(6006);
    expect(repos.has('i1000/r5')).toBe(true);
  });

  it('App repository pages extend beyond the per-installation cap', async () => {
    const fetchImpl = vi.fn(async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return response({ repositories: pageRows(page, 100, 5101).map(githubRepo) });
    });
    const ctx = {
      fetchImpl,
      listInstallations: async () => ({
        installations: [{ installationId: 'one' }],
        nextPage: null,
      }),
      installationToken: async () => 'read',
    };
    const repos = await enumerate(
      (options) => getProvider('github').listAppReposProgressive(ctx, options),
      () => fetchImpl.mock.calls.length,
      1,
    );
    expect(repos.size).toBe(5101);
  });

  it('CodeCommit scans denied positions without exposing them or skipping candidates', async () => {
    let active = 0,
      maximum = 0;
    const send = vi.fn(async (command) => {
      if (command.constructor.name === 'ListRepositoriesCommand') {
        const start = Number(command.input.nextToken || 0);
        return {
          repositories: range(start, Math.min(1000, 6101 - start)).map((n) => ({
            repositoryId: String(n),
            repositoryName: `r${n}`,
          })),
          nextToken: start < 6000 ? String(start + 1000) : undefined,
        };
      }
      expect(command.constructor.name).toBe('GetRepositoryCommand');
      active++;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active--;
      const n = Number(command.input.repositoryName.slice(1));
      if (n < 1000) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      return { repositoryMetadata: { repositoryName: `r${n}` } };
    });
    const ctx = { client: { send }, region: 'eu-west-1', accountId: '123456789012' };
    const first = await getProvider('codecommit').listReposProgressive(ctx);
    expect(first.repos).toEqual([]);
    expect(first.nextCursor).toBeTruthy();
    expect(Buffer.from(first.nextCursor, 'base64url').toString()).not.toContain('r19');
    const repos = await enumerate(
      (options) => getProvider('codecommit').listReposProgressive(ctx, options),
      () => send.mock.calls.length,
      21,
    );
    expect(maximum).toBe(5);
    expect(repos.size).toBe(5101);
    expect([...repos].at(-1)).toContain(':r6100');
  });
});

describe('continuation failures', () => {
  it.each(['github', 'gitlab', 'bitbucket', 'azure-devops', 'codecommit'])(
    '%s rejects malformed and wrong-scope cursors before upstream calls',
    async (provider) => {
      const fetchImpl = vi.fn();
      const state = repositoryCursor(
        { discoveryScope: 'other-user' },
        provider,
        {},
        { page: 1 },
        () => true,
      ).result([], { page: 1 }).nextCursor;
      for (const cursor of [
        '',
        'https://evil.example',
        'a'.repeat(4097),
        Buffer.from('{}').toString('base64url'),
        state,
      ]) {
        await expect(
          getProvider(provider).listReposProgressive(
            { fetchImpl, discoveryScope: 'caller' },
            { cursor },
          ),
        ).rejects.toMatchObject({ status: 400 });
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('round-trips two maximum-length native tokens in the same cursor', () => {
    const state = { organizations: 'a'.repeat(2048), index: 1, repositories: 'b'.repeat(2048) };
    const first = repositoryCursor({}, 'azure-devops', {}, state, () => true).result([], state);
    expect(
      repositoryCursor({}, 'azure-devops', { cursor: first.nextCursor }, {}, () => true).state,
    ).toEqual(state);
  });

  it('binds GitLab cursors to the connection, instance and search', async () => {
    const fetchImpl = vi.fn(async () => response([], { 'x-next-page': '2' }));
    const ctx = {
      fetchImpl,
      instance: 'git.example.org',
      discoveryScope: ['u', 'connection', 'created'],
    };
    const first = await getProvider('gitlab').listReposProgressive(ctx, { search: 'first' });
    for (const [scope, search] of [
      [ctx, 'second'],
      [{ ...ctx, instance: 'other.example' }, 'first'],
      [{ ...ctx, discoveryScope: ['u', 'connection', 'reconnected'] }, 'first'],
    ]) {
      await expect(
        getProvider('gitlab').listReposProgressive(scope, { search, cursor: first.nextCursor }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a later Bitbucket page failure retries the identical page', async () => {
    let fail = true;
    const fetchImpl = vi.fn(async (url) => {
      if (url.includes('/workspaces'))
        return response({ values: [{ workspace: { slug: 'team' } }] });
      if (!url.includes('page=2'))
        return response({
          values: [{ uuid: 'one', full_name: 'team/one' }],
          next: 'https://api.bitbucket.org/2.0/repositories/team?page=2',
        });
      return fail
        ? response({}, {}, 503)
        : response({ values: [{ uuid: 'two', full_name: 'team/two' }] });
    });
    const provider = getProvider('bitbucket');
    const ctx = { fetchImpl };
    const first = await provider.listReposProgressive(ctx);
    await expect(
      provider.listReposProgressive(ctx, { cursor: first.nextCursor }),
    ).rejects.toMatchObject({ status: 503 });
    fail = false;
    expect(await provider.listReposProgressive(ctx, { cursor: first.nextCursor })).toMatchObject({
      repos: [{ fullName: 'team/two' }],
      nextCursor: null,
    });
    expect(fetchImpl.mock.calls.filter(([url]) => url.includes('page=2'))).toHaveLength(2);
  });

  it('rejects a repeated Bitbucket page instead of advancing past it', async () => {
    const fetchImpl = vi.fn(async () =>
      response({ values: [], next: 'https://api.bitbucket.org/2.0/user/workspaces?page=1' }),
    );
    await expect(
      getProvider('bitbucket').listReposProgressive({ fetchImpl }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('CodeCommit retries a failed access probe from the same scanned position', async () => {
    let fail = true;
    const send = vi.fn(async (command) => {
      if (command.constructor.name === 'ListRepositoriesCommand')
        return {
          repositories: range(0, 21).map((n) => ({
            repositoryId: String(n),
            repositoryName: `r${n}`,
          })),
        };
      if (command.input.repositoryName === 'r20' && fail)
        throw Object.assign(new Error(), { name: 'ThrottlingException' });
      return { repositoryMetadata: {} };
    });
    const ctx = { client: { send }, region: 'eu-west-1', accountId: '123456789012' };
    const provider = getProvider('codecommit');
    const first = await provider.listReposProgressive(ctx);
    await expect(
      provider.listReposProgressive(ctx, { cursor: first.nextCursor }),
    ).rejects.toMatchObject({ status: 429 });
    fail = false;
    const last = await provider.listReposProgressive(ctx, { cursor: first.nextCursor });
    expect(last.repos[0].name).toBe('r20');
    expect(last.nextCursor).toBeNull();
    expect(
      send.mock.calls.filter(([command]) => command.input.repositoryName === 'r20'),
    ).toHaveLength(2);
  });

  it('rejects repeated Azure native tokens', async () => {
    const fetchImpl = vi.fn(async (url) =>
      url.includes('/profiles/me')
        ? response({ id: 'u' })
        : response({ value: [] }, { 'x-ms-continuationtoken': 'same' }),
    );
    const provider = getProvider('azure-devops');
    const first = await provider.listReposProgressive({ fetchImpl });
    await expect(
      provider.listReposProgressive({ fetchImpl }, { cursor: first.nextCursor }),
    ).rejects.toMatchObject({ status: 502 });
  });
});

describe('bounded resilience', () => {
  it.each([
    ['gitlab', 'headers'],
    ['gitlab', 'body'],
    ['azure-devops', 'headers'],
    ['azure-devops', 'body'],
  ])(
    'loads a %s repository page whose %s take longer than five seconds',
    async (provider, phase) => {
      const values = range(0, 100).map((n) =>
        provider === 'gitlab'
          ? { id: n, name: `r${n}`, path_with_namespace: `group/r${n}` }
          : { id: n, name: `r${n}`, project: { name: 'project' } },
      );
      const fetchImpl = vi.fn(async (url, { signal }) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith('/profiles/me')) return response({ id: 'member' });
        if (pathname.endsWith('/accounts')) return response({ value: [{ accountName: 'org' }] });
        if (provider === 'gitlab') {
          expect(pathname).toBe('/api/v4/projects');
          expect(searchParams.get('per_page')).toBe('100');
        } else {
          expect(pathname).toBe('/org/_apis/git/repositories');
        }
        // Real timers exercise the fetch signal, including native AbortSignal timeouts.
        if (phase === 'headers') await delay(5300, undefined, { signal });
        return {
          ...response(
            provider === 'gitlab' ? values : { value: values },
            provider === 'gitlab' ? { 'x-next-page': '2' } : {},
          ),
          json: async () => {
            if (phase === 'body') await delay(5300, undefined, { signal });
            return provider === 'gitlab' ? values : { value: values };
          },
        };
      });
      const result = await withRepositoryDiscovery(
        (ctx) => getProvider(provider).listReposProgressive({ ...ctx, token: 'test' }),
        { fetchImpl },
      );
      expect(result.repos).toHaveLength(100);
      expect(result.repos.at(-1).name).toBe('r99');
      if (provider === 'gitlab') expect(result.nextCursor).toEqual(expect.any(String));
      else expect(result.nextCursor).toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(provider === 'gitlab' ? 1 : 3);
    },
  );

  it('retries throttled reads once and respects long Retry-After without waiting', async () => {
    let elapsed = 0;
    const sleep = vi.fn(async (ms) => {
      elapsed += ms;
    });
    const fetchImpl = vi.fn(async () => response({}, { 'retry-after': '1' }, 429));
    const result = await withRepositoryDiscovery((ctx) => ctx.fetchImpl('https://example.test'), {
      fetchImpl,
      sleep,
      now: () => elapsed,
    });
    expect(result.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(elapsed).toBe(1000);
    fetchImpl.mockClear().mockResolvedValue(response({}, { 'retry-after': '60' }, 429));
    await withRepositoryDiscovery((ctx) => ctx.fetchImpl('https://example.test'), {
      fetchImpl,
      sleep,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'git.example.org:8443'])(
    'normalizes GitHub rate-limit 403s on %s without treating permission denials as throttling',
    async (instance) => {
      if (instance)
        vi.stubEnv('GITHUB_INSTANCE_SECRETS', JSON.stringify({ [instance]: 'private-app' }));
      const fetchImpl = vi.fn(async () =>
        response({}, { 'x-ratelimit-remaining': '0', 'retry-after': '1' }, 403),
      );
      const sleep = vi.fn(async () => {});
      await expect(
        withRepositoryDiscovery(
          (ctx) => getProvider('github').listReposProgressive({ ...ctx, instance }),
          {
            fetchImpl,
            sleep,
            githubOrigin: instance ? `https://${instance}` : undefined,
          },
        ),
      ).rejects.toMatchObject({ status: 429, extra: { reconnect: false } });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      fetchImpl.mockClear().mockResolvedValue(response({}, {}, 403));
      await expect(
        withRepositoryDiscovery(
          (ctx) => getProvider('github').listReposProgressive({ ...ctx, instance }),
          {
            fetchImpl,
            sleep,
            githubOrigin: instance ? `https://${instance}` : undefined,
          },
        ),
      ).rejects.toMatchObject({ status: 403, extra: { reconnect: true } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('never retries a token exchange and caps all upstream attempts', async () => {
    const fetchImpl = vi.fn(async () => response({}, {}, 429));
    await withRepositoryDiscovery(
      (ctx) => ctx.fetchImpl('https://example.test/token', { method: 'POST' }),
      { fetchImpl },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockClear().mockResolvedValue(response({}));
    await expect(
      withRepositoryDiscovery(
        async (ctx) => {
          for (let i = 0; i <= DISCOVERY_MAX_CALLS; i++)
            await ctx.fetchImpl('https://example.test');
        },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(DISCOVERY_MAX_CALLS);
  });

  it('the total deadline includes a stalled response body and aborts outstanding work', async () => {
    vi.useFakeTimers();
    try {
      let signal;
      const operation = withRepositoryDiscovery(
        async (ctx) => {
          signal = ctx.signal;
          const res = await ctx.fetchImpl('https://example.test');
          return res.json();
        },
        { fetchImpl: async () => ({ json: () => new Promise(() => {}) }), deadlineMs: 100 },
      );
      const assertion = expect(operation).rejects.toMatchObject({ status: 504 });
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a response-body timeout as a retryable gateway timeout', async () => {
    const fetchImpl = async () => ({
      json: async () => {
        throw new DOMException('Body aborted', 'AbortError');
      },
    });
    await expect(
      withRepositoryDiscovery(async (ctx) => (await ctx.fetchImpl('https://example.test')).json(), {
        fetchImpl,
      }),
    ).rejects.toMatchObject({ status: 504, extra: { reconnect: false } });
  });

  it('does not restart the deadline after credentials or an earlier HTTP call', async () => {
    vi.useFakeTimers();
    try {
      const signals = [];
      const fetchImpl = vi.fn(async (_url, { signal }) => {
        signals.push(signal);
        if (signals.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return response({});
        }
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      });
      const operation = withRepositoryDiscovery(
        async (ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          await ctx.fetchImpl('https://example.test/accounts');
          await ctx.fetchImpl('https://example.test/repos');
        },
        { fetchImpl, deadlineMs: 100 },
      );
      const assertion = expect(operation).rejects.toMatchObject({
        status: 504,
        extra: { reconnect: false },
      });
      await vi.advanceTimersByTimeAsync(99);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([undefined, 'git.example.org:8443'])(
    'aborts a stalled upstream on %s at the total deadline',
    async (instance) => {
      if (instance)
        vi.stubEnv('GITHUB_INSTANCE_SECRETS', JSON.stringify({ [instance]: 'private-app' }));
      const fetchImpl = vi.fn(
        (url, options) =>
          new Promise((resolve, reject) =>
            options.signal.addEventListener('abort', () => reject(options.signal.reason), {
              once: true,
            }),
          ),
      );
      await expect(
        withRepositoryDiscovery(
          (ctx) => getProvider('github').listReposProgressive({ ...ctx, instance }),
          {
            fetchImpl,
            deadlineMs: 5,
          },
        ),
      ).rejects.toMatchObject({ status: 504 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['gitlab', 'bitbucket', 'azure-devops'])(
    '%s does not spend a rejected refresh token twice',
    async (provider) => {
      const onRefresh = vi.fn(async () => {
        throw new Error('expired refresh token');
      });
      const ctx = { token: 'expired', onRefresh, fetchImpl: async () => response({}, {}, 401) };
      const adapter = getProvider(provider);
      const read =
        provider === 'azure-devops'
          ? () => azureJson(ctx, 'https://dev.azure.com/test')
          : () => (adapter.glFetch ?? adapter.bbFetch)(ctx, 'https://example.test');
      await Promise.allSettled([read(), read(), read()]);
      expect(onRefresh).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['gitlab', 'bitbucket', 'azure-devops'])(
    '%s coordinates concurrent refresh and delayed 401 responses',
    async (provider) => {
      let release;
      const delayed = new Promise((resolve) => {
        release = resolve;
      });
      const onRefresh = vi.fn(async () => 'replacement');
      const fetchImpl = vi.fn(async (url, options) => {
        if (options.headers.Authorization === 'Bearer expired') {
          if (url.endsWith('/late')) await delayed;
          return response({}, {}, 401);
        }
        return response({ value: [] });
      });
      const ctx = { token: 'expired', fetchImpl, onRefresh };
      const adapter = getProvider(provider);
      const read =
        provider === 'azure-devops'
          ? (path) => azureJson(ctx, `https://dev.azure.com/${path}`)
          : (path) => (adapter.glFetch ?? adapter.bbFetch)(ctx, `https://example.test/${path}`);
      // Azure appends query parameters; match the late path regardless of query.
      fetchImpl.mockImplementation(async (url, options) => {
        if (options.headers.Authorization === 'Bearer expired') {
          if (new URL(url).pathname.endsWith('/late')) await delayed;
          return response({}, {}, 401);
        }
        return response({ value: [] });
      });
      const late = read('late');
      await Promise.all([read('first'), read('second')]);
      release();
      await late;
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(ctx.token).toBe('replacement');
    },
  );
});
