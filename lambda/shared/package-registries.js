// Package registry definitions (internal npm, Maven and Python registries):
// the rules shared by the admin API, the credential broker and the agent
// runtime. Pure; persistence lives in package-registry-store.js.

import { createHash, X509Certificate } from 'node:crypto';

export const REGISTRY_FAMILIES = Object.freeze(['npm', 'maven', 'python']);
export const REGISTRY_MODES = Object.freeze(['replace', 'additional']);
export const REGISTRY_AUTH_KINDS = Object.freeze(['none', 'basic', 'token']);
export const MAX_REGISTRIES = 50;
export const MAX_REGISTRIES_PER_ENVIRONMENT = 10;
export const REGISTRY_NAME_MAX = 64;
export const REGISTRY_URL_MAX = 2048;
export const REGISTRY_SCOPES_MAX = 20;
export const REGISTRY_SECRET_MAX = 4096;
export const REGISTRY_CA_MAX_BYTES = 32 * 1024;
export const REGISTRY_CA_MAX_CERTIFICATES = 10;
export const REGISTRY_CA_EXPIRY_WARNING_DAYS = 30;
export const RECENT_PASS_MS = 10 * 60 * 1000;
// pip and uv can send only a user name and a password.
export const PYTHON_TOKEN_USERNAME = '__token__';

export const VERIFICATION_STATUS = Object.freeze({
  VERIFIED: 'verified',
  NOT_VERIFIED: 'not_verified',
  FAILED: 'failed',
});

export const TEST_CATEGORY = Object.freeze({
  PASSED: 'passed',
  HOST_NOT_RESOLVED: 'host_not_resolved',
  CONNECTION_FAILED: 'connection_failed',
  CERTIFICATE_NOT_TRUSTED: 'certificate_not_trusted',
  CREDENTIALS_REJECTED: 'credentials_rejected',
  NOT_A_REGISTRY: 'not_a_registry',
  UNEXPECTED_ANSWER: 'unexpected_answer',
  ADDRESS_NOT_ALLOWED: 'address_not_allowed',
  NOT_RUN: 'not_run',
});
export const NOT_RUN_REASON = Object.freeze({
  RUNTIME_UNAVAILABLE: 'runtime_unavailable',
  RUNTIME_TOO_OLD: 'runtime_too_old',
  TIMED_OUT: 'timed_out',
});

const FAMILY_LABEL = { npm: 'npm', maven: 'Maven', python: 'Python' };
const SCOPE_PATTERN = /^@[a-z0-9][a-z0-9._~-]*$/;
const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;
// A header value or a line of a generated file must stay on one line.
const hasControlCharacter = (value) =>
  [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);

export const registryError = (statusCode, code, message, extra = {}) =>
  Object.assign(new Error(message), { statusCode, code, ...extra });

export const registryFamilyLabel = (family) => FAMILY_LABEL[family] ?? String(family);

const nameIssue = (name) => {
  if (typeof name !== 'string' || name.trim().length < 1) return 'Enter a name';
  if (name.trim().length > REGISTRY_NAME_MAX) {
    return `The name can have at most ${REGISTRY_NAME_MAX} characters`;
  }
  return hasControlCharacter(name.trim()) ? 'The name cannot contain control characters' : null;
};

export const registryNameKey = (name) => String(name).trim().toLowerCase();

/**
 * Validate and normalise a registry URL. Returns `{ url, host }` or `{ issue }`.
 * The trailing slash is not significant; the host is lower case.
 */
export const normalizeRegistryUrl = (raw, { authKind = 'none' } = {}) => {
  if (typeof raw !== 'string' || raw.trim() === '') return { issue: 'Enter the registry URL' };
  const text = raw.trim();
  if (text.length > REGISTRY_URL_MAX) {
    return { issue: `The URL can have at most ${REGISTRY_URL_MAX} characters` };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { issue: 'Enter an absolute URL that starts with https:// or http://' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { issue: 'The URL must start with https:// or http://' };
  }
  if (parsed.username || parsed.password) {
    return {
      issue:
        'Remove the user name and password from the URL. Credentials belong in the authentication fields',
    };
  }
  if (parsed.search || parsed.hash || text.includes('?') || text.includes('#')) {
    return { issue: 'The URL cannot contain a query (?) or a fragment (#)' };
  }
  if (!parsed.hostname) return { issue: 'The URL needs a host name' };
  if (parsed.protocol === 'http:' && authKind !== 'none') {
    return {
      issue:
        'An http:// URL is not encrypted and can be used only without authentication. Use https:// to send credentials',
    };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return { url: `${parsed.protocol}//${parsed.host}${path}`, host: parsed.hostname };
};

export const registryHost = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/**
 * Parse a PEM bundle of CA certificates. Returns `{ caPem, certificates }`
 * (`caPem: null` for an empty bundle) or `{ issue }`.
 */
export const parseCaBundle = (raw) => {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { caPem: null, certificates: [] };
  }
  if (typeof raw !== 'string') return { issue: 'The CA certificate must be PEM text' };
  if (Buffer.byteLength(raw) > REGISTRY_CA_MAX_BYTES) {
    return { issue: 'The CA certificate bundle can be at most 32 KB' };
  }
  const blocks = raw.match(CERTIFICATE_BLOCK) ?? [];
  if (blocks.length === 0 || raw.replace(CERTIFICATE_BLOCK, '').trim() !== '') {
    return {
      issue:
        'The CA certificate is not valid PEM. Paste one or more blocks that start with -----BEGIN CERTIFICATE-----',
    };
  }
  if (blocks.length > REGISTRY_CA_MAX_CERTIFICATES) {
    return {
      issue: `The CA certificate bundle can hold at most ${REGISTRY_CA_MAX_CERTIFICATES} certificates`,
    };
  }
  const certificates = [];
  for (const block of blocks) {
    try {
      const certificate = new X509Certificate(block);
      certificates.push({
        subject: certificate.subject.split('\n').join(', '),
        notAfter: new Date(certificate.validTo).toISOString(),
      });
    } catch {
      return {
        issue: `Certificate ${certificates.length + 1} in the CA bundle cannot be read. Check that it was copied completely`,
      };
    }
  }
  return { caPem: `${blocks.map((block) => block.trim()).join('\n')}\n`, certificates };
};

export const describeCaCertificates = (certificates = [], now = Date.now()) =>
  certificates.map((certificate) => {
    const expires = Date.parse(certificate.notAfter);
    return {
      subject: certificate.subject,
      notAfter: certificate.notAfter,
      expired: expires <= now,
      expiresSoon:
        expires > now && expires - now <= REGISTRY_CA_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000,
    };
  });

const scopeIssues = (family, mode, rawScopes) => {
  const usesScopes = family === 'npm' && mode === 'additional';
  const given = rawScopes === undefined || rawScopes === null ? [] : rawScopes;
  if (!Array.isArray(given)) return { issue: 'Scopes must be a list' };
  if (!usesScopes) {
    return given.length > 0
      ? { issue: 'Scopes apply only to an npm registry in additional mode' }
      : { scopes: [] };
  }
  const scopes = [
    ...new Set(given.map((scope) => (typeof scope === 'string' ? scope.trim().toLowerCase() : ''))),
  ];
  if (scopes.length === 0) {
    return { issue: 'An additional npm registry needs at least one scope, for example @acme' };
  }
  if (scopes.length > REGISTRY_SCOPES_MAX) {
    return { issue: `A registry can have at most ${REGISTRY_SCOPES_MAX} scopes` };
  }
  const invalid = scopes.find((scope) => !SCOPE_PATTERN.test(scope));
  if (invalid !== undefined) {
    return { issue: `"${invalid}" is not a scope. A scope has the form @name` };
  }
  return { scopes: scopes.toSorted() };
};

const secretIssue = (label, value) => {
  if (typeof value !== 'string') return `The ${label} must be text`;
  if (value.length > REGISTRY_SECRET_MAX) {
    return `The ${label} can have at most ${REGISTRY_SECRET_MAX} characters`;
  }
  return hasControlCharacter(value) ? `The ${label} cannot contain line breaks` : null;
};

const validateAuth = (input, existing, issues) => {
  const auth = input.auth ?? {};
  const kind = auth.kind ?? 'none';
  if (!REGISTRY_AUTH_KINDS.includes(kind)) {
    issues.push({ field: 'auth.kind', message: 'Choose none, user name and password, or token' });
    return { auth: { kind: 'none', username: null }, secret: null };
  }
  let username = null;
  if (kind === 'basic') {
    username = typeof auth.username === 'string' ? auth.username.trim() : '';
    if (!username || username.length > 256 || username.includes(':')) {
      issues.push({
        field: 'auth.username',
        message: 'Enter the user name (at most 256 characters, without a colon)',
      });
    } else if (hasControlCharacter(username)) {
      issues.push({ field: 'auth.username', message: 'The user name cannot contain line breaks' });
    }
  }
  if (kind === 'none') return { auth: { kind, username: null }, secret: null };
  const field = kind === 'basic' ? 'password' : 'token';
  const supplied = auth[field];
  const hasSupplied = typeof supplied === 'string' ? supplied !== '' : supplied != null;
  if (hasSupplied) {
    const issue = secretIssue(field, supplied);
    if (issue) issues.push({ field: `auth.${field}`, message: issue });
    return { auth: { kind, username }, secret: issue ? null : supplied };
  }
  // An empty secret keeps the stored one, but only for the same kind.
  const keepsStored = existing?.auth?.kind === kind && existing?.secretSet === true;
  if (!keepsStored) {
    issues.push({
      field: `auth.${field}`,
      message: kind === 'basic' ? 'Enter the password' : 'Enter the access token',
    });
  }
  return { auth: { kind, username }, secret: null };
};

/**
 * Validate a create or update request. `existing` is the stored definition on
 * an update. Returns `{ value, secret, issues }`; `secret` is the new secret or
 * null when the stored one is kept (or the definition has none).
 */
export const validateRegistryInput = (input, { existing = null } = {}) => {
  const issues = [];
  const body = input && typeof input === 'object' ? input : {};

  const issue = nameIssue(body.name);
  if (issue) issues.push({ field: 'name', message: issue });
  const name = typeof body.name === 'string' ? body.name.trim() : '';

  const family = existing ? existing.family : body.family;
  if (existing && body.family !== undefined && body.family !== existing.family) {
    issues.push({ field: 'family', message: 'The tool family cannot be changed after creation' });
  } else if (!REGISTRY_FAMILIES.includes(family)) {
    issues.push({ field: 'family', message: 'Choose npm, Maven or Python' });
  }

  const mode = body.mode;
  if (!REGISTRY_MODES.includes(mode)) {
    issues.push({ field: 'mode', message: 'Choose replace or additional' });
  }

  const { auth, secret } = validateAuth(body, existing, issues);

  const normalized = normalizeRegistryUrl(body.url, { authKind: auth.kind });
  if (normalized.issue) issues.push({ field: 'url', message: normalized.issue });

  const scoped = scopeIssues(family, mode, body.scopes);
  if (scoped.issue) issues.push({ field: 'scopes', message: scoped.issue });

  const ca = parseCaBundle(body.caPem);
  if (ca.issue) issues.push({ field: 'caPem', message: ca.issue });

  return {
    issues,
    secret,
    value: {
      name,
      family,
      url: normalized.url ?? '',
      mode,
      scopes: scoped.scopes ?? [],
      auth,
      caPem: ca.caPem ?? null,
      caCertificates: ca.certificates ?? [],
    },
  };
};

/**
 * Digest of the connection values a test covers. `secretVersion` changes
 * whenever the secret is written, so no secret-derived value is stored.
 */
export const connectionDigest = ({ url, auth, secretVersion = 0, caPem = null }) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        url,
        auth?.kind ?? 'none',
        auth?.username ?? '',
        Number(secretVersion) || 0,
        caPem ?? '',
      ]),
    )
    .digest('hex');

export const overrideHolds = (verification, digest) =>
  Boolean(verification?.override) && verification.connectionDigest === digest;

export const hasRecentPass = (verification, digest, now = Date.now()) =>
  verification?.status === VERIFICATION_STATUS.VERIFIED &&
  verification.connectionDigest === digest &&
  Boolean(verification.passedAt) &&
  now - Date.parse(verification.passedAt) <= RECENT_PASS_MS;

export const testPassed = (result) => result?.category === TEST_CATEGORY.PASSED;
export const testCouldNotRun = (result) => result?.category === TEST_CATEGORY.NOT_RUN;

/**
 * The verification record after a test of the connection values `digest`.
 *   pass             -> verified, override cleared
 *   could not run    -> unchanged
 *   failure          -> failed, or not_verified while an override covers the values
 * `confirmedBy` records the administrator's "Save anyway": not_verified with an
 * override, whether the test failed or could not run.
 */
export const nextVerification = (current, { digest, result, at, confirmedBy = null }) => {
  if (testPassed(result)) {
    return {
      status: VERIFICATION_STATUS.VERIFIED,
      connectionDigest: digest,
      testedAt: at,
      passedAt: at,
      category: TEST_CATEGORY.PASSED,
      override: null,
    };
  }
  const sameValues = current?.connectionDigest === digest;
  const override = confirmedBy
    ? { by: confirmedBy, at }
    : overrideHolds(current, digest)
      ? current.override
      : null;
  if (testCouldNotRun(result)) {
    if (!confirmedBy) return current ?? null;
    return {
      status: VERIFICATION_STATUS.NOT_VERIFIED,
      connectionDigest: digest,
      testedAt: sameValues ? (current.testedAt ?? null) : null,
      passedAt: null,
      category: sameValues ? (current.category ?? null) : null,
      override,
    };
  }
  return {
    status: override ? VERIFICATION_STATUS.NOT_VERIFIED : VERIFICATION_STATUS.FAILED,
    connectionDigest: digest,
    testedAt: at,
    passedAt: null,
    category: result.category,
    override,
  };
};

const OUTCOMES = {
  [TEST_CATEGORY.PASSED]: () => ({
    cause: 'The registry answered and accepted these settings.',
    fix: '',
  }),
  [TEST_CATEGORY.HOST_NOT_RESOLVED]: ({ host }) => ({
    cause: `The host name ${host} was not resolved.`,
    fix: 'Check the spelling of the URL, and that the agent network can resolve internal host names (private DNS).',
  }),
  [TEST_CATEGORY.CONNECTION_FAILED]: ({ host }) => ({
    cause: `The connection to ${host} was refused or timed out.`,
    fix: 'Check the port in the URL, and that firewalls, security groups and routes allow the agent network to reach the registry.',
  }),
  [TEST_CATEGORY.CERTIFICATE_NOT_TRUSTED]: ({ host }) => ({
    cause: `The certificate of ${host} is not trusted.`,
    fix: 'Add the CA certificate that signed the registry certificate, or check that the certificate matches the host name and has not expired.',
  }),
  [TEST_CATEGORY.CREDENTIALS_REJECTED]: () => ({
    cause: 'The registry rejected the credentials.',
    fix: 'Check the user name and password or the token, and that the account may read from this repository.',
  }),
  [TEST_CATEGORY.NOT_A_REGISTRY]: ({ family }) => ({
    cause: `The URL was not found or is not a ${registryFamilyLabel(family)} registry.`,
    fix: 'Use the repository URL that Nexus or Artifactory shows for this repository, including its path.',
  }),
  [TEST_CATEGORY.UNEXPECTED_ANSWER]: ({ redirectHost }) => ({
    cause: redirectHost
      ? `The registry redirected to another host (${redirectHost}). Credentials are never sent to another host.`
      : 'The registry gave an unexpected answer.',
    fix: redirectHost
      ? 'Use the URL the registry redirects to, or the URL of the registry itself rather than of a proxy or login page.'
      : 'Check that the URL points at the registry and not at a proxy, a login page or a load balancer error page.',
  }),
  [TEST_CATEGORY.ADDRESS_NOT_ALLOWED]: ({ host }) => ({
    cause: `${host} is a link-local address, which the platform does not connect to.`,
    fix: 'Use the host name or the private address of the registry.',
  }),
};

const NOT_RUN_OUTCOMES = {
  [NOT_RUN_REASON.RUNTIME_TOO_OLD]: {
    cause: 'The test could not run: the agent runtime image is too old to test registries.',
    fix: 'Deploy the current platform release so that the agent runtime is updated, then test again.',
  },
  [NOT_RUN_REASON.TIMED_OUT]: {
    cause: 'The test could not run: it timed out before the agent runtime answered.',
    fix: 'Test again. If it keeps timing out, check that the agent runtime is healthy.',
  },
  [NOT_RUN_REASON.RUNTIME_UNAVAILABLE]: {
    cause: 'The test could not run: the agent runtime is unavailable.',
    fix: 'Test again in a few minutes. If it keeps failing, check that the agent runtime is healthy.',
  },
};

/**
 * The result shown to an administrator: category, one cause and one fix.
 * Carries no secret and nothing from a response body.
 */
export const describeTestResult = (result, { url, family } = {}) => {
  const category = OUTCOMES[result?.category] ? result.category : TEST_CATEGORY.NOT_RUN;
  const text =
    category === TEST_CATEGORY.NOT_RUN
      ? (NOT_RUN_OUTCOMES[result?.reason] ?? NOT_RUN_OUTCOMES[NOT_RUN_REASON.RUNTIME_UNAVAILABLE])
      : OUTCOMES[category]({
          host: registryHost(url) || 'the registry',
          family,
          redirectHost: typeof result.redirectHost === 'string' ? result.redirectHost : null,
        });
  return {
    category,
    passed: category === TEST_CATEGORY.PASSED,
    couldNotRun: category === TEST_CATEGORY.NOT_RUN,
    ...(category === TEST_CATEGORY.NOT_RUN
      ? { reason: NOT_RUN_OUTCOMES[result?.reason] ? result.reason : 'runtime_unavailable' }
      : {}),
    cause: text.cause,
    fix: text.fix,
  };
};

/**
 * Conflicts among the definitions one environment selects: two `replace`
 * definitions of one family, or two npm `additional` definitions with a
 * common scope. A `replace` beside an `additional` definition is no conflict.
 */
export const findRegistryConflicts = (definitions = []) => {
  const conflicts = [];
  for (let i = 0; i < definitions.length; i += 1) {
    for (let j = i + 1; j < definitions.length; j += 1) {
      const a = definitions[i];
      const b = definitions[j];
      if (a.family !== b.family) continue;
      if (a.mode === 'replace' && b.mode === 'replace') {
        conflicts.push({
          kind: 'replace',
          family: a.family,
          names: [a.name, b.name],
          message: `"${a.name}" and "${b.name}" both replace the default ${registryFamilyLabel(a.family)} registry. An environment can select only one of them.`,
        });
      } else if (a.family === 'npm' && a.mode === 'additional' && b.mode === 'additional') {
        const scope = (a.scopes ?? []).find((candidate) => (b.scopes ?? []).includes(candidate));
        if (scope) {
          conflicts.push({
            kind: 'scope',
            family: 'npm',
            scope,
            names: [a.name, b.name],
            message: `"${a.name}" and "${b.name}" both serve the npm scope ${scope}. An environment can select only one of them.`,
          });
        }
      }
    }
  }
  return conflicts;
};

export const compareRegistries = (a, b) => {
  const left = registryNameKey(a.name);
  const right = registryNameKey(b.name);
  if (left !== right) return left < right ? -1 : 1;
  return String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''));
};

const domainMatches = (pattern, host) => {
  const rule = String(pattern).trim().toLowerCase();
  if (!rule) return false;
  if (rule.startsWith('*.')) return host.endsWith(rule.slice(1)) && host.length > rule.length - 1;
  return host === rule;
};

/**
 * True when agent sandboxing is on with a strict allowlist that does not
 * allow `host`: agents could then not reach the registry.
 */
export const sandboxBlocksHost = (sandbox, host) => {
  const network = sandbox?.applied?.settings?.network;
  if (sandbox?.enabled !== true || network?.strictAllowlist !== true || !host) return false;
  const target = String(host).toLowerCase();
  return !(network.allowedDomains ?? []).some((pattern) => domainMatches(pattern, target));
};

const verificationView = (definition) => {
  const verification = definition.verification ?? null;
  return {
    status: verification?.status ?? VERIFICATION_STATUS.NOT_VERIFIED,
    testedAt: verification?.testedAt ?? null,
    category: verification?.category ?? null,
    ...(verification?.category
      ? {
          result: describeTestResult(
            { category: verification.category },
            { url: definition.url, family: definition.family },
          ),
        }
      : {}),
    override: verification?.override ?? null,
  };
};

/** What a platform administrator sees. Never holds a secret. */
export const registryAdminView = (definition, { now = Date.now(), includeCa = false } = {}) => ({
  registryId: definition.registryId,
  name: definition.name,
  family: definition.family,
  url: definition.url,
  mode: definition.mode,
  scopes: definition.scopes ?? [],
  auth: {
    kind: definition.auth?.kind ?? 'none',
    username: definition.auth?.username ?? null,
    secretSet: definition.secretSet === true,
  },
  caSet: Boolean(definition.caPem),
  caCertificates: describeCaCertificates(definition.caCertificates, now),
  ...(includeCa ? { caPem: definition.caPem ?? null } : {}),
  verification: verificationView(definition),
  revision: definition.revision,
  createdAt: definition.createdAt,
  updatedAt: definition.updatedAt,
});

/** What every other signed-in user sees. */
export const registryPublicView = (definition) => ({
  name: definition.name,
  family: definition.family,
});

/** The entry an intent captures at start. */
export const registryReference = (definition) => ({
  registryId: definition.registryId,
  name: definition.name,
  family: definition.family,
});

export const isRegistryReferenceList = (value) =>
  Array.isArray(value) &&
  value.length <= MAX_REGISTRIES_PER_ENVIRONMENT &&
  value.every(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      typeof entry.registryId === 'string' &&
      entry.registryId.length > 0 &&
      typeof entry.name === 'string' &&
      REGISTRY_FAMILIES.includes(entry.family),
  );
