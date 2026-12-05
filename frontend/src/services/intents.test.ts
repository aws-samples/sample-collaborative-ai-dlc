import { describe, it, expect, vi, beforeEach } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const del = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    delete: (...a: unknown[]) => del(...a),
  },
}));

import { intentsService } from './intents';

describe('intentsService request paths', () => {
  beforeEach(() => {
    get.mockReset().mockResolvedValue([]);
    post.mockReset().mockResolvedValue({});
    del.mockReset().mockResolvedValue(undefined);
  });

  it('uses intent-scoped attachment routes', async () => {
    await intentsService.attachments('p1', 'i1');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1/attachments');

    const files = [{ filename: 'notes.md', mimeType: 'text/markdown', size: 12 }];
    await intentsService.attachmentUploadUrls('p1', 'i1', files);
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/attachments/upload', {
      attachments: files,
    });

    await intentsService.deleteAttachment('p1', 'i1', 'a/b', 3);
    expect(del).toHaveBeenCalledWith(
      '/projects/p1/intents/i1/attachments/a%2Fb?attachmentRevision=3',
    );
  });

  it('list / list?status', async () => {
    await intentsService.list('p1');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents');
    await intentsService.list('p1', 'RUNNING');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents?status=RUNNING');
  });

  it('listPage asks for the paged shape and sends the token back encoded', async () => {
    await intentsService.listPage('p1');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents?paged=1');
    await intentsService.listPage('p1', 'a+b/c=');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents?paged=1&nextToken=a%2Bb%2Fc%3D');
  });

  describe('listAll', () => {
    const intent = (id: string, status = 'SUCCEEDED') => ({ id, status });
    const page = (ids: string[], nextToken: string | null, status?: string) => ({
      items: ids.map((id) => intent(id, status)),
      nextToken,
    });

    it('reads every page, reporting each before the next arrives', async () => {
      get
        .mockResolvedValueOnce(page(['a', 'b'], 't1'))
        .mockResolvedValueOnce(page(['c'], 't2'))
        .mockResolvedValueOnce(page([], null));
      const seen: string[][] = [];
      const result = await intentsService.listAll('p1', (partial) =>
        seen.push(partial.map((i) => i.id)),
      );
      expect(result.truncated).toBeNull();
      expect(result.intents.map((i) => i.id)).toEqual(['a', 'b', 'c']);
      expect(seen).toEqual([
        ['a', 'b'],
        ['a', 'b', 'c'],
      ]);
      expect(get.mock.calls.map((c) => c[0])).toEqual([
        '/projects/p1/intents?paged=1',
        '/projects/p1/intents?paged=1&nextToken=t1',
        '/projects/p1/intents?paged=1&nextToken=t2',
      ]);
    });

    it('returns an empty list for a Space without intents', async () => {
      get.mockResolvedValueOnce(page([], null));
      expect(await intentsService.listAll('p1')).toEqual({ intents: [], truncated: null });
    });

    it('keeps one copy of an intent that moved between pages, the later one', async () => {
      get
        .mockResolvedValueOnce(page(['a', 'b'], 't1', 'RUNNING'))
        .mockResolvedValueOnce(page(['b'], null, 'SUCCEEDED'));
      const { intents } = await intentsService.listAll('p1');
      expect(intents).toEqual([intent('a', 'RUNNING'), intent('b', 'SUCCEEDED')]);
    });

    it('keeps what it read when a later page fails', async () => {
      vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
      get.mockResolvedValueOnce(page(['a'], 't1')).mockRejectedValueOnce(new Error('timeout'));
      expect(await intentsService.listAll('p1')).toEqual({
        intents: [intent('a')],
        truncated: 'error',
      });
    });

    it('passes the abort signal to every page read', async () => {
      get.mockResolvedValueOnce(page(['a'], 't1')).mockResolvedValueOnce(page(['b'], null));
      const { signal } = new AbortController();
      await intentsService.listAll('p1', undefined, undefined, { signal });
      expect(get).toHaveBeenNthCalledWith(1, '/projects/p1/intents?paged=1', { signal });
      expect(get).toHaveBeenNthCalledWith(2, '/projects/p1/intents?paged=1&nextToken=t1', {
        signal,
      });
    });

    it('accepts the legacy array from a backend without the paged route', async () => {
      get.mockResolvedValueOnce([intent('a'), intent('b')]);
      const seen: string[][] = [];
      const result = await intentsService.listAll('p1', (partial) =>
        seen.push(partial.map((i) => i.id)),
      );
      expect(result).toEqual({ intents: [intent('a'), intent('b')], truncated: null });
      expect(get).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);
    });

    it('logs a failed later page with its index and status, without the token', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      get
        .mockResolvedValueOnce(page(['a'], 'secret-token'))
        .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }));
      await intentsService.listAll('p1');
      expect(warn).toHaveBeenCalledWith('Intent list page failed; keeping the pages already read', {
        page: 2,
        status: 503,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
      warn.mockRestore();
    });

    it('rejects when the first page fails', async () => {
      get.mockRejectedValueOnce(new Error('Not a project member'));
      await expect(intentsService.listAll('p1')).rejects.toThrow('Not a project member');
    });

    it('stops at the page cap', async () => {
      let n = 0;
      get.mockImplementation(async () => page([`i${n++}`], `t${n}`));
      const result = await intentsService.listAll('p1', undefined, 3);
      expect(result.truncated).toBe('cap');
      expect(result.intents).toHaveLength(3);
      expect(get).toHaveBeenCalledTimes(3);
    });
  });

  it('requests a preview only when asked and encodes the attachment ID', async () => {
    await intentsService.attachmentDownload('p1', 'i1', 'a/b');
    expect(get).toHaveBeenLastCalledWith('/projects/p1/intents/i1/attachments?download=a%2Fb');
    await intentsService.attachmentDownload('p1', 'i1', 'a/b', true);
    expect(get).toHaveBeenLastCalledWith(
      '/projects/p1/intents/i1/attachments?download=a%2Fb&preview=true',
    );
  });

  it('get / create / start / answerGate', async () => {
    await intentsService.get('p1', 'i1');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1?artifactContent=separate');

    await intentsService.create('p1', { title: 'T', prompt: 'P' });
    expect(post).toHaveBeenCalledWith('/projects/p1/intents', { title: 'T', prompt: 'P' });

    await intentsService.start('p1', 'i1');
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/start', {});

    await intentsService.repair('p1', 'i1');
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/repair', {});

    await intentsService.answerGate('p1', 'i1', 'h1', { answer: { ok: 1 } });
    expect(post).toHaveBeenCalledWith('/projects/p1/intents/i1/gates/h1/answer', {
      answer: { ok: 1 },
    });
  });

  it('outputs — lazy transcript with pane + cursor params', async () => {
    await intentsService.outputs('p1', 'i1');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1/outputs');

    await intentsService.outputs('p1', 'i1', { stageInstanceId: 'si-1', afterSeq: 42 });
    expect(get).toHaveBeenCalledWith(
      '/projects/p1/intents/i1/outputs?stageInstanceId=si-1&afterSeq=42',
    );

    // The workspace/init pane key is passed through literally.
    await intentsService.outputs('p1', 'i1', { stageInstanceId: 'intent' });
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1/outputs?stageInstanceId=intent');
  });

  it('loads artifact history and encodes artifact and version ids', async () => {
    await intentsService.artifactVersions('p1', 'i1', 'design/head');
    expect(get).toHaveBeenCalledWith('/projects/p1/intents/i1/artifacts/design%2Fhead/versions');

    await intentsService.artifactVersion('p1', 'i1', 'design/head', 'design/head:v1');
    expect(get).toHaveBeenCalledWith(
      '/projects/p1/intents/i1/artifacts/design%2Fhead/versions/design%2Fhead%3Av1',
    );
  });

  it('get / list pass an optional signal through, otherwise the plain GET', async () => {
    const controller = new AbortController();
    await intentsService.get('p1', 'i1', { signal: controller.signal });
    expect(get).toHaveBeenLastCalledWith('/projects/p1/intents/i1?artifactContent=separate', {
      signal: controller.signal,
    });
    await intentsService.list('p1', undefined, { signal: controller.signal });
    expect(get).toHaveBeenLastCalledWith('/projects/p1/intents', { signal: controller.signal });
    await intentsService.list('p1', 'WAITING');
    expect(get.mock.calls.at(-1)).toEqual(['/projects/p1/intents?status=WAITING']);
  });
});

describe('intentsService list invalidation', () => {
  beforeEach(async () => {
    const { queryClient } = await import('@/lib/queryClient');
    queryClient.clear();
    post.mockReset().mockResolvedValue({ id: 'new' });
    del.mockReset().mockResolvedValue(undefined);
  });

  it('makes a fresh cached space list re-read after create, cancel, start and delete succeed', async () => {
    const { queryClient } = await import('@/lib/queryClient');
    const { qk } = await import('@/lib/queryKeys');
    const fetcher = vi.fn().mockResolvedValue([{ id: 'old' }]);
    const listQuery = { queryKey: qk.projectIntents('p1'), queryFn: fetcher };
    const waitingQuery = {
      queryKey: [...qk.projectIntents('p1'), 'status', 'WAITING'],
      queryFn: vi.fn().mockResolvedValue([]),
    };

    for (const write of [
      () => intentsService.create('p1', { title: 'New' } as never),
      () => intentsService.cancel('p1', 'i1'),
      () => intentsService.start('p1', 'i1'),
      () => intentsService.delete('p1', 'i1'),
    ]) {
      await queryClient.fetchQuery(listQuery);
      await queryClient.fetchQuery(waitingQuery);
      const before = fetcher.mock.calls.length;
      // Fresh: the Space would not refetch on its own.
      await queryClient.fetchQuery(listQuery);
      expect(fetcher.mock.calls.length).toBe(before);

      await write();

      expect(queryClient.getQueryState(qk.projectIntents('p1'))?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(waitingQuery.queryKey)?.isInvalidated).toBe(true);
      await queryClient.fetchQuery(listQuery);
      expect(fetcher.mock.calls.length).toBe(before + 1);
    }
  });

  it('keeps the cached list when the write fails', async () => {
    const { queryClient } = await import('@/lib/queryClient');
    const { qk } = await import('@/lib/queryKeys');
    const fetcher = vi.fn().mockResolvedValue([{ id: 'old' }]);
    await queryClient.fetchQuery({ queryKey: qk.projectIntents('p1'), queryFn: fetcher });
    post.mockRejectedValueOnce(new Error('409'));

    await expect(intentsService.create('p1', { title: 'New' } as never)).rejects.toThrow('409');

    expect(queryClient.getQueryState(qk.projectIntents('p1'))?.isInvalidated).toBe(false);
  });
});
