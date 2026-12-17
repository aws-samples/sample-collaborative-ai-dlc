import { app } from '@azure/functions';
import { ManagedIdentityCredential } from '@azure/identity';
import { createDatabase, verifyDatabase } from '../shared/platform/postgres/database.js';
import { createIdentityRepository } from '../shared/platform/postgres/membership.js';
import { createCopilotAuthorizationRepository } from '../shared/platform/postgres/copilot-authorizations.js';
import { createAzureSecretStore } from '../shared/platform/azure/secrets.js';
import { createEntraIdentity } from '../shared/platform/azure/identity.js';
import { createCopilotAuthorization } from '../shared/platform/copilot-authorization.js';
import { createCopilotBrokerApi } from './http.js';

const required = (name) => {
  if (!process.env[name]) throw new Error(`${name} is required for the Azure consent broker`);
  return process.env[name];
};
if (required('PLATFORM_PROVIDER') !== 'azure')
  throw new Error('The Azure broker requires explicit azure selection');
const credential = new ManagedIdentityCredential({ clientId: required('AZURE_BROKER_CLIENT_ID') });
const pool = createDatabase({
  provider: 'azure',
  connectionString: required('AZURE_POSTGRES_URL'),
  ssl: { rejectUnauthorized: true },
  password: async () =>
    (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
});
try {
  await verifyDatabase(pool);
  const identity = createEntraIdentity({
    tenantId: required('ENTRA_TENANT_ID'),
    audience: required('ENTRA_API_AUDIENCE'),
    requiredScope: required('ENTRA_API_SCOPE'),
    adminRole: required('ENTRA_PLATFORM_ADMIN_ROLE'),
    identities: createIdentityRepository(pool),
  });
  const authorization = createCopilotAuthorization({
    clientId: required('COPILOT_OAUTH_CLIENT_ID'),
    clientSecretReference: {
      name: required('COPILOT_OAUTH_SECRET_NAME'),
      version: required('COPILOT_OAUTH_SECRET_VERSION'),
    },
    redirectUri: required('COPILOT_OAUTH_REDIRECT_URI'),
    repository: createCopilotAuthorizationRepository(pool),
    secrets: createAzureSecretStore({ vaultUrl: required('AZURE_KEY_VAULT_URL'), credential }),
  });
  app.http('copilot-consent', {
    route: 'agent-auth/copilot/{*operation}',
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    authLevel: 'anonymous',
    handler: createCopilotBrokerApi({
      identity,
      authorization,
      origin: required('APPLICATION_ORIGIN'),
    }),
  });
  app.hook.appTerminate(() => pool.end());
} catch (error) {
  await pool.end();
  throw error;
}
