// verify-registry — test package registry connections INSIDE the agent runtime,
// so a platform administrator learns whether the agents' network reaches the
// registry before a definition is saved or selected. Stateless, like
// `verify-mcp`: no workspace, repository or execution data.
//
// The payload carries the credential under test; nothing here logs it and the
// result holds a category per registry, never a part of the registry's answer.

import {
  MAX_REGISTRIES_PER_ENVIRONMENT,
  REGISTRY_AUTH_KINDS,
  REGISTRY_FAMILIES,
  REGISTRY_CA_MAX_BYTES,
  REGISTRY_SECRET_MAX,
  normalizeRegistryUrl,
} from '../../shared/package-registries.js';
import { probeRegistry as defaultProbeRegistry } from '../package-registry-probe.js';

const invalid = (message) => ({ ok: false, error: message, errorCode: 'VALIDATION_ERROR' });

const text = (value, max) => typeof value === 'string' && value.length <= max;

// The control plane validates a definition before it dispatches; the runtime
// checks again because it is the component that opens the connection.
const targetOf = (entry) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { key, family, auth = {}, caPem = null } = entry;
  if (!text(key, 128) || key === '') return null;
  if (!REGISTRY_FAMILIES.includes(family)) return null;
  if (!auth || typeof auth !== 'object' || !REGISTRY_AUTH_KINDS.includes(auth.kind ?? 'none')) {
    return null;
  }
  const kind = auth.kind ?? 'none';
  const { url, issue } = normalizeRegistryUrl(entry.url, { authKind: kind });
  if (issue) return null;
  if (caPem !== null && !text(caPem, REGISTRY_CA_MAX_BYTES)) return null;
  if (kind === 'basic' && !(text(auth.username, 256) && text(auth.password, REGISTRY_SECRET_MAX))) {
    return null;
  }
  if (kind === 'token' && !text(auth.token, REGISTRY_SECRET_MAX)) return null;
  return {
    key,
    definition: {
      family,
      url,
      auth: {
        kind,
        ...(kind === 'basic' ? { username: auth.username, password: auth.password } : {}),
        ...(kind === 'token' ? { token: auth.token } : {}),
      },
      caPem,
    },
  };
};

/**
 * Payload: `{ registries: [{ key, family, url, auth, caPem }] }`, at most the
 * per-environment limit. Result: `{ ok: true, results: [{ key, category,
 * redirectHost?, durationMs }] }` in the order given.
 */
export const verifyRegistry = async (
  payload = {},
  { probeRegistry = defaultProbeRegistry } = {},
) => {
  const { registries } = payload;
  if (!Array.isArray(registries) || registries.length === 0) {
    return invalid('registries must be a non-empty list');
  }
  if (registries.length > MAX_REGISTRIES_PER_ENVIRONMENT) {
    return invalid(`At most ${MAX_REGISTRIES_PER_ENVIRONMENT} registries can be tested at once`);
  }
  const targets = registries.map(targetOf);
  if (targets.some((target) => target === null)) {
    return invalid('A registry to test is not a valid definition');
  }
  if (new Set(targets.map((target) => target.key)).size !== targets.length) {
    return invalid('Registry keys must be unique');
  }
  const results = await Promise.all(
    targets.map(async ({ key, definition }) => {
      const { category, redirectHost, durationMs } = await probeRegistry(definition);
      return { key, category, ...(redirectHost ? { redirectHost } : {}), durationMs };
    }),
  );
  return { ok: true, results };
};
