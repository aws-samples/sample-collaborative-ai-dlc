import { ProviderError } from './errors.js';
import { azureJson, azureRows, getRepository } from './azure-devops.js';
import { parseAzureRepo } from './azure-devops-repo.js';

export const isAzureGuid = (value) =>
  typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);

export const parseAzureBoardsProject = (key) => {
  const [organization, projectId, extra] = typeof key === 'string' ? key.split('/') : [];
  if (
    extra !== undefined ||
    !/^[a-z0-9][a-z0-9-]{0,49}$/i.test(organization ?? '') ||
    !isAzureGuid(projectId)
  ) {
    throw new ProviderError(400, 'Invalid Azure Boards project', {
      code: 'INVALID_BOARDS_PROJECT',
    });
  }
  return [organization.toLowerCase(), projectId.toLowerCase()];
};

export const azureProjectUrl = ({ organization, projectId }) =>
  `https://dev.azure.com/${organization}/${projectId}`;

const boardsError = (status, code, message) =>
  new ProviderError(status, message, { code, scope: 'operation' });

export async function azureBoardsProject(ctx, repo, expectedKey) {
  const [org] = parseAzureRepo(repo);
  const organization = org.toLowerCase();
  const expected = expectedKey ? parseAzureBoardsProject(expectedKey).join('/') : null;
  const { project, isDisabled } = await getRepository(ctx, repo).catch((err) => {
    if (err.status !== 404) throw err;
    throw boardsError(404, 'BOARDS_REPOSITORY_UNAVAILABLE', 'The Azure repository is unavailable');
  });
  if (isDisabled) {
    throw boardsError(404, 'BOARDS_REPOSITORY_UNAVAILABLE', 'The Azure repository is unavailable');
  }
  if (!isAzureGuid(project?.id) || typeof project.name !== 'string' || !project.name) {
    throw boardsError(502, 'INVALID_BOARDS_RESPONSE', 'Azure Repos returned no project identity');
  }
  const projectId = project.id.toLowerCase();
  const key = `${organization}/${projectId}`;
  if (expected && key !== expected) {
    throw boardsError(
      403,
      'BOARDS_PROJECT_MISMATCH',
      'The repository belongs to another Azure Boards project',
    );
  }
  return {
    key,
    name: `${organization}/${project.name}`,
    organization,
    projectId,
    projectName: project.name,
  };
}

export async function verifyAzureBoards(ctx, project) {
  const feature = 'ms.vss-work.agile';
  try {
    const { featureStates } = await azureJson(
      // Repository discovery already verified the token. A refusal from this
      // optional feature check should not force an OAuth refresh.
      { ...ctx, onRefresh: undefined },
      `https://dev.azure.com/${project.organization}/_apis/FeatureManagement/FeatureStatesQuery`,
      {
        method: 'POST',
        query: { 'api-version': '7.1-preview.1' },
        body: {
          featureIds: [feature],
          scopeValues: { project: project.projectId },
        },
      },
    );
    const state = featureStates?.[feature]?.state;
    if (state === 0 || String(state).toLowerCase() === 'disabled') {
      throw boardsError(409, 'BOARDS_DISABLED', 'Azure Boards is disabled for this project');
    }
    if (state == null) {
      throw boardsError(
        502,
        'INVALID_BOARDS_RESPONSE',
        'Azure DevOps returned no Boards feature state',
      );
    }
  } catch (err) {
    // Delegated connections can be refused by Feature Management even when
    // they can read work items. Verify access using the Work Item Tracking API.
    if (![401, 403].includes(err.status)) throw err;
  }
  try {
    azureRows(await azureJson(ctx, `${azureProjectUrl(project)}/_apis/wit/workitemtypes`));
  } catch (err) {
    if (![401, 403, 404].includes(err.status)) throw err;
    throw boardsError(
      403,
      'BOARDS_ACCESS_DENIED',
      'The repository connection cannot access Azure Boards',
    );
  }
  return { key: project.key, name: project.name };
}
