import { ManagedIdentityCredential } from '@azure/identity';
import { createDatabase } from '../shared/platform/postgres/database.js';
import { createAzurePlatform } from '../shared/platform/azure/index.js';
import { azurePlatformConfiguration } from '../shared/platform/azure/configuration.js';
import { createAzureSecretStore } from '../shared/platform/azure/secrets.js';
import { createPlatformCollaborationServer } from './platform-service.js';
import { PostgresStore } from './postgres-store.js';
import { readConfig } from './config.js';

if (!process.env.AZURE_YJS_CLIENT_ID) throw new Error('AZURE_YJS_CLIENT_ID is required');
const options = azurePlatformConfiguration({
  ...process.env,
  AZURE_CONTROL_CLIENT_ID: process.env.AZURE_YJS_CLIENT_ID,
});
const config = readConfig();
if (
  !options.collaboration ||
  !process.env.YJS_INSTANCE_ID ||
  !process.env.YJS_ADVERTISE_ADDRESS ||
  !process.env.YJS_BIND_HOST ||
  !config.clusterEnabled
)
  throw new Error(
    'Azure Yjs requires explicit identity, network, secret and persistent-cluster configuration',
  );
const credential = new ManagedIdentityCredential({ clientId: options.managedIdentityClientId });
const pool = createDatabase({
  ...options.database,
  provider: 'azure',
  password: async () =>
    (await credential.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
});
let service;
try {
  const platform = await createAzurePlatform({
    ...options,
    collaboration: undefined,
    pool,
    credential,
  });
  const secret = await createAzureSecretStore({
    vaultUrl: options.collaboration.vaultUrl,
    credential,
  }).get(options.collaboration.secret);
  service = createPlatformCollaborationServer({
    platform,
    config,
    secret,
    id: process.env.YJS_INSTANCE_ID,
    address: process.env.YJS_ADVERTISE_ADDRESS,
    store: new PostgresStore({ pool, blobs: platform.blobs }),
  });
  await service.listen();
} catch (error) {
  await pool.end();
  throw error;
}
console.info('Azure Yjs listening with persistent ownership', { port: config.port });
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    const deadline = setTimeout(() => process.exit(1), config.shutdownMs + 1000);
    deadline.unref();
    service
      .close()
      .then(() => pool.end())
      .then(
        () => process.exit(0),
        (error) => {
          console.error('Azure Yjs shutdown failed', { code: error.code ?? error.name });
          process.exit(1);
        },
      );
  });
