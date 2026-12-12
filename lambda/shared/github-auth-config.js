// Platform-level GitHub App identity configuration. OAuth and App credentials
// coexist; projects select their auth type when repository bindings are saved.
// Installation IDs are discovered per repository and never stored globally.

import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { Logger } from '@aws-lambda-powertools/logger';
import { createPrivateKey } from 'node:crypto';
import { githubAppSecretName } from './git-providers/github-instance.js';

const logger = new Logger({ persistentKeys: { component: 'github-auth-config' } });

const CONFIG_CACHE_TTL_MS = 60 * 1000;

let appConfigCache = null;
const instanceAppCache = new Map();

const clearGitHubAuthConfigCache = () => {
  appConfigCache = null;
  instanceAppCache.clear();
};

export const parseGitHubAppSecret = (value) => {
  try {
    const parsed = JSON.parse(value || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // JSON parser errors can include fragments of the secret.
  }
  throw Object.assign(new Error('GitHub App secret must contain a valid JSON object'), {
    code: 'APP_CONFIG_INCOMPLETE',
  });
};

// Single-line form fields can replace PEM newlines with spaces. Rewrap only
// the base64 body, then parse it so incomplete or non-RSA keys fail locally.
// OpenSSL exports may include metadata outside the PEM block; Node's signer
// accepted those existing keys, so do not anchor the match to the whole value.
export const normalizeGitHubAppPrivateKey = (value) => {
  try {
    const match = value
      .replace(/\\r\\n|\\n|\\r/g, '\n')
      .trim()
      .match(/-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----/);
    if (match) {
      const body = match[2].replace(/\s/g, '');
      const pem = `-----BEGIN ${match[1]}-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END ${match[1]}-----\n`;
      if (createPrivateKey(pem).asymmetricKeyType === 'rsa') return pem;
    }
  } catch {
    // Do not expose key material or parser details in errors or logs.
  }
  throw Object.assign(
    new Error(
      'GitHub App private key is invalid. Configure the complete, unencrypted RSA PEM file downloaded from the App settings.',
    ),
    { code: 'APP_PRIVATE_KEY_INVALID' },
  );
};

// GHES app identity and key are kept together in an operator-owned secret.
// Cache by the exact ARN so changing a host's configured secret takes effect.
export const getGitHubInstanceAppCredentials = async (secrets, instance) => {
  const secretId = githubAppSecretName(instance);
  const cached = instanceAppCache.get(secretId);
  if (cached && Date.now() - cached.fetchedAt < CONFIG_CACHE_TTL_MS) return cached.value;
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  const parsed = parseGitHubAppSecret(result.SecretString);
  if (!/^\d{1,32}$/.test(String(parsed.app_id ?? '')) || typeof parsed.private_key !== 'string') {
    throw Object.assign(new Error('GitHub App secret requires app_id and a PEM private_key'), {
      code: 'APP_CONFIG_INCOMPLETE',
    });
  }
  const value = {
    appId: String(parsed.app_id),
    privateKey: normalizeGitHubAppPrivateKey(parsed.private_key),
  };
  instanceAppCache.set(secretId, { value, fetchedAt: Date.now() });
  return value;
};

const getGitHubAppConfig = async (ssm, { secrets, instance } = {}) => {
  if (instance !== undefined) {
    const { appId } = await getGitHubInstanceAppCredentials(secrets, instance);
    return { appId };
  }
  if (appConfigCache && Date.now() - appConfigCache.fetchedAt < CONFIG_CACHE_TTL_MS) {
    return appConfigCache.value;
  }
  const paramName = process.env.GITHUB_APP_CONFIG_PARAM;
  const empty = { appId: null };
  if (!paramName) return empty;
  let value = empty;
  try {
    const param = await ssm.send(new GetParameterCommand({ Name: paramName }));
    const parsed = JSON.parse(param.Parameter?.Value || '{}');
    value = { appId: parsed.appId ? String(parsed.appId) : null };
  } catch (error) {
    logger.error('failed to read app config', error);
  }
  appConfigCache = { value, fetchedAt: Date.now() };
  return value;
};

const writeGitHubAppConfig = async (ssm, { appId }) => {
  const paramName = process.env.GITHUB_APP_CONFIG_PARAM;
  if (!paramName) throw new Error('GITHUB_APP_CONFIG_PARAM env var is required');
  await ssm.send(
    new PutParameterCommand({
      Name: paramName,
      Value: JSON.stringify({ appId: appId ? String(appId) : null }),
      Type: 'String',
      Overwrite: true,
    }),
  );
  clearGitHubAuthConfigCache();
};

export {
  CONFIG_CACHE_TTL_MS,
  getGitHubAppConfig,
  writeGitHubAppConfig,
  clearGitHubAuthConfigCache,
};

export default {
  CONFIG_CACHE_TTL_MS,
  getGitHubAppConfig,
  writeGitHubAppConfig,
  clearGitHubAuthConfigCache,
};
