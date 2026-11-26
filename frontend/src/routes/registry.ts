// The single route table of the authenticated shell. App.tsx renders its
// <Route>s from APP_ROUTES and the prefetch resolver reads the same array, so
// a route cannot exist without its page chunk entry. Login, the auth and
// OAuth callbacks, and redirects are deliberately not registered: callbacks
// have side effects and a redirect resolves to its target.
//
// Query descriptors here must come from the factories the pages read with
// (lib/intentEntry.ts, lib/authoringQueries.ts, …), never from literal keys.

import type { ComponentType, LazyExoticComponent } from 'react';
import { matchPath } from 'react-router';
import type { QueryKey, FetchQueryOptions as QueryOptions } from '@tanstack/react-query';
import { knownQueryBytes, queryClient } from '@/lib/queryClient';
import { intentDetailQuery, intentCompiledQuery } from '@/lib/intentEntry';
import { intentGraphQuery } from '@/hooks/useIntentGraph';
import { projectIntentsQuery, projectsQuery } from '@/hooks/useProjectsCache';
import { aidlcChannelsQuery } from '@/lib/settingsQueries';
import {
  ACCOUNT_SETTINGS_TARGET,
  adminSettingsTarget,
  settingsPrimary,
} from '@/lib/settingsPrefetch';
import { preloadSettingsTab } from '@/lib/settingsTabs';
import { idleCandidates } from '@/lib/idleCandidates';
import {
  blockBodyQuery,
  blockQuery,
  blockScriptQuery,
  blocksQuery,
  workflowCompiledQuery,
  workflowDetailQuery,
  workflowsListQuery,
} from '@/lib/authoringQueries';
import { BLOCK_TYPES, type Block, type BlockType } from '@/services/blocks';
import type { Workflow, WorkflowSummary } from '@/services/workflows';
import type { ReleaseChannels } from '@/services/aidlcReleases';
import type { IntentDetail } from '@/services/intents';
import type { Project } from '@/services/projects';
import { trackerIssuesFirstPageQuery } from '@/services/trackers';
import { qk } from '@/lib/queryKeys';
import * as pages from './pages';

export interface RouteCtx {
  params: Readonly<Record<string, string | undefined>>;
  search: URLSearchParams;
  /** Cache-only reads (never fetch) for deciding what to warm. */
  peek: <T>(key: QueryKey) => T | undefined;
  user: { isPlatformAdmin: boolean };
}

export type RoutePage = LazyExoticComponent<ComponentType<object>> & {
  preload: () => Promise<unknown>;
};

export interface RouteEntry {
  /** React Router pattern. Listed specific first: the resolver takes the first match. */
  path: string;
  page: RoutePage;
  /** No chunk and no data warming for other users; rendered behind ProtectedRoute. */
  requires?: 'platformAdmin';
  /** Cheap reads needed for first paint, from the page's own factories. */
  critical?: (ctx: RouteCtx) => QueryOptions<any, any, any, any>[];
  /** Reads that need a critical result (e.g. a block body needs the block's hasBody). */
  dependent?: (ctx: RouteCtx, criticalData: unknown[]) => QueryOptions<any, any, any, any>[];
  /** true / predicate: chunk on hover, data only when navigation is imminent. */
  heavy?: boolean | ((ctx: RouteCtx) => boolean);
  /** Likely next hrefs from this page, for idle warming. At most 3. */
  idleNext?: (ctx: RouteCtx) => string[];
  /** Code the target needs beyond its page chunk (a settings tab), loaded with it. */
  preloadMore?: (ctx: RouteCtx) => void;
  /** Pages rendered in this page's Outlet; `path` relative, '' for the index. Chunk only. */
  children?: readonly { path: string; page: RoutePage }[];
}

const param = (ctx: RouteCtx, name: string): string => ctx.params[name] ?? '';

const blockType = (ctx: RouteCtx): BlockType | null => {
  const type = ctx.params.type ?? 'stage';
  return (BLOCK_TYPES as readonly string[]).includes(type) ? (type as BlockType) : null;
};

// The library release the composer compiles over (loadWorkflowLibraryRelease):
// none for a SYSTEM workflow, the selected version, else the stable release
// when pinning is on. Undefined while the channels are not cached yet.
const composerRelease = (
  ctx: RouteCtx,
  workflow: Workflow,
): { releaseId: string | null; explicit: boolean } | undefined => {
  if (workflow.readOnly) return { releaseId: null, explicit: false };
  const selected = ctx.search.get('libraryRelease');
  if (selected) return { releaseId: selected, explicit: true };
  const channels = ctx.peek<ReleaseChannels>(qk.aidlcChannels());
  if (!channels) return undefined;
  const stable = channels.pinningEnabled === true ? channels.stable?.releaseId : null;
  return { releaseId: stable ?? null, explicit: false };
};

const blockEditorPath = (type: BlockType, block: Pick<Block, 'id'>) =>
  `/blocks/${type}/${block.id}`;

// The intent detail backs every intent page header, so it is critical for all.
const intentCritical = (ctx: RouteCtx): QueryOptions<any, any, any, any>[] => [
  intentDetailQuery(param(ctx, 'projectId'), param(ctx, 'intentId')),
];

// Also warmed by the detail query itself once a page reads it.
const intentDependent = (_ctx: RouteCtx, [detail]: unknown[]) =>
  (detail as IntentDetail | undefined)?.intent.workflowId
    ? [intentCompiledQuery(detail as IntentDetail)]
    : [];

const heavyIntent = (ctx: RouteCtx) =>
  knownQueryBytes(queryClient, qk.intentDetail(param(ctx, 'projectId'), param(ctx, 'intentId'))) >
  512 * 1024;

const intentSections = (ctx: RouteCtx) => {
  const base = `/space/${param(ctx, 'projectId')}/intent/${param(ctx, 'intentId')}`;
  return { work: base, overview: `${base}/observability`, graph: `${base}/graph` };
};

export const APP_ROUTES: readonly RouteEntry[] = [
  {
    // The Spaces dashboard: the default page after login. Portfolio lists are
    // shell-owned and always warm.
    path: '/dashboard',
    page: pages.Spaces,
  },
  {
    // The same page under its older name.
    path: '/spaces',
    page: pages.Spaces,
  },
  {
    // My work: the inbox offers its first answerable rows.
    path: '/my-work',
    page: pages.MyWork,
    idleNext: () => idleCandidates('page').slice(0, 2),
  },
  {
    path: '/browse-spaces',
    page: pages.BrowseSpaces,
  },
  {
    path: '/account/settings',
    page: pages.AccountSettings,
    critical: () => settingsPrimary(ACCOUNT_SETTINGS_TARGET),
  },
  {
    path: '/admin',
    page: pages.PlatformAdmin,
    requires: 'platformAdmin',
    critical: (ctx) => settingsPrimary(adminSettingsTarget(ctx.search)),
    preloadMore: (ctx) => preloadSettingsTab('admin', adminSettingsTarget(ctx.search).tab),
  },
  {
    path: '/observability',
    page: pages.ObservabilityLayout,
  },
  {
    path: '/blocks',
    page: pages.BlockLibrary,
    requires: 'platformAdmin',
    critical: () => [blocksQuery('stage')],
  },
  {
    path: '/blocks/:type/new',
    page: pages.BlockEditor,
    requires: 'platformAdmin',
    // A stage form picks agents, artifacts and sensors (the stage list is the 4th, page-owned).
    critical: (ctx) =>
      blockType(ctx) === 'stage'
        ? [blocksQuery('agent'), blocksQuery('artifact'), blocksQuery('sensor')]
        : [],
  },
  {
    path: '/blocks/:type/:id',
    page: pages.BlockEditor,
    requires: 'platformAdmin',
    critical: (ctx) => {
      const type = blockType(ctx);
      // A release block (?release=) is read from the release, not the library.
      return type && !ctx.search.get('release') ? [blockQuery(type, param(ctx, 'id'))] : [];
    },
    dependent: (ctx, [block]) => {
      const type = blockType(ctx);
      if (!type || !block) return [];
      const { hasBody, hasScript } = block as Block;
      const id = param(ctx, 'id');
      return [
        ...(hasBody ? [blockBodyQuery(type, id)] : []),
        ...(hasScript ? [blockScriptQuery(type, id)] : []),
      ];
    },
  },
  {
    path: '/blocks/:type',
    page: pages.BlockLibrary,
    requires: 'platformAdmin',
    critical: (ctx) => {
      const type = blockType(ctx);
      return type ? [blocksQuery(type)] : [];
    },
    idleNext: (ctx) => {
      const type = blockType(ctx);
      const first = type ? ctx.peek<Block[]>(qk.blocks(type))?.[0] : undefined;
      return type && first ? [blockEditorPath(type, first)] : [];
    },
  },
  {
    path: '/workflows',
    page: pages.WorkflowList,
    requires: 'platformAdmin',
    critical: () => [workflowsListQuery(), aidlcChannelsQuery()],
    idleNext: (ctx) => {
      const first = ctx.peek<WorkflowSummary[]>(qk.workflows())?.[0];
      return first ? [`/workflows/${first.id}`] : [];
    },
  },
  {
    path: '/workflows/:workflowId',
    page: pages.WorkflowComposer,
    requires: 'platformAdmin',
    critical: (ctx) => [
      workflowDetailQuery(param(ctx, 'workflowId')),
      blocksQuery('stage'),
      blocksQuery('scope'),
    ],
    // ~2 s server compile: warmed on hover/focus intent and on press, like the
    // intent pages' compile, never at idle.
    dependent: (ctx, [workflow]) => {
      if (!workflow) return [];
      const release = composerRelease(ctx, workflow as Workflow);
      return release
        ? [
            workflowCompiledQuery(param(ctx, 'workflowId'), release.releaseId, {
              explicit: release.explicit,
            }),
          ]
        : [];
    },
  },
  {
    path: '/space/:projectId',
    page: pages.Project,
    critical: (ctx) => [projectIntentsQuery(param(ctx, 'projectId'))],
    // Up to two visible rows waiting for a person (IntentList offers them).
    idleNext: () => idleCandidates('page').slice(0, 2),
  },
  {
    path: '/space/:projectId/settings',
    page: pages.ProjectSettings,
  },
  {
    path: '/space/:projectId/intent/new',
    page: pages.NewIntentPage,
    // Repositories and trackers come from the shell-owned portfolio; the issue
    // picker then shows the first tracker's open issues.
    critical: () => [projectsQuery],
    dependent: (ctx, [projects]) => {
      const projectId = param(ctx, 'projectId');
      const binding = (projects as Project[] | undefined)?.find((p) => p.id === projectId)
        ?.trackers[0];
      return binding ? [trackerIssuesFirstPageQuery(projectId, binding)] : [];
    },
  },
  {
    path: '/space/:projectId/intent/:intentId/compose',
    page: pages.IntentComposePage,
    critical: intentCritical,
    dependent: intentDependent,
    heavy: heavyIntent,
  },
  {
    path: '/space/:projectId/intent/:intentId/graph',
    page: pages.IntentGraphPage,
    // The graph decodes to up to ~380 KB.
    heavy: true,
    critical: (ctx) => [
      ...intentCritical(ctx),
      intentGraphQuery(param(ctx, 'projectId'), param(ctx, 'intentId')),
    ],
  },
  {
    path: '/space/:projectId/intent/:intentId/observability',
    page: pages.IntentObservabilityPage,
    critical: intentCritical,
    dependent: intentDependent,
    heavy: heavyIntent,
    idleNext: (ctx) => {
      const { work, graph } = intentSections(ctx);
      return [work, graph];
    },
  },
  {
    path: '/space/:projectId/intent/:intentId/audit',
    page: pages.IntentAuditPage,
    critical: intentCritical,
    heavy: heavyIntent,
  },
  {
    path: '/space/:projectId/intent/:intentId/review/:humanTaskId',
    page: pages.IntentView,
    critical: intentCritical,
    dependent: intentDependent,
    heavy: heavyIntent,
    idleNext: (ctx) => {
      const { overview, graph } = intentSections(ctx);
      return [overview, graph];
    },
  },
  {
    path: '/space/:projectId/intent/:intentId',
    page: pages.IntentView,
    critical: intentCritical,
    dependent: intentDependent,
    heavy: heavyIntent,
    idleNext: (ctx) => {
      const { overview, graph } = intentSections(ctx);
      return [overview, graph];
    },
  },
  {
    // Retired v1 sprint pages: rendered for history, warmed as chunks only.
    path: '/space/:projectId/sprint/:sprintId',
    page: pages.SprintLayout,
    children: [
      { path: '', page: pages.InceptionPage },
      { path: 'construction', page: pages.ConstructionPage },
      { path: 'review', page: pages.ReviewPage },
      { path: 'agent', page: pages.AgentPage },
      { path: 'graph', page: pages.SprintGraph },
    ],
  },
];

export interface ResolvedRoute {
  /** The full pattern that matched (a child's includes its parent's path). */
  pattern: string;
  entry: RouteEntry;
  params: Readonly<Record<string, string | undefined>>;
  search: URLSearchParams;
  /** Loads every chunk the route renders (a child loads its layout too). */
  preload: () => Promise<unknown>;
}

interface FlatRoute {
  pattern: string;
  entry: RouteEntry;
  preload: () => Promise<unknown>;
}

// A child is a chunk-only entry of its own; its parent's descriptors describe
// the layout's index, not every child.
const FLAT_ROUTES: readonly FlatRoute[] = APP_ROUTES.flatMap((entry): FlatRoute[] => {
  if (!entry.children) return [{ pattern: entry.path, entry, preload: entry.page.preload }];
  return entry.children.map((child) => {
    const pattern = child.path ? `${entry.path}/${child.path}` : entry.path;
    return {
      pattern,
      entry: { path: pattern, page: child.page },
      preload: () => Promise.all([entry.page.preload(), child.page.preload()]),
    };
  });
});

// Only pathname matches are memoized: settings search params stay request-local.
const matches = new Map<string, Omit<ResolvedRoute, 'search'> | undefined>();

// Route params are interpolated by the existing services. Never let encoded
// separators/traversal turn an entity GET into a different (possibly mutating)
// endpoint. A real intent cannot use the reserved project-metrics endpoint.
function safeParams(params: Readonly<Record<string, string | undefined>>): boolean {
  try {
    return Object.entries(params).every(([name, value]) => {
      if (value === undefined) return true;
      const decoded = decodeURIComponent(value);
      return (
        !/[\\/?#%]/.test(decoded) &&
        decoded !== '.' &&
        decoded !== '..' &&
        !(name === 'intentId' && decoded === 'metrics')
      );
    });
  } catch {
    return false;
  }
}

/** Matches an app href (query and hash ignored for matching) to its registry entry. */
export function resolveRoute(href: string): ResolvedRoute | undefined {
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) return undefined;
  const [pathname] = href.split(/[?#]/);
  const queryStart = href.indexOf('?');
  const search = new URLSearchParams(
    queryStart === -1 ? '' : href.slice(queryStart + 1).split('#')[0],
  );
  let resolved = matches.get(pathname);
  if (!matches.has(pathname)) {
    for (const route of FLAT_ROUTES) {
      const match = matchPath(route.pattern, pathname);
      if (match && safeParams(match.params)) {
        resolved = {
          pattern: route.pattern,
          entry: route.entry,
          params: match.params,
          preload: route.preload,
        };
        break;
      }
    }
  }
  matches.delete(pathname);
  matches.set(pathname, resolved);
  if (matches.size > 200) matches.delete(matches.keys().next().value!);
  return resolved ? { ...resolved, search } : undefined;
}

/** Warms the page chunk for `pathname`; resolves (never rejects) or returns undefined if unmapped. */
export function preloadRoute(pathname: string): Promise<void> | undefined {
  const route = resolveRoute(pathname);
  if (!route) return undefined;
  return route.preload().then(
    () => undefined,
    () => undefined,
  );
}
