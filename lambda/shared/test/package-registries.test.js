import { describe, expect, it } from 'vitest';
import {
  MAX_REGISTRIES_PER_ENVIRONMENT,
  RECENT_PASS_MS,
  VERIFICATION_STATUS,
  compareRegistries,
  connectionDigest,
  describeTestResult,
  findRegistryConflicts,
  hasRecentPass,
  isRegistryReferenceList,
  nextVerification,
  normalizeRegistryUrl,
  overrideHolds,
  parseCaBundle,
  registryAdminView,
  registryPublicView,
  sandboxBlocksHost,
  validateRegistryInput,
} from '../package-registries.js';
import { TEST_CA_NOT_AFTER, TEST_CA_PEM } from './fixtures/package-registry-ca.js';

const valid = (overrides = {}) => ({
  name: ' Corp npm ',
  family: 'npm',
  url: 'https://Nexus.Example.com/repository/npm-group/',
  mode: 'replace',
  auth: { kind: 'token', token: 'registry-token-value' },
  ...overrides,
});
const fieldsOf = (issues) => issues.map((issue) => issue.field);

describe('registry definition validation', () => {
  it('normalises a valid definition and hands the secret back separately', () => {
    const { value, secret, issues } = validateRegistryInput(valid());

    expect(issues).toEqual([]);
    expect(secret).toBe('registry-token-value');
    expect(value).toEqual({
      name: 'Corp npm',
      family: 'npm',
      url: 'https://nexus.example.com/repository/npm-group',
      mode: 'replace',
      scopes: [],
      auth: { kind: 'token', username: null },
      caPem: null,
      caCertificates: [],
    });
    expect(JSON.stringify(value)).not.toContain('registry-token-value');
  });

  it('rejects a name that is empty or longer than 64 characters', () => {
    expect(fieldsOf(validateRegistryInput(valid({ name: '   ' })).issues)).toEqual(['name']);
    expect(fieldsOf(validateRegistryInput(valid({ name: 'x'.repeat(65) })).issues)).toEqual([
      'name',
    ]);
    expect(validateRegistryInput(valid({ name: 'x'.repeat(64) })).issues).toEqual([]);
  });

  it('requires a scope of the form @name for an additional npm registry only', () => {
    const missing = validateRegistryInput(valid({ mode: 'additional' }));
    expect(missing.issues).toEqual([
      { field: 'scopes', message: expect.stringContaining('at least one scope') },
    ]);

    const malformed = validateRegistryInput(valid({ mode: 'additional', scopes: ['acme'] }));
    expect(malformed.issues[0].message).toContain('@name');

    const accepted = validateRegistryInput(
      valid({ mode: 'additional', scopes: ['@Zeta', '@acme', '@acme'] }),
    );
    expect(accepted.issues).toEqual([]);
    expect(accepted.value.scopes).toEqual(['@acme', '@zeta']);

    const maven = validateRegistryInput(
      valid({ family: 'maven', mode: 'additional', scopes: ['@acme'] }),
    );
    expect(fieldsOf(maven.issues)).toEqual(['scopes']);
  });

  it('keeps the tool family fixed after creation', () => {
    const existing = { family: 'npm', auth: { kind: 'token' }, secretSet: true };
    const { issues, value } = validateRegistryInput(
      valid({ family: 'maven', auth: { kind: 'token' } }),
      { existing },
    );

    expect(issues).toEqual([{ field: 'family', message: expect.stringContaining('cannot be') }]);
    expect(value.family).toBe('npm');
  });

  it('keeps the stored secret on an empty secret, but not across authentication kinds', () => {
    const existing = { family: 'npm', auth: { kind: 'token' }, secretSet: true };

    const kept = validateRegistryInput(valid({ auth: { kind: 'token', token: '' } }), { existing });
    expect(kept.issues).toEqual([]);
    expect(kept.secret).toBeNull();

    const switched = validateRegistryInput(
      valid({ auth: { kind: 'basic', username: 'reader', password: '' } }),
      { existing },
    );
    expect(switched.issues).toEqual([{ field: 'auth.password', message: 'Enter the password' }]);
  });

  it('rejects a secret with a line break, which would break a generated file', () => {
    const { issues } = validateRegistryInput(valid({ auth: { kind: 'token', token: 'a\nb' } }));
    expect(fieldsOf(issues)).toEqual(['auth.token']);
  });
});

describe('registry URL', () => {
  it('treats the trailing slash as insignificant', () => {
    expect(normalizeRegistryUrl('https://repo.example.com/maven/').url).toBe(
      normalizeRegistryUrl('https://repo.example.com/maven').url,
    );
  });

  it('says where credentials belong when the URL carries them', () => {
    const { issue } = normalizeRegistryUrl('https://reader:pw@repo.example.com/npm');
    expect(issue).toContain('Credentials belong in the authentication fields');
    expect(issue).not.toContain('pw');
  });

  it.each([
    ['ftp://repo.example.com/x', 'https:// or http://'],
    ['repo.example.com/npm', 'absolute URL'],
    ['https://repo.example.com/npm?x=1', 'query'],
    ['https://repo.example.com/npm#top', 'fragment'],
    [`https://repo.example.com/${'a'.repeat(2048)}`, '2048'],
  ])('rejects %s', (url, expected) => {
    expect(normalizeRegistryUrl(url).issue).toContain(expected);
  });

  it('allows http only without authentication', () => {
    expect(normalizeRegistryUrl('http://repo.internal:8081/npm').url).toBe(
      'http://repo.internal:8081/npm',
    );
    expect(normalizeRegistryUrl('http://repo.internal/npm', { authKind: 'basic' }).issue).toContain(
      'not encrypted',
    );
  });
});

describe('CA certificate bundle', () => {
  it('reads subject and expiry of each certificate', () => {
    const { caPem, certificates, issue } = parseCaBundle(`${TEST_CA_PEM}\n${TEST_CA_PEM}`);

    expect(issue).toBeUndefined();
    expect(certificates).toHaveLength(2);
    expect(certificates[0].subject).toContain('Example Internal Root CA');
    expect(certificates[0].notAfter).toBe(TEST_CA_NOT_AFTER);
    expect(caPem.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
  });

  it('treats an empty value as no certificate', () => {
    expect(parseCaBundle('  ')).toEqual({ caPem: null, certificates: [] });
  });

  it('rejects text that is not PEM, more than 10 certificates and more than 32 KB', () => {
    expect(parseCaBundle('not a certificate').issue).toContain('not valid PEM');
    expect(parseCaBundle(`${TEST_CA_PEM}trailing text`).issue).toContain('not valid PEM');
    expect(parseCaBundle(TEST_CA_PEM.repeat(11)).issue).toContain('at most 10');
    expect(parseCaBundle(`${TEST_CA_PEM}${' '.repeat(33 * 1024)}`).issue).toContain('32 KB');
    expect(
      parseCaBundle('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----').issue,
    ).toContain('cannot be read');
  });

  it('warns about a certificate that expired or expires within 30 days', () => {
    const definition = {
      registryId: 'r1',
      name: 'Corp',
      family: 'npm',
      url: 'https://repo.example.com',
      mode: 'replace',
      caPem: TEST_CA_PEM,
      caCertificates: [{ subject: 'CN=x', notAfter: '2027-01-31T00:00:00.000Z' }],
    };
    const at = (iso) => registryAdminView(definition, { now: Date.parse(iso) }).caCertificates[0];

    expect(at('2026-12-01T00:00:00.000Z')).toMatchObject({ expired: false, expiresSoon: false });
    expect(at('2027-01-15T00:00:00.000Z')).toMatchObject({ expired: false, expiresSoon: true });
    expect(at('2027-02-01T00:00:00.000Z')).toMatchObject({ expired: true, expiresSoon: false });
  });
});

describe('verification status', () => {
  const digest = connectionDigest({
    url: 'https://repo.example.com',
    auth: { kind: 'token' },
    secretVersion: 1,
  });
  const at = '2026-12-16T10:00:00.000Z';
  const failure = { category: 'credentials_rejected' };
  const notRun = { category: 'not_run', reason: 'runtime_unavailable' };

  it('changes the digest when a connection value changes, and not for other fields', () => {
    const base = { url: 'https://repo.example.com', auth: { kind: 'basic', username: 'a' } };
    expect(connectionDigest({ ...base, secretVersion: 2 })).not.toBe(
      connectionDigest({ ...base, secretVersion: 1 }),
    );
    expect(connectionDigest({ ...base, caPem: TEST_CA_PEM })).not.toBe(connectionDigest(base));
    expect(connectionDigest({ ...base, name: 'x', mode: 'additional' })).toBe(
      connectionDigest(base),
    );
  });

  it('sets Verified on a pass and clears an override', () => {
    const current = { status: 'not_verified', connectionDigest: digest, override: { by: 'a' } };
    expect(nextVerification(current, { digest, result: { category: 'passed' }, at })).toEqual({
      status: VERIFICATION_STATUS.VERIFIED,
      connectionDigest: digest,
      testedAt: at,
      passedAt: at,
      category: 'passed',
      override: null,
    });
  });

  it('sets Failed on a failure, also for a definition that was Verified', () => {
    const current = { status: 'verified', connectionDigest: digest, passedAt: at, override: null };
    expect(nextVerification(current, { digest, result: failure, at })).toMatchObject({
      status: VERIFICATION_STATUS.FAILED,
      category: 'credentials_rejected',
      passedAt: null,
    });
  });

  it('stays Not verified on a failure while an override covers the values', () => {
    const override = { by: 'admin@example.com', at };
    const current = { status: 'not_verified', connectionDigest: digest, override };
    const next = nextVerification(current, { digest, result: failure, at });

    expect(next.status).toBe(VERIFICATION_STATUS.NOT_VERIFIED);
    expect(next.override).toEqual(override);
    expect(overrideHolds(next, digest)).toBe(true);
    expect(overrideHolds(next, 'other-digest')).toBe(false);
  });

  it('changes nothing when the test could not run and nobody confirmed', () => {
    const current = { status: 'verified', connectionDigest: digest, passedAt: at, override: null };
    expect(nextVerification(current, { digest, result: notRun, at })).toBe(current);
    expect(nextVerification(null, { digest, result: notRun, at })).toBeNull();
  });

  it('records the override and Not verified when the administrator confirms', () => {
    const verified = { status: 'verified', connectionDigest: digest, passedAt: at, override: null };
    for (const result of [failure, notRun]) {
      const next = nextVerification(verified, { digest, result, at, confirmedBy: 'admin' });
      expect(next.status).toBe(VERIFICATION_STATUS.NOT_VERIFIED);
      expect(next.override).toEqual({ by: 'admin', at });
      expect(next.passedAt).toBeNull();
    }
  });

  it('counts a pass for 10 minutes and only for unchanged connection values', () => {
    const passedAt = Date.parse(at);
    const verification = { status: 'verified', connectionDigest: digest, passedAt: at };

    expect(hasRecentPass(verification, digest, passedAt + RECENT_PASS_MS)).toBe(true);
    expect(hasRecentPass(verification, digest, passedAt + RECENT_PASS_MS + 1)).toBe(false);
    expect(hasRecentPass(verification, 'changed', passedAt)).toBe(false);
    expect(hasRecentPass({ ...verification, status: 'failed' }, digest, passedAt)).toBe(false);
  });
});

describe('test result texts', () => {
  it.each([
    ['host_not_resolved', 'was not resolved'],
    ['connection_failed', 'refused or timed out'],
    ['certificate_not_trusted', 'not trusted'],
    ['credentials_rejected', 'rejected the credentials'],
    ['not_a_registry', 'not a Maven registry'],
    ['unexpected_answer', 'unexpected answer'],
    ['address_not_allowed', 'link-local'],
  ])('names one cause and one fix for %s', (category, cause) => {
    const result = describeTestResult(
      { category },
      { url: 'https://repo.example.com/maven', family: 'maven' },
    );

    expect(result).toMatchObject({ category, passed: false, couldNotRun: false });
    expect(result.cause).toContain(cause);
    expect(result.fix.length).toBeGreaterThan(10);
  });

  it('keeps "could not run" distinct and names the too-old runtime', () => {
    const old = describeTestResult({ category: 'not_run', reason: 'runtime_too_old' });
    expect(old).toMatchObject({ couldNotRun: true, passed: false, reason: 'runtime_too_old' });
    expect(old.cause).toContain('too old');

    expect(describeTestResult({ category: 'something-new' })).toMatchObject({
      category: 'not_run',
      reason: 'runtime_unavailable',
    });
  });

  it('names the other host of a cross-host redirect and nothing else from the answer', () => {
    const result = describeTestResult(
      { category: 'unexpected_answer', redirectHost: 'login.example.org', body: 'secret-body' },
      { url: 'https://repo.example.com', family: 'npm' },
    );

    expect(result.cause).toContain('login.example.org');
    expect(JSON.stringify(result)).not.toContain('secret-body');
  });
});

describe('selection conflicts', () => {
  const registry = (name, family, mode, scopes = []) => ({ name, family, mode, scopes });

  it('rejects two replace definitions of one family and names both', () => {
    const conflicts = findRegistryConflicts([
      registry('A', 'maven', 'replace'),
      registry('B', 'maven', 'replace'),
      registry('C', 'npm', 'replace'),
    ]);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ kind: 'replace', family: 'maven', names: ['A', 'B'] });
    expect(conflicts[0].message).toContain('"A" and "B"');
  });

  it('rejects two additional npm definitions with the same scope', () => {
    const conflicts = findRegistryConflicts([
      registry('A', 'npm', 'additional', ['@acme', '@one']),
      registry('B', 'npm', 'additional', ['@two', '@acme']),
    ]);

    expect(conflicts).toEqual([
      expect.objectContaining({ kind: 'scope', scope: '@acme', names: ['A', 'B'] }),
    ]);
  });

  it('allows a replace definition beside additional ones in the same family', () => {
    expect(
      findRegistryConflicts([
        registry('A', 'npm', 'replace'),
        registry('B', 'npm', 'additional', ['@acme']),
        registry('C', 'npm', 'additional', ['@other']),
        registry('D', 'python', 'additional'),
        registry('E', 'python', 'additional'),
      ]),
    ).toEqual([]);
  });
});

describe('sandbox warning', () => {
  const sandbox = (network, enabled = true) => ({ enabled, applied: { settings: { network } } });

  it('warns only with sandboxing on, a strict allowlist and a host that is not allowed', () => {
    const strict = { strictAllowlist: true, allowedDomains: ['*.example.com', 'pypi.internal'] };

    expect(sandboxBlocksHost(sandbox(strict), 'nexus.corp.net')).toBe(true);
    expect(sandboxBlocksHost(sandbox(strict), 'Nexus.Example.com')).toBe(false);
    expect(sandboxBlocksHost(sandbox(strict), 'pypi.internal')).toBe(false);
    expect(sandboxBlocksHost(sandbox(strict), 'example.com')).toBe(true);
    expect(sandboxBlocksHost(sandbox(strict, false), 'nexus.corp.net')).toBe(false);
    expect(sandboxBlocksHost(sandbox({ strictAllowlist: false }), 'nexus.corp.net')).toBe(false);
    expect(sandboxBlocksHost(null, 'nexus.corp.net')).toBe(false);
  });
});

describe('views and ordering', () => {
  const definition = {
    registryId: 'r1',
    name: 'Corp npm',
    family: 'npm',
    url: 'https://repo.example.com/npm',
    mode: 'replace',
    scopes: [],
    auth: { kind: 'basic', username: 'reader' },
    secretSet: true,
    secretVersion: 3,
    caPem: TEST_CA_PEM,
    caCertificates: [{ subject: 'CN=x', notAfter: TEST_CA_NOT_AFTER }],
    verification: { status: 'failed', category: 'credentials_rejected', testedAt: 't' },
    revision: 4,
  };

  it('reports only whether a secret is set', () => {
    const view = registryAdminView(definition);

    expect(view.auth).toEqual({ kind: 'basic', username: 'reader', secretSet: true });
    expect(view).not.toHaveProperty('caPem');
    expect(view.caSet).toBe(true);
    expect(view.verification).toMatchObject({ status: 'failed', category: 'credentials_rejected' });
    expect(view.verification.result.cause).toContain('rejected');
    expect(registryAdminView(definition, { includeCa: true }).caPem).toBe(TEST_CA_PEM);
  });

  it('shows other users only the name and the tool family', () => {
    expect(registryPublicView(definition)).toEqual({ name: 'Corp npm', family: 'npm' });
  });

  it('orders by name without regard to case, then by creation time', () => {
    const list = [
      { name: 'beta', createdAt: '2026-01-01' },
      { name: 'Alpha', createdAt: '2026-02-01' },
      { name: 'alpha', createdAt: '2026-01-01' },
    ].toSorted(compareRegistries);

    expect(list.map((entry) => `${entry.name}@${entry.createdAt}`)).toEqual([
      'alpha@2026-01-01',
      'Alpha@2026-02-01',
      'beta@2026-01-01',
    ]);
  });

  it('accepts a captured list of at most 10 well-formed references', () => {
    const reference = { registryId: 'r1', name: 'Corp', family: 'npm' };

    expect(isRegistryReferenceList([reference])).toBe(true);
    expect(
      isRegistryReferenceList(
        Array.from({ length: MAX_REGISTRIES_PER_ENVIRONMENT }, () => reference),
      ),
    ).toBe(true);
    expect(
      isRegistryReferenceList(
        Array.from({ length: MAX_REGISTRIES_PER_ENVIRONMENT + 1 }, () => reference),
      ),
    ).toBe(false);
    expect(isRegistryReferenceList([{ ...reference, family: 'ruby' }])).toBe(false);
    expect(isRegistryReferenceList('r1')).toBe(false);
  });
});
