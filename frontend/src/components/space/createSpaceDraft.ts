import { isGitProvider, type GitProvider } from '@/services/gitProvider';
import type { SourceControlAuthType } from '@/services/sourceControl';
import type { ExternalProject } from '@/services/trackers';
import { loadPersisted, persist, removePersisted } from '@/lib/persistentCache';

// Only saved for an authorization round-trip. The existing storage is
// isolated by signed-in user, expires after ten minutes, and clears on logout.
const KEY = 'create-space-jira-draft';
export interface CreateSpaceDraft {
  oauthTarget?: 'git' | 'jira';
  provider: GitProvider;
  instance?: string;
  repos: string[];
  primaryRepo: string;
  name: string;
  description: string;
  authType: SourceControlAuthType;
  delegationConfirmed: boolean;
  issueIntegrationEnabled: boolean;
  enableAzureBoards: boolean;
  workflowId: string;
  environmentId: string;
  jiraProject?: ExternalProject;
}

function isCreateSpaceDraft(value: unknown): value is CreateSpaceDraft {
  if (!value || typeof value !== 'object') return false;
  const data = value as CreateSpaceDraft;
  if (
    !isGitProvider(data.provider) ||
    !Array.isArray(data.repos) ||
    !data.repos.every((repo) => typeof repo === 'string') ||
    !(
      data.repos.includes(data.primaryRepo) ||
      (data.repos.length === 0 && data.primaryRepo === '')
    ) ||
    (data.oauthTarget !== undefined && !['git', 'jira'].includes(data.oauthTarget)) ||
    (data.jiraProject !== undefined &&
      (!data.jiraProject ||
        typeof data.jiraProject.key !== 'string' ||
        typeof data.jiraProject.name !== 'string' ||
        !['id', 'displayKey', 'projectTypeKey'].every(
          (key) =>
            data.jiraProject?.[key as keyof ExternalProject] === undefined ||
            typeof data.jiraProject[key as keyof ExternalProject] === 'string',
        ))) ||
    !['name', 'description', 'workflowId', 'environmentId'].every(
      (key) => typeof data[key as keyof CreateSpaceDraft] === 'string',
    ) ||
    (data.instance !== undefined && typeof data.instance !== 'string') ||
    !['delegationConfirmed', 'issueIntegrationEnabled', 'enableAzureBoards'].every(
      (key) => typeof data[key as keyof CreateSpaceDraft] === 'boolean',
    ) ||
    !(
      (data.provider !== 'codecommit' && data.authType === `${data.provider}-oauth`) ||
      (data.provider === 'github' && data.authType === 'github-app') ||
      (data.provider === 'gitlab' && data.authType === 'gitlab-platform') ||
      (data.provider === 'codecommit' && data.authType === 'codecommit-role')
    )
  )
    return false;
  return true;
}

// Persist only the form choices needed to resume. In particular, the authorization
// destination is a routing enum reconstructed from literals, never an OAuth token
// or a provider response. Extra runtime fields must not enter browser storage.
function formChoices(data: CreateSpaceDraft): CreateSpaceDraft {
  return {
    oauthTarget:
      data.oauthTarget === 'git' ? 'git' : data.oauthTarget === 'jira' ? 'jira' : undefined,
    provider: data.provider,
    instance: data.instance,
    repos: [...data.repos],
    primaryRepo: data.primaryRepo,
    name: data.name,
    description: data.description,
    authType: data.authType,
    delegationConfirmed: data.delegationConfirmed,
    issueIntegrationEnabled: data.issueIntegrationEnabled,
    enableAzureBoards: data.enableAzureBoards,
    workflowId: data.workflowId,
    environmentId: data.environmentId,
    jiraProject: data.jiraProject
      ? {
          key: data.jiraProject.key,
          name: data.jiraProject.name,
          id: data.jiraProject.id,
          displayKey: data.jiraProject.displayKey,
          projectTypeKey: data.jiraProject.projectTypeKey,
        }
      : undefined,
  };
}

export function readCreateSpaceDraft(): CreateSpaceDraft | null {
  const data = loadPersisted<unknown>(KEY)?.data;
  return isCreateSpaceDraft(data) ? formChoices(data) : null;
}

export function saveCreateSpaceDraft(data: CreateSpaceDraft): void {
  if (!isCreateSpaceDraft(data)) throw new Error('Could not save invalid space choices.');
  const choices = formChoices(data);
  persist(KEY, { data: choices, fetchedAt: Date.now() });
  if (JSON.stringify(readCreateSpaceDraft()) !== JSON.stringify(choices))
    throw new Error(
      'Could not save your space choices. Allow session storage before connecting your account.',
    );
}

export const clearCreateSpaceDraft = () => removePersisted(KEY);
