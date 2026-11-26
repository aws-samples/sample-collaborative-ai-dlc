import type { QueryKey } from '@tanstack/react-query';

type Part = string | number | boolean | null;

const norm = (value: Part | undefined): Part =>
  value === undefined || value === '' ? null : value;

export interface CompiledRequest {
  version?: number | null;
  releaseId?: string | null;
  importerRevision?: number | null;
  intent?: { projectId: string; intentId: string } | null;
  libraryRelease?: string | null;
}

export interface TrackerIssuesRequest {
  state?: 'open' | 'closed' | 'all';
  query?: string | null;
  page?: number;
  pageSize?: number;
  cursor?: string | null;
  issueType?: string | null;
  parent?: string | null;
  withTypes?: boolean;
}

// Keys are hierarchical tuples so `invalidate(prefix)` reaches every view of
// an entity: invalidate(['intent', p, i]) covers detail, graph and audit.
// Request-shaped keys carry every parameter the service sends, normalized the
// way the service does (workflowsService.compiled, trackersService.listIssues),
// so two different requests can never share an entry.
export const qk = {
  projects: () => ['projects'] as const,
  environments: () => ['environments'] as const,
  agentsSettings: () => ['agents', 'settings'] as const,
  agentCapabilities: (withModels: boolean, projectId: Part) =>
    ['agents', 'capabilities', withModels, norm(projectId ?? undefined)] as const,
  projectIntents: (projectId: string) => ['project', projectId, 'intents'] as const,
  projectCapabilities: (projectId: string, withModels: boolean) =>
    ['agents', 'capabilities', 'project', projectId, withModels] as const,
  trackerIssues: (projectId: string, bindingId: string, request: TrackerIssuesRequest) =>
    [
      'project',
      projectId,
      'tracker',
      bindingId,
      'issues',
      request.state ?? 'open',
      norm(request.query),
      request.page ?? 1,
      request.pageSize ?? 30,
      norm(request.cursor),
      norm(request.issueType),
      norm(request.parent),
      request.withTypes === true,
    ] as const,
  spaceMetrics: (projectId: string, window: string) =>
    ['project', projectId, 'metrics', window] as const,
  intentDetail: (projectId: string, intentId: string) =>
    ['intent', projectId, intentId, 'detail'] as const,
  intentGraph: (projectId: string, intentId: string) =>
    ['intent', projectId, intentId, 'graph'] as const,
  compiled: (workflowId: string, request: CompiledRequest) => {
    // The service drops version 0 and only sends the importer revision with a release.
    const releaseId = norm(request.releaseId);
    return [
      'workflow',
      workflowId,
      'compiled',
      request.version ? request.version : null,
      releaseId,
      releaseId === null ? null : norm(request.importerRevision),
      request.intent?.projectId ?? null,
      request.intent?.intentId ?? null,
      norm(request.libraryRelease),
    ] as const;
  },
  // --- authoring (workflows, blocks, discussions) ---
  // ['workflows'] is the list; one workflow's views stay under ['workflow', id]
  // and one block type's list and items under ['blocks', type].
  workflows: () => ['workflows'] as const,
  // The service drops version 0 the same way as for compiled views.
  workflowDetail: (workflowId: string, version?: number | null) =>
    ['workflow', workflowId, 'detail', version ? version : null] as const,
  blocks: (blockType: string) => ['blocks', blockType] as const,
  // The business-role catalog GET /blocks/stage serves next to the stage list.
  // Under ['blocks', 'stage'] so stage writes refresh it; '#' is no block id,
  // so it never shares a prefix with qk.block('stage', id).
  stageBusinessRoles: () => ['blocks', 'stage', '#business-roles'] as const,
  block: (blockType: string, blockId: string) => ['blocks', blockType, blockId, 'detail'] as const,
  blockBody: (blockType: string, blockId: string) =>
    ['blocks', blockType, blockId, 'body'] as const,
  blockScript: (blockType: string, blockId: string) =>
    ['blocks', blockType, blockId, 'script'] as const,
  // --- end authoring ---
  // --- settings (admin, space and account settings; factories in lib/settingsQueries.ts) ---
  // Space-scoped views stay under ['project', id] so deleting a space reaches them.
  projectCredentials: (projectId: string) => ['project', projectId, 'agent-credentials'] as const,
  sourceControlStatus: (projectId: string) => ['project', projectId, 'source-control'] as const,
  personalCredentials: () => ['me', 'agent-credentials'] as const,
  adminUsers: () => ['admin', 'users'] as const,
  trackerMigration: () => ['admin', 'tracker-migration'] as const,
  gitAdminConfig: (provider: 'github' | 'codecommit') => ['admin', 'git', provider] as const,
  trackerProviders: () => ['trackers', 'providers'] as const,
  trackerConnections: () => ['trackers', 'connections'] as const,
  githubStatus: () => ['github', 'status'] as const,
  environmentList: (publishedOnly: boolean) => ['environments', 'list', publishedOnly] as const,
  environmentDefault: () => ['environments', 'default'] as const,
  environmentDetail: (environmentId: string) => ['environments', 'detail', environmentId] as const,
  environmentCapabilities: () => ['environments', 'capabilities'] as const,
  // ['tools'] covers both lists.
  toolLists: () => ['tools'] as const,
  tools: (publishedOnly: boolean) => ['tools', publishedOnly] as const,
  aidlcReleases: () => ['aidlc', 'releases'] as const,
  aidlcChannels: () => ['aidlc', 'channels'] as const,
  aidlcProfiles: () => ['aidlc', 'profiles'] as const,
  // --- end settings ---
} satisfies Record<string, (...args: never[]) => QueryKey>;
