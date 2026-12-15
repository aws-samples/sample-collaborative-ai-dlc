import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const put = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    put: (...a: unknown[]) => put(...a),
  },
}));

import { queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { codecommitAdminService } from './codecommit';
import { githubAdminService } from './gitProvider';
import { trackersService } from './trackers';

beforeEach(() => {
  get.mockReset();
  put.mockReset();
});

const isInvalidated = (key: readonly unknown[]) =>
  queryClient.getQueryState(key)?.isInvalidated ?? false;

describe('tracker providers', () => {
  it('serves concurrent and repeated reads from one request', async () => {
    get.mockResolvedValue([{ id: 'jira-cloud', configured: false }]);
    const [a, b] = await Promise.all([
      trackersService.listProviders(),
      trackersService.listProviders(),
    ]);
    await trackersService.listProviders();
    expect(a).toBe(b);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe('/trackers/providers');
  });

  it('rereads after an OAuth app config write', async () => {
    get.mockResolvedValueOnce([{ id: 'jira-cloud', configured: false }]);
    await trackersService.listProviders();
    put.mockResolvedValue({ success: true });
    await trackersService.setOAuthConfig('jira-cloud', 'id', 'secret');
    expect(isInvalidated(qk.trackerProviders())).toBe(true);
    get.mockResolvedValueOnce([{ id: 'jira-cloud', configured: true }]);
    expect(await trackersService.listProviders()).toEqual([{ id: 'jira-cloud', configured: true }]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('rereads the GitHub admin config after a GitHub OAuth app write only', async () => {
    queryClient.setQueryData(qk.gitAdminConfig('github'), { oauthConfigured: false });
    put.mockResolvedValue({ success: true });
    await trackersService.setOAuthConfig('jira-cloud', 'id', 'secret');
    expect(isInvalidated(qk.gitAdminConfig('github'))).toBe(false);
    await trackersService.setOAuthConfig('github-issues', 'id', 'secret');
    expect(isInvalidated(qk.gitAdminConfig('github'))).toBe(true);
  });
});

describe.each([
  [
    'GitHub',
    qk.gitAdminConfig('github'),
    '/github/admin/config',
    () => githubAdminService.getConfig(),
    () => githubAdminService.updateConfig({ appId: '1' }),
  ],
  [
    'CodeCommit',
    qk.gitAdminConfig('codecommit'),
    '/codecommit/admin/config',
    () => codecommitAdminService.getConfig(),
    () => codecommitAdminService.updateConfig({ roleArn: 'arn', region: 'eu-west-1' }),
  ],
])('%s admin config', (_name, key, path, read, write) => {
  it('caches the read and keeps the fresh config a save returns', async () => {
    get.mockResolvedValue({ before: true });
    await read();
    await read();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe(path);

    put.mockResolvedValue({ after: true });
    await write();
    expect(queryClient.getQueryData(key)).toEqual({ after: true });
    expect(await read()).toEqual({ after: true });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('leaves the tracker providers alone after a save, and rereads the config after a failed one', async () => {
    get.mockResolvedValue({ before: true });
    await read();
    queryClient.setQueryData(qk.trackerProviders(), []);

    put.mockResolvedValueOnce({ after: true });
    await write();
    expect(isInvalidated(qk.trackerProviders())).toBe(false);
    expect(isInvalidated(key)).toBe(false);

    put.mockRejectedValueOnce(new Error('denied'));
    await expect(write()).rejects.toThrow('denied');
    expect(isInvalidated(key)).toBe(true);
  });

  it('restarts a config read in flight when a save fails', async () => {
    let answer: (value: unknown) => void = () => {};
    get
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      .mockResolvedValueOnce({ reread: true });
    const reading = read();
    put.mockRejectedValueOnce(new Error('denied'));
    await expect(write()).rejects.toThrow('denied');
    answer({ before: true });
    expect(await reading).toEqual({ reread: true });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
