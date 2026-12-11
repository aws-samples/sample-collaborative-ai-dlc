import { describe, expect, it, vi } from 'vitest';
import { api } from '@/services/api';
import { getGitProviderService, type GitProvider } from '@/services/gitProvider';
import { queryClient } from './queryClient';
import { qk } from './queryKeys';
import { gitRepositoryListQuery, gitRepositorySearchQuery } from './gitRepositoryQueries';

describe('repository query request wiring', () => {
  it.each<{ provider: GitProvider; instance?: string; path: string }>([
    { provider: 'github', path: '/github/repos?pagination=cursor' },
    {
      provider: 'github',
      instance: 'git.example.org:8443',
      path: '/github/repos?pagination=cursor&instance=git.example.org%3A8443',
    },
    { provider: 'gitlab', path: '/gitlab/repos?pagination=cursor' },
    {
      provider: 'gitlab',
      instance: 'git.example.org',
      path: '/gitlab/repos?pagination=cursor&instance=git.example.org',
    },
    { provider: 'bitbucket', path: '/bitbucket/repos?pagination=cursor' },
    { provider: 'azure-devops', path: '/azure-devops/repos?pagination=cursor' },
    { provider: 'codecommit', path: '/codecommit/repos?pagination=cursor' },
  ])('forwards cancellation for $path', async ({ provider, instance, path }) => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    await queryClient.fetchInfiniteQuery(gitRepositoryListQuery(provider, instance));
    expect(get).toHaveBeenCalledExactlyOnceWith(path, { signal: expect.any(AbortSignal) });
    get.mockRestore();
  });

  it('uses the GitHub App discovery endpoint and signal', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    await queryClient.fetchInfiniteQuery(gitRepositoryListQuery('github', undefined, 'github-app'));
    expect(get).toHaveBeenCalledExactlyOnceWith('/github/app/repos?pagination=cursor', {
      signal: expect.any(AbortSignal),
    });
    get.mockRestore();
  });

  it('keeps App and OAuth discovery caches independent on public and private GitHub', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    for (const instance of [undefined, 'git.example.org:8443']) {
      for (const source of ['oauth', 'github-app'] as const) {
        await queryClient.fetchInfiniteQuery(gitRepositoryListQuery('github', instance, source));
      }
    }
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      '/github/repos?pagination=cursor',
      '/github/app/repos?pagination=cursor',
      '/github/repos?pagination=cursor&instance=git.example.org%3A8443',
      '/github/app/repos?pagination=cursor&instance=git.example.org%3A8443',
    ]);
    get.mockRestore();
  });

  it('scopes search to the selected GitLab host and forwards cancellation', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    await queryClient.fetchInfiniteQuery(
      gitRepositorySearchQuery('gitlab', 'git.example.org', ' my repo '),
    );
    expect(get).toHaveBeenCalledExactlyOnceWith(
      '/gitlab/repos?pagination=cursor&instance=git.example.org&q=my+repo',
      { signal: expect.any(AbortSignal) },
    );
    get.mockRestore();
  });

  it.each(['oauth', 'github-app'] as const)(
    'continues %s discovery on the same enterprise host',
    async (source) => {
      const get = vi
        .spyOn(api, 'get')
        .mockResolvedValueOnce({ repos: [], nextCursor: 'opaque-position' })
        .mockResolvedValueOnce({ repos: [], nextCursor: null });
      await queryClient.fetchInfiniteQuery({
        ...gitRepositoryListQuery('github', 'git.example.org:8443', source),
        pages: 2,
      });
      const route = source === 'github-app' ? '/github/app/repos' : '/github/repos';
      expect(get.mock.calls.map(([path]) => path)).toEqual([
        `${route}?pagination=cursor&instance=git.example.org%3A8443`,
        `${route}?pagination=cursor&instance=git.example.org%3A8443&cursor=opaque-position`,
      ]);
      get.mockRestore();
    },
  );
});

describe('connection changes', () => {
  it.each<{ provider: GitProvider; instance?: string }>([
    { provider: 'github' },
    { provider: 'github', instance: 'git.example.org' },
    { provider: 'gitlab' },
    { provider: 'gitlab', instance: 'git.example.org' },
    { provider: 'bitbucket' },
    { provider: 'azure-devops' },
  ])(
    'drops the disconnected $provider identity and its searches',
    async ({ provider, instance }) => {
      const disconnect = vi.spyOn(api, 'delete').mockResolvedValue(undefined);
      const list = qk.gitRepositoryList(provider, instance);
      const search = qk.gitRepositorySearch(provider, instance, 'example');
      const app = qk.gitRepositoryList('github', undefined, 'github-app');
      const otherHost = qk.gitRepositoryList('github', 'another.example.org');
      queryClient.setQueryData(list, { pages: [{ repos: [], nextPage: null }], pageParams: [1] });
      queryClient.setQueryData(search, []);
      queryClient.setQueryData(app, { pages: [{ repos: [], nextPage: null }], pageParams: [1] });
      queryClient.setQueryData(otherHost, {
        pages: [{ repos: [], nextPage: null }],
        pageParams: [1],
      });
      await getGitProviderService(provider, instance).disconnect();
      expect(queryClient.getQueryData(list)).toBeUndefined();
      expect(queryClient.getQueryData(search)).toBeUndefined();
      expect(queryClient.getQueryData(app)).toBeDefined();
      expect(queryClient.getQueryData(otherHost)).toBeDefined();
      disconnect.mockRestore();
    },
  );
});
