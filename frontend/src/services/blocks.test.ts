import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const del = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
    put: (...args: unknown[]) => put(...args),
    delete: (...args: unknown[]) => del(...args),
  },
}));

import { blocksService } from './blocks';
import { queryClient, type QueryKey } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';

const seeded = [
  qk.blocks('stage'),
  qk.blocks('agent'),
  qk.compiled('wf', { version: null }),
  qk.workflowDetail('wf'),
] as const;

const seedAll = () => {
  for (const key of seeded) queryClient.setQueryData(key, { seeded: true });
};
const state = (key: QueryKey) => {
  const snapshot = queryClient.getQueryState(key);
  if (!snapshot || snapshot.data === undefined) return 'removed';
  return snapshot.isInvalidated ? 'stale' : 'fresh';
};
const states = () => Object.fromEntries(seeded.map((key) => [JSON.stringify(key), state(key)]));
const expected = (overrides: Record<string, string>) =>
  Object.fromEntries(
    seeded.map((key) => {
      const hash = JSON.stringify(key);
      return [hash, overrides[hash] ?? 'fresh'];
    }),
  );
const h = (key: QueryKey) => JSON.stringify(key);

beforeEach(() => {
  queryClient.clear();
  get.mockReset().mockResolvedValue({});
  post.mockReset().mockResolvedValue({});
  put.mockReset().mockResolvedValue({});
  del.mockReset().mockResolvedValue(undefined);
});

describe('blocksService reads', () => {
  it('forwards signal and meta on the list read', async () => {
    const options = { signal: new AbortController().signal, meta: {} };
    await blocksService.list('stage', options);
    expect(get.mock.calls).toEqual([['/blocks/stage', options]]);
  });
});

describe('blocksService writes invalidate exactly the affected views', () => {
  const typeStale = { [h(qk.blocks('stage'))]: 'stale' };
  const workflowsStale = {
    [h(qk.compiled('wf', { version: null }))]: 'stale',
    [h(qk.workflowDetail('wf'))]: 'stale',
  };

  it.each([
    ['create', () => blocksService.create('stage', { id: 's3', name: 'S3' })],
    ['update', () => blocksService.update('stage', 's1', { name: 'Renamed' })],
  ])('a stage %s marks the stage list and workflow views stale', async (_name, write) => {
    seedAll();
    await write();
    expect(states()).toEqual(expected({ ...typeStale, ...workflowsStale }));
  });

  it('an agent update leaves stages and workflow views fresh', async () => {
    seedAll();
    await blocksService.update('agent', 'a1', { name: 'Agent' });
    expect(states()).toEqual(expected({ [h(qk.blocks('agent'))]: 'stale' }));
  });

  it('a scope write also marks workflow views stale', async () => {
    seedAll();
    await blocksService.create('scope', { id: 'feature', name: 'Feature' });
    expect(states()).toEqual(expected(workflowsStale));
  });

  it('a delete marks the list and workflow views stale', async () => {
    seedAll();
    await blocksService.delete('stage', 's1');
    expect(del).toHaveBeenCalledWith('/blocks/stage/s1');
    expect(states()).toEqual(expected({ ...typeStale, ...workflowsStale }));
  });

  it.each([
    ['create', () => post, () => blocksService.create('stage', { id: 's3', name: 'S3' })],
    ['update', () => put, () => blocksService.update('stage', 's1', { name: 'X' })],
    ['delete', () => del, () => blocksService.delete('stage', 's1')],
  ])('a rejected %s still invalidates (it may have been applied)', async (_name, mock, write) => {
    seedAll();
    mock().mockRejectedValueOnce(new Error('conflict'));
    await expect(write()).rejects.toThrow('conflict');
    expect(states()).toEqual(expected({ ...typeStale, ...workflowsStale }));
  });
});
