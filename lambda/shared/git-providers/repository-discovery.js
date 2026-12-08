import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from './errors.js';

export const DISCOVERY_DEADLINE_MS = 20_000;
export const DISCOVERY_UPSTREAM_MS = 5_000;
export const DISCOVERY_MAX_CALLS = 12;
const timeoutError = () =>
  new ProviderError(504, 'Repository discovery timed out; retry this page', { reconnect: false });

// A cursor is a position, never an authority. Every request resolves the current
// connection again. Only adapter-validated values may become path/query parts.
export function repositoryCursor(ctx, provider, { cursor, search } = {}, initial, valid) {
  const scope = createHash('sha256')
    .update(JSON.stringify([provider, ctx.discoveryScope, ctx.instance, search?.trim() || '']))
    .digest('base64url');
  let state = initial;
  if (cursor !== undefined && cursor !== null) {
    try {
      if (typeof cursor !== 'string' || cursor.length > 8192 || !/^[\w-]+$/.test(cursor))
        throw new Error();
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (decoded.v !== 1 || decoded.scope !== scope || !valid(decoded.state)) throw new Error();
      state = decoded.state;
    } catch {
      throw new ProviderError(400, 'Invalid repository cursor; restart discovery');
    }
  }
  return {
    state,
    result: (repos, next) => ({
      repos,
      nextCursor:
        next === null
          ? null
          : Buffer.from(JSON.stringify({ v: 1, scope, state: next })).toString('base64url'),
    }),
  };
}

export const pageNumber = (value) => Number.isSafeInteger(value) && value > 0;
export const offsetNumber = (value) => Number.isSafeInteger(value) && value >= 0;
export const nativeToken = (value) =>
  value === null || (typeof value === 'string' && value.length > 0 && value.length <= 2048);

export function checkContinuation(next, previous) {
  if (!nativeToken(next) || (next !== null && next === previous))
    throw new ProviderError(502, 'Invalid or repeated provider continuation');
  return next;
}

// Refresh once per rejected token, including delayed 401s after replacement.
// Keep a rejected promise too: single-use refresh credentials cannot be retried.
export function refreshFor(ctx, rejectedToken) {
  if (ctx.token !== rejectedToken) return Promise.resolve(ctx.token);
  if (ctx.refreshing?.from !== rejectedToken) {
    ctx.refreshing = {
      from: rejectedToken,
      promise: Promise.resolve()
        .then(() => ctx.onRefresh())
        .then((token) => {
          ctx.token = token;
          return token;
        }),
    };
  }
  return ctx.refreshing.promise;
}

// The total deadline covers credential resolution, refresh, response bodies and
// SDK probes as well as HTTP calls. Retries are for read throttling only; token
// exchanges (POST) must not be replayed by this transport.
export async function withRepositoryDiscovery(
  operation,
  {
    fetchImpl = globalThis.fetch,
    now = Date.now,
    sleep = delay,
    deadlineMs = DISCOVERY_DEADLINE_MS,
    upstreamMs = DISCOVERY_UPSTREAM_MS,
    maxCalls = DISCOVERY_MAX_CALLS,
    githubOrigin = 'https://api.github.com',
  } = {},
) {
  const controller = new AbortController();
  const deadline = now() + deadlineMs;
  let calls = 0;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError());
    }, deadlineMs);
  });
  const boundedFetch = async (url, options = {}) => {
    for (let attempt = 0; ; attempt++) {
      if (controller.signal.aborted || now() >= deadline) throw timeoutError();
      if (++calls > maxCalls)
        throw new ProviderError(503, 'Repository discovery retry budget exhausted', {
          reconnect: false,
        });
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(Math.min(upstreamMs, Math.max(1, deadline - now()))),
        ...(options.signal ? [options.signal] : []),
      ]);
      let res;
      try {
        res = await fetchImpl(url, { redirect: 'error', ...options, signal });
      } catch (error) {
        if (signal.aborted) throw timeoutError();
        throw error;
      }
      const retryAfter = res.headers?.get?.('retry-after');
      // GitHub also uses 403 for rate limits. Keep these out of the frontend's
      // permission-denied cache eviction and OAuth reconnect flow.
      const rateLimit403 =
        res.status === 403 &&
        new URL(url).origin === githubOrigin &&
        (res.headers?.get?.('x-ratelimit-remaining') === '0' || retryAfter != null);
      const seconds = retryAfter === null || retryAfter === undefined ? 1 : Number(retryAfter);
      if (
        (res.status !== 429 && !rateLimit403) ||
        (options.method && options.method !== 'GET') ||
        attempt > 0 ||
        !Number.isFinite(seconds) ||
        seconds < 0 ||
        seconds > 1 ||
        now() + seconds * 1000 >= deadline
      ) {
        if (rateLimit403)
          throw new ProviderError(429, 'GitHub rate limit reached; retry this page', {
            reconnect: false,
          });
        return res;
      }
      await res.body?.cancel();
      await sleep(seconds * 1000, undefined, { signal: controller.signal });
    }
  };
  try {
    return await Promise.race([
      timeout,
      operation({ fetchImpl: boundedFetch, signal: controller.signal, discovery: true }),
    ]);
  } catch (error) {
    if (controller.signal.aborted || ['AbortError', 'TimeoutError'].includes(error?.name))
      throw timeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function discoveryJson(response, field) {
  if (!response.ok)
    throw new ProviderError(
      response.status,
      `Repository discovery failed (HTTP ${response.status})`,
      {
        reconnect: [401, 403].includes(response.status),
      },
    );
  const data = await response.json();
  if (!Array.isArray(field ? data?.[field] : data))
    throw new ProviderError(502, 'Invalid repository discovery response');
  return data;
}
