import { PlatformError } from '../shared/platform/contracts.js';
import { authenticatedHttp } from '../shared/platform/http.js';
import { createApplicationHttp } from '../shared/platform/application-http.js';

/**
 * Only migrated routes are registered. Missing platform domains fail explicitly;
 * this host must not return an empty/success-shaped dashboard or start a run.
 */
export function createAzureApi({ platform, origin, log = console }) {
  const application = createApplicationHttp({ platform });
  return authenticatedHttp({
    identity: platform.identity,
    origin,
    log,
    handle: async (request, user) => {
      const response = (status, body) => ({ status, body });
      const route = new URL(request.url).pathname.replace(/^\/api(?=\/|$)/, '');
      if (request.method === 'GET' && route === '/auth/me')
        return response(200, {
          userId: user.userId,
          username: user.subject,
          displayName: user.displayName || user.subject,
          groups: user.groups,
          identitySource: 'sso',
          identityProvider: 'Microsoft Entra ID',
        });
      if (request.method === 'GET' && route === '/platform/capabilities')
        return response(200, {
          provider: 'azure',
          release: 'foundation',
          capabilities: platform.capabilities,
          executionEnabled: false,
          cloudQualified: false,
        });
      const handled = await application(request, user, route);
      if (handled) return handled;
      throw new PlatformError(
        'AZURE_ROUTE_UNAVAILABLE',
        'This route has not passed Azure platform conformance. No AWS fallback or execution was attempted.',
        501,
      );
    },
  });
}
