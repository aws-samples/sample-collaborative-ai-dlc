import { describe, expect, it } from 'vitest';
import {
  connectedRepositoryFields,
  describeMethodologyConnections,
  isConnectionOfSetting,
  methodologyConnectionIssues,
  methodologyConnectionRequests,
  normalizeNativeMethodologySave,
} from '../methodology-connections.js';
import {
  normalizeNativeMethodology,
  parseCapturedNativeMethodology,
  parseStoredNativeMethodology,
} from '../native-methodology.js';
import { METHODOLOGY, prepareBinding } from '../source-control-bindings.js';

const FORK = { provider: 'github', repository: 'Acme/AIDLC-Fork' };
const RULES = { provider: 'gitlab', repository: 'gitlab:git.example.com/acme/rules' };
const TOOLS = {
  provider: 'codecommit',
  repository: 'arn:aws:codecommit:eu-west-1:111122223333:tools',
};
const PUBLIC = { repository: 'https://example.com/acme/public' };

const settingOf = (settings) => {
  const { valid, value } = normalizeNativeMethodology({ id: 'aidlc', settings });
  expect(valid).toBe(true);
  return value;
};
const SETTING = settingOf({ ...FORK, ref: 'v3', plugins: [PUBLIC, RULES, TOOLS] });

// A stored connection of the methodology, as the source-control service puts it.
const connection = (reference, fields) =>
  prepareBinding(
    {
      projectId: 'space-1',
      purpose: METHODOLOGY,
      provider: reference.provider,
      repo: reference.repository,
      ...fields,
    },
    { actor: 'owner-a', now: '2026-12-03T10:00:00.000Z' },
  );
const delegated = (reference, more = {}) =>
  connection(reference, {
    authType: `${reference.provider}-oauth`,
    credentialRef: `oauth#${reference.provider}#owner-a`,
    connectionUserId: 'owner-a',
    connectionDisplayName: 'Ada Owner',
    ...more,
  });
const throughApp = (reference) =>
  connection(reference, {
    authType: 'github-app',
    credentialRef: 'github-app#77',
    installationId: '77',
    installationAccount: 'acme-org',
  });
const throughRole = (reference) =>
  connection(reference, {
    authType: 'codecommit-role',
    credentialRef: 'codecommit-role#arn:aws:iam::111122223333:role/tools#aidlc:x',
    roleArn: 'arn:aws:iam::111122223333:role/tools',
    externalId: 'aidlc:x',
    roleAccountId: '111122223333',
    region: 'eu-west-1',
  });

describe('connectedRepositoryFields', () => {
  it('names the repositories that have a provider, with the field each is in', () => {
    expect(connectedRepositoryFields(SETTING)).toStrictEqual([
      { path: 'settings.repository', ...FORK },
      { path: 'settings.plugins[1].repository', ...RULES },
      { path: 'settings.plugins[2].repository', ...TOOLS },
    ]);
  });

  it('names none for the default and for a setting of public URLs', () => {
    expect(connectedRepositoryFields(null)).toEqual([]);
    expect(connectedRepositoryFields(settingOf({ ...PUBLIC, plugins: [PUBLIC] }))).toEqual([]);
  });
});

describe('methodologyConnectionRequests', () => {
  it('asks for each repository once, with the way the save names for it', () => {
    const twice = settingOf({ ...FORK, plugins: [{ ...FORK, ref: 'plugins' }, RULES] });

    expect(
      methodologyConnectionRequests(twice, [
        { provider: 'github', repository: 'acme/aidlc-fork', authType: 'github-oauth' },
      ]),
    ).toStrictEqual([{ ...FORK, authType: 'github-oauth' }, RULES]);
  });

  it('asks for nothing where no repository has a provider', () => {
    expect(methodologyConnectionRequests(null)).toEqual([]);
    expect(methodologyConnectionRequests(settingOf(PUBLIC), [])).toEqual([]);
  });

  it('does not give a repository the way of another', () => {
    expect(
      methodologyConnectionRequests(SETTING, [
        { provider: 'github', repository: 'acme/other', authType: 'github-app' },
        { provider: 'gitlab', repository: 'acme/aidlc-fork', authType: 'gitlab-oauth' },
      ]),
    ).toStrictEqual([FORK, RULES, TOOLS]);
  });
});

describe('isConnectionOfSetting', () => {
  it('knows a connection of a repository the setting names, in any spelling', () => {
    expect(
      isConnectionOfSetting(
        SETTING,
        delegated({ provider: 'github', repository: 'acme/aidlc-fork' }),
      ),
    ).toBe(true);
    expect(isConnectionOfSetting(SETTING, throughRole(TOOLS))).toBe(true);
  });

  it('knows no other: another repository, another provider, or the default', () => {
    expect(
      isConnectionOfSetting(SETTING, throughApp({ provider: 'github', repository: 'acme/other' })),
    ).toBe(false);
    expect(
      isConnectionOfSetting(
        SETTING,
        delegated({ provider: 'bitbucket', repository: 'acme/aidlc-fork' }),
      ),
    ).toBe(false);
    expect(isConnectionOfSetting(null, throughApp(FORK))).toBe(false);
  });
});

describe('describeMethodologyConnections', () => {
  const bindings = [
    delegated(RULES),
    throughApp({ provider: 'github', repository: 'acme/aidlc-fork' }),
    throughRole(TOOLS),
    // Of a repository the setting does not name.
    throughApp({ provider: 'github', repository: 'acme/other' }),
  ];

  it('reports one connection per repository, in the order and the spelling of the setting', () => {
    expect(describeMethodologyConnections(SETTING, bindings)).toStrictEqual([
      {
        ...FORK,
        authType: 'github-app',
        status: 'active',
        invalidReason: null,
        verifiedAt: '2026-12-03T10:00:00.000Z',
      },
      {
        ...RULES,
        authType: 'gitlab-oauth',
        status: 'active',
        invalidReason: null,
        verifiedAt: '2026-12-03T10:00:00.000Z',
      },
      {
        ...TOOLS,
        authType: 'codecommit-role',
        status: 'active',
        invalidReason: null,
        verifiedAt: '2026-12-03T10:00:00.000Z',
      },
    ]);
  });

  it('tells an Owner who stands behind a connection, and nothing that is a credential', () => {
    const [fork, rules, tools] = describeMethodologyConnections(SETTING, bindings, {
      privileged: true,
    });

    expect(fork).toMatchObject({ installationAccount: 'acme-org' });
    expect(rules).toMatchObject({ delegatedBy: 'Ada Owner' });
    expect(tools).toMatchObject({
      roleArn: 'arn:aws:iam::111122223333:role/tools',
      region: 'eu-west-1',
    });
    const reported = JSON.stringify([fork, rules, tools]);
    for (const hidden of ['owner-a', 'aidlc:x', 'credentialRef', 'installationId', 'bindingKey']) {
      expect(reported).not.toContain(hidden);
    }
  });

  it('reports a connection that is no longer valid with its reason', () => {
    const invalid = delegated(RULES, { status: 'invalid', invalidReason: 'delegator_removed' });

    expect(describeMethodologyConnections(SETTING, [invalid])[1]).toMatchObject({
      status: 'invalid',
      invalidReason: 'delegator_removed',
      authType: 'gitlab-oauth',
    });
  });

  it('reports a repository without a connection as unbound', () => {
    expect(describeMethodologyConnections(SETTING, [], { privileged: true })[0]).toStrictEqual({
      ...FORK,
      authType: null,
      status: 'unbound',
      invalidReason: 'binding_required',
      verifiedAt: null,
    });
  });

  it('reports nothing for a setting without a repository of a provider', () => {
    expect(describeMethodologyConnections(null, bindings)).toEqual([]);
  });
});

describe('methodologyConnectionIssues', () => {
  it('names the field of each repository that got no connection, in fixed words', () => {
    const issues = methodologyConnectionIssues(SETTING, [
      { ...TOOLS, code: 'CODECOMMIT_REGION_MISMATCH' },
      {
        provider: 'github',
        repository: 'acme/aidlc-fork',
        code: 'DELEGATION_CONFIRMATION_REQUIRED',
      },
    ]);

    expect(issues).toStrictEqual([
      {
        path: 'settings.repository',
        code: 'DELEGATION_CONFIRMATION_REQUIRED',
        message: 'Confirm that your identity may be used for this repository.',
      },
      {
        path: 'settings.plugins[2].repository',
        code: 'CODECOMMIT_REGION_MISMATCH',
        message: 'The repository is not in the region of the CodeCommit connection.',
      },
    ]);
  });

  it('names every field of a repository the setting names twice', () => {
    const twice = settingOf({ ...FORK, plugins: [{ ...FORK, ref: 'plugins' }] });

    expect(
      methodologyConnectionIssues(twice, [{ ...FORK, code: 'CONNECTION_REQUIRED' }]).map(
        (issue) => issue.path,
      ),
    ).toEqual(['settings.repository', 'settings.plugins[0].repository']);
  });

  it('has words for every code of a refusal, and the same ones for a code it does not know', () => {
    const wordsFor = (code) =>
      methodologyConnectionIssues(SETTING, [{ ...FORK, code }]).map((issue) => issue.message)[0];
    const unreadable = wordsFor('VERIFICATION_FAILED');

    expect(unreadable).toMatch(/could not be read through this connection/);
    for (const code of ['SOMETHING_NEW', 'constructor', undefined]) {
      expect(wordsFor(code)).toBe(unreadable);
    }
    for (const code of [
      'CONNECTION_WAY_REQUIRED',
      'DELEGATION_CONFIRMATION_REQUIRED',
      'CONNECTION_REQUIRED',
      'MISSING_SCOPES',
      'CREDENTIAL_REFRESH_FAILED',
      'INSUFFICIENT_REPOSITORY_ACCESS',
      'APP_CONFIG_INCOMPLETE',
      'APP_INSTALLATION_UNAVAILABLE',
      'CODECOMMIT_NOT_CONFIGURED',
      'CODECOMMIT_REGION_MISMATCH',
      'ROLE_ASSUMPTION_DENIED',
    ]) {
      expect(wordsFor(code)).not.toBe(unreadable);
      expect(wordsFor(code)).not.toMatch(/acme|fork/i);
    }
  });

  // A start is refused with the reason a connection of the space reports.
  it('has words for the reasons a stored connection is not valid, and for a repository without one', () => {
    const wordsFor = (code) =>
      methodologyConnectionIssues(SETTING, [{ ...FORK, code }]).map((issue) => issue.message)[0];
    const unreadable = wordsFor('VERIFICATION_FAILED');
    const reasons = [
      'binding_required',
      'delegator_removed',
      'oauth_disconnected',
      'oauth_connection_unavailable',
      'oauth_refresh_failed',
      'oauth_scopes_missing',
      'github_app_uninstalled',
      'repository_access_revoked',
      'codecommit_role_denied',
    ];

    for (const code of reasons) {
      const words = wordsFor(code);
      expect(words, code).not.toBe(unreadable);
      expect(words, code).not.toMatch(/acme|fork/i);
      // The member who reads them need not be the one who made the connection.
      expect(words, code).not.toMatch(/\byou(r)?\b/i);
    }
    expect(new Set(reasons.map(wordsFor)).size).toBe(reasons.length);
    // A reason without words of its own keeps its code.
    expect(
      methodologyConnectionIssues(SETTING, [{ ...FORK, code: 'provider_forbidden' }]),
    ).toStrictEqual([
      { path: 'settings.repository', code: 'provider_forbidden', message: unreadable },
    ]);
  });

  it('gives no issue for a failure of a repository the setting does not name', () => {
    expect(
      methodologyConnectionIssues(SETTING, [
        { provider: 'github', repository: 'acme/other', code: 'CONNECTION_REQUIRED' },
      ]),
    ).toEqual([]);
    expect(methodologyConnectionIssues(SETTING)).toEqual([]);
  });
});

describe('normalizeNativeMethodologySave', () => {
  // Built into the values below, so no credential-shaped literal is in this file.
  const SECRET = 'hunter2secret';
  const SOURCE = { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3' };
  const valueOf = (raw) => {
    const result = normalizeNativeMethodology(raw);
    expect(result.valid).toBe(true);
    return result.value;
  };
  const PLUGIN = { provider: 'gitlab', repository: 'acme/rules' };
  const settings = {
    ...SOURCE,
    plugins: [PLUGIN, { repository: 'https://example.com/acme/public' }],
  };
  const save = (more) => normalizeNativeMethodologySave({ id: 'aidlc', settings, ...more });

  it('is the setting as normalizeNativeMethodology gives it, with nothing to connect, for a save that says no more', () => {
    for (const raw of [undefined, null, {}, { id: 'aidlc', settings }, 'aidlc', { id: 'other' }]) {
      const { connect, ...result } = normalizeNativeMethodologySave(raw);
      expect(result).toEqual(normalizeNativeMethodology(raw));
      expect(connect).toEqual({ ways: [], confirmDelegation: false });
    }
  });

  it('takes the way of each repository and the word for the identity out of the setting', () => {
    const result = save({
      connections: [
        { provider: 'github', repository: 'acme/aidlc-fork', authType: 'github-app' },
        { ...PLUGIN, authType: 'gitlab-oauth' },
      ],
      confirmDelegation: true,
    });

    expect(result.valid).toBe(true);
    expect(result.connect).toEqual({
      ways: [
        { provider: 'github', repository: 'acme/aidlc-fork', authType: 'github-app' },
        { ...PLUGIN, authType: 'gitlab-oauth' },
      ],
      confirmDelegation: true,
    });
    // What is stored knows neither key.
    expect(result.value).toEqual(valueOf({ id: 'aidlc', settings }));
    expect(result.value).not.toHaveProperty('connections');
    expect(result.value).not.toHaveProperty('confirmDelegation');
  });

  it('names a repository as the setting spells it, whatever spelling the way came with', () => {
    const { valid, connect } = save({
      connections: [
        {
          provider: 'github',
          repository: 'https://github.com/Acme/AIDLC-Fork.git',
          authType: 'github-oauth',
        },
      ],
    });

    expect(valid).toBe(true);
    expect(connect.ways).toEqual([
      { provider: 'github', repository: 'acme/aidlc-fork', authType: 'github-oauth' },
    ]);
  });

  it('takes one way for a repository the setting names twice, and refuses two', () => {
    const twice = { ...SOURCE, plugins: [{ ...SOURCE, ref: 'plugins' }] };
    const way = (authType) => ({ provider: 'github', repository: SOURCE.repository, authType });

    const same = normalizeNativeMethodologySave({
      settings: twice,
      connections: [way('github-app'), way('github-app')],
    });
    expect(same.valid).toBe(true);
    expect(same.connect.ways).toEqual([way('github-app')]);

    const different = normalizeNativeMethodologySave({
      settings: twice,
      connections: [way('github-app'), way('github-oauth')],
    });
    expect(different.valid).toBe(false);
    expect(different.issues).toEqual([
      { path: 'connections[1].authType', message: 'Differs from an earlier entry.' },
    ]);
  });

  it.each([
    ['connections that are no list', { connections: { github: 'github-app' } }, ['connections']],
    ['an entry that is no object', { connections: ['github-app'] }, ['connections[0]']],
    [
      'a way of another provider',
      { connections: [{ ...PLUGIN, authType: 'github-app' }] },
      ['connections[0].authType'],
    ],
    [
      'a way that is not known',
      { connections: [{ ...PLUGIN, authType: 'ssh-key' }] },
      ['connections[0].authType'],
    ],
    [
      'a way that is a list',
      { connections: [{ ...PLUGIN, authType: ['gitlab-oauth'] }] },
      ['connections[0].authType'],
    ],
    [
      'a way that is an object which cannot be made text',
      { connections: [{ ...PLUGIN, authType: { toString: 1 } }] },
      ['connections[0].authType'],
    ],
    [
      'a way named like a property every object has',
      { connections: [{ ...PLUGIN, authType: 'constructor' }] },
      ['connections[0].authType'],
    ],
    [
      'a repository the setting does not name',
      { connections: [{ provider: 'github', repository: 'acme/other', authType: 'github-app' }] },
      ['connections[0].repository'],
    ],
    [
      'a repository the setting names without a provider',
      {
        connections: [
          {
            provider: 'github',
            repository: 'https://example.com/acme/public',
            authType: 'github-app',
          },
        ],
      },
      ['connections[0].repository'],
    ],
    [
      'a key it does not know',
      { connections: [{ ...PLUGIN, authType: 'gitlab-oauth', userId: 'someone-else' }] },
      ['connections[0].userId'],
    ],
    [
      'a word for the identity that is no boolean',
      { confirmDelegation: 'true' },
      ['confirmDelegation'],
    ],
  ])('refuses %s', (_name, more, paths) => {
    const result = save(more);

    expect(result.valid).toBe(false);
    expect(result.value).toBeNull();
    expect(result.connect).toEqual({ ways: [], confirmDelegation: false });
    expect(result.issues.map((issue) => issue.path)).toEqual(paths);
  });

  it('reports every issue of a save, and repeats no refused value', () => {
    const result = save({
      connections: [
        { provider: 'github', repository: `acme/${SECRET}`, authType: `way-${SECRET}` },
      ],
      confirmDelegation: SECRET,
    });

    expect(result.issues.map((issue) => issue.path)).toEqual([
      'connections[0].authType',
      'connections[0].repository',
      'confirmDelegation',
    ]);
    expect(JSON.stringify(result.issues)).not.toContain(SECRET);
  });

  it('does not judge the ways of a setting that does not pass', () => {
    const result = normalizeNativeMethodologySave({
      id: 'aidlc',
      settings: { provider: 'github' },
      connections: [{ provider: 'github', repository: 'acme/other', authType: 'gitlab-oauth' }],
    });

    expect(result.issues.map((issue) => issue.path)).toEqual(['settings.repository']);
  });

  it('leaves both keys refused where a setting is stored or captured', () => {
    const withWays = { id: 'aidlc', settings: SOURCE, connections: [], confirmDelegation: true };

    expect(parseStoredNativeMethodology(JSON.stringify(withWays))).toEqual({
      value: null,
      invalid: true,
    });
    expect(parseCapturedNativeMethodology(withWays)).toEqual({ value: null, invalid: true });
  });
});
