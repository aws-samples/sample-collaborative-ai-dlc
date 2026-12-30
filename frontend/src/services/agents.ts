import { api } from './api';
import { queryClient, type FetchMode } from '../lib/queryClient';
import { afterWrite, dropAfterWrite, refreshAfterWrite } from '../lib/afterWrite';
import { qk } from '../lib/queryKeys';
import { personalCredentialsQuery, projectCredentialsQuery } from '../lib/settingsQueries';
import type { StructuredQuestion, StructuredAnswer } from './questions';
import type { AgentCli, CliModels, TierModels } from './projects';

export interface AgentExecution {
  executionArn: string;
  executionId?: string;
  status?: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'ABORTED';
  output?: string;
  outputText?: string;
  errorMessage?: string;
}

export interface AgentQuestion {
  questionId: string;
  agentTaskId: string;
  questions: StructuredQuestion[];
  status: 'pending' | 'answered';
  structuredAnswer?: StructuredAnswer;
  /** Cognito sub of the user who answered */
  answeredBy?: string;
  /** Display name of the user who answered */
  answeredByName?: string;
  /** Epoch ms of when the answer was submitted */
  answeredAt?: number;
  createdAt: number;
}

export interface Requirement {
  reqId: string;
  title: string;
  description: string;
  priority: 'high' | 'medium' | 'low';
  status: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface UserStory {
  storyId: string;
  title: string;
  persona: string;
  action: string;
  benefit: string;
  acceptanceCriteria: string;
  requirementId: string;
  status: string;
  createdAt?: number;
  updatedAt?: number;
}

/** One selectable model in the project-settings picker. */
export interface AgentModel {
  id: string;
  name: string;
  description?: string | null;
  /** `false` when the AWS Price List table has no price for the model: it stays
   *  selectable and its usage shows the cost as unavailable. Absent otherwise. */
  priced?: boolean;
}

/** Per-CLI availability as reported by the v2 AgentCore runtime (not the ECS
 *  pool): installed in the image AND authed (credentials present). */
export interface RuntimeCliStatus {
  cli: AgentCli;
  installed: boolean;
  authed: boolean;
  available: boolean;
  /** False when a platform admin disabled this CLI (then `available` is false
   *  too). Absent from older backends, which means enabled. */
  enabled?: boolean;
  /** Set when the CLI is installed and authenticated but still not `available`:
   *  its key belongs to a Bedrock gateway this CLI cannot reach. */
  unavailableReason?: 'bedrock-gateway';
  credentialSource?: AgentCredentialSource | null;
}

export type AgentCredentialSource = 'user' | 'space' | 'platform';

export interface AgentConnectionView {
  id: string;
  revision?: number;
  mode: string;
  backend: string;
  mechanism: string;
  source: string;
  projectId?: string;
  userId?: string;
  state: string;
  configuration: Readonly<Record<string, unknown>>;
}

export interface AgentAuthModeView {
  id: string;
  label: string;
  available: boolean;
  backend?: string;
  mechanisms?: string[];
  modelDiscovery?: string;
  /** A ready platform connection that lets the policy switch without setup. */
  defaultConnectionId?: string;
}

export interface AgentAuthenticationView {
  policy: { mode: string; revision: number; defaultConnectionId: string; pendingReview?: string };
  modes: AgentAuthModeView[];
  reviewRequired: boolean;
  connection: AgentConnectionView | null;
  personalMechanisms: string[];
  /** Absent from older backends; callers fall back to the saved Bedrock key. */
  hasOverride?: boolean;
  canManageConnections?: boolean;
}

type AgentAuthActionScope = {
  source: AgentCredentialSource;
  projectId?: string;
  userId?: string;
};

/** The normalized candidate the server stores on a review. */
export type AgentAuthAction =
  | { kind: 'policy-change'; mode: string; defaultConnectionId: string }
  | { kind: 'space-selection'; source: 'space'; projectId: string; connectionId: string | null }
  | (AgentAuthActionScope & {
      kind: 'connection-create';
      connection: AgentConnectionView;
      select: boolean;
    })
  | (AgentAuthActionScope & {
      kind: 'credential-update';
      changes: { provider: string; action: 'rotate' | 'clear'; digest: string }[];
    });

/** What the browser may ask the server to turn into a reviewed change. */
export type AgentAuthChangeRequest =
  | { kind?: 'policy-change'; mode: string; defaultConnectionId: string }
  | { kind: 'space-selection'; projectId: string; connectionId: null }
  | {
      kind: 'connection-draft';
      mode: string;
      projectId?: string;
      configuration: Record<string, unknown>;
    };

export interface AgentAuthImpactReview {
  candidate?: AgentAuthAction;
  id: string;
  createdAt: string;
  policyRevision: number;
  complete: boolean;
  limitations: string[];
  counts: Record<string, number>;
  items: {
    key: string;
    id: string;
    type: string;
    projectId: string | null;
    status: string | null;
    connectionId: string | null;
    outcome: string;
    reason: string;
    action: string;
  }[];
}
export interface AgentCredentialUpdate {
  bedrockBearerToken?: string;
  kiroApiKey?: string;
  reviewId?: string;
}

export interface AgentCredentialStatus {
  authentication?: AgentAuthenticationView;
  /** The Bedrock gateway that Bedrock keys are sent to. Absent when inference
   *  goes to Amazon Bedrock, and from older backends. */
  bedrockGatewayUrl?: string;
  bedrockBearerTokenSet: boolean;
  kiroApiKeySet: boolean;
}

export interface SpaceAgentCredentialStatus extends AgentCredentialStatus {
  platformFallback: AgentCredentialStatus;
}

/** Where a CLI's model list comes from: read now (`catalog`), the last list
 *  read after a failed lookup (`cached`, possibly empty), a failed lookup with
 *  nothing read before (`error`), or no such source (`unavailable`). */
export type ModelListSource = 'catalog' | 'cached' | 'error' | 'unavailable';
export type CodexCatalogSource = ModelListSource;
export type ModelListSources = Partial<Record<AgentCli, ModelListSource>>;

export interface AgentCapabilities {
  available: AgentCli[];
  runtimeModelOverride?: Record<AgentCli, boolean>;
  /** Present only with `?models=1`: per-CLI availability from the v2 runtime. */
  runtimeClis?: RuntimeCliStatus[] | null;
  credentialSources?: Partial<Record<'bedrock' | 'kiro', AgentCredentialSource | null>>;
  /** CLIs a platform admin disabled for selection (excluded from `available`). */
  disabledClis?: AgentCli[];
  /** True while the backend answered from stored model lists older than its
   *  limit and is re-reading them; CLI availability is already exact. Absent
   *  from backends that probe on every request. */
  refreshing?: boolean;
  /** Present only with `?models=1`: selectable models per CLI. Claude/OpenCode
   *  are region-valid Bedrock inference profiles; Kiro uses its own namespace. */
  models?: Partial<Record<AgentCli, AgentModel[]>> & {
    /** How the Codex catalogue resolved: read from the region's Mantle endpoint
     *  now (`catalog`), the last list read after a failed lookup (`cached`), a
     *  failed lookup with nothing cached (`error`), or a runtime that reported
     *  no catalogue (`unavailable`). There is no built-in list. */
    codexSource?: CodexCatalogSource;
    /** The same per CLI. Absent from older backends. */
    sources?: ModelListSources;
  };
}

export interface AgentSettings {
  /** Effective inference region. Absent from older backends. */
  bedrockRegion?: string;
  /** The Bedrock gateway that Bedrock keys are sent to. Absent when inference
   *  goes to Amazon Bedrock, and from older backends. */
  bedrockGatewayUrl?: string;
  /** Platform admins only. Draft and applied SRT settings are independent. */
  sandbox?: SandboxSettings;
  authentication?: AgentAuthenticationView;
  /** True when a bearer token is stored in SSM (value is never returned to the browser) */
  bedrockBearerTokenSet: boolean;
  /** True when a Kiro API key is stored in SSM */
  kiroApiKeySet: boolean;
  /** Default runtime model overrides by supported CLI */
  cliModels?: CliModels;
  /** Agent tier → model configuration: judgment/balanced/templated rows plus
   *  the fallback row (no tier resolvable) and the Quorum row (discussion/edit
   *  one-shots). Each row is a per-CLI model map. */
  tierModels?: TierModels;
  /** Derive-time graph enrichment: 'off' = deterministic projection only,
   *  'llm' = one bounded agent-CLI summary call per approved artifact.
   *  Snapshotted per intent at create — flips apply to the NEXT intent. */
  deriveEnrichment?: 'off' | 'llm';
  /** Platform-wide stage skipping: 'enabled' lets intents deselect
   *  CONDITIONAL stages at create and offers "skip to stage X" on validation
   *  gates. Projects may override; the effective value is snapshotted per
   *  intent at create. */
  stageSkipping?: 'enabled' | 'disabled';
  /** Composer LLM bypass: 'enabled' (default) lets a clean deterministic
   *  keyword match answer a front compose without an LLM call; 'disabled'
   *  routes every compose through the composer agent. */
  composeLlmBypass?: 'enabled' | 'disabled';
  /** Platform default for spaces that inherit PR delivery policy. */
  prStrategy?: 'intent-pr' | 'pr-per-unit';
  /** Platform default for spaces that inherit lane sync: 'before-stage'
   *  merges the intent branch into a unit lane before each fresh stage. */
  laneSyncPolicy?: 'none' | 'before-stage';
  /** Agent CLIs a platform admin disabled for new selections. Empty = all
   *  enabled. Intents that already pinned a CLI keep it. */
  disabledClis?: AgentCli[];
  /** Global custom MCP servers (raw JSON string, name-keyed JSON object)
   *  injected into every agent session; merged under a project's own set.
   *  Only returned to platform admins. */
  customMcpServers?: string;
  /** Names of the globally-provided MCP servers (no config/secrets). Returned
   *  to any authenticated caller so project-level UI can show what's already
   *  provided globally. */
  customMcpServerNames?: string[];
  /** Set-state per global MCP secret var name (true = stored). Platform admins
   *  only; never carries the values. The var names are the keys. */
  mcpSecretsSet?: Record<string, boolean>;
  /** The `${VAR}` ref names used by each global MCP server, keyed by global
   *  server name (names only — not values, not config). Returned to any
   *  authenticated caller so the project editor can compute survivors (a global
   *  server the project overrides by name does not survive) and run the same
   *  cross-tier collision check the backend does. */
  globalMcpServerSecretRefs?: Record<string, string[]>;
  /** Present only when the deployment serves custom MCP servers exclusively
   *  through the AgentCore Gateway (runtime_mcp_credentials = gateway_only). */
  runtimeMcpCredentials?: 'gateway_only';
}

export interface SandboxSettings {
  revision: number;
  enabled: boolean;
  applied: {
    version: number;
    settings: Record<string, unknown>;
    appliedAt: string;
    appliedBy: string;
  } | null;
  draft: Record<string, unknown> | null;
  defaultSettings: Record<string, unknown>;
}

export type SandboxSettingsUpdate = { expectedRevision: number } & (
  | { action: 'draft' | 'apply'; config: string }
  | { action: 'toggle'; enabled: boolean }
);

export interface McpVerifyResult {
  ok: boolean;
  tools?: string[];
  error?: string;
}

export interface McpVerifyResponse {
  /** Per-server result keyed by name (present on success). */
  results?: Record<string, McpVerifyResult>;
  /** Set when the config was invalid or the runtime couldn't be reached. */
  error?: string;
  issues?: Array<{ path: string; message: string }>;
}

export interface AgentSettingsUpdate {
  enforceStageRoles?: boolean;
  reviewId?: string;
  /** New bearer token value. Pass empty string to clear. Omit to leave unchanged. */
  bedrockBearerToken?: string;
  /** New Kiro API key value. Pass empty string to clear. Omit to leave unchanged. */
  kiroApiKey?: string;
  /** Default runtime model overrides by supported CLI */
  cliModels?: CliModels;
  /** Agent tier → model configuration. Omit to leave unchanged. */
  tierModels?: TierModels;
  /** Derive-time graph enrichment mode. Omit to leave unchanged. */
  deriveEnrichment?: 'off' | 'llm';
  /** Platform-wide stage skipping mode. Omit to leave unchanged. */
  stageSkipping?: 'enabled' | 'disabled';
  /** Composer LLM bypass mode. Omit to leave unchanged. */
  composeLlmBypass?: 'enabled' | 'disabled';
  /** Platform default PR delivery strategy. Omit to leave unchanged. */
  prStrategy?: 'intent-pr' | 'pr-per-unit';
  /** Platform default lane sync policy. Omit to leave unchanged. */
  laneSyncPolicy?: 'none' | 'before-stage';
  /** Archive a space when its Owner deletes it. Saved on its own. */
  archiveDeletedSpaces?: boolean;
  /** Agent CLIs disabled for selection; at least one must stay enabled. Omit
   *  to leave unchanged. */
  disabledClis?: AgentCli[];
  /** Global custom MCP servers (raw JSON string). Omit to leave unchanged. */
  customMcpServers?: string;
  /** Global MCP secret values keyed by `${VAR}` name. A non-empty value rotates;
   *  an empty string clears. Never echoed back. Platform admins only. */
  mcpSecrets?: Record<string, string>;
}

export interface TaskAgentStatus {
  taskId: string;
  title: string;
  status: string;
  executionId: string | null;
  executionArn: string | null;
  executionStatus: string | null;
}

// Settings are one platform record shared by every admin card: one request
// serves all concurrent readers, and every write through PUT /agents/settings
// invalidates it so the next reader gets the saved value.
const SETTINGS_STALE_MS = 30_000;

const invalidateSettings = () => refreshAfterWrite(qk.agentsSettings());

const spaceViewKeys = (view: string) =>
  queryClient
    .getQueryCache()
    .findAll({ predicate: ({ queryKey }) => queryKey[0] === 'project' && queryKey[2] === view })
    .map((query) => query.queryKey);

// Space credential views embed the platform fallback and every view carries
// the platform authentication mode, so platform writes reach all of them.
// Like the views' own saves, they restart a read that began before the write.
function invalidateAllCredentials(): void {
  refreshAfterWrite(qk.personalCredentials(), ...spaceViewKeys('agent-credentials'));
}

// Which CLIs a space can run follows the member's effective credential (their
// own, the space's, the platform's), the platform agent settings and the
// runtime of the space's environment, so a platform or personal write, a new
// default environment and a published revision reach the capabilities of
// every space. The answer from before the write is dropped, not shown while
// the next read runs: it would still call a CLI unavailable whose key was
// just saved, or offer the CLIs of the runtime the space has left.
export function dropAllCapabilities(): void {
  dropAfterWrite(...spaceViewKeys('agent-capabilities'));
}

// A failed PUT may still have been applied; rereading is always safe.
const afterSettingsWrite = <T>(write: Promise<T>): Promise<T> =>
  write.finally(() => {
    invalidateSettings();
    invalidateAllCredentials();
    dropAllCapabilities();
  });

const thenInvalidateSettings = <T>(write: Promise<T>): Promise<T> =>
  afterWrite(write, qk.agentsSettings()).finally(dropAllCapabilities);

export const agentsService = {
  // Agent CLI capabilities — which CLIs are installed in the current image.
  // Pass `withModels` to also fetch the per-CLI model lists + v2 runtime CLI
  // availability (drives the project-settings model/CLI pickers).
  async getCapabilities(withModels = false, projectId?: string): Promise<AgentCapabilities> {
    const params = new URLSearchParams();
    if (withModels) params.set('models', '1');
    if (projectId) params.set('projectId', projectId);
    const query = params.toString();
    return api.get(`/agents/capabilities${query ? `?${query}` : ''}`);
  },

  // Agent settings — Bedrock bearer token, Kiro API key + default CLI models
  // (SSM-backed)
  getStageRoleEnforcement: () =>
    api.get<{ enforceStageRoles: boolean }>('/agents/settings?section=stageRoles'),
  getArchiveDeletedSpaces: () =>
    api.get<{ archiveDeletedSpaces: boolean }>('/agents/settings?section=spaceDeletion'),

  async getSettings(): Promise<AgentSettings> {
    return queryClient.fetchQuery({
      queryKey: qk.agentsSettings(),
      staleTime: SETTINGS_STALE_MS,
      gcTime: 5 * 60_000,
      queryFn: ({ signal }) => api.get<AgentSettings>('/agents/settings', { signal }),
    });
  },

  async updateSettings(update: AgentSettingsUpdate): Promise<{ saved: boolean }> {
    return afterSettingsWrite(api.put<{ saved: boolean }>('/agents/settings', update));
  },

  async updateSandbox(update: SandboxSettingsUpdate): Promise<SandboxSettings> {
    // Reread instead of patching the cached record: it may be an invalidated
    // pre-save copy whose other fields are already obsolete.
    const result = await thenInvalidateSettings(
      api.put<{ sandbox: SandboxSettings }>('/agents/settings', { sandbox: update }),
    );
    return result.sandbox;
  },

  async getPersonalCredentials(mode?: FetchMode): Promise<AgentCredentialStatus> {
    return queryClient.fetchQuery({ ...personalCredentialsQuery(), ...mode });
  },

  async updatePersonalCredentials(update: AgentCredentialUpdate): Promise<{ saved: boolean }> {
    // A read started before this write could otherwise land after it and show
    // the old key status (for example "Set" right after Clear).
    return afterWrite(
      api.put<{ saved: boolean }>('/users/me/agent-credentials', update),
      qk.personalCredentials(),
    ).finally(dropAllCapabilities);
  },

  async getProjectCredentials(
    projectId: string,
    mode?: FetchMode,
  ): Promise<SpaceAgentCredentialStatus> {
    return queryClient.fetchQuery({ ...projectCredentialsQuery(projectId), ...mode });
  },

  async updateProjectCredentials(
    projectId: string,
    update: AgentCredentialUpdate,
  ): Promise<{ saved: boolean }> {
    return afterWrite(
      api.put<{ saved: boolean }>(`/projects/${projectId}/agent-credentials`, update),
      qk.projectCredentials(projectId),
    ).finally(() => dropAfterWrite(qk.projectCapabilities(projectId)));
  },

  async previewCredentialUpdate(
    scope: 'platform' | 'space' | 'personal',
    projectId: string | undefined,
    update: AgentCredentialUpdate,
  ): Promise<AgentAuthImpactReview> {
    const path =
      scope === 'platform'
        ? '/agents/settings'
        : scope === 'personal'
          ? '/users/me/agent-credentials'
          : `/projects/${projectId}/agent-credentials`;
    return api.put(path, { ...update, reviewAction: 'preview' });
  },
  async previewAuthenticationChange(
    request: AgentAuthChangeRequest,
  ): Promise<AgentAuthImpactReview> {
    return api.put('/agents/settings', {
      authenticationChange: { action: 'preview', candidate: request },
    });
  },
  async applyAuthenticationChange(reviewId: string): Promise<{ saved: boolean }> {
    return afterSettingsWrite(
      api.put<{ saved: boolean }>('/agents/settings', {
        authenticationChange: { action: 'apply', reviewId },
      }),
    );
  },
  // Provider-owned setup steps (defaults, generated policies, verification).
  // Platform admins only; `mode` and `action` select the registered handler.
  async authenticationProviderAction<T>(
    mode: string,
    action: string,
    body: Record<string, unknown> = {},
  ): Promise<T> {
    return api.post('/agents/authentication-setup', { ...body, mode, action });
  },

  async getProjectCapabilities(projectId: string, withModels = false): Promise<AgentCapabilities> {
    return api.get(`/projects/${projectId}/agent-capabilities${withModels ? '?models=1' : ''}`);
  },

  // Probe custom MCP servers inside the AgentCore container (same image/egress
  // the real agent uses). `mcpServers` is the name-keyed author object (raw JSON
  // string or object). Authorization is derived on the backend from the caller's
  // identity: with `projectId` → project owner/admin; without → platform admin.
  async verifyMcpServers(
    mcpServers: string | Record<string, unknown>,
    projectId?: string,
    unsavedSecrets?: Record<string, string>,
  ): Promise<McpVerifyResponse> {
    return api.post('/agents/verify-mcp', {
      mcpServers,
      ...(projectId ? { projectId } : {}),
      ...(unsavedSecrets && Object.keys(unsavedSecrets).length ? { unsavedSecrets } : {}),
    });
  },

  // Project agents (v1 read-only: dispatch/cancel/answer routes are gone —
  // only the status/question GETs remain).
  async getCurrentExecution(
    projectId: string,
    sprintId?: string,
  ): Promise<{ executionArn: string | null; executionId?: string | null; status?: string }> {
    const params = sprintId ? `?sprintId=${encodeURIComponent(sprintId)}` : '';
    return api.get(`/projects/${projectId}/agents${params}`);
  },

  async getTaskAgentStatuses(
    projectId: string,
    sprintId: string,
  ): Promise<{ tasks: TaskAgentStatus[] }> {
    return api.get(`/projects/${projectId}/agents/tasks?sprintId=${encodeURIComponent(sprintId)}`);
  },

  async getStatus(executionArn: string, executionId?: string): Promise<AgentExecution> {
    const params = executionId ? `?executionId=${encodeURIComponent(executionId)}` : '';
    return api.get(`/agents/${encodeURIComponent(executionArn)}${params}`);
  },

  // Questions are keyed by executionId (stable across restarts), not ECS task ARN
  async getQuestions(executionId: string): Promise<{ questions: AgentQuestion[] }> {
    return api.get(`/agents/${encodeURIComponent(executionId)}/questions`);
  },

  async getRequirements(projectId: string): Promise<{ requirements: Requirement[] }> {
    return api.get(`/projects/${projectId}/requirements`);
  },

  async getUserStories(projectId: string): Promise<{ stories: UserStory[] }> {
    return api.get(`/projects/${projectId}/user-stories`);
  },

  async updateRequirement(
    projectId: string,
    reqId: string,
    data: Partial<Requirement>,
  ): Promise<void> {
    return api.put(`/projects/${projectId}/requirements/${reqId}`, data);
  },

  async deleteRequirement(projectId: string, reqId: string): Promise<void> {
    return api.delete(`/projects/${projectId}/requirements/${reqId}`);
  },

  async updateUserStory(
    projectId: string,
    storyId: string,
    data: Partial<UserStory>,
  ): Promise<void> {
    return api.put(`/projects/${projectId}/user-stories/${storyId}`, data);
  },

  async deleteUserStory(projectId: string, storyId: string): Promise<void> {
    return api.delete(`/projects/${projectId}/user-stories/${storyId}`);
  },
};
