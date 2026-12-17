import { EngineDataError } from './engine-data-client.js';

/**
 * The existing remote store/graph/catalog facades accept this `invoke` seam.
 * No ambiguous HTTP failure is retried, including for mutations.
 */
export function createHttpEngineDataInvoke({
  endpoint,
  fetcher = fetch,
  allowLoopbackHttp = false,
  timeoutMs = 30_000,
  maxBytes = 6 * 1024 * 1024,
}) {
  const url = new URL(endpoint);
  const local =
    allowLoopbackHttp &&
    url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !local) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  )
    throw new EngineDataError('A fixed HTTPS engine-data endpoint and valid limits are required', {
      code: 'ENGINE_DATA_MISCONFIGURED',
    });
  return async (event) => {
    const body = JSON.stringify(event);
    if (Buffer.byteLength(body) > maxBytes)
      throw new EngineDataError('Engine data request exceeds its byte limit', {
        code: 'ENGINE_DATA_REQUEST_TOO_LARGE',
      });
    let response;
    try {
      response = await fetcher(url.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new EngineDataError(
        'Engine data transport failed; the mutation outcome may be unknown and was not retried',
        { code: 'ENGINE_DATA_OUTCOME_UNKNOWN' },
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new EngineDataError(
        `Engine data HTTP request failed (${response.status}); no retry was attempted`,
        { code: 'ENGINE_DATA_HTTP_ERROR' },
      );
    }
    const reader = response.body?.getReader();
    if (!reader)
      throw new EngineDataError('Engine data returned an empty response', {
        code: 'ENGINE_DATA_BAD_RESPONSE',
      });
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel();
          throw new EngineDataError('Engine data response exceeds its byte limit', {
            code: 'ENGINE_DATA_RESPONSE_TOO_LARGE',
          });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw new EngineDataError('Engine data returned unreadable JSON', {
        code: 'ENGINE_DATA_BAD_RESPONSE',
      });
    }
  };
}
