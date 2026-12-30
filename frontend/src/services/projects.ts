import { api, type ApiGetOptions } from './api';
import { dropAfterWrite } from '../lib/afterWrite';
import { qk } from '../lib/queryKeys';
import type { GitProvider } from './gitProvider';
import type { ProjectEnvironmentAssignment } from './environments';
// Types only: sourceControl.ts takes `ProjectRepo` from here, also as a type.
import type { SourceControlAuthType, SourceControlBindingState } from './sourceControl';

export type ProjectRole = 'owner' | 'member' | 'viewer';
export interface SpaceStageRoleEnforcement {
  platformDefault: boolean;
  override: boolean | null;
  enforceStageRoles: boolean;
}
export interface SpacePermissions {
  read: boolean;
  write: boolean;
  manage: boolean;
}
export type AgentCli = 'kiro' | 'claude' | 'opencode' | 'codex';
export type RuntimeModelCli = 'kiro' | 'claude' | 'opencode' | 'codex';
export type CliModels = Partial<Record<RuntimeModelCli, string>>;

// Agent tier → model configuration (flat-row shape, mirroring the backend's
// shared/tier-models.js). The three tier rows map upstream agents' authored
// `tier` to a concrete model per CLI; `fallback` applies when no tier
// resolves; `quorum` drives the Quorum discussion/edit one-shot surfaces.
export type TierModelRow = 'judgment' | 'balanced' | 'templated' | 'fallback' | 'quorum';
export type TierModels = Partial<Record<TierModelRow, CliModels>>;
export type RepoRole =
  | 'primary'
  | 'secondary'
  | 'frontend'
  | 'backend'
  | 'api'
  | 'infra'
  | 'shared'
  | 'docs'
  | 'unknown';

export interface ProjectRepo {
  url: string;
  provider: GitProvider;
  role: RepoRole;
  detectedStack: string;
  addedAt: string;
}

// One project ↔ tracker (Jira / GitHub Issues / …) binding. Phase 1 of #194
// only writes synthetic GitHub-issues bindings via the migration; Phase 3
// adds Jira and the connect/select UI.
export interface TrackerBinding {
  connectionUserId?: string | null;
  cloudId?: string | null;
  externalProjectId?: string | null;
  status?: 'active' | 'invalid';
  invalidReason?: string | null;
  id: string;
  provider: string;
  instance: string | null;
  externalProjectKey: string | null;
  displayName: string | null;
  createdAt: string | null;
  createdBy: string | null;
}

// v1 (pre-existing projects only) ran the original sprint lifecycle; v2 runs
// the AI-DLC v2 block/workflow runtime (intents, dynamic phases/stages). New
// projects are always v2 — the backend rejects `kind: 'v1'` on create. The
// type is kept so v1 badges can still be rendered for frozen v1 projects.
export type ProjectKind = 'v1' | 'v2';

export interface Project {
  id: string;
  name: string;
  gitProvider: GitProvider;
  gitRepo: string;
  agentCli: AgentCli;
  cliModels?: CliModels;
  tierModels?: TierModels;
  issueIntegrationEnabled?: boolean;
  createdAt: string;
  // Stamped by the backend on every settings PUT; legacy projects fall back to
  // createdAt server-side. Note: intent activity does NOT bump this — use
  // projectLastActivityAt (useProjectsCache) for an activity-based recency.
  updatedAt?: string | null;
  userRole?: ProjectRole;
  permissions?: SpacePermissions;
  trackers: TrackerBinding[];
  repos?: ProjectRepo[];
  // v2 discriminator + settings (absent/`'v1'` for v1 projects).
  kind?: ProjectKind;
  workflowId?: string;
  workflowVersion?: number | null;
  parkReleaseSeconds?: number;
  // Concurrency cap for parallel unit lanes (docs/v2-parallel.md WP5);
  // 0 = unbounded (the unit DAG is the only limit).
  maxParallelUnits?: number;
  // Project PR delivery override. `default` inherits the platform setting.
  prStrategy?: PrStrategy;
  // Per-project stage-skipping override: 'default' inherits the platform
  // Admin setting; enabled/disabled override it for this project's intents.
  stageSkipping?: StageSkippingOverride;
  // Per-project lane sync override: 'default' inherits the platform setting.
  laneSyncPolicy?: LaneSyncPolicyOverride;
  environmentId?: string;
  // Conversation language for agent prose (#784). Omitted when unset (agents
  // keep the default behaviour: no language instruction).
  conversationLanguage?: ConversationLanguage | null;
  // The platform's native-execution flag. Only the single-space response
  // (`projectsService.get`) reports it, and only for a v2 space; the space list
  // omits it. It tells the browser what to offer; the backend checks the flag
  // itself when a native intent is created.
  nativeExecution?: 'enabled' | 'disabled';
  // The methodology of the space's native intents, with its settings. Like
  // `nativeExecution`, only the single-space response of a v2 space reports
  // it. The default is filled in when the space set nothing.
  nativeMethodology?: NativeMethodology;
  // Space directory: a discoverable space is listed, with its description and
  // Owners, for people who are not members so they can ask to join.
  description?: string;
  discoverable?: boolean;
  // How many requests to join are waiting. Only the space list reports it, and
  // only to an Owner of a discoverable space; absent everywhere else.
  pendingAccessRequests?: number;
}

// A methodology and its settings. `settings` belongs to the methodology that
// `id` names. AI-DLC is the only one; its settings are the AI-DLC source.
export interface NativeMethodology {
  id: 'aidlc';
  settings: AidlcSource;
  // The connection of each repository of the settings that has a provider, in
  // their order: the source, then the plugins. A backend that predates the
  // connections reports none.
  connections?: MethodologyConnection[];
}

// What a save sends. It replaces the whole setting. `id` left out means
// AI-DLC; `null` for the setting, or for its settings, is back to the default.
export interface NativeMethodologyInput {
  id?: 'aidlc';
  settings?: AidlcSourceInput | null;
  // How the save connects each repository of the settings that has a provider,
  // in their order. A repository that has a valid connection made this way
  // keeps it.
  connections?: MethodologyConnectionInput[];
  // The member who saves agrees that the space uses their own identity for the
  // repositories the save connects with an OAuth `authType`.
  confirmDelegation?: boolean;
}

// The read-only connection the space has to one repository of its methodology.
// It belongs to the reference of the settings with the same `provider` and
// `repository`.
export interface MethodologyConnection {
  provider: GitProvider;
  repository: string;
  // How the connection was made; `null` while there is none (`unbound`).
  authType: SourceControlAuthType | null;
  status: SourceControlBindingState;
  invalidReason: string | null;
  verifiedAt: string | null;
  // Reported to Owners only: the member who delegated their identity (OAuth),
  // the account of the App installation (GitHub App), the role (CodeCommit).
  delegatedBy?: string | null;
  installationAccount?: string | null;
  roleArn?: string | null;
  region?: string | null;
}

// The connection a save asks for: `provider` and `repository` as the reference
// of the settings has them.
export interface MethodologyConnectionInput {
  provider: GitProvider;
  repository: string;
  authType: SourceControlAuthType;
}

// One Git repository and ref. With `provider`, `repository` is a repository id
// as a space repository has it (`owner/name`, `gitlab:<host>/<path>`, a
// CodeCommit ARN), reached through a connection the space has to it
// (`MethodologyConnection`). Without `provider`, it is a public HTTPS URL. An
// empty `ref` means the newest stable release tag of that repository, and its
// default branch where it has none.
export interface AidlcSourceReference {
  provider?: GitProvider;
  repository: string;
  ref: string;
}

// The settings of the AI-DLC methodology: where the space's native intents
// take AI-DLC from, and the plugins composed over it.
export interface AidlcSource extends AidlcSourceReference {
  // Neither a repository nor a ref is set: upstream AI-DLC at its newest stable
  // release tag. The plugins do not count.
  isDefault: boolean;
  // Composed over AI-DLC in this order.
  plugins: AidlcSourceReference[];
}

// The AI-DLC source as a save sends it, inside `NativeMethodologyInput`.
// `repository` left out means upstream AI-DLC.
export interface AidlcSourceInput {
  provider?: GitProvider;
  repository?: string;
  ref?: string;
  plugins?: AidlcSourceReference[];
}

export type PrStrategy = 'default' | 'intent-pr' | 'pr-per-unit';
export type StageSkippingOverride = 'default' | 'enabled' | 'disabled';
export type LaneSyncPolicyOverride = 'default' | 'none' | 'before-stage';

// The resolved conversation language the backend stores: a canonical BCP 47
// tag plus its display names, resolved at write time.
export interface ConversationLanguage {
  tag: string;
  englishName: string;
  nativeName: string;
}

export interface TrackerMigrationResult {
  dryRun: boolean;
  projects: { candidates: number; applied: number };
  sprints: { candidates: number; applied: number };
}

// Whole-graph dry-run shape returned by /admin/tracker-migration/status.
// Same wire shape as TrackerMigrationResult — `applied` is always 0 because
// the status endpoint never mutates.
export type TrackerMigrationStatus = TrackerMigrationResult;

export interface CreateProjectInput {
  name: string;
  // Omitted uses the platform default; explicit selections must be published.
  environmentId?: string;
  // Optional; what the space is for, also shown in Browse spaces.
  description?: string;
  gitProvider: GitProvider;
  gitRepo: string;
  agentCli?: AgentCli;
  cliModels?: CliModels;
  tierModels?: TierModels;
  issueIntegrationEnabled?: boolean;
  repos?: { url: string; provider?: string; role?: RepoRole }[];
  // v2 project options. v2 is the only creatable kind: the backend rejects
  // `kind: 'v1'` (400) and treats an omitted kind as v2. workflowId falls back
  // to the canonical default workflow when omitted.
  kind?: ProjectKind;
  workflowId?: string;
  workflowVersion?: number | null;
  parkReleaseSeconds?: number;
  maxParallelUnits?: number;
  prStrategy?: PrStrategy;
}

export interface UpdateProjectInput {
  name?: string;
  gitRepo?: string;
  gitProvider?: GitProvider;
  agentCli?: AgentCli;
  cliModels?: CliModels;
  tierModels?: TierModels;
  issueIntegrationEnabled?: boolean;
  // v2 settings (owner tunable).
  workflowId?: string;
  workflowVersion?: number | null;
  parkReleaseSeconds?: number;
  maxParallelUnits?: number;
  prStrategy?: PrStrategy;
  stageSkipping?: StageSkippingOverride;
  // A raw BCP 47 tag ('ko'); the backend resolves and stores the display
  // names. null clears the setting.
  conversationLanguage?: string | null;
  laneSyncPolicy?: LaneSyncPolicyOverride;
  nativeMethodology?: NativeMethodologyInput | null;
  description?: string;
  discoverable?: boolean;
}

// A discoverable space as anyone signed in sees it, and where they stand.
export interface DiscoverableSpace {
  id: string;
  name: string;
  description: string;
  owners: { email: string }[];
  access: 'member' | 'pending' | 'none';
}

export interface ArchivedSpace {
  id: string;
  name: string;
  archivedAt: string;
  archivedBy: string;
}

export interface AccessRequest {
  userId: string;
  email: string;
  message: string;
  createdAt: string;
}

export type AccessDecision = 'approve' | 'decline';

export interface AddRepoInput {
  url: string;
  provider?: GitProvider;
  role?: RepoRole;
  detectedStack?: string;
}

export interface Member {
  userId: string;
  email?: string;
  role: ProjectRole;
  /** Business roles assigned in this space. */
  localRoles?: string[];
  /** Business roles inherited through SSO from the central mapping. */
  ssoRoles?: string[];
  /** Inherited SSO roles a Space Owner excluded in this space. */
  excludedRoles?: string[];
  /** (ssoRoles − excludedRoles) + localRoles, deduplicated. */
  effectiveRoles?: string[];
}

export interface BusinessRole {
  id: string;
  name: string;
}

export interface AddMemberInput {
  userId: string;
  email?: string;
  role: ProjectRole;
}

export interface UserPoolIdentity {
  userId: string;
  email: string;
  displayName: string;
  enabled: boolean;
  status: string;
  identitySource: 'cognito' | 'sso';
  identityProvider: string | null;
}

export type AssignableUser = UserPoolIdentity;

// A project custom agent rule (user-uploaded .md reference doc). `s3Key` is the
// artifacts-bucket key; `downloadUrl`/`uploadUrl` are presigned per request.
export interface CustomRule {
  filename: string;
  s3Key: string;
  downloadUrl?: string;
  uploadUrl?: string;
}

// REST pages are bounded; callers that need the directory follow every token,
// including an empty page left by stale index memberships. The signal reaches
// every page request and stops the loop between pages.
async function listPages<T>(path: string, { signal }: ApiGetOptions = {}): Promise<T[]> {
  const items: T[] = [];
  let nextToken: string | null = null;
  do {
    if (signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError');
    const pagePath: string = `${path}?paged=1${nextToken ? `&nextToken=${encodeURIComponent(nextToken)}` : ''}`;
    type Page = { items: T[]; nextToken: string | null } | T[];
    // Without options the request is exactly the plain GET.
    const page: Page = signal
      ? await api.get<Page>(pagePath, { signal })
      : await api.get<Page>(pagePath);
    // A rolled-back backend may still return the legacy array.
    if (Array.isArray(page)) return [...items, ...page];
    items.push(...page.items);
    nextToken = page.nextToken;
  } while (nextToken);
  return items;
}

export const projectsService = {
  list: (options?: ApiGetOptions) => listPages<Project>('/projects', options),
  get: (id: string) => api.get<Project>(`/projects/${id}`),
  create: (input: CreateProjectInput) => api.post<Project>('/projects', input),
  update: (id: string, input: UpdateProjectInput) => api.put<Project>(`/projects/${id}`, input),
  // `archive` says the person confirmed an archive: the backend then refuses
  // instead of deleting permanently if the platform setting changed meanwhile.
  delete: (id: string, archive = false) =>
    api.delete(`/projects/${id}${archive ? '?archive=1' : ''}`),
  // Whether deleting this space archives it (a platform setting).
  getDeletionMode: (id: string) =>
    api.get<{ archive: boolean }>(`/projects/${id}?section=deletion`),
  // Archived spaces. Platform admins only.
  listArchived: () => api.get<ArchivedSpace[]>('/projects?archived=1'),
  restore: (id: string) =>
    api.put<{ id: string; archived: boolean }>(`/projects/${id}?section=archive`, {
      archived: false,
    }),
  deletePermanently: (id: string) => api.delete(`/projects/${id}?permanent=1`),
  getEnvironment: (id: string) =>
    api.get<ProjectEnvironmentAssignment>(`/projects/${id}/environment`),
  // The environment decides which runtime answers the space's capability
  // check, so the answer of the previous one is dropped, not shown while the
  // next read runs (see dropAllCapabilities in agents.ts).
  assignEnvironment: (id: string, environmentId: string) =>
    api
      .put<ProjectEnvironmentAssignment>(`/projects/${id}/environment`, {
        environmentId,
      })
      .finally(() => dropAfterWrite(qk.projectCapabilities(id))),

  // Repos
  listRepos: (projectId: string) => api.get<ProjectRepo[]>(`/projects/${projectId}/repos`),
  addRepo: (projectId: string, input: AddRepoInput) =>
    api.post<ProjectRepo>(`/projects/${projectId}/repos`, input),
  removeRepo: (projectId: string, repoUrl: string) =>
    api.delete(`/projects/${projectId}/repos?url=${encodeURIComponent(repoUrl)}`),

  // Members
  getStageRoleEnforcement: (projectId: string) =>
    api.get<SpaceStageRoleEnforcement>(`/projects/${projectId}?section=stageRoles`),
  setStageRoleEnforcement: (projectId: string, override: boolean | null) =>
    api.put<SpaceStageRoleEnforcement>(`/projects/${projectId}?section=stageRoles`, { override }),
  listMembers: (projectId: string) => listPages<Member>(`/projects/${projectId}/members`),
  listBusinessRoles: (projectId: string) =>
    api.get<BusinessRole[]>(`/projects/${projectId}/business-roles`),
  updateMemberBusinessRoles: (projectId: string, userId: string, localRoles: string[]) =>
    api.put<Member>(`/projects/${projectId}/members/${userId}/business-roles`, {
      localRoles,
    }),
  updateMemberExcludedRoles: (projectId: string, userId: string, excludedRoles: string[]) =>
    api.put<Member>(`/projects/${projectId}/members/${userId}/excluded-roles`, {
      excludedRoles,
    }),
  addMember: (projectId: string, input: AddMemberInput) =>
    api.post<Member>(`/projects/${projectId}/members`, input),
  updateMemberRole: (projectId: string, userId: string, role: ProjectRole) =>
    api.put<Member>(`/projects/${projectId}/members/${userId}`, { role }),
  removeMember: (projectId: string, userId: string) =>
    api.delete(`/projects/${projectId}/members/${userId}`),

  // Space directory and access requests
  listDiscoverable: () => api.get<DiscoverableSpace[]>('/projects?discoverable=1'),
  requestAccess: (projectId: string, message?: string) =>
    api.post<AccessRequest>(`/projects/${projectId}/access-requests`, { message }),
  withdrawAccessRequest: (projectId: string, userId: string) =>
    api.delete(`/projects/${projectId}/access-requests/${userId}`),
  listAccessRequests: async (projectId: string) => {
    const items: AccessRequest[] = [];
    let nextToken: string | null = null;
    do {
      const page: { items: AccessRequest[]; nextToken: string | null } = await api.get(
        `/projects/${projectId}/access-requests${nextToken ? `?nextToken=${encodeURIComponent(nextToken)}` : ''}`,
      );
      items.push(...page.items);
      nextToken = page.nextToken;
    } while (nextToken);
    return items;
  },
  decideAccessRequest: (
    projectId: string,
    userId: string,
    decision: AccessDecision,
    role?: ProjectRole,
  ) =>
    api.put<{ decision: 'approved' | 'declined'; role?: ProjectRole }>(
      `/projects/${projectId}/access-requests/${userId}`,
      { decision, ...(role ? { role } : {}) },
    ),

  // Identities currently eligible for project assignment
  listAssignableUsers: () => api.get<AssignableUser[]>('/users'),

  // Tracker abstraction migration (#194 Phase 1). Owner/admin only. Idempotent.
  migrateTracker: (projectId: string, dryRun = false) =>
    api.post<TrackerMigrationResult>(`/projects/${projectId}/migrate-tracker`, {
      dryRun,
    }),

  // Whole-graph admin counterparts of /projects/{id}/migrate-tracker.
  // Authenticated-only — drives the Admin page's Tracker Migration card and
  // shares the same shared core as the per-project endpoint and the bulk CLI
  // lambda. Idempotent. See parent issue #194 phase #198.
  getTrackerMigrationStatus: () =>
    api.get<TrackerMigrationStatus>('/admin/tracker-migration/status'),
  runTrackerMigration: (dryRun = false) =>
    api.post<TrackerMigrationResult>('/admin/tracker-migration', { dryRun }),

  // Project-level custom MCP servers (raw JSON string, name-keyed JSON object).
  // The GET response is role-dependent: owners get the raw config
  // (`customMcpServers`); plain members get server names only (`mcpServerNames`).
  getCustomMcpServers: (projectId: string) =>
    api.get<{ customMcpServers?: string; mcpServerNames?: string[] }>(
      `/projects/${projectId}/custom-mcp-servers`,
    ),
  updateCustomMcpServers: (projectId: string, customMcpServers: string) =>
    api.put<{ saved: boolean }>(`/projects/${projectId}/custom-mcp-servers`, {
      customMcpServers,
    }),

  // Project-level MCP secrets (per-var SecureStrings). GET returns set-state only
  // (never values); PUT rotates (non-empty value) or clears (empty string).
  getMcpSecrets: (projectId: string) =>
    api.get<{ mcpSecretsSet: Record<string, boolean> }>(
      `/projects/${projectId}/custom-mcp-servers/secrets`,
    ),
  updateMcpSecrets: (projectId: string, mcpSecrets: Record<string, string>) =>
    api.put<{ saved: boolean }>(`/projects/${projectId}/custom-mcp-servers/secrets`, {
      mcpSecrets,
    }),

  // Project-level custom agent rules (uploaded .md reference docs).
  // Two-phase write so metadata is only persisted for objects that uploaded:
  //   presignCustomRules — get upload URLs (no persist), then upload to S3
  //   commitCustomRules  — persist the final set (after uploads / on delete)
  getCustomRules: (projectId: string) =>
    api.get<{ customRules: CustomRule[] }>(`/projects/${projectId}/custom-rules`),
  presignCustomRules: (projectId: string, customRules: Array<{ filename: string }>) =>
    api.put<{
      uploadUrls: Array<{ filename: string; s3Key: string; uploadUrl: string }>;
    }>(`/projects/${projectId}/custom-rules`, { customRules, mode: 'presign' }),
  commitCustomRules: (projectId: string, customRules: Array<{ filename: string }>) =>
    api.put<{ saved: boolean }>(`/projects/${projectId}/custom-rules`, {
      customRules,
      mode: 'commit',
    }),
};
