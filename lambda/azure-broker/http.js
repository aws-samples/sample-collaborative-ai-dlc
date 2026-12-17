import { authenticatedHttp, readHttpJson } from '../shared/platform/http.js';
import { PlatformError, requireFields } from '../shared/platform/contracts.js';

export function createCopilotBrokerApi({ identity, authorization, origin, log = console }) {
  return authenticatedHttp({
    identity,
    origin,
    log,
    handle: async (request, user) => {
      const route = new URL(request.url).pathname.replace(/^\/api(?=\/|$)/, '');
      const base = '/agent-auth/copilot';
      if (request.method === 'GET' && route === `${base}/status`)
        return { status: 200, body: await authorization.status(user.userId) };
      if (request.method === 'POST' && route === `${base}/authorize`) {
        requireFields(await readHttpJson(request), []);
        return { status: 200, body: await authorization.begin(user.userId) };
      }
      if (request.method === 'POST' && route === `${base}/callback`) {
        const body = await readHttpJson(request);
        requireFields(body, ['code', 'state']);
        await authorization.complete(user.userId, body);
        return { status: 200, body: await authorization.status(user.userId) };
      }
      if (request.method === 'DELETE' && route === `${base}/connection`) {
        const body = await readHttpJson(request);
        requireFields(body, ['revision']);
        if (!Number.isSafeInteger(body.revision) || body.revision < 0)
          throw new PlatformError(
            'REVISION_REQUIRED',
            'The current connection revision is required',
          );
        await authorization.revoke(user.userId, body.revision);
        return { status: 200, body: await authorization.status(user.userId) };
      }
      throw new PlatformError(
        'COPILOT_ROUTE_UNAVAILABLE',
        'Unsupported Copilot consent operation',
        404,
      );
    },
  });
}
