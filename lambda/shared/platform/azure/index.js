import { ManagedIdentityCredential } from '@azure/identity';
import { createPostgresPlatform } from '../postgres/index.js';
import { createEntraIdentity } from './identity.js';
import { createAzureBlobStore } from './blob.js';
import { createAzureRealtimePublisher } from './realtime.js';
import { createAzureSecretStore } from './secrets.js';
import { createCollaborationAccess } from '../collaboration.js';
import { PlatformError } from '../contracts.js';

export async function createAzurePlatform({
  identity,
  blobs,
  realtime,
  collaboration,
  businessRoleMappings,
  managedIdentityClientId,
  credential,
  ...options
}) {
  if (!identity || !managedIdentityClientId)
    throw new PlatformError(
      'AZURE_CONFIGURATION_REQUIRED',
      'Explicit workforce identity and managed identity configuration are required',
    );
  const serviceIdentity =
    credential ?? new ManagedIdentityCredential({ clientId: managedIdentityClientId });
  const blobStore = blobs
    ? createAzureBlobStore({ ...blobs, credential: serviceIdentity })
    : undefined;
  const platform = await createPostgresPlatform({
    ...options,
    provider: 'azure',
    blobs: blobStore,
    businessRoles:
      businessRoleMappings === undefined
        ? undefined
        : {
            issuer: `https://login.microsoftonline.com/${identity.tenantId}/v2.0`,
            mappings: businessRoleMappings,
          },
    database: options.database
      ? {
          ...options.database,
          password: async () =>
            (await serviceIdentity.getToken('https://ossrdbms-aad.database.windows.net/.default'))
              .token,
        }
      : undefined,
  });
  try {
    const auth = createEntraIdentity({
      ...identity,
      identities: platform.identities,
      roles: platform.roles,
    });
    const publisher = realtime
      ? createAzureRealtimePublisher({
          ...realtime,
          credential: serviceIdentity,
          audience: platform.membership.realtimeAudience,
        })
      : undefined;
    const collaborationAccess = collaboration
      ? createCollaborationAccess(platform, {
          secret: await createAzureSecretStore({
            vaultUrl: collaboration.vaultUrl,
            credential: serviceIdentity,
          }).get(collaboration.secret),
        })
      : undefined;
    return Object.freeze({
      ...platform,
      identity: auth,
      blobs: blobStore,
      realtime: publisher,
      collaboration: collaborationAccess,
      capabilities: Object.freeze([
        ...platform.capabilities,
        'identity.entra-workforce-v1',
        ...(publisher ? ['realtime.web-pubsub-v1'] : []),
        ...(collaborationAccess ? ['collaboration.business-drafts-v1'] : []),
      ]),
    });
  } catch (error) {
    await platform.close();
    throw error;
  }
}
