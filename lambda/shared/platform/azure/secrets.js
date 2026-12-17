import { SecretClient } from '@azure/keyvault-secrets';
import { PlatformError } from '../contracts.js';

export function createAzureSecretStore({ vaultUrl, credential, client }) {
  const url = new URL(vaultUrl);
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.vault.azure.net') ||
    url.pathname !== '/' ||
    url.search ||
    url.username ||
    url.password
  )
    throw new PlatformError(
      'SECRET_CONFIGURATION_REQUIRED',
      'An explicit Azure Key Vault HTTPS endpoint is required',
    );
  if (!client && !credential)
    throw new PlatformError(
      'SECRET_CONFIGURATION_REQUIRED',
      'An explicit service identity is required',
    );
  const vault =
    client ?? new SecretClient(vaultUrl, credential, { retryOptions: { maxRetries: 0 } });
  return Object.freeze({
    async discard({ name, version }) {
      if (!/^[a-zA-Z0-9-]{1,127}$/.test(name ?? '') || !/^[a-f0-9]{32}$/.test(version ?? ''))
        throw new PlatformError(
          'SECRET_VERSION_REQUIRED',
          'A pinned secret version is required for revocation',
        );
      await vault.updateSecretProperties(name, version, { enabled: false });
    },
    async put(name, value, { expiresAt } = {}) {
      if (
        !/^[a-zA-Z0-9-]{1,127}$/.test(name ?? '') ||
        typeof value !== 'string' ||
        !value ||
        Buffer.byteLength(value) > 25000 ||
        (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()))
      )
        throw new PlatformError('INVALID_SECRET', 'Invalid versioned secret input');
      const result = await vault.setSecret(
        name,
        value,
        expiresAt ? { expiresOn: new Date(expiresAt) } : {},
      );
      if (!/^[a-f0-9]{32}$/.test(result.properties?.version ?? ''))
        throw new PlatformError(
          'SECRET_VERSION_MISSING',
          'Key Vault did not return a pinned secret version',
          502,
        );
      return { name, version: result.properties.version };
    },
    async get({ name, version }) {
      if (!/^[a-zA-Z0-9-]{1,127}$/.test(name ?? '') || !/^[a-f0-9]{32}$/.test(version ?? ''))
        throw new PlatformError(
          'SECRET_VERSION_REQUIRED',
          'Only explicit versioned Key Vault references are accepted',
        );
      const result = await vault.getSecret(name, { version });
      if (
        result.properties?.version !== version ||
        result.properties?.enabled === false ||
        (result.properties?.expiresOn && result.properties.expiresOn.getTime() <= Date.now()) ||
        (result.properties?.notBefore && result.properties.notBefore.getTime() > Date.now()) ||
        typeof result.value !== 'string'
      )
        throw new PlatformError(
          'SECRET_UNAVAILABLE',
          'The selected secret version is unavailable',
          403,
        );
      return result.value;
    },
  });
}
