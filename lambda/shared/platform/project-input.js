import {
  DEFAULT_V2_WORKFLOW_ID,
  normalizeDirectoryInput,
  normalizeParkReleaseSeconds,
  normalizeMaxParallelUnits,
  normalizePrStrategy,
  normalizeStageSkipping,
  normalizeLaneSyncPolicy,
  validateRepoRoleAndProvider,
  guessRole,
  derivePrimaryRepo,
} from '../project-settings.js';
import { isValidRepoPath, isSafeRepo, findCheckoutPathCollision } from '../repo-validation.js';
import { normalizeCliModels } from '../cli-models.js';
import { normalizeTierModels } from '../tier-models.js';
import { normalizeConversationLanguage } from '../conversation-language.js';
import { AGENT_CLI_PROVIDER } from '../agent-auth-protocol.js';
import { PlatformError, requireFields, requireIdentifier } from './contracts.js';

export const PROJECT_METADATA_FIELDS = [
  'name',
  'description',
  'gitProvider',
  'gitRepo',
  'repos',
  'agentCli',
  'kind',
  'workflowId',
  'workflowVersion',
  'parkReleaseSeconds',
  'maxParallelUnits',
  'prStrategy',
  'stageSkipping',
  'laneSyncPolicy',
  'cliModels',
  'tierModels',
  'conversationLanguage',
  'issueIntegrationEnabled',
  'discoverable',
];
export const newProjectRecord = ({ projectId, name, description = '', settings = {} }, now) => {
  requireIdentifier(projectId, 'projectId');
  requireIdentifier(name, 'name');
  requireFields(settings, [...PROJECT_METADATA_FIELDS, 'trackers']);
  return { ...settings, id: projectId, name, description, createdAt: now, updatedAt: now };
};
const normalized = (result) => {
  if (!result.valid)
    throw new PlatformError(
      'INVALID_PROJECT_SETTINGS',
      result.error ?? result.issues?.join('; ') ?? 'Invalid project settings',
    );
  return result.value;
};
const validateRepository = (repo) => {
  if (!repo || typeof repo !== 'object' || !isValidRepoPath(repo.url))
    throw new PlatformError('INVALID_REPOSITORY', 'Expected a safe namespace/repository path');
  requireFields(repo, ['url', 'provider', 'role', 'detectedStack']);
  for (const field of ['provider', 'role', 'detectedStack'])
    if (repo[field] !== undefined && typeof repo[field] !== 'string')
      throw new PlatformError('INVALID_REPOSITORY', `${field} must be a string`);
  const error = validateRepoRoleAndProvider(repo);
  if (error) throw new PlatformError('INVALID_REPOSITORY', error);
};
const reconcileRepositories = (repos, { primary, forcePrimary, provider, now }) => ({
  gitRepo: primary,
  repos: repos.map((repo) => ({
    url: repo.url,
    provider: repo.provider || provider,
    role:
      forcePrimary && repo.url === primary
        ? 'primary'
        : repo.role === 'primary' && repo.url !== primary
          ? 'secondary'
          : repo.role || guessRole(repo.url),
    detectedStack: typeof repo.detectedStack === 'string' ? repo.detectedStack : '',
    addedAt: repo.addedAt ?? now,
  })),
});
export const projectRepositories = (project) => {
  if (project.repos != null && !Array.isArray(project.repos))
    throw new PlatformError(
      'PROJECT_REPOSITORIES_INVALID',
      'Stored repository configuration needs repair',
      503,
    );
  if (project.repos?.length) return project.repos;
  return project.gitRepo
    ? [
        {
          url: project.gitRepo,
          provider: project.gitProvider || 'github',
          role: 'primary',
          detectedStack: '',
          addedAt: project.createdAt,
        },
      ]
    : [];
};
export function repositoryChange(current, { action, repository, url }, now) {
  let repos = [...projectRepositories(current)];
  let primary = current.gitRepo || derivePrimaryRepo(repos, '');
  let forcePrimary = false;
  if (action === 'add') {
    validateRepository(repository);
    if (repos.some((repo) => repo.url === repository.url))
      throw new PlatformError('REPOSITORY_EXISTS', 'Repository already added to this project', 409);
    if (findCheckoutPathCollision([...repos.map((repo) => repo.url), repository.url]))
      throw new PlatformError(
        'REPOSITORY_PATH_COLLISION',
        'Repositories share a checkout directory',
        409,
      );
    repos.push({ ...repository, provider: repository.provider || 'github', addedAt: now });
    if (repository.role === 'primary') {
      primary = repository.url;
      forcePrimary = true;
    }
  } else if (action === 'remove') {
    if (typeof url !== 'string' || !url)
      throw new PlatformError('REPOSITORY_URL_REQUIRED', 'url query parameter is required');
    const target = repos.find((repo) => repo.url === url);
    if (!target)
      throw new PlatformError('REPOSITORY_NOT_FOUND', 'Repository not found on this project', 404);
    forcePrimary = target.role === 'primary';
    repos = repos.filter((repo) => repo.url !== url);
  } else throw new PlatformError('INVALID_REPOSITORY_ACTION', 'Unsupported repository mutation');
  if (!repos.some((repo) => repo.url === primary)) primary = derivePrimaryRepo(repos, '');
  return reconcileRepositories(repos, {
    primary,
    forcePrimary,
    provider: current.gitProvider || 'github',
    now,
  });
}

export function projectInput(input, { create = false, now, current = null } = {}) {
  requireFields(input, [...PROJECT_METADATA_FIELDS, 'environmentId', 'nativeMethodology']);
  for (const field of ['environmentId', 'nativeMethodology'])
    if (input[field] !== undefined)
      throw new PlatformError(
        'PROJECT_SETTING_UNAVAILABLE',
        `${field} is not configured for this platform`,
        501,
      );
  if (input.issueIntegrationEnabled === true)
    throw new PlatformError(
      'PROJECT_SETTING_UNAVAILABLE',
      'Tracker integration is not configured',
      501,
    );
  if (input.kind !== undefined && input.kind !== 'v2')
    throw new PlatformError('INVALID_PROJECT_KIND', 'Only v2 projects can be created');
  const data = { ...normalized(normalizeDirectoryInput(input)) };
  if (create || input.name !== undefined) data.name = requireIdentifier(input.name, 'name').trim();
  if (create)
    Object.assign(data, {
      kind: 'v2',
      trackers: [],
      discoverable: data.discoverable ?? false,
      description: data.description ?? '',
    });
  if (create || input.gitProvider !== undefined) {
    data.gitProvider = input.gitProvider ?? 'github';
    const error = validateRepoRoleAndProvider({ provider: data.gitProvider });
    if (error) throw new PlatformError('INVALID_PROVIDER', error);
  }
  if (create || input.agentCli !== undefined) {
    data.agentCli = input.agentCli ?? 'kiro';
    if (!Object.hasOwn(AGENT_CLI_PROVIDER, data.agentCli))
      throw new PlatformError('INVALID_AGENT_CLI', 'Unsupported configured agent CLI');
  }
  for (const [field, normalize] of Object.entries({
    parkReleaseSeconds: normalizeParkReleaseSeconds,
    maxParallelUnits: normalizeMaxParallelUnits,
    prStrategy: normalizePrStrategy,
    stageSkipping: normalizeStageSkipping,
    laneSyncPolicy: normalizeLaneSyncPolicy,
    cliModels: normalizeCliModels,
    tierModels: normalizeTierModels,
  }))
    if (create || input[field] !== undefined) data[field] = normalized(normalize(input[field]));
  if (input.conversationLanguage !== undefined)
    data.conversationLanguage = normalized(
      normalizeConversationLanguage(input.conversationLanguage),
    );
  if (create || input.workflowId !== undefined)
    data.workflowId = requireIdentifier(input.workflowId ?? DEFAULT_V2_WORKFLOW_ID, 'workflowId');
  if (create || input.workflowVersion !== undefined) {
    if (
      input.workflowVersion != null &&
      (!Number.isSafeInteger(input.workflowVersion) || input.workflowVersion < 1)
    )
      throw new PlatformError(
        'INVALID_WORKFLOW_VERSION',
        'workflowVersion must be a positive integer or null',
      );
    data.workflowVersion = input.workflowVersion ?? null;
  }
  if (create || input.issueIntegrationEnabled !== undefined) {
    if (
      input.issueIntegrationEnabled !== undefined &&
      typeof input.issueIntegrationEnabled !== 'boolean'
    )
      throw new PlatformError(
        'INVALID_PROJECT_SETTINGS',
        'issueIntegrationEnabled must be a boolean',
      );
    data.issueIntegrationEnabled = false;
  }
  if (create || input.repos !== undefined || input.gitRepo !== undefined) {
    if (input.repos !== undefined && !Array.isArray(input.repos))
      throw new PlatformError('INVALID_REPOSITORIES', 'repos must be an array');
    const repos = [...(input.repos ?? (create ? [] : (current?.repos ?? [])))].map((repo) => ({
      ...repo,
    }));
    for (const repo of input.repos ?? []) validateRepository(repo);
    if (input.gitRepo && !isValidRepoPath(input.gitRepo) && !isSafeRepo(input.gitRepo))
      throw new PlatformError('INVALID_REPOSITORY', 'Invalid gitRepo');
    const provider = input.gitProvider ?? current?.gitProvider ?? 'github';
    if (input.gitRepo && !repos.some((repo) => repo.url === input.gitRepo))
      repos.push({ url: input.gitRepo, provider, role: 'primary' });
    const collision = findCheckoutPathCollision(repos.map((repo) => repo.url));
    if (collision)
      throw new PlatformError(
        'REPOSITORY_PATH_COLLISION',
        'Repositories share a checkout directory',
      );
    const primary = input.gitRepo || derivePrimaryRepo(repos, '');
    Object.assign(
      data,
      reconcileRepositories(repos, {
        primary,
        forcePrimary: Boolean(input.gitRepo),
        provider,
        now,
      }),
    );
  }
  return data;
}
