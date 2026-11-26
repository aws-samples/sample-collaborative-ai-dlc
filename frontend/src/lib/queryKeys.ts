import type { QueryKey } from '@tanstack/react-query';

type Part = string | number | boolean | null;

const norm = (value: Part | undefined): Part =>
  value === undefined || value === '' ? null : value;

const gitRepositoriesKey = (provider: string, instance?: string, source = 'oauth') =>
  [
    'git-repositories',
    provider,
    provider === 'gitlab' || provider === 'github' ? norm(instance) : null,
    source,
  ] as const;

export interface CompiledRequest {
  version?: number | null;
  releaseId?: string | null;
  importerRevision?: number | null;
  intent?: { projectId: string; intentId: string } | null;
  libraryRelease?: string | null;
}

// Keys are hierarchical tuples so `invalidate(prefix)` reaches every view of
// an entity: invalidate(['intent', p, i]) covers detail, graph and audit.
// Request-shaped keys carry every parameter the service sends, normalized the
// way the service does (workflowsService.compiled, trackersService.listIssues),
// so two different requests can never share an entry.
export const qk = {
  gitRepositories: gitRepositoriesKey,
  gitRepositoryList: (provider: string, instance?: string, source = 'oauth') =>
    [...gitRepositoriesKey(provider, instance, source), 'list'] as const,
  gitRepositorySearch: (provider: string, instance: string | undefined, term: string) =>
    [...gitRepositoriesKey(provider, instance), 'search', term.trim()] as const,
  projects: () => ['projects'] as const,
  environments: () => ['environments'] as const,
  agentsSettings: () => ['agents', 'settings'] as const,
  projectIntents: (projectId: string) => ['project', projectId, 'intents'] as const,
  spaceMetrics: (projectId: string, window: string) =>
    ['project', projectId, 'metrics', window] as const,
  intentDetail: (projectId: string, intentId: string) =>
    ['intent', projectId, intentId, 'detail'] as const,
  stageAccess: (projectId: string, intentId: string) =>
    ['intent', projectId, intentId, 'stage-access'] as const,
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
  // --- end authoring ---
  // --- settings (admin, space and account settings; factories in lib/settingsQueries.ts) ---
  // Space-scoped views stay under ['project', id] so deleting a space reaches them.
  projectCredentials: (projectId: string) => ['project', projectId, 'agent-credentials'] as const,
  spaceNotificationSettings: (projectId: string) =>
    ['project', projectId, 'notification-settings'] as const,
  sourceControlStatus: (projectId: string) => ['project', projectId, 'source-control'] as const,
  // CLI availability and model lists of a space (hooks/useProjectCapabilities.ts).
  projectCapabilities: (projectId: string) => ['project', projectId, 'agent-capabilities'] as const,
  personalCredentials: () => ['me', 'agent-credentials'] as const,
  // What is in force for the signed-in person, and what the platform has set.
  personalNotificationSettings: () => ['me', 'notification-settings'] as const,
  personalSlackAccount: () => ['me', 'notification-settings', 'slack'] as const,
  platformNotificationSettings: () => ['admin', 'notification-settings'] as const,
  slackNotificationSettings: () => ['admin', 'notification-settings', 'slack'] as const,
  notificationDevices: () => ['me', 'notification-devices'] as const,
  adminUsers: () => ['admin', 'users'] as const,
  trackerMigration: () => ['admin', 'tracker-migration'] as const,
  gitAdminConfig: (provider: 'github' | 'codecommit') => ['admin', 'git', provider] as const,
  trackerProviders: () => ['trackers', 'providers'] as const,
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
  // --- notifications (bell, panel and page; factories in lib/notificationQueries.ts) ---
  // The count and the list sit under one prefix, which every mark-read refreshes.
  notifications: () => ['me', 'notifications'] as const,
  notificationUnreadCount: () => ['me', 'notifications', 'unread-count'] as const,
  notificationList: () => ['me', 'notifications', 'list'] as const,
  // --- end notifications ---
} satisfies Record<string, (...args: never[]) => QueryKey>;
