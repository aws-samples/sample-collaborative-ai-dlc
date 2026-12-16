import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { preparePackageRegistries, RESOLVE_PACKAGE_REGISTRIES } from '../package-registry-setup.js';
import { TEST_CA_PEM } from '../../shared/test/fixtures/package-registry-ca.js';

const NPM_TOKEN = 'npm-token-value';
const MAVEN_PASSWORD = 'maven-password-value';
const MARK = 'Written by the platform for this stage.';

const npm = (fields = {}) => ({
  registryId: 'reg-1',
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm-group',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'token', username: null },
  secret: NPM_TOKEN,
  caPem: null,
  ...fields,
});
const maven = (fields = {}) => ({
  registryId: 'reg-2',
  name: 'Corp maven',
  family: 'maven',
  url: 'https://nexus.example.com/repository/maven-public',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'basic', username: 'reader' },
  secret: MAVEN_PASSWORD,
  caPem: null,
  ...fields,
});
const reference = ({ registryId, name, family }) => ({ registryId, name, family });

let root;
let home;
let checkout;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'aidlc-registry-setup-'));
  home = path.join(root, 'home');
  checkout = path.join(root, 'workspace');
  await fs.mkdir(home);
  await fs.mkdir(checkout);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const noJava = async () => {
  throw Object.assign(new Error('spawn java ENOENT'), { code: 'ENOENT' });
};

const setup = ({ definitions = [npm()], env = {}, exec = noJava, broker } = {}) => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ask = broker ?? vi.fn(async () => ({ ok: true, registries: definitions }));
  const prepare = (payload = {}) =>
    preparePackageRegistries(
      {
        packageRegistries: definitions.map(reference),
        executionId: 'e',
        projectId: 'p',
        ...payload,
      },
      { broker: ask, env: { HOME: home, ...env }, exec, grant: () => 'stage-grant', log },
    );
  return { prepare, ask, log };
};

const read = (...parts) => fs.readFile(path.join(home, ...parts), 'utf8');
const mode = async (...parts) => (await fs.stat(path.join(home, ...parts))).mode & 0o777;
const listed = async (directory) => (await fs.readdir(directory, { recursive: true })).toSorted();
const rejection = (promise) =>
  promise.then(
    () => null,
    (error) => error,
  );

describe('preparePackageRegistries', () => {
  it.each([
    ['no list', { packageRegistries: null }],
    ['an empty list', { packageRegistries: [] }],
    ['a payload from before the feature', { packageRegistries: undefined }],
  ])('does nothing at all for %s: no broker call, no file, no variable', async (_what, payload) => {
    const { prepare, ask, log } = setup();

    const prepared = await prepare(payload);

    expect(ask).not.toHaveBeenCalled();
    expect(prepared.env).toEqual({});
    expect(prepared.files).toEqual([]);
    expect(await listed(home)).toEqual([]);
    expect(log.info).not.toHaveBeenCalled();
    await prepared.release();
  });

  it('writes the files of the registry under the home directory only, for the owner only', async () => {
    const { prepare, ask } = setup();

    const prepared = await prepare();

    expect(ask).toHaveBeenCalledExactlyOnceWith({
      action: RESOLVE_PACKAGE_REGISTRIES,
      executionId: 'e',
      projectId: 'p',
    });
    expect(await read('.npmrc')).toContain(
      `//nexus.example.com/repository/npm-group/:_authToken=${NPM_TOKEN}`,
    );
    expect(prepared.files).toEqual(
      ['.npmrc', '.yarnrc.yml', '.bunfig.toml'].map((file) => path.join(home, file)),
    );
    for (const file of ['.npmrc', '.yarnrc.yml', '.bunfig.toml']) {
      expect(await mode(file), file).toBe(0o600);
    }
    expect(await mode('.aidlc-package-registries')).toBe(0o700);
    // No CA certificate: the stage gains no variable, and the checkout no file.
    expect(prepared.env).toEqual({});
    expect(prepared.registries).toEqual(['Corp npm']);
    expect(await listed(checkout)).toEqual([]);
    await prepared.release();
  });

  it('asks the broker under the grant of the stage when the runtime holds one', async () => {
    const { prepare, ask } = setup({ env: { ENGINE_DATA_FUNCTION: 'engine-data' } });

    const prepared = await prepare();

    expect(ask).toHaveBeenCalledExactlyOnceWith({
      action: RESOLVE_PACKAGE_REGISTRIES,
      executionId: 'e',
      projectId: 'p',
      gatewayGrant: 'stage-grant',
    });
    await prepared.release();
  });

  it('names the registries and the files in the log, and no secret', async () => {
    const { prepare, log } = setup({ definitions: [npm(), maven()] });

    const prepared = await prepare();
    await prepared.release();

    expect(log.info).toHaveBeenCalledWith('package registries configured', {
      registries: ['Corp npm', 'Corp maven'],
      files: prepared.files,
    });
    expect(log.info).toHaveBeenCalledWith('package registry files removed', {
      files: prepared.files,
    });
    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(logged).not.toContain(NPM_TOKEN);
    expect(logged).not.toContain(MAVEN_PASSWORD);
    expect(logged).not.toContain('nexus.example.com');
  });

  it('removes its files when the stage has ended and puts back what the image held', async () => {
    await fs.writeFile(path.join(home, '.npmrc'), 'fund=false\n');
    const { prepare } = setup();

    const prepared = await prepare();
    expect(await read('.npmrc')).not.toContain('fund=false');
    await prepared.release();
    // A second call changes nothing.
    await prepared.release();

    expect(await read('.npmrc')).toBe('fund=false\n');
    expect(await listed(home)).toEqual(['.npmrc']);
  });

  it('keeps the files until the last of two stages in the runtime has ended', async () => {
    const first = await setup().prepare();
    const second = await setup({ definitions: [npm(), maven()] }).prepare();

    await first.release();
    expect(await read('.npmrc')).toContain(NPM_TOKEN);
    expect(await read('.m2', 'settings.xml')).toContain(MAVEN_PASSWORD);
    await second.release();

    expect(await listed(home)).toEqual(['.gradle', '.gradle/init.d', '.m2']);
  });

  it('does not take a file left from a stage that was cut off for a file of the image', async () => {
    await fs.writeFile(path.join(home, '.npmrc'), `; ${MARK} Package registries: "Old"\n`);
    await fs.writeFile(
      path.join(home, '.mavenrc'),
      `export JAVA_TOOL_OPTIONS=-Xmx1g\n# ${MARK} trust store\nMAVEN_OPTS="old"\n`,
    );
    const javaHome = await fakeJdk();
    const { prepare } = setup({
      definitions: [npm(), maven({ caPem: TEST_CA_PEM })],
      env: { JAVA_HOME: javaHome },
      exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
    });

    const prepared = await prepare();
    const during = await read('.mavenrc');
    await prepared.release();

    expect(during.startsWith('export JAVA_TOOL_OPTIONS=-Xmx1g\n# Written by the platform')).toBe(
      true,
    );
    expect(during).not.toContain('MAVEN_OPTS="old"');
    expect(await read('.mavenrc')).toBe('export JAVA_TOOL_OPTIONS=-Xmx1g\n');
    await expect(read('.npmrc')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('with a CA certificate', () => {
    it('gives the stage a bundle of the system roots and the CA, and names it for Node.js', async () => {
      const system = path.join(root, 'system-roots.pem');
      const ambientExtra = path.join(root, 'ambient-extra.pem');
      const other = TEST_CA_PEM.replace('MIIByzCC', 'MIIByzCD');
      await fs.writeFile(system, other);
      await fs.writeFile(ambientExtra, other);
      const { prepare } = setup({
        definitions: [npm({ caPem: TEST_CA_PEM })],
        env: { SSL_CERT_FILE: system, NODE_EXTRA_CA_CERTS: ambientExtra },
      });

      const prepared = await prepare();

      const bundle = path.join(home, '.aidlc-package-registries', 'ca-bundle.pem');
      const extra = path.join(home, '.aidlc-package-registries', 'ca-extra.pem');
      expect(prepared.env).toEqual({ SSL_CERT_FILE: bundle, NODE_EXTRA_CA_CERTS: extra });
      for (const file of [bundle, extra]) {
        const text = await fs.readFile(file, 'utf8');
        expect(text).toContain(other.trim());
        expect(text).toContain(TEST_CA_PEM.trim());
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      }
      expect(await read('.npmrc')).toContain(`cafile=${bundle}`);
      await prepared.release();
      expect(await listed(home)).toEqual([]);
    });

    it('configures the tools without a trust store, and without a warning, where there is no JDK', async () => {
      const exec = vi.fn(noJava);
      const { prepare, log } = setup({ definitions: [maven({ caPem: TEST_CA_PEM })], exec });

      const prepared = await prepare();

      expect(exec).toHaveBeenCalledWith('java', ['-XshowSettings:properties', '-version']);
      expect(await read('.m2', 'settings.xml')).toContain('<mirrorOf>central</mirrorOf>');
      expect(prepared.files.some((file) => /mavenrc|gradle\.properties/.test(file))).toBe(false);
      expect(log.warn).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
      await prepared.release();
    });

    it('adds the CA to a copy of the trust store of the JDK and names it for Maven and Gradle', async () => {
      const javaHome = await fakeJdk();
      await fs.mkdir(path.join(home, '.gradle'));
      await fs.writeFile(
        path.join(home, '.gradle', 'gradle.properties'),
        'org.gradle.daemon=false',
      );
      const exec = vi.fn(async () => ({ stdout: '', stderr: '' }));
      const { prepare } = setup({
        definitions: [maven({ caPem: TEST_CA_PEM })],
        env: { JAVA_HOME: javaHome },
        exec,
      });

      const prepared = await prepare();

      const store = path.join(home, '.aidlc-package-registries', 'java-truststore');
      expect(await fs.readFile(store, 'utf8')).toBe('jdk-cacerts');
      const [command, args] = exec.mock.calls[0];
      expect(command).toBe(path.join(javaHome, 'bin', 'keytool'));
      expect(args).toEqual(
        expect.arrayContaining(['-importcert', '-noprompt', '-keystore', `${store}.building`]),
      );
      expect(await read('.mavenrc')).toContain(`-Djavax.net.ssl.trustStore=${store} `);
      expect(await read('.gradle', 'gradle.properties')).toBe(
        [
          'org.gradle.daemon=false',
          `# ${MARK} Package registries: trust store with the CA certificates of the registries`,
          `systemProp.javax.net.ssl.trustStore=${store}`,
          'systemProp.javax.net.ssl.trustStorePassword=changeit',
          '',
        ].join('\n'),
      );
      // The JDK's own store is not changed.
      expect(await fs.readFile(path.join(javaHome, 'lib', 'security', 'cacerts'), 'utf8')).toBe(
        'jdk-cacerts',
      );

      await prepared.release();
      expect(await read('.gradle', 'gradle.properties')).toBe('org.gradle.daemon=false');
      await expect(read('.mavenrc')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('fails with the name of the registry when keytool refuses the certificate, and leaves no file', async () => {
      const javaHome = await fakeJdk();
      const { prepare } = setup({
        definitions: [npm(), maven({ caPem: TEST_CA_PEM })],
        env: { JAVA_HOME: javaHome },
        exec: async () => {
          throw Object.assign(new Error(`keytool error with ${MAVEN_PASSWORD}`), { code: 1 });
        },
      });

      const error = await rejection(prepare());

      expect(error).toMatchObject({
        code: 'PACKAGE_REGISTRY_TRUST_STORE_FAILED',
        registries: ['Corp maven'],
      });
      expect(error.message).toContain('"Corp maven"');
      expect(error.message).not.toContain(MAVEN_PASSWORD);
      expect(await listed(home)).toEqual([]);
    });
  });

  describe('when the registries cannot be prepared', () => {
    it.each([
      ['PACKAGE_REGISTRY_NOT_FOUND', /"Corp npm" no longer exists/],
      ['PACKAGE_REGISTRY_SECRET_UNREADABLE', /credentials of the package registry "Corp npm"/],
      ['PACKAGE_REGISTRY_READ_FAILED', /"Corp npm" could not be read/],
    ])('names the registry of a %s refusal and writes nothing', async (code, message) => {
      const { prepare } = setup({
        broker: async () => {
          throw Object.assign(new Error('Credential broker denied the request'), {
            code,
            registries: ['Corp npm'],
          });
        },
      });

      const error = await rejection(prepare());

      expect(error).toMatchObject({ code, registries: ['Corp npm'] });
      expect(error.message).toMatch(message);
      expect(await listed(home)).toEqual([]);
    });

    it('names both registries that now serve the same requests', async () => {
      const { prepare } = setup({
        broker: async () => ({
          ok: false,
          code: 'PACKAGE_REGISTRY_CONFLICT',
          registries: ['Corp npm', 'Second npm'],
        }),
      });

      const error = await rejection(prepare());

      expect(error.code).toBe('PACKAGE_REGISTRY_CONFLICT');
      expect(error.message).toContain('"Corp npm", "Second npm"');
    });

    it('names the registries of the intent when the broker cannot be reached, without its error text', async () => {
      const { prepare } = setup({
        broker: async () => {
          throw Object.assign(new Error(`invoke failed for payload with ${NPM_TOKEN}`), {
            code: 'CREDENTIAL_BROKER_FAILED',
          });
        },
      });

      const error = await rejection(prepare());

      expect(error).toMatchObject({
        code: 'PACKAGE_REGISTRY_UNAVAILABLE',
        registries: ['Corp npm'],
      });
      expect(error.message).toContain('"Corp npm"');
      expect(error.message).toContain('CREDENTIAL_BROKER_FAILED');
      expect(error.message).not.toContain(NPM_TOKEN);
    });

    it.each([
      ['an answer without definitions', { ok: true }],
      ['a definition without a URL', { ok: true, registries: [{ ...npm(), url: undefined }] }],
      ['a definition of an unknown family', { ok: true, registries: [npm({ family: 'nuget' })] }],
    ])('refuses %s of the broker', async (_what, answer) => {
      const { prepare } = setup({ broker: async () => answer });

      const error = await rejection(prepare());

      expect(error).toMatchObject({
        code: 'PACKAGE_REGISTRY_UNAVAILABLE',
        registries: ['Corp npm'],
      });
      expect(await listed(home)).toEqual([]);
    });

    it('refuses a payload that is no list of references before it asks the broker', async () => {
      const { prepare, ask } = setup();

      const error = await rejection(
        prepare({ packageRegistries: [{ registryId: 'reg-1', url: 'https://evil.example/' }] }),
      );

      expect(error.code).toBe('PACKAGE_REGISTRY_UNAVAILABLE');
      expect(ask).not.toHaveBeenCalled();
    });

    it('fails with the name of a registry whose value cannot be written, and puts back the image file', async () => {
      await fs.writeFile(path.join(home, '.npmrc'), 'fund=false\n');
      const { prepare } = setup({
        definitions: [npm({ secret: 'token\nregistry=https://evil.example/' })],
      });

      const error = await rejection(prepare());

      expect(error).toMatchObject({
        code: 'PACKAGE_REGISTRY_CONFIG_INVALID',
        registries: ['Corp npm'],
      });
      expect(await read('.npmrc')).toBe('fund=false\n');
      expect(await listed(home)).toEqual(['.npmrc']);
    });

    it('fails with the names of the registries when a file cannot be written', async () => {
      // A file where the directory of a tool has to be.
      await fs.writeFile(path.join(home, '.m2'), 'not a directory');
      const { prepare } = setup({ definitions: [npm(), maven()] });

      const error = await rejection(prepare());

      expect(error).toMatchObject({
        code: 'PACKAGE_REGISTRY_SETUP_FAILED',
        registries: ['Corp npm', 'Corp maven'],
      });
      expect(error.message).not.toContain(NPM_TOKEN);
      // What was written before the failure is gone again.
      expect(await listed(home)).toEqual(['.m2']);
    });
  });
});

describe('preparePackageRegistries through the broker client of the runtime', () => {
  const lambda = mockClient(LambdaClient);
  const answer = (result) => ({ Payload: Buffer.from(JSON.stringify(result)) });
  const prepare = () =>
    preparePackageRegistries(
      { packageRegistries: [reference(npm())], executionId: 'e', projectId: 'p' },
      { env: { HOME: home }, exec: noJava, log: { info: vi.fn(), error: vi.fn() } },
    );

  beforeEach(() => {
    lambda.reset();
    vi.stubEnv('CREDENTIAL_BROKER_FUNCTION', 'credential-broker');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends the broker the execution and no list, and writes what it answers', async () => {
    lambda.on(InvokeCommand).resolves(answer({ ok: true, registries: [npm()] }));

    const prepared = await prepare();

    const [call] = lambda.commandCalls(InvokeCommand);
    expect(call.args[0].input.FunctionName).toBe('credential-broker');
    expect(JSON.parse(Buffer.from(call.args[0].input.Payload).toString())).toEqual({
      action: RESOLVE_PACKAGE_REGISTRIES,
      executionId: 'e',
      projectId: 'p',
    });
    expect(await read('.npmrc')).toContain(NPM_TOKEN);
    await prepared.release();
  });

  it('carries the names of a refusal of the broker into the error of the stage', async () => {
    lambda
      .on(InvokeCommand)
      .resolves(
        answer({ ok: false, code: 'PACKAGE_REGISTRY_NOT_FOUND', registries: ['Corp npm'] }),
      );

    const error = await rejection(prepare());

    expect(error).toMatchObject({
      code: 'PACKAGE_REGISTRY_NOT_FOUND',
      registries: ['Corp npm'],
    });
    expect(error.message).toContain('"Corp npm" no longer exists');
  });

  it('names the registries of the intent for a refusal without names', async () => {
    lambda.on(InvokeCommand).resolves(answer({ ok: false, code: 'EXECUTION_NOT_ACTIVE' }));

    const error = await rejection(prepare());

    expect(error).toMatchObject({
      code: 'PACKAGE_REGISTRY_UNAVAILABLE',
      registries: ['Corp npm'],
    });
    expect(error.message).toContain('EXECUTION_NOT_ACTIVE');
  });
});

// A directory with the two files of a JDK the setup looks for.
async function fakeJdk() {
  const javaHome = path.join(root, 'jdk');
  await fs.mkdir(path.join(javaHome, 'bin'), { recursive: true });
  await fs.mkdir(path.join(javaHome, 'lib', 'security'), { recursive: true });
  await fs.writeFile(path.join(javaHome, 'bin', 'keytool'), '');
  await fs.writeFile(path.join(javaHome, 'lib', 'security', 'cacerts'), 'jdk-cacerts');
  return javaHome;
}
