import { buildResponse } from '../response.js';
import { PlatformError } from './contracts.js';

export function authenticatedHttp({ identity, origin, handle, log = console }) {
  const allowed = new URL(origin);
  if (allowed.protocol !== 'https:' || allowed.origin !== origin)
    throw new PlatformError('ORIGIN_REQUIRED', 'Configure one exact HTTPS dashboard origin', 503);
  return async (request) => {
    const reply = (status, body) => {
      const result = buildResponse({ headers: { origin } })(status, body, {
        'Access-Control-Allow-Origin': origin,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Origin',
        ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
      });
      return { status, headers: result.headers, ...(status === 204 ? {} : { body: result.body }) };
    };
    try {
      const requestedOrigin = request.headers.get('origin');
      if (requestedOrigin && requestedOrigin !== origin)
        throw new PlatformError('ORIGIN_FORBIDDEN', 'Use the configured application origin', 403);
      if (request.method === 'OPTIONS') return reply(204, null);
      const authorization = request.headers.get('authorization') ?? '';
      if (!/^Bearer \S+$/.test(authorization))
        throw new PlatformError('UNAUTHENTICATED', 'An application access token is required', 401);
      const user = await identity.validateAccessToken(authorization.slice(7));
      const result = await handle(request, user);
      if (result.binary) {
        const { bytes, mimeType, filename } = result.binary;
        if (
          !(bytes instanceof Uint8Array) ||
          typeof mimeType !== 'string' ||
          typeof filename !== 'string'
        )
          throw new PlatformError('INVALID_BINARY_RESPONSE', 'File response is unavailable', 503);
        const encodedName = encodeURIComponent(filename).replace(
          /['()*]/g,
          (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        );
        return {
          status: result.status,
          body: bytes,
          headers: {
            ...reply(result.status, null).headers,
            'Content-Type': mimeType,
            'Content-Length': String(bytes.length),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
            'Content-Security-Policy': "sandbox; default-src 'none'",
          },
        };
      }
      return reply(result.status, result.body);
    } catch (error) {
      if (!(error instanceof PlatformError)) {
        log.error('Platform API request failed', {
          code: typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR',
        });
        return reply(503, { error: 'Platform service unavailable', code: 'PLATFORM_UNAVAILABLE' });
      }
      return reply(error.statusCode, { error: error.message, code: error.code });
    }
  };
}

export async function readHttpJson(request, maxBytes = 32768) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? ''))
    throw new PlatformError('JSON_REQUIRED', 'Use application/json', 415);
  if (!request.body) throw new PlatformError('INVALID_JSON', 'A JSON body is required');
  const bytes = await readHttpBytes(request, maxBytes);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new PlatformError('INVALID_JSON', 'Expected a UTF-8 JSON object');
  }
}

export async function readHttpBytes(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) throw new PlatformError('BODY_REQUIRED', 'A request body is required');
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new PlatformError(
          'REQUEST_TOO_LARGE',
          'The request body exceeds the supported limit',
          413,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
