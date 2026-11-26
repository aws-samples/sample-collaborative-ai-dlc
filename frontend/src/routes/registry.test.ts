import { beforeEach, describe, expect, it, vi } from 'vitest';

const pages = vi.hoisted(() => {
  const names = [
    'AppShell',
    'SprintLayout',
    'MyWork',
    'Spaces',
    'BrowseSpaces',
    'Project',
    'ProjectSettings',
    'IntentView',
    'InceptionPage',
    'ConstructionPage',
    'ReviewPage',
    'AgentPage',
    'SprintGraph',
    'GitOAuthCallback',
    'JiraCallback',
    'PlatformAdmin',
    'ObservabilityLayout',
    'BlockLibrary',
    'BlockEditor',
    'WorkflowList',
    'WorkflowComposer',
    'NewIntentPage',
    'IntentComposePage',
    'IntentObservabilityPage',
    'IntentGraphPage',
    'IntentAuditPage',
    'AccountSettings',
    'NotFound',
  ] as const;
  return Object.fromEntries(
    names.map((name) => [name, { displayName: name, preload: vi.fn(() => Promise.resolve()) }]),
  ) as Record<(typeof names)[number], { displayName: string; preload: ReturnType<typeof vi.fn> }>;
});
vi.mock('./pages', () => pages);

import { APP_ROUTES, preloadRoute, resolveRoute, type RouteCtx } from './registry';
import { intentDetailQuery } from '@/lib/intentEntry';
import { intentGraphQuery } from '@/hooks/useIntentGraph';
import {
  blockBodyQuery,
  blockQuery,
  blockScriptQuery,
  blocksQuery,
  workflowCompiledQuery,
  workflowDetailQuery,
  workflowsListQuery,
} from '@/lib/authoringQueries';
import {
  aidlcChannelsQuery,
  personalCredentialsQuery,
  trackerProvidersQuery,
} from '@/lib/settingsQueries';
import { qk } from '@/lib/queryKeys';
import { trackerIssuesFirstPageQuery } from '@/services/trackers';
import type { QueryKey } from '@/lib/queryClient';

const pageName = (href: string) =>
  (resolveRoute(href)?.entry.page as unknown as { displayName: string } | undefined)?.displayName;

const ctxFor = (href: string, cached: Record<string, unknown> = {}): RouteCtx => {
  const route = resolveRoute(href)!;
  return {
    params: route.params,
    search: route.search,
    peek: <T>(key: QueryKey) => cached[JSON.stringify(key)] as T | undefined,
    user: { isPlatformAdmin: true },
  };
};

const criticalKeys = (href: string, cached?: Record<string, unknown>) =>
  resolveRoute(href)!
    .entry.critical?.(ctxFor(href, cached))
    .map((query) => query.queryKey) ?? [];

beforeEach(() => {
  for (const page of Object.values(pages)) {
    page.preload.mockReset().mockImplementation(() => Promise.resolve());
  }
});

describe('APP_ROUTES', () => {
  it('keeps the shell route table (paths and admin gating) unchanged', () => {
    expect(
      APP_ROUTES.map((entry) => [
        entry.path,
        (entry.page as unknown as { displayName: string }).displayName,
        entry.requires ?? null,
        entry.children?.map((child) => [
          child.path,
          (child.page as unknown as { displayName: string }).displayName,
        ]) ?? null,
      ]),
    ).toEqual([
      ['/dashboard', 'Spaces', null, null],
      ['/spaces', 'Spaces', null, null],
      ['/my-work', 'MyWork', null, null],
      ['/browse-spaces', 'BrowseSpaces', null, null],
      ['/account/settings', 'AccountSettings', null, null],
      ['/admin', 'PlatformAdmin', 'platformAdmin', null],
      ['/observability', 'ObservabilityLayout', null, null],
      ['/blocks', 'BlockLibrary', 'platformAdmin', null],
      ['/blocks/:type/new', 'BlockEditor', 'platformAdmin', null],
      ['/blocks/:type/:id', 'BlockEditor', 'platformAdmin', null],
      ['/blocks/:type', 'BlockLibrary', 'platformAdmin', null],
      ['/workflows', 'WorkflowList', 'platformAdmin', null],
      ['/workflows/:workflowId', 'WorkflowComposer', 'platformAdmin', null],
      ['/space/:projectId', 'Project', null, null],
      ['/space/:projectId/settings', 'ProjectSettings', null, null],
      ['/space/:projectId/intent/new', 'NewIntentPage', null, null],
      ['/space/:projectId/intent/:intentId/compose', 'IntentComposePage', null, null],
      ['/space/:projectId/intent/:intentId/graph', 'IntentGraphPage', null, null],
      ['/space/:projectId/intent/:intentId/observability', 'IntentObservabilityPage', null, null],
      ['/space/:projectId/intent/:intentId/audit', 'IntentAuditPage', null, null],
      ['/space/:projectId/intent/:intentId/review/:humanTaskId', 'IntentView', null, null],
      ['/space/:projectId/intent/:intentId', 'IntentView', null, null],
      [
        '/space/:projectId/sprint/:sprintId',
        'SprintLayout',
        null,
        [
          ['', 'InceptionPage'],
          ['construction', 'ConstructionPage'],
          ['review', 'ReviewPage'],
          ['agent', 'AgentPage'],
          ['graph', 'SprintGraph'],
        ],
      ],
    ]);
  });

  it('keeps every critical list within 3 descriptors', () => {
    const samples = [
      '/dashboard',
      '/blocks',
      '/blocks/stage',
      '/blocks/stage/new',
      '/blocks/stage/s1',
      '/workflows',
      '/workflows/w1',
      '/space/p1',
      '/space/p1/intent/new',
      '/space/p1/intent/i1',
      '/space/p1/intent/i1/graph',
      '/space/p1/intent/i1/observability',
      '/space/p1/intent/i1/audit',
      '/space/p1/intent/i1/compose',
    ];
    for (const href of samples) expect(criticalKeys(href).length).toBeLessThanOrEqual(3);
  });
});

describe('resolveRoute', () => {
  it.each([
    ['/space/p1/intent/new', '/space/:projectId/intent/new', 'NewIntentPage'],
    ['/space/p1/intent/i1', '/space/:projectId/intent/:intentId', 'IntentView'],
    ['/blocks/stage/new', '/blocks/:type/new', 'BlockEditor'],
    ['/blocks/stage/s1', '/blocks/:type/:id', 'BlockEditor'],
    ['/blocks/agent', '/blocks/:type', 'BlockLibrary'],
    [
      '/space/p1/intent/i1/review/h1',
      '/space/:projectId/intent/:intentId/review/:humanTaskId',
      'IntentView',
    ],
  ])('resolves %s to the specific pattern %s', (href, pattern, page) => {
    expect(resolveRoute(href)?.pattern).toBe(pattern);
    expect(pageName(href)).toBe(page);
  });

  it('ignores the query and hash for matching but keeps the search params', () => {
    const route = resolveRoute('/space/p1/intent/i1/observability?tab=costs#top');
    expect(route?.pattern).toBe('/space/:projectId/intent/:intentId/observability');
    expect(route?.params).toEqual({ projectId: 'p1', intentId: 'i1' });
    expect(route?.search.get('tab')).toBe('costs');
    expect(resolveRoute('/dashboard#inbox')?.pattern).toBe('/dashboard');
  });

  it.each(['/nowhere', '/login', '/auth/callback', '/project/p1', '/', '/space/p1/intent/i1/x'])(
    'returns undefined for an unregistered path (%s)',
    (href) => {
      expect(resolveRoute(href)).toBeUndefined();
    },
  );

  it.each([
    ['/space/p1/sprint/s1', 'InceptionPage'],
    ['/space/p1/sprint/s1/construction', 'ConstructionPage'],
    ['/space/p1/sprint/s1/review', 'ReviewPage'],
    ['/space/p1/sprint/s1/agent', 'AgentPage'],
    ['/space/p1/sprint/s1/graph', 'SprintGraph'],
  ])('resolves the v1 sprint path %s to a chunk-only entry', async (href, page) => {
    const route = resolveRoute(href)!;
    expect(pageName(href)).toBe(page);
    expect(route.entry.critical).toBeUndefined();
    expect(route.entry.dependent).toBeUndefined();
    expect(route.entry.idleNext).toBeUndefined();
    await route.preload();
    expect(pages.SprintLayout.preload).toHaveBeenCalledTimes(1);
    expect(pages[page as keyof typeof pages].preload).toHaveBeenCalledTimes(1);
  });
});

describe('preloadRoute', () => {
  it('warms the matched page chunk only', async () => {
    await preloadRoute('/workflows/w1?libraryRelease=r1');
    expect(pages.WorkflowComposer.preload).toHaveBeenCalledTimes(1);
    expect(pages.WorkflowList.preload).not.toHaveBeenCalled();
  });

  it('never rejects when the chunk fails to load', async () => {
    pages.IntentView.preload.mockImplementation(() => Promise.reject(new Error('chunk')));
    await expect(preloadRoute('/space/p1/intent/i1')).resolves.toBeUndefined();
  });

  it('returns undefined for an unmapped path', () => {
    expect(preloadRoute('/nowhere')).toBeUndefined();
  });
});

describe('route descriptors use the page factories', () => {
  it.each([
    ['/space/p1/intent/i1', [intentDetailQuery('p1', 'i1').queryKey]],
    ['/space/p1/intent/i1/review/h1', [intentDetailQuery('p1', 'i1').queryKey]],
    ['/space/p1/intent/i1/observability', [intentDetailQuery('p1', 'i1').queryKey]],
    ['/space/p1/intent/i1/audit', [intentDetailQuery('p1', 'i1').queryKey]],
    ['/space/p1/intent/i1/compose', [intentDetailQuery('p1', 'i1').queryKey]],
    [
      '/space/p1/intent/i1/graph',
      [intentDetailQuery('p1', 'i1').queryKey, intentGraphQuery('p1', 'i1').queryKey],
    ],
    ['/workflows', [workflowsListQuery().queryKey, aidlcChannelsQuery().queryKey]],
    ['/account/settings', [personalCredentialsQuery().queryKey]],
    ['/admin?tab=trackers', [trackerProvidersQuery().queryKey]],
    [
      '/workflows/w1',
      [
        workflowDetailQuery('w1').queryKey,
        blocksQuery('stage').queryKey,
        blocksQuery('scope').queryKey,
      ],
    ],
    ['/blocks', [blocksQuery('stage').queryKey]],
    ['/blocks/agent', [blocksQuery('agent').queryKey]],
    ['/blocks/stage/s1', [blockQuery('stage', 's1').queryKey]],
    [
      '/blocks/stage/new',
      [
        blocksQuery('agent').queryKey,
        blocksQuery('artifact').queryKey,
        blocksQuery('sensor').queryKey,
      ],
    ],
    ['/blocks/agent/new', []],
    ['/blocks/stage/s1?release=aidlc:2', []],
    ['/blocks/unknown', []],
  ])('%s critical keys', (href, keys) => {
    expect(criticalKeys(href)).toEqual(keys);
  });

  it("the new-intent page reads the portfolio, then the first tracker's issue page", () => {
    const href = '/space/p1/intent/new';
    expect(criticalKeys(href)).toEqual([qk.projects()]);
    const binding = { id: 'jira', provider: 'jira-cloud' };
    const projects = [{ id: 'p1', trackers: [binding, { id: 'gh', provider: 'github' }] }];
    const route = resolveRoute(href)!;
    expect(route.entry.dependent!(ctxFor(href), [projects]).map((query) => query.queryKey)).toEqual(
      [trackerIssuesFirstPageQuery('p1', binding).queryKey],
    );
    expect(route.entry.dependent!(ctxFor(href), [[{ id: 'p1', trackers: [] }]])).toEqual([]);
    expect(route.entry.dependent!(ctxFor(href), [undefined])).toEqual([]);
  });

  it('warms the compiled view over the release the composer will compile over', () => {
    const keysFor = (href: string, workflow: unknown, cached?: Record<string, unknown>) =>
      resolveRoute(href)!.entry.dependent!(ctxFor(href, cached), [workflow]).map(
        (query) => query.queryKey,
      );
    const channels = (over: Record<string, unknown>) => ({
      [JSON.stringify(qk.aidlcChannels())]: {
        stable: null,
        candidate: null,
        preview: null,
        ...over,
      },
    });
    const draft = { id: 'w1', readOnly: false };

    expect(keysFor('/workflows/w1', undefined)).toEqual([]);
    expect(keysFor('/workflows/w1', { id: 'w1', readOnly: true })).toEqual([
      workflowCompiledQuery('w1', null).queryKey,
    ]);
    expect(keysFor('/workflows/w1?libraryRelease=aidlc:2', draft)).toEqual([
      workflowCompiledQuery('w1', 'aidlc:2', { explicit: true }).queryKey,
    ]);
    // The stable release is only known once the channels are cached.
    expect(keysFor('/workflows/w1', draft)).toEqual([]);
    expect(
      keysFor(
        '/workflows/w1',
        draft,
        channels({ pinningEnabled: true, stable: { releaseId: 'aidlc:3' } }),
      ),
    ).toEqual([workflowCompiledQuery('w1', 'aidlc:3').queryKey]);
    expect(
      keysFor(
        '/workflows/w1',
        draft,
        channels({ pinningEnabled: false, stable: { releaseId: 'aidlc:3' } }),
      ),
    ).toEqual([workflowCompiledQuery('w1', null).queryKey]);
  });

  it('marks the graph page heavy', () => {
    expect(resolveRoute('/space/p1/intent/i1/graph')?.entry.heavy).toBe(true);
  });

  it('loads a block body and script only when the block has them', () => {
    const href = '/blocks/sensor/s1';
    const dependent = resolveRoute(href)!.entry.dependent!;
    const ctx = ctxFor(href);
    expect(dependent(ctx, [{ hasBody: true, hasScript: true }]).map((q) => q.queryKey)).toEqual([
      blockBodyQuery('sensor', 's1').queryKey,
      blockScriptQuery('sensor', 's1').queryKey,
    ]);
    expect(dependent(ctx, [{ hasBody: false, hasScript: false }])).toEqual([]);
    expect(dependent(ctx, [undefined])).toEqual([]);
  });

  it('offers the first cached workflow or block as the idle next page of a list', () => {
    const workflows = resolveRoute('/workflows')!.entry.idleNext!;
    expect(workflows(ctxFor('/workflows'))).toEqual([]);
    expect(
      workflows(ctxFor('/workflows', { [JSON.stringify(qk.workflows())]: [{ id: 'aidlc-v2' }] })),
    ).toEqual(['/workflows/aidlc-v2']);

    const blocks = resolveRoute('/blocks/agent')!.entry.idleNext!;
    expect(blocks(ctxFor('/blocks/agent'))).toEqual([]);
    expect(
      blocks(ctxFor('/blocks/agent', { [JSON.stringify(qk.blocks('agent'))]: [{ id: 'a1' }] })),
    ).toEqual(['/blocks/agent/a1']);
  });

  it('derives idle next hrefs from the intent sections', () => {
    const overview = '/space/p1/intent/i1/observability';
    expect(resolveRoute(overview)!.entry.idleNext!(ctxFor(overview))).toEqual([
      '/space/p1/intent/i1',
      '/space/p1/intent/i1/graph',
    ]);
    const work = '/space/p1/intent/i1';
    expect(resolveRoute(work)!.entry.idleNext!(ctxFor(work))).toEqual([
      '/space/p1/intent/i1/observability',
      '/space/p1/intent/i1/graph',
    ]);
  });
});
