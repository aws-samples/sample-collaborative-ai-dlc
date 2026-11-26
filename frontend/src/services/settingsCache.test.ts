import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const patch = vi.fn();
const del = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    put: (...a: unknown[]) => put(...a),
    patch: (...a: unknown[]) => patch(...a),
    delete: (...a: unknown[]) => del(...a),
  },
}));

import { queryClient, type QueryKey } from '../lib/queryClient';
import { QueryObserver, type QueryFilters } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { adminUsersService } from './adminUsers';
import { agentsService } from './agents';
import { aidlcReleasesService } from './aidlcReleases';
import { codecommitAdminService } from './codecommit';
import { environmentsService, toolsService } from './environments';
import { githubAdminService, githubService } from './gitProvider';
import { projectsService } from './projects';
import { sourceControlService } from './sourceControl';
import { trackersService } from './trackers';

const P = 'p1';
// Every capabilities view (platform and per space) sits under this prefix.
const capabilities = ['agents', 'capabilities'];

type Read = [name: string, read: () => Promise<unknown>, key: QueryKey, staleTime: number];

const READS: Read[] = [
  ['adminUsersService.list', () => adminUsersService.list(), qk.adminUsers(), 30_000],
  ['agentsService.getSettings', () => agentsService.getSettings(), qk.agentsSettings(), 30_000],
  [
    'trackersService.listProviders',
    () => trackersService.listProviders(),
    qk.trackerProviders(),
    60_000,
  ],
  [
    'trackersService.listConnections',
    () => trackersService.listConnections(),
    qk.trackerConnections(),
    30_000,
  ],
  [
    'githubAdminService.getConfig',
    () => githubAdminService.getConfig(),
    qk.gitAdminConfig('github'),
    60_000,
  ],
  [
    'codecommitAdminService.getConfig',
    () => codecommitAdminService.getConfig(),
    qk.gitAdminConfig('codecommit'),
    60_000,
  ],
  ['githubService.getStatus', () => githubService.getStatus(), qk.githubStatus(), 30_000],
  [
    'sourceControlService.getStatus',
    () => sourceControlService.getStatus(P),
    qk.sourceControlStatus(P),
    30_000,
  ],
  [
    'environmentsService.list',
    () => environmentsService.list(true),
    qk.environmentList(true),
    30_000,
  ],
  [
    'environmentsService.getDefault',
    () => environmentsService.getDefault(),
    qk.environmentDefault(),
    30_000,
  ],
  ['toolsService.list', () => toolsService.list(), qk.tools(false), 30_000],
  ['aidlcReleasesService.list', () => aidlcReleasesService.list(), qk.aidlcReleases(), 30_000],
  [
    'aidlcReleasesService.channels',
    () => aidlcReleasesService.channels(),
    qk.aidlcChannels(),
    30_000,
  ],
  [
    'aidlcReleasesService.profiles',
    () => aidlcReleasesService.profiles(),
    qk.aidlcProfiles(),
    10 * 60_000,
  ],
  [
    'agentsService.getPersonalCredentials',
    () => agentsService.getPersonalCredentials(),
    qk.personalCredentials(),
    30_000,
  ],
  [
    'agentsService.getProjectCredentials',
    () => agentsService.getProjectCredentials(P),
    qk.projectCredentials(P),
    30_000,
  ],
];

type Write = [name: string, write: () => Promise<unknown>, keys: QueryKey[]];

const WRITES: Write[] = [
  [
    'adminUsersService.setPlatformAdmin',
    () => adminUsersService.setPlatformAdmin('u1', true),
    [qk.adminUsers()],
  ],
  [
    'trackersService.setOAuthConfig',
    () => trackersService.setOAuthConfig('jira-cloud', 'id', 'secret'),
    [qk.trackerProviders()],
  ],
  [
    'trackersService.disconnect',
    () => trackersService.disconnect('jira-cloud', 'default'),
    [qk.trackerConnections()],
  ],
  [
    'trackersService.finalizeJiraConnection',
    () => trackersService.finalizeJiraConnection('ticket', 'cloud'),
    [qk.trackerConnections()],
  ],
  [
    'trackersService.addToProject',
    () =>
      trackersService.addToProject(P, {
        provider: 'jira-cloud',
        instance: 'i',
        externalProjectKey: 'K',
      }),
    [qk.sourceControlStatus(P), qk.trackerConnections()],
  ],
  [
    'trackersService.removeFromProject',
    () => trackersService.removeFromProject(P, 'b1'),
    [qk.sourceControlStatus(P), qk.trackerConnections()],
  ],
  ['githubService.disconnect', () => githubService.disconnect(), [qk.githubStatus()]],
  [
    'sourceControlService.bind',
    () => sourceControlService.bind(P, { github: { authType: 'github-app' } }),
    [qk.sourceControlStatus(P)],
  ],
  [
    'sourceControlService.unbind',
    () => sourceControlService.unbind(P),
    [qk.sourceControlStatus(P)],
  ],
  [
    'projectsService.addRepo',
    () =>
      projectsService.addRepo(P, { url: 'https://github.com/a/b', provider: 'github' } as never),
    [qk.sourceControlStatus(P)],
  ],
  [
    'projectsService.assignEnvironment',
    () => projectsService.assignEnvironment(P, 'e1'),
    [capabilities],
  ],
  [
    'projectsService.removeRepo',
    () => projectsService.removeRepo(P, 'https://github.com/a/b'),
    [qk.sourceControlStatus(P)],
  ],
  [
    'environmentsService.create',
    () =>
      environmentsService.create({
        name: 'e',
        baseEnvironmentId: 'standard',
        recipe: {} as never,
      }),
    [qk.environments()],
  ],
  [
    'environmentsService.setDefault',
    () => environmentsService.setDefault('e1'),
    [qk.environments(), capabilities],
  ],
  [
    'toolsService.create',
    () => toolsService.create({ name: 't' }),
    [qk.environments(), qk.toolLists()],
  ],
  [
    'toolsService.updateVersion',
    () => toolsService.updateVersion('t1', 'v1', {} as never),
    [qk.environments(), qk.toolLists()],
  ],
  ['toolsService.build', () => toolsService.build('t1', 'v1'), [qk.environments(), qk.toolLists()]],
  ['toolsService.retry', () => toolsService.retry('t1', 'v1'), [qk.environments(), qk.toolLists()]],
  [
    'toolsService.publish',
    () => toolsService.publish('t1', 'v1'),
    [qk.environments(), qk.toolLists()],
  ],
  [
    'toolsService.acceptFindings',
    () => toolsService.acceptFindings('t1', 'v1', { imageDigest: null, scanEvaluatedAt: null }),
    [qk.environments(), qk.toolLists()],
  ],
  [
    'toolsService.recommend',
    () => toolsService.recommend('t1', 'v1'),
    [qk.environments(), qk.toolLists()],
  ],
  [
    'aidlcReleasesService.register',
    () => aidlcReleasesService.register('profile'),
    [qk.aidlcReleases(), qk.aidlcProfiles()],
  ],
  [
    'aidlcReleasesService.registerCustom',
    () => aidlcReleasesService.registerCustom({ repository: 'a/b', sha: 's', baseProfile: 'v' }),
    [qk.aidlcReleases(), qk.aidlcProfiles()],
  ],
  [
    'aidlcReleasesService.update',
    () => aidlcReleasesService.update('r1', { expectedRevision: 1, visible: true }),
    [qk.aidlcReleases(), qk.aidlcProfiles()],
  ],
  [
    'aidlcReleasesService.upgradeClosure',
    () => aidlcReleasesService.upgradeClosure('r1', { expectedRevision: 1, importerRevision: 2 }),
    [qk.aidlcReleases(), qk.aidlcProfiles()],
  ],
  [
    'aidlcReleasesService.setChannel',
    () => aidlcReleasesService.setChannel('stable', 'r1', 1),
    [qk.aidlcChannels()],
  ],
  [
    'aidlcReleasesService.clearChannel',
    () => aidlcReleasesService.clearChannel('stable', 1),
    [qk.aidlcChannels()],
  ],
  [
    'agentsService.updatePersonalCredentials',
    () => agentsService.updatePersonalCredentials({}),
    [capabilities, qk.personalCredentials()],
  ],
  [
    'agentsService.updateProjectCredentials',
    () => agentsService.updateProjectCredentials(P, {}),
    [capabilities, qk.projectCredentials(P)],
  ],
];

const sorted = (keys: QueryKey[]) => keys.map((key) => JSON.stringify(key)).toSorted();

function denied(): Error {
  return Object.assign(new Error('Forbidden'), { status: 403 });
}

describe('settings reads go through the query cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    queryClient.clear();
    get.mockReset().mockResolvedValue({ items: [], nextToken: null });
  });
  afterEach(() => vi.useRealTimers());

  it.each(READS)(
    '%s: a second read inside staleTime makes no request',
    async (_n, read, key, staleTime) => {
      await read();
      await read();
      expect(get).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryState(key)?.data !== undefined).toBe(true);
      vi.advanceTimersByTime(staleTime);
      await read();
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  it.each(READS)('%s: a 403 removes the cached value (accessDenied)', async (_n, read, key) => {
    // A mounted screen observes the entry, so it survives as a denied record.
    const unsubscribe = new QueryObserver(queryClient, { queryKey: key, enabled: false }).subscribe(
      () => undefined,
    );
    await read();
    queryClient.invalidateQueries({ queryKey: key });
    get.mockRejectedValueOnce(denied());
    await expect(read()).rejects.toMatchObject({ status: 403 });
    const snapshot = queryClient.getQueryState(key);
    expect((snapshot?.error as { status?: number })?.status === 403).toBe(true);
    expect(snapshot?.data).toBeUndefined();
    unsubscribe();
  });

  it('a mode of { refresh: true } rereads a fresh entry (polling)', async () => {
    await toolsService.list();
    await toolsService.list(false, { staleTime: 0 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps sharedChannels on the same entry as channels', async () => {
    await aidlcReleasesService.channels();
    await aidlcReleasesService.sharedChannels();
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('settings writes invalidate exactly their keys', () => {
  let invalidate: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    queryClient.clear();
    get.mockReset().mockResolvedValue({});
    invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  });
  afterEach(() => invalidate.mockRestore());

  const invalidated = () =>
    sorted(
      invalidate.mock.calls.flatMap((call: unknown[]) => {
        const filters = call[0] as QueryFilters;
        return filters.queryKey
          ? [filters.queryKey]
          : queryClient
              .getQueryCache()
              .findAll(filters)
              .map((query) => query.queryKey);
      }),
    );

  it.each(WRITES)('%s on success', async (_n, write, keys) => {
    for (const key of keys) queryClient.setQueryData(key, {});
    for (const mock of [post, put, patch, del]) mock.mockReset().mockResolvedValue({});
    await write();
    expect(invalidated()).toEqual(sorted(keys));
  });

  it.each(WRITES)('%s when the write rejects', async (_n, write, keys) => {
    for (const key of keys) queryClient.setQueryData(key, {});
    for (const mock of [post, put, patch, del]) mock.mockReset().mockRejectedValue(new Error('x'));
    await expect(write()).rejects.toThrow('x');
    expect(invalidated()).toEqual(sorted(keys));
  });

  it.each([
    ['github', () => githubAdminService.updateConfig({ appId: '1' }), qk.gitAdminConfig('github')],
    [
      'codecommit',
      () => codecommitAdminService.updateConfig({ roleArn: 'arn', region: 'eu-west-1' }),
      qk.gitAdminConfig('codecommit'),
    ],
  ] as const)(
    '%s admin config: success stores the returned config, failure rereads it',
    async (_n, write, key) => {
      put.mockReset().mockResolvedValueOnce({ saved: 'fresh' });
      await write();
      expect(queryClient.getQueryState(key)?.data).toEqual({ saved: 'fresh' });
      expect(invalidated()).toEqual(sorted([qk.trackerProviders()]));

      invalidate.mockClear();
      put.mockRejectedValueOnce(new Error('424'));
      await expect(write()).rejects.toThrow('424');
      expect(invalidated()).toEqual(sorted([key, qk.trackerProviders()]));
    },
  );

  it('a platform settings write also rereads every credential view read so far', async () => {
    put.mockReset().mockResolvedValue({ saved: true });
    await agentsService.getProjectCredentials('p-seen');
    invalidate.mockClear();
    await agentsService.updateSettings({});
    expect(invalidated()).toEqual(
      expect.arrayContaining(
        sorted([qk.agentsSettings(), qk.personalCredentials(), qk.projectCredentials('p-seen')]),
      ),
    );
  });
});
