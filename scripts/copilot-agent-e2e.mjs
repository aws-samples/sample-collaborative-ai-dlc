#!/usr/bin/env node

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import rootPackage from '../package.json' with { type: 'json' };

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = path.join(root, 'test/e2e/artifacts');
const copilotHome = path.join(artifacts, 'copilot-home');
const harness = path.join(root, 'lambda/agentcore/test/local-e2e-harness.mjs');
const copilot = path.join(root, 'node_modules/.bin/copilot');
const ambientNames = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'NODE_EXTRA_CA_CERTS'];

export const isolatedEnvironment = (ambient = process.env) => ({
  ...Object.fromEntries(
    ambientNames.filter((key) => ambient[key]).map((key) => [key, ambient[key]]),
  ),
  COPILOT_HOME: copilotHome,
  GH_CONFIG_DIR: path.join(copilotHome, 'gh'),
  XDG_CONFIG_HOME: path.join(copilotHome, 'xdg'),
  COPILOT_AUTO_UPDATE: 'false',
  USE_TGREP: 'false',
  AWS_ACCESS_KEY_ID: 'localinert',
  AWS_SECRET_ACCESS_KEY: 'localinert',
  AWS_REGION: 'us-east-1',
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_CONFIG_FILE: '/dev/null',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  POWERTOOLS_LOG_LEVEL: 'WARN',
  POWERTOOLS_SERVICE_NAME: 'aidlc-local-copilot',
});

const docker = async (args) => {
  const { stdout } = await exec('docker', args, {
    timeout: 180_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout.trim();
};

const waitFor = async (description, check) => {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error(`${description} did not become ready within 90 seconds`);
};

// Also usable as Vitest globalSetup, so focused tests never publish stores on the LAN.
export const startLocalStores = async ({ persistent = false, persistenceKey = 'ui' } = {}) => {
  const context = await docker(['context', 'show']);
  const host =
    (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
    (await docker(['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}']));
  if (!host.startsWith('unix://'))
    throw new Error('The local Copilot proof requires a local Unix-socket Docker engine');
  const label = randomUUID();
  const owner = createHash('sha256').update(`${root}:${persistenceKey}`).digest('hex').slice(0, 16);
  const names = [];
  const stop = async () => {
    const failures = [];
    for (const name of names.toReversed()) {
      try {
        if (persistent) await docker(['stop', '--timeout', '20', name]);
        else await docker(['rm', '--force', name]);
      } catch (error) {
        if (String(error.stderr).includes('No such container')) continue;
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Local store cleanup failed');
  };
  const volume = async (kind, image, uid) => {
    const name = `aidlc-copilot-${owner}-${kind}`;
    await docker(['volume', 'create', '--label', `aidlc.local-owner=${owner}`, name]);
    const actual = await docker([
      'volume',
      'inspect',
      name,
      '--format',
      '{{index .Labels "aidlc.local-owner"}}',
    ]);
    if (actual !== owner)
      throw new Error(`Refusing a volume owned by another application: ${name}`);
    await docker([
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      '0',
      '--entrypoint',
      'chown',
      '--mount',
      `type=volume,source=${name},target=/data`,
      image,
      `${uid}:${uid}`,
      '/data',
    ]);
    return name;
  };
  const start = async (kind, image, port, args = [], mounts = [], entrypoint) => {
    const existing = persistent
      ? await docker([
          'ps',
          '--filter',
          `label=aidlc.local-store=${owner}`,
          '--filter',
          `label=aidlc.local-kind=${kind}`,
          '--format',
          '{{.Names}}',
        ])
      : '';
    if (existing.includes('\n'))
      throw new Error('Multiple local stores claim the same persistent data');
    const name = existing || `aidlc-copilot-${label}-${kind}`;
    if (existing && (await docker(['inspect', name, '--format', '{{.Config.Image}}'])) !== image)
      throw new Error('Persistent local store image does not match the pinned image');
    if (!existing)
      await docker([
        'run',
        '--detach',
        '--rm',
        '--name',
        name,
        '--label',
        `aidlc.local-copilot=${label}`,
        ...(persistent
          ? ['--label', `aidlc.local-store=${owner}`, '--label', `aidlc.local-kind=${kind}`]
          : []),
        '--publish',
        `127.0.0.1::${port}`,
        ...mounts.flatMap((mount) => ['--mount', mount]),
        ...(entrypoint ? ['--entrypoint', entrypoint] : []),
        image,
        ...args,
      ]);
    names.push(name);
    const published = await docker(['port', name, `${port}/tcp`]);
    const match = /^127\.0\.0\.1:(\d+)$/.exec(published);
    if (!match) throw new Error(`Refusing a non-loopback ${kind} port: ${published}`);
    return { name, port: Number(match[1]) };
  };
  try {
    const dynamoImage = 'amazon/dynamodb-local:2.5.2';
    const gremlinImage = 'tinkerpop/gremlin-server:3.7.3';
    const dynamoVolume = persistent ? await volume('dynamodb', dynamoImage, 1000) : null;
    const graphVolume = persistent ? await volume('gremlin', gremlinImage, 100) : null;
    const dynamo = await start(
      'dynamodb',
      dynamoImage,
      8000,
      [
        '-jar',
        'DynamoDBLocal.jar',
        ...(persistent ? ['-dbPath', '/data'] : ['-inMemory']),
        '-sharedDb',
      ],
      dynamoVolume ? [`type=volume,source=${dynamoVolume},target=/data`] : [],
    );
    const gremlin = await start(
      'gremlin',
      gremlinImage,
      8182,
      persistent ? ['/config/gremlin-server.yaml'] : [],
      graphVolume
        ? [
            `type=volume,source=${graphVolume},target=/data`,
            `type=bind,source=${path.join(root, 'scripts/local-copilot/tinkergraph.properties')},target=/config/tinkergraph.properties,readonly`,
            `type=bind,source=${path.join(root, 'scripts/local-copilot/gremlin-server.yaml')},target=/config/gremlin-server.yaml,readonly`,
          ]
        : [],
      persistent ? '/opt/gremlin-server/bin/gremlin-server.sh' : undefined,
    );
    const endpoint = `http://127.0.0.1:${dynamo.port}`;
    await waitFor('DynamoDB Local', async () => {
      try {
        await fetch(endpoint, { signal: AbortSignal.timeout(1500) });
        return true;
      } catch (error) {
        if (
          error.name === 'TimeoutError' ||
          ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)
        )
          return false;
        throw error;
      }
    });
    await waitFor('Gremlin Server', async () =>
      (await docker(['logs', gremlin.name])).includes('Channel started at port 8182'),
    );
    return {
      volumes: [dynamoVolume, graphVolume].filter(Boolean),
      env: {
        ...isolatedEnvironment(),
        // All unexpected SDK calls still go to a local endpoint, never to AWS.
        AWS_ENDPOINT_URL: endpoint,
        AWS_ENDPOINT_URL_DYNAMODB: endpoint,
        DYNAMODB_LOCAL_ENDPOINT: endpoint,
        NEPTUNE_ENDPOINT: '127.0.0.1',
        GREMLIN_PROTOCOL: 'ws',
        GREMLIN_PORT: String(gremlin.port),
      },
      stop,
    };
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      console.error('Local store cleanup also failed:', cleanupError);
    }
    throw error;
  }
};

let testStores;
export const setup = async () => {
  testStores = await startLocalStores();
  for (const key of Object.keys(process.env)) {
    if (/^(AWS_|COPILOT_|GH_TOKEN$|GITHUB_TOKEN$)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, testStores.env);
};
export const teardown = async () => testStores?.stop();

export const runWorker = async ({ action, env, runDir, signal, input }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Local Copilot run interrupted'));
      return;
    }
    const child = spawn(process.execPath, [harness, action, 'copilot'], {
      cwd: root,
      env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const cancel = () => child.kill('SIGTERM');
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 240_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      reject(error);
    });
    if (input !== undefined) {
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') {
          console.error('Unable to send the local gate answer:', error);
          cancel();
        }
      });
      child.stdin.end(JSON.stringify(input));
    }
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      const finish = async () => {
        await writeFile(path.join(runDir, `${action}.log`), `${stdout}\n${stderr}`, {
          mode: 0o600,
        });
        if (code !== 0 || signal.aborted)
          throw new Error(`${action} failed; inspect ${path.join(runDir, `${action}.log`)}`);
        const last = stdout.trim().split('\n').at(-1);
        const result = JSON.parse(last);
        if (!result.ok && action !== 'report') throw new Error(`${action} did not succeed`);
        return result;
      };
      finish().then(resolve, reject);
    });
  });

export const checkCopilotVersion = async () => {
  const { stdout } = await exec(copilot, ['--no-auto-update', '--version'], {
    env: isolatedEnvironment(),
    timeout: 15_000,
  });
  if (!stdout.includes(`GitHub Copilot CLI ${rootPackage.devDependencies['@github/copilot']}.`))
    throw new Error('The Copilot CLI does not match the pinned package; run npm ci first');
  return stdout.split('\n')[0];
};

export const localRunEnvironment = (
  storeEnv,
  runDir,
  id,
  { manualGate = false, taskFile } = {},
) => ({
  ...storeEnv,
  V2_COPILOT_PROOF: '1',
  V2_LOCAL_E2E_RUN_ID: id,
  ...(manualGate ? { V2_COPILOT_MANUAL_GATE: '1' } : {}),
  ...(taskFile ? { V2_COPILOT_TASK_FILE: taskFile } : {}),
  V2_PROCESS_TABLE: 'aidlc-local-e2e',
  V2_WORKSPACE_DIR: path.join(runDir, 'workspace'),
  V2_MCP_ENTRY: path.join(root, 'lambda/agentcore/mcp/index.js'),
  V2_QUESTION_POLL_MS: '100',
  V2_QUESTION_PARK_GRACE_MS: '300',
});

export const prepareLocalRun = async (storeEnv, options = {}) => {
  await mkdir(copilotHome, { recursive: true, mode: 0o700 });
  const runDir = await mkdtemp(path.join(artifacts, 'copilot-'));
  const id = randomUUID();
  return {
    id,
    runDir,
    env: localRunEnvironment(storeEnv, runDir, id, options),
  };
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args.some((arg) => !['--login'].includes(arg))) {
    throw new Error('Usage: node scripts/copilot-agent-e2e.mjs [--login]');
  }
  await mkdir(copilotHome, { recursive: true, mode: 0o700 });
  if (args.includes('--login')) {
    console.log(`Sign in using the Copilot CLI only. Isolated state: ${copilotHome}`);
    const child = spawn(copilot, ['--no-auto-update', 'login', '--device-code'], {
      cwd: root,
      env: isolatedEnvironment(),
      stdio: 'inherit',
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error('Copilot sign-in did not complete')),
      );
    });
    return;
  }
  const version = await checkCopilotVersion();
  console.log(version);
  console.log(
    'Local Copilot proof only; two bounded inference legs, no dashboard or AWS deployment.',
  );
  const controller = new AbortController();
  const cancel = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, cancel);
  const stores = await startLocalStores();
  try {
    const { env, runDir } = await prepareLocalRun(stores.env);
    const results = {};
    for (const action of ['bootstrap', 'setup', 'fresh', 'answer', 'resume', 'verify', 'report']) {
      if (controller.signal.aborted) throw new Error('Local Copilot proof interrupted');
      results[action] = await runWorker({ action, env, runDir, signal: controller.signal });
      if (action !== 'report') console.log(`${action}: ${JSON.stringify(results[action])}`);
    }
    if (results.fresh.workerPid === results.resume.workerPid)
      throw new Error('Cold resume must use a different worker process');
    await writeFile(
      path.join(runDir, 'result.json'),
      `${JSON.stringify({ version: version.trim(), ...results }, null, 2)}\n`,
      { mode: 0o600 },
    );
    console.log(`Verified local lifecycle. Evidence: ${path.join(runDir, 'result.json')}`);
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, cancel);
    await stores.stop();
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
