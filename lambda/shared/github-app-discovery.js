import { withRepositoryDiscovery } from './git-providers/repository-discovery.js';
// GitHub App discovery routes for the create-space flow. The App path must
// work without any personal OAuth connection, so these routes authenticate
// with the platform App credentials (JWT → per-installation metadata-read
// tokens) instead of the caller's connection. Any authenticated user may call
// them: they reveal only which repositories the App is installed on — the same
// set the App-mode picker showed on the platform-wide-mode design — and the
// minted tokens never leave this lambda.

import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from './response.js';
import { getUserId } from './git-oauth.js';
import { getGitHubAppConfig } from './github-auth-config.js';
import {
  getInstallationReadToken,
  listAppInstallations,
  listAppInstallationsPage,
} from './git-token.js';
import githubProvider from './git-providers/github.js';
import { githubInstanceAppSecrets } from './git-providers/github-instance.js';

const ssm = new SSMClient({});
const secrets = new SecretsManagerClient({});
const logger = new Logger({ persistentKeys: { component: 'github-app-discovery' } });

const isAppConfigured = async (instance) => {
  const { appId } = await getGitHubAppConfig(ssm, { secrets, instance });
  return { appId, configured: Boolean(appId) };
};

// GET /github/app/status — { configured } so the create-space flow can offer
// the App path only when an admin has set the App up.
const appStatus = async (instance) => {
  try {
    return (await isAppConfigured(instance)).configured;
  } catch (error) {
    logger.warn('App configuration unavailable', { instance, cause: error.name });
    return false;
  }
};

const handleAppStatus = async (response, instance) => {
  const configured = await appStatus(instance);
  if (instance) return response(200, { configured });
  const entries = await Promise.all(
    Object.keys(githubInstanceAppSecrets()).map(async (host) => [host, await appStatus(host)]),
  );
  return response(200, {
    configured,
    ...(entries.length ? { instances: Object.fromEntries(entries) } : {}),
  });
};

// GET /github/app/repos — repositories across every installation of the App.
// Installation scoping IS the allowlist: only repos an admin granted the App
// appear here.
const handleAppRepos = async (response, event, discovery) => {
  const instance = event.queryStringParameters?.instance;
  const { appId, configured } = await isAppConfigured(instance);
  if (!configured) {
    return response(409, {
      error: 'GitHub App is not configured — set it up on the Admin page',
      code: 'APP_NOT_CONFIGURED',
    });
  }
  if (discovery) {
    const ctx = {
      ...discovery,
      instance,
      discoveryScope: [getUserId(event), appId],
      listInstallations: (page) =>
        listAppInstallationsPage({
          secrets,
          appId,
          instance,
          page,
          fetchImpl: discovery.fetchImpl,
        }),
      installationToken: (installationId) =>
        getInstallationReadToken({
          secrets,
          appId,
          installationId,
          instance,
          fetchImpl: discovery.fetchImpl,
        }),
    };
    return response(
      200,
      await githubProvider.listAppReposProgressive(ctx, {
        cursor: event.queryStringParameters?.cursor,
      }),
    );
  }
  const installations = await listAppInstallations({ secrets, appId, instance });
  const repoLists = await Promise.all(
    installations.map(async ({ installationId }) => {
      const token = await getInstallationReadToken({ secrets, appId, installationId, instance });
      return githubProvider.listInstallationRepos({ token, instance });
    }),
  );
  const seen = new Set();
  const repos = [];
  for (const repo of repoLists.flat()) {
    if (seen.has(repo.fullName)) continue;
    seen.add(repo.fullName);
    repos.push(repo);
  }
  repos.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return response(200, repos);
};

export const handleGitHubAppDiscovery = async (event) => {
  const response = buildResponse(event, { methods: 'GET,OPTIONS' });
  if (event.httpMethod === 'OPTIONS') return response(200, {});
  if (!getUserId(event)) return response(401, { error: 'Unauthorized' });
  if (event.httpMethod !== 'GET') return response(405, { error: 'Method not allowed' });

  try {
    const instance = event.queryStringParameters?.instance;
    if (event.path?.endsWith('/app/status')) return await handleAppStatus(response, instance);
    if (event.path?.endsWith('/app/repos')) {
      return await (event.queryStringParameters?.pagination === 'cursor'
        ? withRepositoryDiscovery((discovery) => handleAppRepos(response, event, discovery), {
            githubOrigin: instance ? `https://${instance}` : undefined,
          })
        : handleAppRepos(response, event));
    }
    return response(404, { error: 'Not found' });
  } catch (error) {
    if (error.code === 'APP_PRIVATE_KEY_INVALID') {
      return response(409, { error: error.message, code: error.code });
    }
    if (error.extra?.code === 'APP_CONFIG_INCOMPLETE' || error.code === 'APP_CONFIG_INCOMPLETE') {
      return response(409, { error: 'GitHub App is not configured', code: 'APP_NOT_CONFIGURED' });
    }
    logger.error('error', error);
    if (error.name === 'ProviderError')
      return response(error.status, { error: error.message, ...error.extra });
    return response(502, { error: 'GitHub App repository discovery failed' });
  }
};
