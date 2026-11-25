import { beforeEach, describe, it, expect, vi } from 'vitest';

const get = vi.fn();
vi.mock('./api', () => ({
  api: { get: (...a: unknown[]) => get(...a) },
  ApiError: class ApiError extends Error {},
}));

import { trackersService } from './trackers';
import { queryClient } from '../lib/queryClient';

beforeEach(() => {
  queryClient.clear();
  get.mockReset();
});

const emptyPage = { items: [], hasNext: false, nextPageToken: null, totalCount: null };

const issue = (resourceId: string) => ({
  resourceId,
  resourceUrl: `https://example.atlassian.net/browse/${resourceId}`,
  resourceType: 'issue',
  title: resourceId,
});

describe('trackersService.listIssuePages', () => {
  it('skips an issue an earlier page already listed', async () => {
    get
      .mockResolvedValueOnce({
        items: [issue('PROJ-7'), issue('PROJ-9')],
        hasNext: true,
        nextPageToken: 't2',
        totalCount: null,
      })
      .mockResolvedValueOnce({
        items: [issue('PROJ-3'), issue('PROJ-7')],
        hasNext: false,
        nextPageToken: null,
        totalCount: null,
      });

    const pages = [];
    for await (const page of trackersService.listIssuePages('p-dedupe', 'b1', 'open', 'PROJ-7')) {
      pages.push(page.items.map((i) => i.resourceId));
    }

    expect(pages).toEqual([['PROJ-7', 'PROJ-9'], ['PROJ-3']]);
  });

  it('yields nothing for a request aborted while in flight', async () => {
    const controller = new AbortController();
    get.mockImplementationOnce(async () => {
      controller.abort();
      return { items: [], hasNext: false, nextPageToken: null, totalCount: null };
    });
    const iter = trackersService.listIssuePages('p1', 'b1', 'open', 'x', 30, controller.signal);
    expect(await iter.next()).toEqual({ value: undefined, done: true });
  });
});

describe('trackersService.listComments', () => {
  const comment = (id: string) => ({ id, body: id });

  it('reads the discussion one page per request', async () => {
    get.mockReset();
    get
      .mockResolvedValueOnce({ comments: [comment('1')], nextPage: 2 })
      .mockResolvedValueOnce({ comments: [comment('101')], nextPage: null });

    const comments = await trackersService.listComments('p1', 'b1', '42');

    expect(comments.map((c) => c.id)).toEqual(['1', '101']);
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      '/projects/p1/trackers/b1/issues/42/comments?page=1',
      '/projects/p1/trackers/b1/issues/42/comments?page=2',
    ]);
  });

  it('keeps the comments already read when a later page fails', async () => {
    get.mockReset();
    get
      .mockResolvedValueOnce({ comments: [comment('1')], nextPage: 2 })
      .mockRejectedValueOnce(new Error('Gateway Timeout'));

    expect((await trackersService.listComments('p1', 'b1', '42')).map((c) => c.id)).toEqual(['1']);
  });

  it('stops after 10 pages, the first 1,000 comments', async () => {
    get.mockReset();
    get.mockImplementation(async (path: string) => {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return { comments: [comment(String(page))], nextPage: page + 1 };
    });

    expect(await trackersService.listComments('p1', 'b1', '42')).toHaveLength(10);
    expect(get).toHaveBeenCalledTimes(10);
  });

  it('reads the bare first page from a server that predates paging', async () => {
    get.mockReset();
    get.mockResolvedValueOnce([comment('1'), comment('2')]);

    expect((await trackersService.listComments('p1', 'b1', '42')).map((c) => c.id)).toEqual([
      '1',
      '2',
    ]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('fails when page 1 fails, so the caller falls back to no comments', async () => {
    get.mockReset();
    get.mockRejectedValueOnce(new Error('Gateway Timeout'));

    await expect(trackersService.listComments('p1', 'b1', '42')).rejects.toThrow('Gateway Timeout');
  });
});

describe('trackersService.listIssues cache', () => {
  it('reuses a page for the same request and keys every parameter', async () => {
    get.mockResolvedValue(emptyPage);
    await trackersService.listIssues('p1', 'b1', 'open', 'bug');
    await trackersService.listIssues('p1', 'b1', 'open', 'bug');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe(
      '/projects/p1/trackers/b1/issues?state=open&page=1&perPage=30&q=bug',
    );
    await trackersService.listIssues('p1', 'b1', 'open', 'bug', 2);
    await trackersService.listIssues('p1', 'b1', 'closed', 'bug');
    await trackersService.listIssues('p1', 'b1', 'open', 'bug', 1, 30, 'tok');
    await trackersService.listIssues('p1', 'b1', 'open', 'bug', 1, 30, null, { type: 'Epic' });
    await trackersService.listIssues('p1', 'b2', 'open', 'bug');
    expect(get).toHaveBeenCalledTimes(6);
  });

  it('shares one request between concurrent callers', async () => {
    let resolve!: (value: unknown) => void;
    get.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const a = trackersService.listIssues('p1', 'b1');
    const b = trackersService.listIssues('p1', 'b1');
    resolve(emptyPage);
    expect(await a).toBe(await b);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('invalidate(project, binding) refetches that binding only', async () => {
    get.mockResolvedValue(emptyPage);
    await trackersService.listIssues('p1', 'b1');
    await trackersService.listIssues('p1', 'b2');
    trackersService.invalidate('p1', 'b1');
    await trackersService.listIssues('p1', 'b1');
    await trackersService.listIssues('p1', 'b2');
    expect(get).toHaveBeenCalledTimes(3);
  });
});
