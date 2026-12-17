import { createRemoteJWKSet, jwtVerify } from 'jose';
import { PlatformError, requireIdentifier } from '../contracts.js';

const tenantPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function createEntraIdentity({
  tenantId,
  audience,
  requiredScope,
  adminRole,
  identities,
  keySet,
  roles,
}) {
  if (!tenantPattern.test(tenantId ?? '') || !identities?.resolve)
    throw new PlatformError(
      'IDENTITY_CONFIGURATION_REQUIRED',
      'Entra requires an explicit tenant and application identity repository',
    );
  for (const [name, value] of Object.entries({ audience, requiredScope, adminRole }))
    requireIdentifier(value, name);
  if (audience === '00000003-0000-0000-c000-000000000000')
    throw new PlatformError(
      'API_AUDIENCE_REQUIRED',
      'Microsoft Graph is not this application API audience',
    );
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  const keys =
    keySet ??
    createRemoteJWKSet(
      new URL(`https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`),
      { timeoutDuration: 5000, cooldownDuration: 30_000 },
    );
  return Object.freeze({
    provider: 'entra-workforce',
    platformAdminRole: adminRole,
    async validateAccessToken(token) {
      let payload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer,
          audience,
          algorithms: ['RS256'],
          requiredClaims: ['exp', 'iat', 'sub', 'tid', 'ver', 'scp'],
        }));
      } catch (error) {
        if (
          error?.code?.startsWith('ERR_JWT') ||
          error?.code?.startsWith('ERR_JWS') ||
          error?.code === 'ERR_JWKS_NO_MATCHING_KEY'
        )
          throw new PlatformError(
            'INVALID_ACCESS_TOKEN',
            'A valid application API access token is required',
            401,
          );
        throw error;
      }
      if (
        payload.tid !== tenantId ||
        payload.ver !== '2.0' ||
        typeof payload.scp !== 'string' ||
        !payload.scp.split(' ').includes(requiredScope)
      )
        throw new PlatformError(
          'INVALID_ACCESS_TOKEN',
          'Token tenant, version or API scope is not accepted',
          401,
        );
      const userId = await identities.resolve({
        issuer,
        subject: requireIdentifier(payload.sub, 'subject'),
        issuedAt: payload.iat,
        profile: {
          displayName: typeof payload.name === 'string' ? payload.name : '',
          email: typeof payload.email === 'string' ? payload.email : '',
        },
      });
      const claimsStore = roles ?? (identities.recordClaims ? identities : null);
      if (claimsStore)
        await claimsStore.recordClaims({
          userId,
          issuer,
          issuedAt: payload.iat,
          roles: payload.roles ?? [],
        });
      return Object.freeze({
        userId,
        issuer,
        subject: payload.sub,
        expiresAt: payload.exp,
        groups: Object.freeze(
          Array.isArray(payload.roles) && payload.roles.includes(adminRole)
            ? ['platform-admin']
            : [],
        ),
        displayName: typeof payload.name === 'string' ? payload.name : undefined,
      });
    },
  });
}
