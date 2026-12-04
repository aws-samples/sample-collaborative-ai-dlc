// The connections a space holds for the repositories of its methodology
// setting. The design is in docs/development/native-execution-plan.md (D116,
// D128 to D134).
//
// A repository that the setting names with a provider is fetched with a read
// credential when a native intent is prepared. The space holds a connection
// for exactly that repository: a binding with the purpose `methodology`
// (source-control-bindings.js). It is made when the setting is saved, and it
// does not make the repository one of the space.
//
// This module knows which repositories of a setting need a connection, what a
// save may say about them, what it asks the source-control service for, and
// how the API reports and refuses. It knows no methodology: the repositories
// and their fields come from the setting's envelope (native-methodology.js).
// Verifying and storing belong to the source-control service, which holds the
// credentials.
import {
  nativeMethodologyRepositories,
  nativeMethodologyRepositoryFields,
  normalizeNativeMethodology,
} from './native-methodology.js';
import {
  AUTH_TYPE_PROVIDER,
  METHODOLOGY,
  bindingKeyFor,
  canonicalRepo,
  sanitizeBinding,
} from './source-control-bindings.js';

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const CONNECTION_KEYS = ['provider', 'repository', 'authType'];

const sameRepository = (provider, a, b) => {
  try {
    return canonicalRepo(provider, a) === canonicalRepo(provider, b);
  } catch {
    return false;
  }
};

// `connections` of a save: the way each repository of the setting is connected
// (D128). An entry is `{ provider, repository, authType }` and names a
// repository of the setting that has a provider. Issues go into `issues`;
// returns the entries that passed.
const normalizeConnectionWays = (raw, setting, issues) => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push({ path: 'connections', message: 'Must be a list.' });
    return [];
  }
  const named = nativeMethodologyRepositories(setting).filter((repository) => repository.provider);
  const ways = [];
  raw.forEach((entry, index) => {
    const path = `connections[${index}]`;
    if (!isPlainObject(entry)) {
      issues.push({ path, message: 'Must be an object.' });
      return;
    }
    const before = issues.length;
    for (const key of Object.keys(entry)) {
      if (!CONNECTION_KEYS.includes(key)) {
        issues.push({
          path: `${path}.${key}`,
          message: `Unknown key. Allowed: ${CONNECTION_KEYS.join(', ')}.`,
        });
      }
    }
    const { provider, repository, authType } = entry;
    if (
      typeof authType !== 'string' ||
      !Object.hasOwn(AUTH_TYPE_PROVIDER, authType) ||
      AUTH_TYPE_PROVIDER[authType] !== provider
    ) {
      issues.push({ path: `${path}.authType`, message: 'Not a connection of this provider.' });
    }
    const target = named.find(
      (candidate) =>
        candidate.provider === provider &&
        sameRepository(provider, candidate.repository, repository),
    );
    if (!target) {
      issues.push({
        path: `${path}.repository`,
        message: 'Names no repository of the settings that has a provider.',
      });
      return;
    }
    // A repository has one connection, wherever the setting names it.
    const earlier = ways.find(
      (way) => way.provider === provider && sameRepository(provider, way.repository, repository),
    );
    if (earlier && earlier.authType !== authType) {
      issues.push({ path: `${path}.authType`, message: 'Differs from an earlier entry.' });
    }
    if (!earlier && issues.length === before) {
      ways.push({ provider, repository: target.repository, authType });
    }
  });
  return ways;
};

// A save of the setting. Beside the setting itself it may say how the host
// connects the repositories the setting names: `connections`, the way for each
// of them, and `confirmDelegation`, the saving member's word that their own
// identity may be used where a way needs it (D116). Both belong to the request
// alone. They are never stored with the setting and never captured on an
// intent: the stored and the captured value are read by the rules of the
// envelope (native-methodology.js), which know neither key.
//
// Returns what normalizeNativeMethodology returns, and `connect`:
// `{ ways, confirmDelegation }`.
export const normalizeNativeMethodologySave = (raw) => {
  const connect = { ways: [], confirmDelegation: false };
  if (!isPlainObject(raw)) return { ...normalizeNativeMethodology(raw), connect };
  const { connections, confirmDelegation, ...setting } = raw;
  const { valid, issues, value } = normalizeNativeMethodology(setting);
  // The ways are judged against the setting, so only against one that passed.
  const ways = valid ? normalizeConnectionWays(connections, value, issues) : [];
  if (confirmDelegation !== undefined && typeof confirmDelegation !== 'boolean') {
    issues.push({ path: 'confirmDelegation', message: 'Must be true or false.' });
  }
  if (issues.length > 0) return { valid: false, issues, value: null, connect };
  return {
    valid: true,
    issues,
    value,
    connect: { ways, confirmDelegation: confirmDelegation === true },
  };
};

// The key of a repository's connection, or null for an id no key can be made
// of. The rules of the setting are not the rules of a binding, so an id that
// passed the first may still fail here; such a repository has no connection.
const connectionKey = ({ provider, repository }) => {
  try {
    return bindingKeyFor(provider, repository, METHODOLOGY);
  } catch {
    return null;
  }
};

// The repositories of a setting that need a connection, in the order the
// setting names them: `{ path, provider, repository }`, where `path` is the
// field of the setting. One without a provider is a public URL and needs none.
export const connectedRepositoryFields = (setting) =>
  nativeMethodologyRepositoryFields(setting)
    .filter((field) => field.provider)
    .map(({ path, provider, repository }) => ({ path, provider, repository }));

// What a save asks the source-control service to connect: each repository
// once, with the way the save names for it (`ways`, from
// normalizeNativeMethodologySave). A repository without a way is left to the
// service, which keeps the way of the connection it already has.
export const methodologyConnectionRequests = (setting, ways = []) => {
  const requests = new Map();
  for (const field of connectedRepositoryFields(setting)) {
    const key = connectionKey(field) ?? field.path;
    if (requests.has(key)) continue;
    const way = ways.find(
      (candidate) => candidate.provider === field.provider && connectionKey(candidate) === key,
    );
    requests.set(key, {
      provider: field.provider,
      repository: field.repository,
      ...(way ? { authType: way.authType } : {}),
    });
  }
  return [...requests.values()];
};

// Whether a stored connection is one of the repositories of the setting.
export const isConnectionOfSetting = (setting, binding) =>
  connectedRepositoryFields(setting).some((field) => connectionKey(field) === binding.bindingKey);

// What only an Owner sees of a connection: whose identity, which installation
// or which role stands behind it.
const OWNER_FIELDS = ['delegatedBy', 'installationAccount', 'roleArn', 'region'];

// The connections of a setting as the API reports them: one entry per
// repository that needs one, in the order of the setting and with the
// repository as the setting spells it. `bindings` are the space's bindings
// with the purpose `methodology`. A repository without one is `unbound`.
export const describeMethodologyConnections = (setting, bindings, { privileged = false } = {}) =>
  connectedRepositoryFields(setting).map((field) => {
    const { provider, repository } = field;
    const key = connectionKey(field);
    const binding = key ? bindings.find((candidate) => candidate.bindingKey === key) : null;
    if (!binding) {
      return {
        provider,
        repository,
        authType: null,
        status: 'unbound',
        invalidReason: 'binding_required',
        verifiedAt: null,
      };
    }
    const shown = sanitizeBinding(binding, { privileged });
    return {
      provider,
      repository,
      authType: shown.authType,
      status: shown.status,
      invalidReason: shown.invalidReason,
      verifiedAt: shown.verifiedAt,
      ...Object.fromEntries(
        OWNER_FIELDS.filter((name) => shown[name] !== undefined).map((name) => [name, shown[name]]),
      ),
    };
  });

// Why a repository got no connection, in words for the member who saves. The
// words are fixed per code: nothing a provider answered and no part of the
// repository's name is repeated.
const REFUSALS = Object.freeze({
  CONNECTION_WAY_REQUIRED: 'Choose how the space connects to this repository.',
  DELEGATION_CONFIRMATION_REQUIRED: 'Confirm that your identity may be used for this repository.',
  CONNECTION_REQUIRED: 'You are not connected to this provider. Connect it, then save again.',
  MISSING_SCOPES:
    'Your connection to this provider lacks required scopes. Reauthorize it, then save again.',
  CREDENTIAL_REFRESH_FAILED:
    'Your connection to this provider has expired. Reauthorize it, then save again.',
  INSUFFICIENT_REPOSITORY_ACCESS: 'The connection cannot read this repository.',
  APP_CONFIG_INCOMPLETE: 'The GitHub App is not configured on this platform.',
  APP_INSTALLATION_UNAVAILABLE: 'The GitHub App is not installed on this repository.',
  CODECOMMIT_NOT_CONFIGURED: 'CodeCommit is not configured on this platform.',
  CODECOMMIT_REGION_MISMATCH: 'The repository is not in the region of the CodeCommit connection.',
  ROLE_ASSUMPTION_DENIED: 'The CodeCommit role was refused.',
});
const UNREADABLE =
  'The repository could not be read through this connection. It may not exist, or the connection may not reach it.';

// The issues of a save that the source-control service refused: one per field
// of the setting whose repository got no connection, `{ path, code, message }`.
// `failures` are the service's, `{ provider, repository, code }`.
export const methodologyConnectionIssues = (setting, failures = []) =>
  connectedRepositoryFields(setting).flatMap((field) => {
    const key = connectionKey(field);
    const failure = failures.find(
      (candidate) =>
        candidate.provider === field.provider &&
        (key ? connectionKey(candidate) === key : candidate.repository === field.repository),
    );
    if (!failure) return [];
    return [
      {
        path: field.path,
        code: failure.code,
        message: Object.hasOwn(REFUSALS, failure.code) ? REFUSALS[failure.code] : UNREADABLE,
      },
    ];
  });
