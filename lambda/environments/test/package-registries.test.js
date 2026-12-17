import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPackageRegistryStore } from '../../shared/package-registry-store.js';
import { TEST_CA_PEM } from '../../shared/test/fixtures/package-registry-ca.js';
import {
  createFakeRegistryTable,
  createFakeSecretStore,
} from '../../shared/test/helpers/package-registry-fakes.js';
import { createRegistryApi } from '../package-registries.js';
import { responseError } from '../request.js';

const NOW = Date.parse('2026-12-16T10:00:00.000Z');
const TOKEN = 'registry-token-value';
const PASSED = { category: 'passed', durationMs: 12 };
const REJECTED = { category: 'credentials_rejected', durationMs: 9 };
const NOT_RUN = { category: 'not_run', reason: 'runtime_unavailable', durationMs: 3 };

const claims = (groups) => ({
  requestContext: {
    authorizer: { claims: { sub: 'user-1', email: 'admin@example.com', 'cognito:groups': groups } },
  },
});
const ADMIN = claims('platform-admin');
const MEMBER = claims('member');

const npmBody = (overrides = {}) => ({
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm-group/',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'token', token: TOKEN },
  caPem: null,
  ...overrides,
});

const setup = ({ environments = [], revisions = {}, sandbox = null, executions = [] } = {}) => {
  let clock = NOW;
  let nextId = 0;
  const table = createFakeRegistryTable();
  const ssm = createFakeSecretStore();
  const registryStore = createPackageRegistryStore({
    ddb: table,
    ssm,
    tableName: 'registry',
    ssmBase: '/aidlc/agent-settings',
    clock: () => new Date(clock),
    ids: () => `reg-${(nextId += 1)}`,
  });
  // The environment records live in the table of the definitions, as deployed.
  for (const environment of environments) {
    table.put({ pk: `ENV#${environment.environmentId}`, sk: 'META', ...environment });
  }
  const environmentOf = (item) =>
    item && Object.fromEntries(Object.entries(item).filter(([key]) => !['pk', 'sk'].includes(key)));
  const storedEnvironment = (environmentId) => environmentOf(table.get(`ENV#${environmentId}`));
  const environmentStore = {
    listEnvironments: vi.fn(async () =>
      [...table.items.values()].filter((item) => item.pk.startsWith('ENV#')).map(environmentOf),
    ),
    getRevision: vi.fn(async (environmentId, revisionId) => revisions[revisionId] ?? null),
  };
  // The next result per registry name; every test passes unless a result is set.
  const outcomes = new Map();
  // A connection test waits here while `pauseTests` is on, so that another
  // request can arrive in the middle of a save.
  const waitingTests = [];
  let testsPaused = false;
  const tester = {
    testRegistries: vi.fn(async (entries) => {
      if (testsPaused) await new Promise((resolve) => waitingTests.push(resolve));
      return new Map(entries.map((entry) => [entry.key, outcomes.get(entry.name) ?? PASSED]));
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const readSandbox = vi.fn(async () => sandbox);
  const listActiveExecutions = vi.fn(async () => executions);
  const api = createRegistryApi({
    environmentStore,
    registryStore,
    tester,
    readSandbox,
    listActiveExecutions,
    logger,
    now: () => clock,
  });
  const respond = (statusCode, body) => ({ statusCode, body });
  const registries = (method, rest = [], { body, query, as = ADMIN } = {}) =>
    api.handleRegistries({
      event: {
        httpMethod: method,
        body: body === undefined ? null : JSON.stringify(body),
        queryStringParameters: query ?? null,
        ...as,
      },
      response: respond,
      actor: 'admin@example.com',
      rest,
    });
  const selection = (method, environmentId, { body, as = ADMIN } = {}) =>
    api.handleSelection({
      event: { httpMethod: method, body: body === undefined ? null : JSON.stringify(body), ...as },
      response: respond,
      admin: as === ADMIN,
      actor: 'admin@example.com',
      environment: storedEnvironment(environmentId),
    });
  const create = async (overrides = {}) =>
    (await registries('POST', [], { body: npmBody(overrides) })).body.registry;
  return {
    api,
    table,
    ssm,
    registryStore,
    environmentStore,
    tester,
    outcomes,
    logger,
    readSandbox,
    listActiveExecutions,
    registries,
    selection,
    create,
    environment: storedEnvironment,
    pauseTests: () => {
      testsPaused = true;
    },
    /** Resolves once `count` connection tests wait. */
    testsWaiting: (count) => vi.waitFor(() => expect(waitingTests).toHaveLength(count)),
    releaseTests: () => {
      testsPaused = false;
      for (const release of waitingTests.splice(0)) release();
    },
    advance: (ms) => {
      clock += ms;
    },
  };
};

// What the Lambda entry point answers when a request ends with an error.
const answered = (request) =>
  request.catch((error) => responseError((statusCode, body) => ({ statusCode, body }), error));

const customEnvironment = (overrides = {}) => ({
  environmentId: 'java-team',
  name: 'Java team',
  status: 'READY',
  publishedRevisionId: 'rev-new',
  registryIds: [],
  ...overrides,
});
const REVISIONS = {
  'rev-new': { verification: { packageRegistries: true } },
  'rev-old': { verification: { ok: true } },
};

describe('package registry definitions', () => {
  let context;
  beforeEach(() => {
    context = setup();
  });

  it('saves a new definition as verified when its connection test passes', async () => {
    const response = await context.registries('POST', [], { body: npmBody() });

    expect(response.statusCode).toBe(201);
    expect(response.body.test).toMatchObject({ category: 'passed', passed: true });
    expect(response.body.registry).toMatchObject({
      registryId: 'reg-1',
      name: 'Corp npm',
      url: 'https://nexus.example.com/repository/npm-group',
      auth: { kind: 'token', username: null, secretSet: true },
      verification: { status: 'verified', override: null },
      revision: 1,
    });
    // The test ran with the values of the form, the unsaved token included.
    expect(context.tester.testRegistries.mock.calls[0][0][0]).toMatchObject({
      name: 'Corp npm',
      url: 'https://nexus.example.com/repository/npm-group',
      secret: TOKEN,
    });
    expect([...context.ssm.parameters.values()]).toEqual([TOKEN]);
  });

  it('never returns or logs the secret', async () => {
    const created = await context.registries('POST', [], { body: npmBody() });
    const list = await context.registries('GET');
    const detail = await context.registries('GET', ['reg-1']);
    const retest = await context.registries('POST', ['reg-1', 'test']);

    for (const response of [created, list, detail, retest]) {
      expect(JSON.stringify(response.body)).not.toContain(TOKEN);
    }
    expect(JSON.stringify(context.logger.info.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(context.table.get('PKGREG#reg-1'))).not.toContain(TOKEN);
  });

  it('writes nothing when the test fails and the administrator has not confirmed', async () => {
    context.outcomes.set('Corp npm', REJECTED);

    const response = await context.registries('POST', [], { body: npmBody() });

    expect(response.statusCode).toBe(422);
    expect(response.body).toMatchObject({
      code: 'PACKAGE_REGISTRY_TEST_FAILED',
      test: {
        category: 'credentials_rejected',
        passed: false,
        couldNotRun: false,
        cause: 'The registry rejected the credentials.',
      },
    });
    expect(context.table.items.size).toBe(0);
    expect(context.ssm.parameters.size).toBe(0);
  });

  it('saves with "Save anyway" as not verified and records who confirmed', async () => {
    context.outcomes.set('Corp npm', REJECTED);

    const response = await context.registries('POST', [], {
      body: npmBody({ saveAnyway: true }),
    });

    expect(response.statusCode).toBe(201);
    expect(response.body.registry.verification).toMatchObject({
      status: 'not_verified',
      category: 'credentials_rejected',
      override: { by: 'admin@example.com', at: '2026-12-16T10:00:00.000Z' },
    });
    expect(context.logger.info).toHaveBeenCalledWith(
      'Package registry saved without a passed test',
      {
        registryId: 'reg-1',
        registryName: 'Corp npm',
        actor: 'admin@example.com',
        category: 'credentials_rejected',
      },
    );
  });

  it('treats a test that could not run as distinct from a failed test', async () => {
    context.outcomes.set('Corp npm', NOT_RUN);

    const refused = await context.registries('POST', [], { body: npmBody() });
    const confirmed = await context.registries('POST', [], {
      body: npmBody({ saveAnyway: true }),
    });

    expect(refused.statusCode).toBe(422);
    expect(refused.body.test).toMatchObject({
      category: 'not_run',
      couldNotRun: true,
      reason: 'runtime_unavailable',
    });
    expect(confirmed.body.registry.verification).toMatchObject({
      status: 'not_verified',
      testedAt: null,
      override: { by: 'admin@example.com' },
    });
  });

  it('ignores a saveAnyway value that is not the boolean true', async () => {
    context.outcomes.set('Corp npm', REJECTED);

    const response = await context.registries('POST', [], {
      body: npmBody({ saveAnyway: 'true' }),
    });

    expect(response.statusCode).toBe(422);
    expect(context.table.items.size).toBe(0);
  });

  it('rejects invalid input with the fields named and runs no test', async () => {
    const response = await context.registries('POST', [], {
      body: npmBody({ url: 'https://user:pw@nexus.example.com/npm', mode: 'additional' }),
    });

    expect(response.statusCode).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(response.body.issues.map((issue) => issue.field)).toEqual(['url', 'scopes']);
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
  });

  it('rejects a duplicate name, without regard to case, before it tests', async () => {
    await context.create();
    context.tester.testRegistries.mockClear();

    const response = await context.registries('POST', [], {
      body: npmBody({ name: 'CORP NPM' }),
    });

    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('PACKAGE_REGISTRY_NAME_TAKEN');
    expect(response.body.error).toContain('"Corp npm"');
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
  });

  it('lists definitions by name with the environments that select them', async () => {
    const zeta = await context.create({ name: 'zeta' });
    await context.create({ name: 'Alpha' });
    const local = setup({
      environments: [
        customEnvironment({ registryIds: [zeta.registryId] }),
        customEnvironment({
          environmentId: 'old',
          name: 'Old',
          status: 'RETIRED',
          registryIds: [zeta.registryId],
        }),
      ],
    });
    await local.create({ name: 'zeta' });
    await local.create({ name: 'Alpha' });

    const response = await local.registries('GET');

    expect(response.statusCode).toBe(200);
    expect(response.body.limits).toEqual({ max: 50, maxPerEnvironment: 10 });
    expect(response.body.registries.map((registry) => registry.name)).toEqual(['Alpha', 'zeta']);
    expect(response.body.registries[1].environments).toEqual([
      { environmentId: 'java-team', name: 'Java team' },
    ]);
    expect(response.body.registries[0].environments).toEqual([]);
  });

  it('changes name, mode and scopes without a test and keeps the verification', async () => {
    context.outcomes.set('Corp npm', REJECTED);
    const created = await context.create({ saveAnyway: true });
    context.tester.testRegistries.mockClear();

    const response = await context.registries('PUT', [created.registryId], {
      body: npmBody({
        name: 'Corp npm scoped',
        mode: 'additional',
        scopes: ['@acme'],
        auth: { kind: 'token' },
        revision: 1,
      }),
    });

    expect(response.statusCode).toBe(200);
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
    expect(response.body.registry).toMatchObject({
      name: 'Corp npm scoped',
      mode: 'additional',
      scopes: ['@acme'],
      revision: 2,
      verification: { status: 'not_verified', override: { by: 'admin@example.com' } },
    });
  });

  it('tests a changed URL with the stored secret and clears the override on a pass', async () => {
    context.outcomes.set('Corp npm', REJECTED);
    const created = await context.create({ saveAnyway: true });
    context.outcomes.delete('Corp npm');
    context.tester.testRegistries.mockClear();

    const response = await context.registries('PUT', [created.registryId], {
      body: npmBody({
        url: 'https://nexus.example.com/repository/npm-other',
        auth: { kind: 'token', token: '' },
        revision: 1,
      }),
    });

    expect(response.statusCode).toBe(200);
    expect(context.tester.testRegistries.mock.calls[0][0][0]).toMatchObject({
      url: 'https://nexus.example.com/repository/npm-other',
      secret: TOKEN,
    });
    expect(response.body.registry.verification).toMatchObject({
      status: 'verified',
      override: null,
    });
    expect(response.body.registry.auth.secretSet).toBe(true);
  });

  it('keeps the stored definition when the test of changed values fails', async () => {
    const created = await context.create();
    context.outcomes.set('Corp npm', REJECTED);

    const response = await context.registries('PUT', [created.registryId], {
      body: npmBody({ auth: { kind: 'token', token: 'another-token-value' }, revision: 1 }),
    });

    expect(response.statusCode).toBe(422);
    expect(context.table.get('PKGREG#reg-1')).toMatchObject({
      revision: 1,
      secretVersion: 1,
      verification: { status: 'verified' },
    });
    expect([...context.ssm.parameters.values()]).toEqual([TOKEN]);
  });

  it('rejects the second of two concurrent edits and overwrites nothing', async () => {
    const created = await context.create();
    await context.registries('PUT', [created.registryId], {
      body: npmBody({ name: 'First edit', auth: { kind: 'token' }, revision: 1 }),
    });

    const response = await context.registries('PUT', [created.registryId], {
      body: npmBody({ name: 'Second edit', auth: { kind: 'token' }, revision: 1 }),
    });

    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('PACKAGE_REGISTRY_CHANGED');
    expect(context.table.get('PKGREG#reg-1').name).toBe('First edit');
  });

  it('keeps the credential of the accepted change when two administrators change it at once', async () => {
    const created = await context.create();
    context.pauseTests();
    const change = (token) =>
      answered(
        context.registries('PUT', [created.registryId], {
          body: npmBody({ auth: { kind: 'token', token }, revision: 1 }),
        }),
      );

    const first = change('token-of-the-first');
    const second = change('token-of-the-second');
    await context.testsWaiting(2);
    context.releaseTests();
    const responses = await Promise.all([first, second]);

    expect(responses.map((response) => response.statusCode).toSorted()).toEqual([200, 409]);
    expect(responses.find((response) => response.statusCode === 409).body.code).toBe(
      'PACKAGE_REGISTRY_CHANGED',
    );
    const accepted = responses[0].statusCode === 200 ? 'token-of-the-first' : 'token-of-the-second';
    // A stage of an intent reads the credential of the change that was saved.
    await expect(
      context.registryStore.resolveRegistry({ registryId: created.registryId, name: created.name }),
    ).resolves.toMatchObject({ secret: accepted });
    // The replaced credential and the one of the rejected change are gone.
    expect([...context.ssm.parameters.values()]).toEqual([accepted]);
  });

  it('rejects a mode change that would conflict in an environment that selects it', async () => {
    const local = setup({
      environments: [customEnvironment({ registryIds: ['reg-1', 'reg-2'] })],
    });
    await local.create({ name: 'Default npm' });
    await local.create({ name: 'Scoped npm', mode: 'additional', scopes: ['@acme'] });

    const response = await local.registries('PUT', ['reg-2'], {
      body: npmBody({ name: 'Scoped npm', mode: 'replace', auth: { kind: 'token' }, revision: 1 }),
    });

    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('PACKAGE_REGISTRY_CONFLICT');
    expect(response.body.conflicts).toEqual([
      expect.objectContaining({
        environmentId: 'java-team',
        environmentName: 'Java team',
        registryName: 'Default npm',
      }),
    ]);
    expect(response.body.error).toContain('"Java team"');
    expect(response.body.error).toContain('"Default npm"');
    expect(local.table.get('PKGREG#reg-2').mode).toBe('additional');
  });

  it('refuses to delete a definition an environment selects and names the environment', async () => {
    const local = setup({ environments: [customEnvironment({ registryIds: ['reg-1'] })] });
    await local.create();

    const response = await local.registries('DELETE', ['reg-1']);

    expect(response.statusCode).toBe(409);
    expect(response.body).toMatchObject({
      code: 'PACKAGE_REGISTRY_IN_USE',
      environments: [{ environmentId: 'java-team', name: 'Java team' }],
    });
    expect(response.body.error).toContain('"Java team"');
    expect(local.table.get('PKGREG#reg-1')).toBeDefined();
  });

  it('deletes an unselected definition together with its secret', async () => {
    await context.create();

    const stale = await context.registries('DELETE', ['reg-1'], { query: { revision: '7' } });
    const response = await context.registries('DELETE', ['reg-1'], { query: { revision: '1' } });

    expect(stale.statusCode).toBe(409);
    expect(response.statusCode).toBe(200);
    expect(context.table.get('PKGREG#reg-1')).toBeUndefined();
    expect(context.ssm.parameters.size).toBe(0);
    expect(context.logger.info).toHaveBeenCalledWith('Package registry deleted', {
      registryId: 'reg-1',
      registryName: 'Corp npm',
      actor: 'admin@example.com',
    });
  });

  it('reports the running intents that hold a definition', async () => {
    const local = setup({
      executions: [
        { packageRegistries: [{ registryId: 'reg-1', name: 'Corp npm', family: 'npm' }] },
        { packageRegistries: [{ registryId: 'reg-9', name: 'Other', family: 'maven' }] },
        {},
      ],
    });
    await local.create({ caPem: TEST_CA_PEM });

    const response = await local.registries('GET', ['reg-1']);

    expect(response.body.runningIntents).toBe(1);
    expect(response.body.registry.caPem).toContain('BEGIN CERTIFICATE');
    expect(response.body.registry.caCertificates).toHaveLength(1);
  });

  it('still answers when the running intents cannot be counted', async () => {
    await context.create();
    context.listActiveExecutions.mockRejectedValue(new Error('throttled'));

    const response = await context.registries('GET', ['reg-1']);

    expect(response.statusCode).toBe(200);
    expect(response.body.runningIntents).toBeNull();
    expect(context.logger.warn).toHaveBeenCalled();
  });

  it('retests a saved definition: a failure sets failed, a pass sets verified', async () => {
    await context.create();
    context.outcomes.set('Corp npm', REJECTED);

    const failed = await context.registries('POST', ['reg-1', 'test']);
    context.outcomes.delete('Corp npm');
    const passed = await context.registries('POST', ['reg-1', 'test']);

    expect(failed.body.registry.verification).toMatchObject({
      status: 'failed',
      category: 'credentials_rejected',
    });
    expect(failed.body.registry.revision).toBe(1);
    expect(passed.body.registry.verification.status).toBe('verified');
    expect(context.tester.testRegistries.mock.calls.at(-1)[0][0].secret).toBe(TOKEN);
  });

  it('changes no status when a retest could not run, and keeps an override on a failure', async () => {
    context.outcomes.set('Corp npm', REJECTED);
    await context.create({ saveAnyway: true });

    const failed = await context.registries('POST', ['reg-1', 'test']);
    context.outcomes.set('Corp npm', NOT_RUN);
    const notRun = await context.registries('POST', ['reg-1', 'test']);

    expect(failed.body.registry.verification).toMatchObject({
      status: 'not_verified',
      override: { by: 'admin@example.com' },
    });
    expect(notRun.body.test.couldNotRun).toBe(true);
    expect(notRun.body.registry.verification).toEqual(failed.body.registry.verification);
  });

  it('asks for the secret again when the stored one cannot be read', async () => {
    await context.create();
    context.ssm.parameters.clear();

    const error = await context.registries('POST', ['reg-1', 'test']).catch((caught) => caught);

    expect(error).toMatchObject({ statusCode: 409, code: 'PACKAGE_REGISTRY_SECRET_UNREADABLE' });
    expect(error.message).toContain('"Corp npm"');
    expect(context.tester.testRegistries).toHaveBeenCalledTimes(1);
  });

  it('tests the values of a form without storing anything', async () => {
    const response = await context.registries('POST', ['test'], {
      body: { family: 'npm', url: 'https://nexus.example.com/npm', auth: { kind: 'none' } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body.test.passed).toBe(true);
    expect(context.table.items.size).toBe(0);
  });

  it('tests an edited form with the stored secret when the secret field is untouched', async () => {
    await context.create();
    context.tester.testRegistries.mockClear();

    const response = await context.registries('POST', ['test'], {
      body: npmBody({ registryId: 'reg-1', auth: { kind: 'token', token: '' } }),
    });
    const unknown = await context.registries('POST', ['test'], {
      body: npmBody({ registryId: 'reg-404' }),
    });

    expect(response.statusCode).toBe(200);
    expect(context.tester.testRegistries.mock.calls[0][0][0].secret).toBe(TOKEN);
    expect(JSON.stringify(response.body)).not.toContain(TOKEN);
    expect(unknown.statusCode).toBe(404);
  });

  it('rejects a form test whose connection values are invalid', async () => {
    const response = await context.registries('POST', ['test'], {
      body: { family: 'npm', url: 'ftp://nexus.example.com', auth: { kind: 'token', token: '' } },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body.issues.map((issue) => issue.field)).toEqual(['auth.token', 'url']);
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
  });

  it('warns when a strict sandbox allowlist does not contain the registry host', async () => {
    const strict = (allowedDomains) => ({
      enabled: true,
      applied: { settings: { network: { strictAllowlist: true, allowedDomains } } },
    });
    const blocked = setup({ sandbox: strict(['registry.npmjs.org']) });
    const allowed = setup({ sandbox: strict(['*.example.com']) });

    const warned = await blocked.registries('POST', [], { body: npmBody() });
    const quiet = await allowed.registries('POST', [], { body: npmBody() });

    expect(warned.body.registry.sandboxWarning.host).toBe('nexus.example.com');
    expect(warned.body.registry.sandboxWarning.message).toContain('network.allowedDomains');
    expect(quiet.body.registry).not.toHaveProperty('sandboxWarning');
  });

  it('works without the warning when the sandbox settings cannot be read', async () => {
    context.readSandbox.mockRejectedValue(new Error('no table'));

    const response = await context.registries('POST', [], { body: npmBody() });

    expect(response.statusCode).toBe(201);
    expect(response.body.registry).not.toHaveProperty('sandboxWarning');
  });

  it.each([
    ['GET', []],
    ['POST', []],
    ['POST', ['test']],
    ['GET', ['reg-1']],
    ['PUT', ['reg-1']],
    ['DELETE', ['reg-1']],
    ['POST', ['reg-1', 'test']],
  ])('denies %s %j to a user who is not a platform administrator', async (method, rest) => {
    await context.create();
    context.tester.testRegistries.mockClear();
    context.table.sent.length = 0;

    const response = await context.registries(method, rest, {
      body: npmBody({ name: 'Other', revision: 1 }),
      as: MEMBER,
    });

    expect(response.statusCode).toBe(403);
    expect(response.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    // Nothing is read, written or probed.
    expect(context.table.sent).toHaveLength(0);
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
    expect(context.environmentStore.listEnvironments).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown definition and 405 for an unsupported method', async () => {
    expect((await context.registries('GET', ['reg-404'])).statusCode).toBe(404);
    expect((await context.registries('DELETE', [])).statusCode).toBe(405);
    expect((await context.registries('GET', ['reg-1', 'other'])).statusCode).toBe(404);
  });
});

describe('registry selection of an environment', () => {
  const twoRegistries = async (context) => {
    await context.create({ name: 'Corp npm' });
    await context.create({
      name: 'Corp maven',
      family: 'maven',
      url: 'https://nexus.example.com/repository/maven-public',
      auth: { kind: 'basic', username: 'reader', password: 'reader-password' },
    });
  };

  it('saves a selection whose definitions passed a test in the last 10 minutes untested', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await twoRegistries(context);
    context.tester.testRegistries.mockClear();
    context.advance(9 * 60 * 1000);

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-2', 'reg-1'] },
    });

    expect(response.statusCode).toBe(200);
    expect(context.tester.testRegistries).toHaveBeenCalledWith([], { actor: 'admin@example.com' });
    expect(context.environment('java-team').registryIds).toEqual(['reg-2', 'reg-1']);
    expect(response.body.registries.map((registry) => registry.name)).toEqual([
      'Corp maven',
      'Corp npm',
    ]);
  });

  it('tests every definition without a recent pass in one runtime call', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await twoRegistries(context);
    context.tester.testRegistries.mockClear();
    context.advance(11 * 60 * 1000);

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1', 'reg-2'] },
    });

    expect(response.statusCode).toBe(200);
    expect(context.tester.testRegistries).toHaveBeenCalledTimes(1);
    expect(
      context.tester.testRegistries.mock.calls[0][0].map(({ key, secret }) => [key, secret]),
    ).toEqual([
      ['reg-1', TOKEN],
      ['reg-2', 'reader-password'],
    ]);
    expect(response.body.tests.map((entry) => entry.test.category)).toEqual(['passed', 'passed']);
    expect(JSON.stringify(response.body)).not.toContain('reader-password');
  });

  it('stops on a failed test, records the failure and saves nothing', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await twoRegistries(context);
    context.advance(11 * 60 * 1000);
    context.outcomes.set('Corp maven', REJECTED);

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1', 'reg-2'] },
    });

    expect(response.statusCode).toBe(422);
    expect(response.body.code).toBe('PACKAGE_REGISTRY_TEST_FAILED');
    expect(response.body.tests).toEqual([
      expect.objectContaining({ name: 'Corp npm', needsConfirmation: false }),
      expect.objectContaining({
        name: 'Corp maven',
        needsConfirmation: true,
        test: expect.objectContaining({ category: 'credentials_rejected' }),
      }),
    ]);
    expect(context.environment('java-team').registryIds).toEqual([]);
    // The failure is recorded although the administrator did not continue.
    expect(context.table.get('PKGREG#reg-2').verification.status).toBe('failed');
  });

  it('saves with the confirmation, recorded per definition that needed it', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await twoRegistries(context);
    context.advance(11 * 60 * 1000);
    context.outcomes.set('Corp maven', REJECTED);

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1', 'reg-2'], saveAnyway: true },
    });

    expect(response.statusCode).toBe(200);
    expect(context.environment('java-team').registryIds).toEqual(['reg-1', 'reg-2']);
    expect(context.table.get('PKGREG#reg-2').verification).toMatchObject({
      status: 'not_verified',
      override: { by: 'admin@example.com' },
    });
    expect(context.table.get('PKGREG#reg-1').verification).toMatchObject({
      status: 'verified',
      override: null,
    });
    expect(context.logger.info).toHaveBeenCalledWith(
      'Package registry selected without a passed test',
      expect.objectContaining({ registryName: 'Corp maven', environmentId: 'java-team' }),
    );
  });

  it('asks for no confirmation again while an override holds', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    context.outcomes.set('Corp npm', REJECTED);
    await context.create({ saveAnyway: true });

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1'] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body.tests).toEqual([
      expect.objectContaining({ name: 'Corp npm', needsConfirmation: false }),
    ]);
    expect(context.table.get('PKGREG#reg-1').verification.status).toBe('not_verified');
  });

  it('stops when a test could not run and changes no status', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await context.create();
    context.advance(11 * 60 * 1000);
    context.outcomes.set('Corp npm', NOT_RUN);

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1'] },
    });

    expect(response.statusCode).toBe(422);
    expect(response.body.tests[0].test).toMatchObject({ couldNotRun: true });
    expect(context.table.get('PKGREG#reg-1').verification.status).toBe('verified');
  });

  describe('while the selection is tested', () => {
    // The pass of the definition is older than 10 minutes, so the save tests
    // it, and the test waits until the other request is done.
    const savingSelection = async () => {
      const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
      await context.create();
      context.advance(11 * 60 * 1000);
      context.pauseTests();
      const save = answered(
        context.selection('PUT', 'java-team', { body: { registryIds: ['reg-1'] } }),
      );
      await context.testsWaiting(1);
      return { context, save };
    };

    it('saves no selection of a definition that is deleted meanwhile', async () => {
      const { context, save } = await savingSelection();

      // No environment selects the definition yet, so it can be deleted.
      const removed = await context.registries('DELETE', ['reg-1'], { query: { revision: '1' } });
      context.releaseTests();
      const response = await save;

      expect(removed.statusCode).toBe(200);
      expect(response.statusCode).toBe(409);
      expect(response.body.code).toBe('PACKAGE_REGISTRY_CHANGED');
      expect(response.body.error).toContain('changed or deleted');
      expect(context.environment('java-team').registryIds).toEqual([]);
      // A new intent of the environment starts; it has no registry.
      await expect(
        context.registryStore.captureEnvironmentRegistries('java-team'),
      ).resolves.toEqual([]);
    });

    it('saves no selection of a definition that is changed meanwhile', async () => {
      const { context, save } = await savingSelection();

      // A change of the mode needs no test of its own.
      const changed = await context.registries('PUT', ['reg-1'], {
        body: npmBody({
          mode: 'additional',
          scopes: ['@acme'],
          auth: { kind: 'token' },
          revision: 1,
        }),
      });
      context.releaseTests();
      const response = await save;

      expect(changed.statusCode).toBe(200);
      expect(response.statusCode).toBe(409);
      expect(response.body.code).toBe('PACKAGE_REGISTRY_CHANGED');
      expect(context.environment('java-team').registryIds).toEqual([]);
    });

    it('saves no selection of an environment that is retired meanwhile', async () => {
      const { context, save } = await savingSelection();

      context.table.put({ ...context.table.get('ENV#java-team'), status: 'RETIRED' });
      context.releaseTests();
      const response = await save;

      expect(response.statusCode).toBe(409);
      expect(response.body.error).toBe('Retired environments cannot be changed');
      expect(context.environment('java-team').registryIds).toEqual([]);
    });

    it('saves the selection when nothing changed meanwhile', async () => {
      const { context, save } = await savingSelection();

      context.releaseTests();
      const response = await save;

      expect(response.statusCode).toBe(200);
      expect(context.environment('java-team').registryIds).toEqual(['reg-1']);
    });
  });

  it('accepts 10 definitions and rejects 11 with the limit stated', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    const ids = [];
    for (let index = 0; index < 11; index += 1) {
      const created = await context.create({
        name: `Scoped ${index}`,
        mode: 'additional',
        scopes: [`@team${index}`],
      });
      ids.push(created.registryId);
    }

    const eleven = await context.selection('PUT', 'java-team', { body: { registryIds: ids } });
    const ten = await context.selection('PUT', 'java-team', {
      body: { registryIds: ids.slice(0, 10) },
    });

    expect(eleven.statusCode).toBe(400);
    expect(eleven.body.error).toBe('An environment can select at most 10 registries.');
    expect(ten.statusCode).toBe(200);
  });

  it('rejects two replace definitions of one family and names both', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await context.create({ name: 'Corp npm' });
    await context.create({ name: 'Second npm' });
    context.tester.testRegistries.mockClear();

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1', 'reg-2'] },
    });

    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('PACKAGE_REGISTRY_CONFLICT');
    expect(response.body.conflicts[0].names).toEqual(['Corp npm', 'Second npm']);
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
    expect(context.environment('java-team').registryIds).toEqual([]);
  });

  it('refuses a selection for the Standard environment', async () => {
    const context = setup({
      environments: [customEnvironment({ environmentId: 'standard', name: 'Standard' })],
      revisions: REVISIONS,
    });
    await context.create();

    const response = await context.selection('PUT', 'standard', {
      body: { registryIds: ['reg-1'] },
    });
    const view = await context.selection('GET', 'standard');

    expect(response.statusCode).toBe(409);
    expect(response.body.code).toBe('STANDARD_ENVIRONMENT');
    expect(view.body.selectable).toBe(false);
  });

  it('refuses a selection for an environment whose published image is too old', async () => {
    const context = setup({
      environments: [customEnvironment({ publishedRevisionId: 'rev-old' })],
      revisions: REVISIONS,
    });
    await context.create();

    const refused = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1'] },
    });
    const cleared = await context.selection('PUT', 'java-team', { body: { registryIds: [] } });
    const view = await context.selection('GET', 'java-team');

    expect(refused.statusCode).toBe(409);
    expect(refused.body.code).toBe('PACKAGE_REGISTRY_RUNTIME_TOO_OLD');
    expect(cleared.statusCode).toBe(200);
    expect(view.body.runtimeSupported).toBe(false);
  });

  it('rejects ids that are unknown, repeated or not text', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await context.create();

    const unknown = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1', 'reg-404'] },
    });
    const repeated = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1', 'reg-1'] },
    });
    const wrongType = await context.selection('PUT', 'java-team', { body: { registryIds: 'x' } });

    expect(unknown.body.code).toBe('PACKAGE_REGISTRY_NOT_FOUND');
    expect([unknown.statusCode, repeated.statusCode, wrongType.statusCode]).toEqual([
      400, 400, 400,
    ]);
    expect(context.environment('java-team').registryIds).toEqual([]);
  });

  it('refuses to change the selection of a retired environment', async () => {
    const context = setup({
      environments: [customEnvironment({ status: 'RETIRED' })],
      revisions: REVISIONS,
    });

    const response = await context.selection('PUT', 'java-team', { body: { registryIds: [] } });

    expect(response.statusCode).toBe(409);
    expect(context.environment('java-team').registryIds).toEqual([]);
  });

  it('shows an administrator the selection with status, and marks deleted definitions', async () => {
    const context = setup({
      environments: [customEnvironment({ registryIds: ['reg-1', 'reg-gone'] })],
      revisions: REVISIONS,
    });
    await context.create();

    const response = await context.selection('GET', 'java-team');

    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      registryIds: ['reg-1', 'reg-gone'],
      missingRegistryIds: ['reg-gone'],
      selectable: true,
      runtimeSupported: true,
      limit: 10,
    });
    expect(response.body.registries[0]).toMatchObject({
      name: 'Corp npm',
      mode: 'replace',
      verification: { status: 'verified' },
    });
  });

  it('gives other users only the name and the tool family of each registry', async () => {
    const context = setup({
      environments: [customEnvironment({ registryIds: ['reg-1'] })],
      revisions: REVISIONS,
    });
    await context.create({ caPem: TEST_CA_PEM });

    const response = await context.selection('GET', 'java-team', { as: MEMBER });

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ registries: [{ name: 'Corp npm', family: 'npm' }] });
  });

  it('hides the selection of an unpublished or retired environment from other users', async () => {
    const context = setup({
      environments: [
        customEnvironment({ publishedRevisionId: null, registryIds: ['reg-1'] }),
        customEnvironment({ environmentId: 'old', status: 'RETIRED', registryIds: ['reg-1'] }),
      ],
    });
    await context.create();

    expect((await context.selection('GET', 'java-team', { as: MEMBER })).statusCode).toBe(404);
    expect((await context.selection('GET', 'old', { as: MEMBER })).statusCode).toBe(404);
  });

  it('denies a selection change to a user who is not a platform administrator', async () => {
    const context = setup({ environments: [customEnvironment()], revisions: REVISIONS });
    await context.create();
    context.tester.testRegistries.mockClear();
    context.table.sent.length = 0;

    const response = await context.selection('PUT', 'java-team', {
      body: { registryIds: ['reg-1'] },
      as: MEMBER,
    });

    expect(response.statusCode).toBe(403);
    expect(response.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    expect(context.table.sent).toHaveLength(0);
    expect(context.tester.testRegistries).not.toHaveBeenCalled();
    expect(context.environment('java-team').registryIds).toEqual([]);
  });
});
