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

import { workflowsService } from './workflows';
import { queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';

describe('workflowsService existing-intent release context', () => {
  beforeEach(() => {
    get.mockReset().mockResolvedValue({});
    post.mockReset().mockResolvedValue({});
  });

  it('adds project and intent identity to release-backed compiled reads', async () => {
    await workflowsService.compiled('aidlc-v2', 1, 'aidlc:old', 1, {
      projectId: 'p1',
      intentId: 'i1',
    });

    expect(get).toHaveBeenCalledWith(
      '/workflows/aidlc-v2/compiled?version=1&release=aidlc%3Aold&releaseImporterRevision=1&projectId=p1&intentId=i1',
    );
  });

  it('adds existing-intent identity to execution previews and grid validation', async () => {
    const intent = { projectId: 'p1', intentId: 'i1' };
    await workflowsService.executionPreview(
      'aidlc-v2',
      'feature',
      1,
      ['design'],
      'aidlc:old',
      1,
      intent,
    );
    expect(get).toHaveBeenCalledWith(
      '/workflows/aidlc-v2/execution-preview?scope=feature&version=1&skip=design&release=aidlc%3Aold&releaseImporterRevision=1&projectId=p1&intentId=i1',
    );

    await workflowsService.validateGrid('aidlc-v2', {
      composedGrid: { design: 'EXECUTE' },
      version: 1,
      release: 'aidlc:old',
      releaseImporterRevision: 1,
      ...intent,
    });
    expect(post).toHaveBeenCalledWith(
      '/workflows/aidlc-v2/validate-grid?version=1&release=aidlc%3Aold&releaseImporterRevision=1&projectId=p1&intentId=i1',
      { composedGrid: { design: 'EXECUTE' } },
    );
  });
});

describe('workflowsService writes invalidate cached compiled views', () => {
  const compiledFetcher = vi.fn();
  const readLatest = (workflowId: string) =>
    queryClient.fetchQuery({
      queryKey: qk.compiled(workflowId, { version: null }),
      staleTime: 60_000,
      queryFn: compiledFetcher,
    });

  beforeEach(() => {
    queryClient.clear();
    compiledFetcher.mockReset().mockResolvedValue({ scopeGrid: {} });
    post.mockReset().mockResolvedValue({});
    put.mockReset().mockResolvedValue({});
    del.mockReset().mockResolvedValue({});
  });

  it.each([
    ['update', () => workflowsService.update('wf', { name: 'n' } as never)],
    ['delete', () => workflowsService.delete('wf')],
    ['putPhases', () => workflowsService.putPhases('wf', [])],
    ['addPlacement', () => workflowsService.addPlacement('wf', {} as never)],
    ['updatePlacement', () => workflowsService.updatePlacement('wf', 's1', {})],
    ['removePlacement', () => workflowsService.removePlacement('wf', 's1')],
    ['addScopeRef', () => workflowsService.addScopeRef('wf', 'feature')],
    ['removeScopeRef', () => workflowsService.removeScopeRef('wf', 'feature')],
    ['putScopeMembership', () => workflowsService.putScopeMembership('wf', 'feature', [])],
    ['addRuleRef', () => workflowsService.addRuleRef('wf', 'r1', 'org' as never)],
    ['removeRuleRef', () => workflowsService.removeRuleRef('wf', 'org' as never, 'r1')],
    ['create', () => workflowsService.create({ id: 'wf', name: 'n', basedOn: 'base' })],
  ])('%s makes the next unpinned compiled read refetch', async (_name, write) => {
    await readLatest('wf');
    await readLatest('other');
    await write();
    await readLatest('wf');
    await readLatest('other');
    expect(compiledFetcher).toHaveBeenCalledTimes(3);
  });

  it('invalidates even when the write fails', async () => {
    await readLatest('wf');
    put.mockRejectedValueOnce(new Error('conflict'));
    await expect(workflowsService.update('wf', {} as never)).rejects.toThrow('conflict');
    await readLatest('wf');
    expect(compiledFetcher).toHaveBeenCalledTimes(2);
  });
});

describe('workflowsService list and detail cache keys', () => {
  const listFetcher = vi.fn();
  const detailFetcher = vi.fn();
  const readList = () =>
    queryClient.fetchQuery({ queryKey: qk.workflows(), staleTime: 60_000, queryFn: listFetcher });
  const readDetail = (id: string) =>
    queryClient.fetchQuery({
      queryKey: qk.workflowDetail(id),
      staleTime: 60_000,
      queryFn: detailFetcher,
    });

  beforeEach(() => {
    queryClient.clear();
    listFetcher.mockReset().mockResolvedValue([]);
    detailFetcher.mockReset().mockResolvedValue({});
    post.mockReset().mockResolvedValue({});
    put.mockReset().mockResolvedValue({});
    del.mockReset().mockResolvedValue({});
  });

  it.each([
    ['create', () => workflowsService.create({ id: 'wf', name: 'n' })],
    ['update', () => workflowsService.update('wf', { status: 'ACTIVE' })],
    ['delete', () => workflowsService.delete('wf')],
    ['addPlacement', () => workflowsService.addPlacement('wf', { stageId: 's1' })],
  ])('%s refetches the list and that workflow detail only', async (_name, write) => {
    await readList();
    await readDetail('wf');
    await readDetail('other');
    await write();
    await readList();
    await readDetail('wf');
    await readDetail('other');
    expect(listFetcher).toHaveBeenCalledTimes(2);
    expect(detailFetcher).toHaveBeenCalledTimes(3);
  });

  it('invalidates the list when the write is rejected', async () => {
    await readList();
    del.mockRejectedValueOnce(new Error('in use'));
    await expect(workflowsService.delete('wf')).rejects.toThrow('in use');
    await readList();
    expect(listFetcher).toHaveBeenCalledTimes(2);
  });

  it('forwards signal and meta on list and detail reads', async () => {
    get.mockReset().mockResolvedValue({});
    const options = { signal: new AbortController().signal, meta: {} };
    await workflowsService.list(options);
    await workflowsService.get('wf', 2, options);
    expect(get).toHaveBeenNthCalledWith(1, '/workflows', options);
    expect(get).toHaveBeenNthCalledWith(2, '/workflows/wf?version=2', options);
  });
});
