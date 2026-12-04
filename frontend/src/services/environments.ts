import { api } from './api';

export type EnvironmentStatus =
  | 'DRAFT'
  | 'QUEUED'
  | 'BUILDING'
  | 'SCANNING'
  | 'SECURITY_REVIEW'
  | 'VERIFYING'
  | 'READY'
  | 'PUBLISHED'
  | 'UPDATE_AVAILABLE'
  | 'FAILED'
  | 'RETIRED';

export type EnvironmentRevisionStatus =
  | 'DRAFT'
  | 'QUEUED'
  | 'BUILDING'
  | 'SCANNING'
  | 'SECURITY_REVIEW'
  | 'VERIFYING'
  | 'READY'
  | 'PUBLISHED'
  | 'SUPERSEDED'
  | 'FAILED'
  | 'RETIRED';

export interface EnvironmentChecksum {
  algorithm: 'sha256' | 'sha512';
  value: string;
}

export interface FixedToolEnvironmentTool {
  version: string;
  source: 'base' | 'archive';
  url?: string;
  checksum?: EnvironmentChecksum;
  stripComponents?: number;
}

export interface FixedToolEnvironmentRecipe {
  schemaVersion: 1;
  base?: {
    environmentId: string;
    revisionId: string;
    imageUri: string;
    imageDigest: string;
  } | null;
  tools: Partial<Record<'node' | 'python' | 'java' | 'go' | 'rust', FixedToolEnvironmentTool>>;
  buildTools: Partial<Record<'maven' | 'gradle', FixedToolEnvironmentTool>>;
  aptPackages: { name: string; version: string }[];
  environmentVariables: Record<string, string>;
  buildCommands: string[];
  osUpdates?: boolean;
}

export interface EnvironmentToolSnapshot {
  toolId: string;
  name: string;
  category: string;
  distribution?: string;
  publisher: string;
  versionId: string;
  version: string;
  imageUri: string;
  imageDigest: string;
  imageSizeBytes?: number | null;
  trustLevel: 'PLATFORM_PINNED' | 'PUBLISHER_VERIFIED';
  source?: ToolSourceResult | null;
  executables: ToolExecutable[];
  dependencies: string[];
  aptPackages: { name: string; version: string }[];
  environmentVariables: Record<string, string>;
  verification: ToolVerification;
  scanFindings?: EnvironmentRevision['scanFindings'];
  securityFindingsAcceptedAt?: string | null;
  securityFindingsAcceptedBy?: string | null;
}

export interface CatalogEnvironmentRecipe {
  schemaVersion: 2;
  base?: {
    environmentId: string;
    revisionId: string;
    imageUri: string;
    imageDigest: string;
    imageSizeBytes?: number | null;
  } | null;
  toolVersionIds: string[];
  tools: EnvironmentToolSnapshot[];
  resolvedTools?: EnvironmentToolSnapshot[];
  aptPackages: { name: string; version: string }[];
  environmentVariables: Record<string, string>;
  buildCommands: string[];
  osUpdates?: boolean;
}

export type EnvironmentRecipe = FixedToolEnvironmentRecipe | CatalogEnvironmentRecipe;

export interface EnvironmentRecipeInput {
  schemaVersion: 2;
  toolVersionIds: string[];
  aptPackages: { name: string; version: string }[];
  environmentVariables: Record<string, string>;
  buildCommands: string[];
  // Apply the OS updates published since the base image was built.
  osUpdates?: boolean;
}

export interface EnvironmentScanFinding {
  id: string;
  severity: string;
  packageName?: string | null;
  packageVersion?: string | null;
  uri?: string | null;
}

export interface ManagedEnvironment {
  environmentId: string;
  name: string;
  description: string;
  system: boolean;
  status: EnvironmentStatus;
  baseEnvironmentId: string | null;
  compute?: ComputeSelection | null;
  currentRevisionId: string;
  publishedRevisionId: string | null;
  updateAvailable: boolean;
  // Whether a scheduled refresh may rebuild this environment; absent means on.
  autoRebuild?: boolean;
  toolUpdates?: {
    toolId: string;
    currentVersionId: string;
    recommendedVersionId: string;
  }[];
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentRevision {
  environmentId: string;
  revisionId: string;
  status: EnvironmentRevisionStatus;
  reason?: string;
  recipe: EnvironmentRecipe;
  flattenedRecipe: EnvironmentRecipe;
  runtimeCompatibilityVersion: string;
  imageUri: string | null;
  imageDigest: string | null;
  imageSizeBytes?: number | null;
  projectedImageSizeBytes?: number | null;
  runtimeArn: string | null;
  runtimeVersion?: string | null;
  runtimeEndpoint: string | null;
  generatedDockerfile?: string | null;
  buildId?: string | null;
  buildLogUrl?: string | null;
  scanFindings?: {
    status?: string;
    description?: string | null;
    severityCounts?: Record<string, number>;
    findings?: EnvironmentScanFinding[];
    findingsTruncated?: boolean;
    // The scan stopped at the platform's read bound: the counts are partial.
    incomplete?: boolean;
    evaluatedAt?: string;
    imageDigest?: string;
  } | null;
  verification?: Record<string, unknown> | null;
  failure?: {
    reason?: string;
    detail?: string | null;
    failedAt?: string;
  } | null;
  highFindingsAcknowledgedAt?: string | null;
  highFindingsAcknowledgedBy?: string | null;
  securityFindingsAcceptedAt?: string | null;
  securityFindingsAcceptedBy?: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string | null;
}

// Platform default for new spaces; `standard` when unset.
export interface DefaultEnvironment {
  environmentId: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface EnvironmentDetail {
  environment: ManagedEnvironment;
  revisions: EnvironmentRevision[];
  publishedRevision: EnvironmentRevision | null;
}

export interface EnvironmentMutationResult {
  environment: ManagedEnvironment;
  revision: EnvironmentRevision;
}

export type ToolVersionStatus =
  | 'DRAFT'
  | 'QUEUED'
  | 'BUILDING'
  | 'SCANNING'
  | 'SECURITY_REVIEW'
  | 'READY'
  | 'PUBLISHED'
  | 'FAILED';

export interface ToolExecutable {
  name: string;
  path: string;
}

export interface ToolVerification {
  preset: 'generic' | 'java' | 'go' | 'rust' | 'maven' | 'gradle' | 'dotnet';
  versionCommand: {
    argv: string[];
    expected: string;
  };
  script: string;
  files: { path: string; content: string }[];
}

export type ToolArchitecture = 'arm64' | 'x86_64';

export interface ToolVersionDefinition {
  schemaVersion: 1;
  version: string;
  // Omitted for arm64 (the default); x86_64 builds are separate versions.
  architecture?: 'x86_64';
  distribution?: string;
  publisher?: string;
  source: {
    type: 'https';
    url: string;
    expectedChecksum?: {
      algorithm: 'sha256' | 'sha512';
      value: string;
      evidenceUrl?: string;
    };
  };
  installer: { mode: 'generated'; stripComponents: number } | { mode: 'script'; script: string };
  executables: ToolExecutable[];
  dependencies: string[];
  aptPackages: { name: string; version: string }[];
  environmentVariables: Record<string, string>;
  verification: ToolVerification;
}

export interface ToolSourceResult {
  requestedUrl: string;
  resolvedUrl: string;
  sha256: string;
  sizeBytes: number;
  trustLevel: 'PLATFORM_PINNED' | 'PUBLISHER_VERIFIED';
}

export interface ManagedToolVersion {
  toolId: string;
  versionId: string;
  status: ToolVersionStatus;
  definition: ToolVersionDefinition;
  system: boolean;
  autoBuild: boolean;
  // The recommended version a release check drafted this one from.
  releaseOf?: string;
  buildAttempt: number;
  buildId?: string | null;
  buildLogUrl?: string | null;
  imageUri?: string | null;
  imageDigest?: string | null;
  imageSizeBytes?: number | null;
  source?: ToolSourceResult | null;
  scanFindings?: EnvironmentRevision['scanFindings'];
  verification?: Record<string, unknown> | null;
  failure?: EnvironmentRevision['failure'];
  securityFindingsAcceptedAt?: string | null;
  securityFindingsAcceptedBy?: string | null;
  publishedAt?: string | null;
  publishedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedTool {
  toolId: string;
  name: string;
  description: string;
  category: string;
  publisher: string;
  system: boolean;
  recommendedVersionId: string | null;
  recommendedX86_64VersionId?: string | null;
  releaseFeed?: ToolReleaseFeed | null;
  releaseCheck?: ToolReleaseCheck | null;
  versions: ManagedToolVersion[];
  createdAt: string;
  updatedAt: string;
}

export type ToolReleaseFeedType = 'github-tags' | 'gitlab-releases' | 'json' | 'html-index';

// Where a tool family's publisher lists releases and how to turn a release
// tag into a version, download and checksum. New releases on the track of
// the recommended version are drafted and built; never a new major.
export interface ToolReleaseFeed {
  enabled: boolean;
  source: {
    type: ToolReleaseFeedType;
    repository?: string;
    url?: string;
    path?: string;
    field?: string;
  };
  tagPattern: string;
  track: 'patch' | 'minor';
  versionTemplate: string;
  urlTemplate: string;
  expectedTemplate?: string;
  checksum: { algorithm: 'sha256' | 'sha512'; urlTemplate: string };
  architectures: Partial<Record<ToolArchitecture, string>>;
  autoPublish: boolean;
  autoRecommend: boolean;
}

export interface ToolReleaseCheck {
  checkedAt: string;
  results: {
    architecture?: ToolArchitecture;
    status:
      | 'UP_TO_DATE'
      | 'NEW_RELEASE'
      | 'DRAFTED'
      | 'DRAFT_FAILED'
      | 'FEED_FAILED'
      | 'CURRENT_NOT_IN_FEED';
    current?: string;
    latest?: string | null;
    versionId?: string;
    detail?: string;
  }[];
}

export interface ToolMutationResult {
  tool: ManagedTool;
  version: ManagedToolVersion;
}

export interface ProjectEnvironmentAssignment {
  environmentId: string;
  environment: ManagedEnvironment | null;
  revision: EnvironmentRevision | null;
  // Set when the assigned environment can no longer be resolved (for example
  // it was retired after assignment); environment and revision are null then.
  unavailable?: { code: string; message: string };
  updatedAt?: string;
}

export type ComputeType = 'microvms' | 'instances';
export type ComputeArchitecture = 'arm64' | 'x86_64';
export interface ComputeSelection {
  type: ComputeType;
  architecture: ComputeArchitecture;
}

// One cell of the (compute type × architecture) matrix this deployment
// supports. Compute type and architecture are independent axes — the UI
// renders exactly the available cells instead of hardcoding combinations.
export interface ComputeCapability extends ComputeSelection {
  available: boolean;
  reason?: string;
  allowedInstanceTypes?: string[];
}

export interface EnvironmentCapabilities {
  instancesCompute: boolean;
  amd64CoreImage: boolean;
  default: ComputeSelection;
  combinations: ComputeCapability[];
  // Whether this deployment enables scheduled refresh (Refresh card).
  refresh?: boolean;
  // Whether tool families can follow a publisher release feed.
  toolReleases?: boolean;
}

export type RefreshFrequency = 'off' | 'daily' | 'weekly';

// off: never publish. clean: only refresh revisions with nothing to review.
// known-findings: also those whose Critical and High findings are all in the
// published revision already.
export type RefreshPublishMode = 'off' | 'clean' | 'known-findings';

export interface RefreshSchedule {
  frequency: RefreshFrequency;
  // 0 (Sunday) to 6 (Saturday); used by weekly schedules.
  day: number;
  // HH:MM, 24-hour, in timeZone.
  time: string;
  timeZone: string;
}

export interface RefreshRunEntry {
  environmentId: string;
  revisionId?: string;
  reason?: string;
  code?: string | null;
  error?: string;
}

export interface RefreshRun {
  runId: string;
  // deployment: a core update a deployment staged for Standard.
  trigger: 'schedule' | 'manual' | 'deployment';
  requestedBy: string;
  startedAt: string;
  completedAt?: string;
  started: RefreshRunEntry[];
  skipped: RefreshRunEntry[];
}

// The base-update rebuilds of the last tick that changed anything, and the
// environments that could not be rebuilt on their base's current revision
// (tried again only when the base publishes another one).
export interface RefreshFollow {
  completedAt: string;
  started: RefreshRunEntry[];
  skipped: (RefreshRunEntry & { baseRevisionId?: string; failedAt?: string })[];
}

export interface RefreshSettingsInput {
  schedule: RefreshSchedule;
  patchStandard: boolean;
  rebuildDependents: boolean;
  publishMode: RefreshPublishMode;
}

export interface RefreshSettings extends RefreshSettingsInput {
  nextRunAt: string | null;
  // A Run now request that has not started yet.
  pendingRun: { requestedBy: string | null; requestedAt: string } | null;
  lastRun: RefreshRun | null;
  lastFollow: RefreshFollow | null;
  // Null until an administrator saves the settings; nothing follows bases
  // before then.
  updatedAt: string | null;
  updatedBy: string | null;
}

const environmentPath = (environmentId: string) =>
  `/environments/${encodeURIComponent(environmentId)}`;
const revisionPath = (environmentId: string, revisionId: string) =>
  `${environmentPath(environmentId)}/revisions/${encodeURIComponent(revisionId)}`;

export const environmentsService = {
  list: (publishedOnly = false) =>
    api.get<ManagedEnvironment[]>(`/environments${publishedOnly ? '?published=true' : ''}`),
  capabilities: () => api.get<EnvironmentCapabilities>('/environments/capabilities'),
  getDefault: () => api.get<DefaultEnvironment>('/environments/settings/default'),
  setDefault: (environmentId: string) =>
    api.put<DefaultEnvironment>('/environments/settings/default', { environmentId }),
  getRefresh: () => api.get<RefreshSettings>('/environments/settings/refresh'),
  saveRefresh: (settings: RefreshSettingsInput) =>
    api.put<RefreshSettings>('/environments/settings/refresh', settings),
  runRefresh: () => api.post<RefreshSettings>('/environments/settings/refresh/run', {}),
  setAutoRebuild: (environmentId: string, enabled: boolean) =>
    api.put<ManagedEnvironment>(`${environmentPath(environmentId)}/auto-rebuild`, { enabled }),
  get: (environmentId: string) => api.get<EnvironmentDetail>(environmentPath(environmentId)),
  create: (input: {
    environmentId?: string;
    name: string;
    description?: string;
    baseEnvironmentId: string;
    compute?: ComputeSelection;
    recipe: EnvironmentRecipeInput;
  }) => api.post<EnvironmentMutationResult>('/environments', input),
  update: (
    environmentId: string,
    input: {
      name?: string;
      description?: string;
      baseEnvironmentId: string;
      recipe: EnvironmentRecipeInput;
    },
  ) => api.put<EnvironmentMutationResult>(environmentPath(environmentId), input),
  build: (environmentId: string, revisionId: string) =>
    api.post<EnvironmentMutationResult>(`${revisionPath(environmentId, revisionId)}/build`, {}),
  retry: (environmentId: string, revisionId: string) =>
    api.post<EnvironmentMutationResult>(`${revisionPath(environmentId, revisionId)}/retry`, {}),
  acceptFindings: (environmentId: string, revisionId: string) =>
    api.post<EnvironmentMutationResult>(
      `${revisionPath(environmentId, revisionId)}/acknowledge`,
      {},
    ),
  publish: (environmentId: string, revisionId: string) =>
    api.post<ManagedEnvironment & { revision: EnvironmentRevision }>(
      `${revisionPath(environmentId, revisionId)}/publish`,
      {},
    ),
  rebuild: (environmentId: string) =>
    api.post<EnvironmentMutationResult>(`${environmentPath(environmentId)}/rebuild`, {}),
  rebuildAll: (environmentIds?: string[]) =>
    api.post<{ builds: EnvironmentMutationResult[] }>(
      '/environments/rebuild',
      environmentIds ? { environmentIds } : {},
    ),
  retire: (environmentId: string) =>
    api.post<ManagedEnvironment>(`${environmentPath(environmentId)}/retire`, {}),
  logs: (environmentId: string, revisionId: string) =>
    api.get<{
      buildId?: string | null;
      buildLogUrl?: string | null;
      failure?: EnvironmentRevision['failure'];
      scanFindings?: EnvironmentRevision['scanFindings'];
      verification?: EnvironmentRevision['verification'];
    }>(`${revisionPath(environmentId, revisionId)}/logs`),
};

const toolPath = (toolId: string) => `/tools/${encodeURIComponent(toolId)}`;
const toolVersionPath = (toolId: string, versionId: string) =>
  `${toolPath(toolId)}/versions/${encodeURIComponent(versionId)}`;

export const toolsService = {
  list: (publishedOnly = false) =>
    api.get<ManagedTool[]>(`/tools${publishedOnly ? '?published=true' : ''}`),
  get: (toolId: string) => api.get<ManagedTool>(toolPath(toolId)),
  create: (input: {
    toolId?: string;
    name: string;
    description?: string;
    category?: string;
    publisher?: string;
  }) => api.post<ManagedTool>('/tools', input),
  update: (
    toolId: string,
    input: {
      name?: string;
      description?: string;
      category?: string;
      publisher?: string;
      releaseFeed?: ToolReleaseFeed | null;
    },
  ) => api.put<ManagedTool>(toolPath(toolId), input),
  checkReleases: (toolId: string) =>
    api.post<ManagedTool>(`${toolPath(toolId)}/releases/check`, {}),
  createVersion: (toolId: string, definition: ToolVersionDefinition) =>
    api.post<ToolMutationResult>(`${toolPath(toolId)}/versions`, { definition }),
  updateVersion: (toolId: string, versionId: string, definition: ToolVersionDefinition) =>
    api.put<ToolMutationResult>(toolVersionPath(toolId, versionId), { definition }),
  build: (toolId: string, versionId: string) =>
    api.post<ToolMutationResult>(`${toolVersionPath(toolId, versionId)}/build`, {}),
  retry: (toolId: string, versionId: string) =>
    api.post<ToolMutationResult>(`${toolVersionPath(toolId, versionId)}/retry`, {}),
  // The image and scan the administrator reviewed: the platform refuses the
  // decision when either changed after the dialog opened.
  acceptFindings: (
    toolId: string,
    versionId: string,
    reviewed: { imageDigest: string | null; scanEvaluatedAt: string | null },
  ) => api.post<ToolMutationResult>(`${toolVersionPath(toolId, versionId)}/acknowledge`, reviewed),
  publish: (toolId: string, versionId: string) =>
    api.post<ToolMutationResult>(`${toolVersionPath(toolId, versionId)}/publish`, {}),
  recommend: (toolId: string, versionId: string) =>
    api.put<{ tool: ManagedTool; environments: ManagedEnvironment[] }>(
      `${toolPath(toolId)}/recommended`,
      { versionId },
    ),
  logs: (toolId: string, versionId: string) =>
    api.get<{
      buildId?: string | null;
      buildLogUrl?: string | null;
      failure?: ManagedToolVersion['failure'];
      scanFindings?: ManagedToolVersion['scanFindings'];
      verification?: ManagedToolVersion['verification'];
    }>(`${toolVersionPath(toolId, versionId)}/logs`),
};
