import { createStoreGateway } from '../engine-data/store-gateway.js';
import { createNamespaceDispatch } from '../engine-data/gateway-common.js';
import { verifyGatewayGrant } from '../gateway-grant.js';
import { createPostgresGraphGateway } from './postgres/engine-graph.js';
import { createPostgresCatalogGateway } from './postgres/engine-catalog.js';
import { readHttpJson } from './http.js';
import { PlatformError, requireFields } from './contracts.js';

/**
 * Worker endpoint, authenticated by the existing scoped capability grant.
 * It neither accepts an Entra user token as a grant nor issues new grants.
 */
export function createEngineDataHttp({
  execution,
  knowledge,
  library,
  discussions,
  publicKeyFor,
  isRetired,
  audit = () => {},
}) {
  if (typeof publicKeyFor !== 'function' || typeof isRetired !== 'function' || !execution)
    throw new PlatformError(
      'ENGINE_DATA_CONFIGURATION_REQUIRED',
      'Trusted verification keys and live retirement checks are required',
      503,
    );
  const verifyGrant = (token) => verifyGatewayGrant(token, { publicKeyFor, isRetired });
  const gateway = createNamespaceDispatch(
    {
      'store.': createStoreGateway({
        verifyGrant,
        createStore: () => execution,
        atomicStageWrites: true,
        audit,
        env: { RUNTIME_MCP_CREDENTIALS: 'gateway_only' },
      }),
      ...(knowledge
        ? {
            'graph.': createPostgresGraphGateway({
              execution,
              knowledge,
              discussions,
              verifyGrant,
              audit,
            }),
          }
        : {}),
      ...(library
        ? { 'catalog.': createPostgresCatalogGateway({ verifyGrant, library, audit }) }
        : {}),
    },
    { audit },
  );
  return async (request) => {
    const response = (status, body) => ({
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
      body: JSON.stringify(body),
    });
    if (request.method !== 'POST') return response(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    try {
      const event = await readHttpJson(request, 5 * 1024 * 1024);
      requireFields(event, ['op', 'args', 'grant']);
      return response(200, await gateway(event));
    } catch (error) {
      return error instanceof PlatformError
        ? response(error.statusCode, {
            error: { name: error.name, code: error.code, message: error.message },
          })
        : response(503, {
            error: {
              name: 'EngineDataError',
              code: 'ENGINE_DATA_UNAVAILABLE',
              message: 'Engine data request failed',
            },
          });
    }
  };
}

export const createEngineStoreHttp = createEngineDataHttp;
