import { createCollaborationAccess } from '../shared/platform/collaboration.js';
import { createCollaborationServer, validateOwnerAddress } from './service.js';
import { ClusterCoordinator } from './cluster.js';

/** Reuse the production Yjs protocol, ownership transfer and persistence code. */
export function createPlatformCollaborationServer({
  platform,
  store,
  secret,
  config,
  id,
  address,
  logger = console,
  allowLoopback = false,
}) {
  if (!platform.identity || !store || !config.clusterEnabled)
    throw new Error('Identity, persistent storage and clustered ownership are required');
  if (!allowLoopback) validateOwnerAddress(address);
  const access = createCollaborationAccess(platform, { secret });
  const cluster = new ClusterCoordinator({ store, id, address, logger });
  return createCollaborationServer({
    config,
    cluster,
    logger,
    allowLoopback,
    secret,
    enforceScope: true,
    verifyJwt: async (token) => {
      const user = await platform.identity.validateAccessToken(token);
      return { sub: user.userId, exp: user.expiresAt };
    },
    authorize: access.lookup,
    authorizeMessage: access.lookup,
    // Direct database authorization must observe canonical run/role changes on
    // every frame; the AWS Lambda permission-cache default remains unchanged.
    stagePermissionCacheMs: 0,
    authorizeOutbound: true,
  });
}
