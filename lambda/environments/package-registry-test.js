// Runs the connection test of package registries in the core agent runtime,
// the network every agent build uses. One runtime invocation tests up to the
// per-environment limit of registries in parallel.
//
// A registry that fails the test and a test that could not run are different
// results: the second is `not_run` with a reason and changes no status.

import { InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import {
  MAX_REGISTRIES_PER_ENVIRONMENT,
  NOT_RUN_REASON,
  TEST_CATEGORY,
  registryHost,
} from '../shared/package-registries.js';
import { runtimeSdkInput } from '../shared/runtime-target.js';
import { withDisposableSession } from '../shared/runtime-session.js';

// Below the 29 s limit of the API, so the caller always gets a result.
export const REGISTRY_TEST_TIMEOUT_MS = 25_000;

const CATEGORIES = new Set(Object.values(TEST_CATEGORY));

const notRun = (reason) => ({ category: TEST_CATEGORY.NOT_RUN, reason });

// The container answers an unregistered command with HTTP 400, which AgentCore
// raises as RuntimeClientError; local transports return the body instead.
const isUnknownCommand = (error) =>
  (error?.name === 'RuntimeClientError' && /\(400\)/.test(String(error?.message ?? ''))) ||
  /^unknown command/i.test(String(error?.message ?? ''));

const isTimeout = (error) =>
  error?.name === 'AbortError' ||
  error?.name === 'TimeoutError' ||
  error?.code === 'ABORT_ERR' ||
  error?.code === 'ETIMEDOUT';

const runtimeEntry = ({ key, family, url, auth, secret, caPem }) => {
  const kind = auth?.kind ?? 'none';
  return {
    key,
    family,
    url,
    auth: {
      kind,
      ...(kind === 'basic' ? { username: auth.username ?? '', password: secret ?? '' } : {}),
      ...(kind === 'token' ? { token: secret ?? '' } : {}),
    },
    caPem: caPem ?? null,
  };
};

/**
 * `testRegistries(entries, { actor })` with entries
 * `{ key, name, family, url, auth: { kind, username }, secret, caPem }`
 * resolves to a Map from key to `{ category, reason?, redirectHost?, durationMs }`.
 * It never throws and never returns or logs a secret.
 */
export const createRegistryTester = ({
  runtimeClient,
  runtimeArn = () => process.env.CORE_RUNTIME_ARN || '',
  logger,
  timeoutMs = REGISTRY_TEST_TIMEOUT_MS,
  now = Date.now,
} = {}) => {
  const invoke = async (entries) => {
    const target = { agentRuntimeArn: runtimeArn() };
    if (!target.agentRuntimeArn || !runtimeClient) {
      return { failure: NOT_RUN_REASON.RUNTIME_UNAVAILABLE };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const text = await withDisposableSession(
        { client: runtimeClient, target, source: 'verify-registry' },
        async (runtimeSessionId) => {
          const answer = await runtimeClient.send(
            new InvokeAgentRuntimeCommand({
              ...runtimeSdkInput(target),
              runtimeSessionId,
              contentType: 'application/json',
              accept: 'application/json',
              payload: Buffer.from(
                JSON.stringify({
                  command: 'verify-registry',
                  registries: entries.map(runtimeEntry),
                }),
              ),
            }),
            { abortSignal: controller.signal },
          );
          return answer.response ? await answer.response.transformToString() : '';
        },
      );
      const parsed = text ? JSON.parse(text) : null;
      if (parsed?.ok === true && Array.isArray(parsed.results)) return { results: parsed.results };
      if (isUnknownCommand({ message: parsed?.error })) {
        return { failure: NOT_RUN_REASON.RUNTIME_TOO_OLD };
      }
      return { failure: NOT_RUN_REASON.RUNTIME_UNAVAILABLE, detail: parsed?.errorCode ?? null };
    } catch (error) {
      if (controller.signal.aborted || isTimeout(error)) {
        return { failure: NOT_RUN_REASON.TIMED_OUT };
      }
      if (isUnknownCommand(error)) return { failure: NOT_RUN_REASON.RUNTIME_TOO_OLD };
      return { failure: NOT_RUN_REASON.RUNTIME_UNAVAILABLE, detail: error?.name ?? 'Error' };
    } finally {
      clearTimeout(timer);
    }
  };

  const testRegistries = async (entries = [], { actor = 'unknown' } = {}) => {
    const outcome = new Map();
    if (entries.length === 0) return outcome;
    if (entries.length > MAX_REGISTRIES_PER_ENVIRONMENT) {
      throw new Error(`At most ${MAX_REGISTRIES_PER_ENVIRONMENT} registries can be tested at once`);
    }
    const startedAt = now();
    const { results, failure, detail } = await invoke(entries);
    const byKey = new Map((results ?? []).map((result) => [result?.key, result]));
    for (const entry of entries) {
      const answer = byKey.get(entry.key);
      let result;
      if (failure) {
        result = { ...notRun(failure), durationMs: now() - startedAt };
      } else if (!answer || !CATEGORIES.has(answer.category)) {
        result = { ...notRun(NOT_RUN_REASON.RUNTIME_UNAVAILABLE), durationMs: now() - startedAt };
      } else {
        result = {
          category: answer.category,
          ...(typeof answer.redirectHost === 'string' ? { redirectHost: answer.redirectHost } : {}),
          durationMs: Number(answer.durationMs) || 0,
        };
      }
      outcome.set(entry.key, result);
      // One audit entry per test: who, which definition, which host, the result.
      logger?.info('Package registry connection test', {
        registryName: entry.name,
        registryHost: registryHost(entry.url),
        category: result.category,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(failure && detail ? { detail } : {}),
        durationMs: result.durationMs,
        actor,
      });
    }
    return outcome;
  };

  return { testRegistries };
};
