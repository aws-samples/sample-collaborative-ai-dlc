// Prepares the package registries of an intent for the tools a stage starts.
//
// The stage payload carries references only (`{ registryId, name, family }`).
// Here the runtime asks the credential broker for the definitions as they are
// stored now, writes the user-level files of package-registry-config.js under
// the home directory of the account that runs the agent, and removes them
// when the stage has ended. Nothing is written under the checkout, and the
// cache variables of the stage are not touched.
//
// A list without an entry does nothing at all: no broker call, no file.
// Anything that fails here fails the stage with the name of the registry; no
// tool is left to fall back to a public registry without anyone noticing.
//
// A secret is in the written files only (mode 0600). The log names the
// definitions and the files.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { Logger } from '@aws-lambda-powertools/logger';
import { isRegistryReferenceList, REGISTRY_FAMILIES } from '../shared/package-registries.js';
import { invokeCredentialBroker } from './clients.js';
import { currentGatewayGrant } from './mcp/gateway-context.js';
import {
  CA_BUNDLE_FILE,
  CA_EXTRA_FILE,
  isPlainPath,
  packageRegistryFiles,
  SUPPORT_DIRECTORY,
  TRUST_STORE_FILE,
  TRUST_STORE_PASSWORD,
} from './package-registry-config.js';
import { scopedCommand } from './sandbox/workspace-scope.js';

const logger = new Logger({
  persistentKeys: { component: 'agentcore', module: 'package-registry-setup' },
});

export const RESOLVE_PACKAGE_REGISTRIES = 'resolve-package-registries';
// Every file the platform writes names itself in a comment with this text.
const PLATFORM_MARK = 'Written by the platform for this stage.';
const SYSTEM_CA_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
];
const CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

const NOTHING = Object.freeze({
  env: Object.freeze({}),
  files: Object.freeze([]),
  registries: Object.freeze([]),
  release: async () => {},
});

const quoted = (names) => names.map((name) => `"${name}"`).join(', ');
const plural = (names) => (names.length === 1 ? 'registry' : 'registries');

const failure = (code, names, message) =>
  Object.assign(new Error(message), { code, registries: names });

// What a refusal of the broker means for the person who reads the stage error.
const BROKER_FAILURES = {
  PACKAGE_REGISTRY_NOT_FOUND: (names) =>
    `The package ${plural(names)} ${quoted(names)} no longer exists. A platform administrator deleted it after this intent started, and the intent cannot use it any more.`,
  PACKAGE_REGISTRY_SECRET_UNREADABLE: (names) =>
    `The credentials of the package ${plural(names)} ${quoted(names)} could not be read. A platform administrator can enter them again in the definition.`,
  PACKAGE_REGISTRY_CONFLICT: (names) =>
    `The package registries ${quoted(names)} now serve the same requests. A platform administrator has to change one of them before this intent can continue.`,
  PACKAGE_REGISTRY_READ_FAILED: (names) =>
    `The package ${plural(names)} ${quoted(names)} could not be read. Retry the stage.`,
};

const brokerFailure = (error, references) => {
  const reported = Array.isArray(error?.registries) ? error.registries : [];
  const describe = BROKER_FAILURES[error?.code];
  if (describe && reported.length > 0) return failure(error.code, reported, describe(reported));
  // The error of the transport can hold the request; only its code is kept.
  const names = references.map((reference) => reference.name);
  return failure(
    'PACKAGE_REGISTRY_UNAVAILABLE',
    names,
    `The package ${plural(names)} ${quoted(names)} could not be read (${error?.code ?? 'no answer'}). Retry the stage.`,
  );
};

const isDefinition = (registry) =>
  registry !== null &&
  typeof registry === 'object' &&
  typeof registry.registryId === 'string' &&
  typeof registry.name === 'string' &&
  REGISTRY_FAMILIES.includes(registry.family) &&
  typeof registry.url === 'string';

const resolveDefinitions = async ({ references, executionId, projectId, broker, env, grant }) => {
  let result;
  try {
    result = await broker({
      action: RESOLVE_PACKAGE_REGISTRIES,
      executionId,
      projectId,
      ...(env.ENGINE_DATA_FUNCTION ? { gatewayGrant: grant() } : {}),
    });
  } catch (error) {
    throw brokerFailure(error, references);
  }
  if (result?.ok !== true || !Array.isArray(result.registries)) {
    throw brokerFailure(result, references);
  }
  if (!result.registries.every(isDefinition)) {
    throw brokerFailure({ code: 'PACKAGE_REGISTRY_ANSWER_INVALID' }, references);
  }
  return result.registries;
};

const readText = async (file) => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
};

const writePrivate = async (file, content) => {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.aidlc-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
};

// What the image held before a stage wrote the file. A file that still names
// the platform is left from a stage that did not end in order: it is not what
// the image held.
const imageContent = (content, append) => {
  if (content === null || !content.includes(PLATFORM_MARK)) return content;
  if (!append) return null;
  const lines = content.split('\n');
  const kept = lines.slice(
    0,
    lines.findIndex((line) => line.includes(PLATFORM_MARK)),
  );
  const text = kept.join('\n');
  return text.trim() === '' ? null : `${text.replace(/\n*$/, '')}\n`;
};

const certificatesOf = (registries) => [
  ...new Set(
    registries.flatMap((registry) =>
      (typeof registry.caPem === 'string' ? (registry.caPem.match(CERTIFICATE) ?? []) : []).map(
        (certificate) => certificate.replaceAll('\r\n', '\n'),
      ),
    ),
  ),
];

const systemRoots = async (env) => {
  for (const candidate of [env.SSL_CERT_FILE, ...SYSTEM_CA_BUNDLES]) {
    if (!candidate) continue;
    const text = await readText(candidate).catch(() => null);
    if (text?.includes('-----BEGIN CERTIFICATE-----')) return text;
  }
  return tls.rootCertificates.join('\n');
};

const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

// The home directory of the JDK, or null when the environment has none.
const javaHome = async ({ env, exec }) => {
  if (env.JAVA_HOME) return env.JAVA_HOME;
  try {
    const { stdout = '', stderr = '' } = await exec('java', [
      '-XshowSettings:properties',
      '-version',
    ]);
    return /^\s*java\.home = (.+)$/m.exec(`${stderr}\n${stdout}`)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
};

/**
 * A copy of the JDK's own trust store with the CA certificates added. Returns
 * false, without an error and without a warning, in an environment that has
 * no JDK: there is then no Java tool to configure.
 */
const buildTrustStore = async ({ certificates, target, directory, env, exec }) => {
  const home = await javaHome({ env, exec });
  if (!home) return false;
  const keytool = path.join(home, 'bin', 'keytool');
  let source = null;
  for (const candidate of [
    path.join(home, 'lib', 'security', 'cacerts'),
    path.join(home, 'jre', 'lib', 'security', 'cacerts'),
  ]) {
    if (await exists(candidate)) {
      source = candidate;
      break;
    }
  }
  if (!source || !(await exists(keytool))) return false;
  // Built beside the store a running stage may be reading, then put in place.
  const building = `${target}.building`;
  await fs.rm(building, { force: true });
  await fs.copyFile(source, building);
  await fs.chmod(building, 0o600);
  for (const [index, certificate] of certificates.entries()) {
    const file = path.join(directory, `ca-${index + 1}.pem`);
    await writePrivate(file, `${certificate}\n`);
    await exec(keytool, [
      '-importcert',
      '-noprompt',
      '-trustcacerts',
      '-keystore',
      building,
      '-storepass',
      TRUST_STORE_PASSWORD,
      '-alias',
      `aidlc-package-registry-ca-${index + 1}`,
      '-file',
      file,
    ]);
    await fs.rm(file, { force: true });
  }
  await fs.rename(building, target);
  return true;
};

// One entry per home directory: the stages and persona sessions of a runtime
// run in one process and share the home directory. The files stay until the
// last of them has ended; `originals` holds what the image held.
const homes = new Map();
const stateOf = (home) => {
  if (!homes.has(home)) homes.set(home, { holders: 0, originals: new Map(), queue: null });
  return homes.get(home);
};
// Preparation and release of one home directory never overlap.
const inTurn = (state, task) => {
  const run = (state.queue ?? Promise.resolve()).then(task, task);
  state.queue = run.catch(() => {});
  return run;
};

const restore = async (home, state, log) => {
  for (const [file, original] of state.originals) {
    try {
      if (original === null) await fs.rm(file, { force: true });
      else await writePrivate(file, original);
    } catch (error) {
      log.error('a package registry file could not be removed', { file, errorCode: error?.code });
    }
  }
  state.originals.clear();
  await fs.rm(path.join(home, SUPPORT_DIRECTORY), { recursive: true, force: true }).catch((error) =>
    log.error('the package registry directory could not be removed', {
      errorCode: error?.code,
    }),
  );
};

const writeFiles = async ({ registries, home, state, env, exec }) => {
  const support = path.join(home, SUPPORT_DIRECTORY);
  await fs.mkdir(support, { recursive: true, mode: 0o700 });
  await fs.chmod(support, 0o700);

  const certificates = certificatesOf(registries);
  const stageEnv = {};
  let caBundlePath = null;
  if (certificates.length > 0) {
    caBundlePath = path.join(support, CA_BUNDLE_FILE);
    const extraPath = path.join(support, CA_EXTRA_FILE);
    const own = `${certificates.join('\n')}\n`;
    await writePrivate(caBundlePath, `${(await systemRoots(env)).trimEnd()}\n${own}`);
    const ambientExtra = env.NODE_EXTRA_CA_CERTS
      ? await readText(env.NODE_EXTRA_CA_CERTS).catch(() => null)
      : null;
    await writePrivate(extraPath, `${ambientExtra ? `${ambientExtra.trimEnd()}\n` : ''}${own}`);
    // The only variables a stage gains, and only with a CA certificate: uv
    // and the tools on Node.js take a CA from nowhere else.
    stageEnv.SSL_CERT_FILE = caBundlePath;
    stageEnv.NODE_EXTRA_CA_CERTS = extraPath;
  }

  const withJavaCa = registries.filter(
    (registry) => registry.family === 'maven' && certificatesOf([registry]).length > 0,
  );
  let trustStorePath = null;
  if (withJavaCa.length > 0) {
    const target = path.join(support, TRUST_STORE_FILE);
    const names = withJavaCa.map((registry) => registry.name);
    let built;
    try {
      built = await buildTrustStore({
        certificates: certificatesOf(withJavaCa),
        target,
        directory: support,
        env,
        exec,
      });
    } catch (error) {
      throw failure(
        'PACKAGE_REGISTRY_TRUST_STORE_FAILED',
        names,
        `The CA certificate of the package ${plural(names)} ${quoted(names)} could not be added to the Java trust store (${error?.code ?? 'keytool failed'}).`,
      );
    }
    if (built && !isPlainPath(target)) {
      throw failure(
        'PACKAGE_REGISTRY_TRUST_STORE_FAILED',
        names,
        `The CA certificate of the package ${plural(names)} ${quoted(names)} cannot be given to Maven: the home directory of the agent has a path with white space or special characters.`,
      );
    }
    if (built) trustStorePath = target;
  }

  const files = packageRegistryFiles({ registries, home, caBundlePath, trustStorePath });
  for (const file of files) {
    const inSupport = file.path.startsWith(`${support}${path.sep}`);
    let base = '';
    if (!inSupport) {
      if (!state.originals.has(file.path)) {
        state.originals.set(file.path, imageContent(await readText(file.path), file.append));
      }
      if (file.append) base = state.originals.get(file.path) ?? '';
    }
    await writePrivate(
      file.path,
      base && !base.endsWith('\n') ? `${base}\n${file.content}` : `${base}${file.content}`,
    );
  }
  return { env: stageEnv, files: files.map((file) => file.path) };
};

/**
 * Configure the package tools for one stage or one native turn.
 *
 * Returns `{ env, files, registries, release }`: `env` goes into the
 * environment of every process the stage starts, `release()` is called once
 * when the stage has ended. Throws an error whose message names the
 * registries (`code`, `registries`) when they cannot be prepared.
 */
export const preparePackageRegistries = async (
  { packageRegistries = null, executionId, projectId },
  {
    broker = invokeCredentialBroker,
    env = process.env,
    home = env.HOME || os.homedir(),
    exec = promisify(execFile),
    grant = currentGatewayGrant,
    log = logger,
  } = {},
) => {
  if (!Array.isArray(packageRegistries) || packageRegistries.length === 0) return NOTHING;
  if (!isRegistryReferenceList(packageRegistries)) {
    throw failure(
      'PACKAGE_REGISTRY_UNAVAILABLE',
      [],
      'The package registries of this intent could not be read. Retry the stage.',
    );
  }
  const registries = await resolveDefinitions({
    references: packageRegistries,
    executionId,
    projectId,
    broker,
    env,
    grant,
  });
  if (registries.length === 0) return NOTHING;

  // java and keytool are programs of the environment image: like every other
  // process started for an intent, they do not see the workspace storage.
  const launch = (command, args) => exec(...scopedCommand(command, args));
  const state = stateOf(home);
  const written = await inTurn(state, async () => {
    try {
      const result = await writeFiles({ registries, home, state, env, exec: launch });
      state.holders += 1;
      return result;
    } catch (error) {
      if (state.holders === 0) await restore(home, state, log);
      if (Array.isArray(error?.registries)) throw error;
      const names = registries.map((registry) => registry.name);
      throw failure(
        'PACKAGE_REGISTRY_SETUP_FAILED',
        names,
        `The package ${plural(names)} ${quoted(names)} could not be configured for the tools of this stage (${error?.code ?? 'error'}).`,
      );
    }
  });

  const names = registries.map((registry) => registry.name);
  log.info('package registries configured', { registries: names, files: written.files });

  let released = false;
  return {
    env: written.env,
    files: written.files,
    registries: names,
    release: () => {
      if (released) return Promise.resolve();
      released = true;
      return inTurn(state, async () => {
        state.holders -= 1;
        if (state.holders > 0) return;
        await restore(home, state, log);
        log.info('package registry files removed', { files: written.files });
      });
    },
  };
};
