import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    put: (...a: unknown[]) => put(...a),
  },
}));

import { environmentsService, toolsService } from './environments';
import { projectCapabilitiesQuery } from '../hooks/useProjectCapabilities';
import { queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('environmentsService shared reads', () => {
  beforeEach(() => {
    queryClient.clear();
    get.mockReset();
    post.mockReset().mockResolvedValue({});
    put.mockReset().mockResolvedValue({});
  });

  it('shares one request for the selected environment and its base', async () => {
    const response = deferred<unknown>();
    get.mockReturnValueOnce(response.promise);
    const selected = environmentsService.get('standard');
    const base = environmentsService.get('standard');
    response.resolve({ environment: { environmentId: 'standard' } });
    expect(await selected).toBe(await base);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe('/environments/standard');
  });

  it('dedupes list reads per filter, serves a settled list for 30 s and refreshes on request', async () => {
    get.mockResolvedValue([]);
    await Promise.all([environmentsService.list(), environmentsService.list()]);
    expect(get).toHaveBeenCalledTimes(1);
    await environmentsService.list(true);
    expect(get).toHaveBeenLastCalledWith('/environments?published=true', expect.anything());
    await environmentsService.list();
    expect(get).toHaveBeenCalledTimes(2);
    // Builds change environments on their own: polling must reach the backend.
    await environmentsService.list(false, { staleTime: 0 });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('shares a settled environment detail for 30 s; a poll rereads it', async () => {
    get.mockResolvedValue({ environment: { environmentId: 'env-1' } });
    await environmentsService.get('env-1');
    await environmentsService.get('env-1');
    expect(get).toHaveBeenCalledTimes(1);
    await environmentsService.get('env-1', { staleTime: 0 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a write replaces a read that started before it', async () => {
    const stale = deferred<unknown>();
    get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ revision: 'after' });
    const before = environmentsService.get('env-1');
    await environmentsService.build('env-1', 'rev-1');
    stale.resolve({ revision: 'before' });
    expect(await before).toEqual({ revision: 'after' });
    expect(post).toHaveBeenCalledWith('/environments/env-1/revisions/rev-1/build', {});
  });

  it('a tool recommendation supersedes an in-flight catalog read', async () => {
    const stale = deferred<unknown>();
    get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(['current recommendation']);
    const listing = toolsService.list();
    await toolsService.recommend('t1', 'v2');
    stale.resolve(['old recommendation']);
    expect(await listing).toEqual(['current recommendation']);
    expect(await toolsService.list()).toEqual(['current recommendation']);
  });

  it('setDefault and tool recommendations also invalidate environment reads', async () => {
    const stale = deferred<unknown>();
    get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ environmentId: 'b' });
    const before = environmentsService.getDefault();
    await environmentsService.setDefault('b');
    stale.resolve({ environmentId: 'a' });
    expect(await before).toEqual({ environmentId: 'b' });

    const list = deferred<unknown>();
    get.mockReturnValueOnce(list.promise).mockResolvedValueOnce(['fresh']);
    const listing = environmentsService.list();
    await toolsService.recommend('t1', 'v2');
    list.resolve(['stale']);
    expect(await listing).toEqual(['fresh']);
  });
});

describe('environment writes and project capabilities', () => {
  beforeEach(() => {
    queryClient.clear();
    get.mockReset().mockResolvedValue({ available: ['codex'] });
    post.mockReset().mockResolvedValue({});
    put.mockReset().mockResolvedValue({});
  });

  const read = (projectId: string) => queryClient.fetchQuery(projectCapabilitiesQuery(projectId));
  const probes = () =>
    get.mock.calls.filter(([path]) => String(path).includes('/agent-capabilities')).length;

  it.each([
    ['publish', () => environmentsService.publish('env-1', 'rev-2')],
    ['retire', () => environmentsService.retire('env-1')],
    ['setDefault', () => environmentsService.setDefault('env-1')],
  ])('%s reprobes every cached project', async (_name, writeEnvironment) => {
    await read('p1');
    await read('p2');
    await writeEnvironment();
    expect(queryClient.getQueryData(qk.projectCapabilities('p1'))).toBeUndefined();
    await read('p1');
    await read('p2');
    expect(probes()).toBe(4);
  });

  it('a build alone keeps cached capabilities', async () => {
    await read('p1');
    await environmentsService.build('env-1', 'rev-2');
    await read('p1');
    expect(probes()).toBe(1);
  });
});
