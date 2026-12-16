import { describe, expect, it, vi } from 'vitest';
import { api } from '@/services/api';
import { getGitProviderService, type GitProvider } from '@/services/gitProvider';
import { queryClient } from './queryClient';
import { qk } from './queryKeys';
import { gitRepositoryListQuery, gitRepositorySearchQuery } from './gitRepositoryQueries';

describe('repository query request wiring', () => {
  it.each<{ provider: GitProvider; instance?: string; path: string }>([
    { provider: 'github', path: '/github/repos?page=1' },
    {
      provider: 'github',
      instance: 'git.example.org:8443',
      path: '/github/repos?instance=git.example.org%3A8443&page=1',
    },
    { provider: 'gitlab', path: '/gitlab/repos' },
    {
      provider: 'gitlab',
      instance: 'git.example.org',
      path: '/gitlab/repos?instance=git.example.org',
    },
    { provider: 'bitbucket', path: '/bitbucket/repos' },
    { provider: 'azure-devops', path: '/azure-devops/repos' },
    { provider: 'codecommit', path: '/codecommit/repos' },
  ])('forwards cancellation for $path', async ({ provider, instance, path }) => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    await queryClient.fetchInfiniteQuery(gitRepositoryListQuery(provider, instance));
    expect(get).toHaveBeenCalledExactlyOnceWith(path, { signal: expect.any(AbortSignal) });
    get.mockRestore();
  });

  it('uses the GitHub App discovery endpoint and signal', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    await queryClient.fetchInfiniteQuery(gitRepositoryListQuery('github', undefined, 'github-app'));
    expect(get).toHaveBeenCalledExactlyOnceWith('/github/app/repos', {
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
      '/github/repos?page=1',
      '/github/app/repos',
      '/github/repos?instance=git.example.org%3A8443&page=1',
      '/github/app/repos?instance=git.example.org%3A8443',
    ]);
    get.mockRestore();
  });

  it('scopes search to the selected GitLab host and forwards cancellation', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue([]);
    await queryClient.fetchQuery(
      gitRepositorySearchQuery('gitlab', 'git.example.org', ' my repo '),
    );
    expect(get).toHaveBeenCalledExactlyOnceWith(
      '/gitlab/repos?instance=git.example.org&q=my+repo',
      { signal: expect.any(AbortSignal) },
    );
    get.mockRestore();
  });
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
