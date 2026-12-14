import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const packager = join(root, 'scripts/package-lambda.mjs');

const temporary = (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'package-lambda-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const write = (path, content, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
};
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// Runs the packager as Terraform's data "external" does: a JSON query on stdin.
// A fixed Node snippet sets the umask and loads the packager, so no shell
// command is built from paths or values.
const setUmaskAndRun =
  'process.umask(Number.parseInt(process.argv[1], 8)); await import(process.argv[2]);';
const packagerArgs = (umask) => [
  '--input-type=module',
  '--eval',
  setUmaskAndRun,
  umask,
  pathToFileURL(packager).href,
];
const query = (project, sourceDir) =>
  JSON.stringify({
    source_dir: sourceDir,
    project_root: project,
    artifacts_dir: join(project, 'builds'),
  });
const runPackager = (project, { sourceDir = 'fn', umask = '022', env } = {}) =>
  spawnSync(process.execPath, packagerArgs(umask), {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input: query(project, sourceDir),
    // A packager that never returns fails its test instead of holding the suite.
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
// The same, without waiting: resolves with { status, stdout, stderr }.
const startPackager = (project, sourceDir = 'fn') =>
  new Promise((done, failed) => {
    const child = spawn(process.execPath, packagerArgs('022'), { cwd: project });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', failed);
    child.on('close', (status) => done({ status, stdout, stderr }));
    child.stdin.end(query(project, sourceDir));
  });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const pack = (project, options) => {
  const result = runPackager(project, options);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

// Each entry of a zip, read from its central directory, with its CRC checked.
const readZip = (path) => {
  const zip = readFileSync(path);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20)));
    assert.equal(crc32(data), zip.readUInt32LE(at + 16), `${name}: CRC`);
    const mode = ((zip.readUInt32LE(at + 38) >>> 16) & 0o777).toString(8);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    return { name, mode, data };
  });
};
const entryNames = (result) => readZip(result.filename).map(({ name }) => name);

// The entry names of a zip as Python's zipfile reads them, after its own CRC check.
const pythonZipNames = (path) => {
  const result = spawnSync(
    'python3',
    [
      '-c',
      'import json, sys, zipfile\n' +
        'z = zipfile.ZipFile(sys.argv[1])\n' +
        'assert z.testzip() is None\n' +
        'print(json.dumps(z.namelist()))',
      path,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

// A one-workspace project whose build copies two files into .build.
const fixtureProject = (
  t,
  build = 'mkdir -p .build && cp index.js .build/index.mjs && cp run.sh .build/',
) => {
  const project = temporary(t);
  write(join(project, 'package.json'), JSON.stringify({ private: true, workspaces: ['fn'] }));
  write(join(project, 'fn/package.json'), JSON.stringify({ name: 'fn', scripts: { build } }));
  write(join(project, 'fn/index.js'), 'export const handler = () => "one";\n');
  write(join(project, 'fn/run.sh'), '#!/bin/sh\necho run\n', 0o755);
  return project;
};
const lockFile = (project) => join(project, 'fn/.build.lock');

test('the zip holds exactly the build output, with fixed modes', (t) => {
  const project = fixtureProject(t);
  const result = pack(project);
  assert.equal(result.filename, join(project, 'builds', `${result.content_sha256}.zip`));
  assert.match(result.content_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    readZip(result.filename).map(({ name, mode, data }) => [name, mode, data.toString()]),
    [
      ['index.mjs', '644', 'export const handler = () => "one";\n'],
      ['run.sh', '755', '#!/bin/sh\necho run\n'],
    ],
  );
  assert.deepEqual(pythonZipNames(result.filename), ['index.mjs', 'run.sh']);
  assert.equal(existsSync(lockFile(project)), false);
});

test('a change to a shipped file renames the package', (t) => {
  const project = fixtureProject(t);
  const before = pack(project);
  write(join(project, 'fn/index.js'), 'export const handler = () => "two";\n');
  assert.notEqual(pack(project).content_sha256, before.content_sha256);
});

test('a change to a file that does not ship keeps the package name', (t) => {
  const project = fixtureProject(t);
  const before = pack(project);
  write(join(project, 'fn/test/index.test.js'), 'it("works", () => {});\n');
  assert.deepEqual(pack(project), before);
});

test('a file left in .build by an earlier build does not ship', (t) => {
  const project = fixtureProject(t);
  const clean = pack(project);
  write(join(project, 'fn/.build/old-entry.mjs'), 'export const stale = true;\n');
  const rebuilt = pack(project);
  assert.equal(rebuilt.content_sha256, clean.content_sha256);
  assert.deepEqual(entryNames(rebuilt), ['index.mjs', 'run.sh']);
});

test('the umask of the build host changes neither the name nor the modes in the zip', (t) => {
  const project = fixtureProject(t);
  const usual = pack(project);
  rmSync(join(project, 'builds'), { recursive: true });
  const restricted = pack(project, { umask: '077' });
  assert.equal(restricted.content_sha256, usual.content_sha256);
  assert.deepEqual(
    readZip(restricted.filename).map(({ mode }) => mode),
    ['644', '755'],
  );
});

test('the same files in another checkout directory give the same name and zip bytes', (t) => {
  const first = pack(fixtureProject(t));
  const second = pack(fixtureProject(t));
  assert.equal(second.content_sha256, first.content_sha256);
  assert.equal(sha256(second.filename), sha256(first.filename));
});

test('a reused zip whose bytes were edited is written again', (t) => {
  const project = fixtureProject(t);
  const result = pack(project);
  const original = sha256(result.filename);
  appendFileSync(result.filename, 'tampered');
  assert.deepEqual(pack(project), result);
  assert.equal(sha256(result.filename), original);
});

test('a zip whose record lists other files is written again', (t) => {
  const project = fixtureProject(t);
  const result = pack(project);
  const record = result.filename.replace(/\.zip$/, '.manifest.json');
  const original = readFileSync(record, 'utf8');
  write(result.filename, 'not the package');
  write(record, JSON.stringify({ manifest: [], zip_sha256: sha256(result.filename) }));
  assert.deepEqual(pack(project), result);
  assert.equal(readFileSync(record, 'utf8'), original);
  assert.deepEqual(entryNames(result), ['index.mjs', 'run.sh']);
});

test('a failing build fails without a result or a zip', (t) => {
  const project = fixtureProject(t);
  rmSync(join(project, 'fn/run.sh'));
  const result = runPackager(project);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /npm run build -w fn exited/);
  assert.equal(existsSync(join(project, 'builds')), false);
  assert.equal(existsSync(lockFile(project)), false);
});

test('a build that ships nothing fails', (t) => {
  const project = fixtureProject(t);
  write(
    join(project, 'fn/package.json'),
    JSON.stringify({ name: 'fn', scripts: { build: 'mkdir -p .build' } }),
  );
  const result = runPackager(project);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is empty after the build/);
});

test('a link in the build output fails', (t) => {
  const project = fixtureProject(
    t,
    'mkdir -p .build && cp index.js .build/index.mjs && ln -s index.mjs .build/link.mjs',
  );
  const result = runPackager(project);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /link\.mjs: only files and folders can be packaged/);
  assert.equal(existsSync(join(project, 'builds')), false);
});

test('a source_dir outside the project fails before anything is removed', (t) => {
  const project = fixtureProject(t);
  write(join(project, 'outside/.build/keep.txt'), 'keep\n');
  for (const sourceDir of ['../outside', 'fn/../../outside', join(project, 'outside')]) {
    const result = runPackager(join(project, 'fn'), { sourceDir });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /source_dir must be a path inside project_root/);
  }
  assert.equal(existsSync(join(project, 'outside/.build/keep.txt')), true);
});

test('a non-ASCII file name is stored as UTF-8', (t) => {
  const project = fixtureProject(
    t,
    'mkdir -p .build/sub && cp index.js .build/index.mjs && cp index.js .build/sub/ação.mjs',
  );
  const result = pack(project);
  assert.deepEqual(entryNames(result), ['index.mjs', 'sub/ação.mjs']);
  assert.deepEqual(pythonZipNames(result.filename), ['index.mjs', 'sub/ação.mjs']);
});

test('a record cut short is written again instead of failing the plan', (t) => {
  const project = fixtureProject(t);
  const result = pack(project);
  const record = result.filename.replace(/\.zip$/, '.manifest.json');
  const original = readFileSync(record, 'utf8');
  writeFileSync(record, original.slice(0, 20));
  assert.deepEqual(pack(project), result);
  assert.equal(readFileSync(record, 'utf8'), original);
});

// Eight files written 0.15 s apart: a second build that empties .build in the
// middle fails the first or leaves it with only part of them.
const slowBuild =
  'mkdir -p .build && for i in 1 2 3 4 5 6 7 8; do sleep 0.15 && echo "export const n = $i;" > .build/f$i.mjs || exit 1; done';

test('two packagers on one workspace at once both ship the whole build', async (t) => {
  const project = fixtureProject(t, slowBuild);
  const solo = pack(project);
  rmSync(join(project, 'builds'), { recursive: true });
  const first = startPackager(project);
  await pause(500);
  const results = await Promise.all([first, startPackager(project)]);
  for (const { status, stdout, stderr } of results) {
    assert.equal(status, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), solo);
  }
  assert.deepEqual(
    entryNames(solo),
    [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `f${i}.mjs`),
  );
  assert.equal(existsSync(lockFile(project)), false);
});

test('a lock left by a process that no longer runs is removed', (t) => {
  const project = fixtureProject(t);
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  write(lockFile(project), `${gone} left-by-a-crash`);
  // A short timeout, so that a broken stale-lock removal fails the test
  // instead of holding the suite for the default 600 s.
  const result = pack(project, { env: { AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS: '5' } });
  assert.deepEqual(entryNames(result), ['index.mjs', 'run.sh']);
  assert.equal(existsSync(lockFile(project)), false);
});

test('a lock with no process recorded is removed once it is 30 s old', (t) => {
  // Left by a run killed between creating the lock and writing its pid.
  const project = fixtureProject(t);
  const minuteAgo = new Date(Date.now() - 60_000);
  for (const content of ['', 'not a pid']) {
    write(lockFile(project), content, 0o644);
    utimesSync(lockFile(project), minuteAgo, minuteAgo);
    const result = pack(project, { env: { AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS: '5' } });
    assert.deepEqual(entryNames(result), ['index.mjs', 'run.sh'], JSON.stringify(content));
    assert.equal(existsSync(lockFile(project)), false, JSON.stringify(content));
  }
});

test('a lock that cannot be read fails the packaging and is kept', (t) => {
  // It may belong to a live build of another user (for example under sudo):
  // taking it over would let two builds share one output folder. A folder and
  // a broken link at the lock path fail to read for every user, root included.
  const minuteAgo = new Date(Date.now() - 60_000);
  const cases = [
    ['a folder', (path) => mkdirSync(path), /EISDIR/],
    ['a broken link', (path) => symlinkSync(join(dirname(path), 'gone'), path), /ENOENT/],
  ];
  // Root reads a mode-000 file, so this case only runs for other users.
  if (process.getuid?.() !== 0) {
    cases.push(['an unreadable file', (path) => write(path, '123 another-user', 0o000), /EACCES/]);
  }
  for (const [label, make, code] of cases) {
    const project = fixtureProject(t);
    make(lockFile(project));
    if (label !== 'a broken link') utimesSync(lockFile(project), minuteAgo, minuteAgo);
    const result = runPackager(project, {
      env: { AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS: '5' },
    });
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, /cannot read .*\.build\.lock: /, label);
    assert.match(result.stderr, code, label);
    assert.match(result.stderr, /delete it if no build is running/, label);
    assert.ok(lstatSync(lockFile(project)), label);
    assert.equal(existsSync(join(project, 'builds')), false, label);
  }
});

test('a new lock with no process recorded is kept: its owner may be writing it', (t) => {
  const project = fixtureProject(t);
  write(lockFile(project), '');
  const result = runPackager(project, { env: { AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS: '1' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /held by process unknown for over 1 s/);
  assert.equal(readFileSync(lockFile(project), 'utf8'), '');
});

test('a lock timeout that is not a number of seconds fails at once', (t) => {
  const project = fixtureProject(t);
  for (const value of ['abc', '', '-1', 'Infinity']) {
    const result = runPackager(project, {
      env: { AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS: value },
    });
    assert.equal(result.status, 1, JSON.stringify(value));
    assert.match(
      result.stderr,
      /AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS must be a number of seconds, 0 or more/,
    );
    assert.equal(existsSync(join(project, 'builds')), false);
    assert.equal(existsSync(lockFile(project)), false);
  }
});

test('a lock held by a running process fails after the timeout and is kept', (t) => {
  const project = fixtureProject(t);
  write(lockFile(project), `${process.pid} held`);
  const result = runPackager(project, { env: { AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS: '1' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`held by process ${process.pid} for over 1 s`));
  assert.equal(readFileSync(lockFile(project), 'utf8'), `${process.pid} held`);
  assert.equal(existsSync(join(project, 'builds')), false);
});

test('a file that changes while it is packaged fails without a zip', (t) => {
  // Started by the build and left running, as a build outside the packager
  // would: writes a large shipped file, then appends to it without pause
  // until the stop file appears. The build ends once the large file is there.
  const project = fixtureProject(
    t,
    'node writer.mjs > /dev/null 2>&1 & while [ ! -e ready ]; do sleep 0.05; done',
  );
  write(
    join(project, 'fn/writer.mjs'),
    [
      "import { randomBytes } from 'node:crypto';",
      "import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('.build', { recursive: true });",
      "writeFileSync('.build/index.mjs', randomBytes(6 << 20).toString('base64'));",
      "writeFileSync('ready', '');",
      'const end = Date.now() + 15_000;',
      "for (let i = 0; Date.now() < end && !existsSync('stop'); i += 1) {",
      "  appendFileSync('.build/index.mjs', `${i}\\n`);",
      '}',
      "writeFileSync('stopped', '');",
      '',
    ].join('\n'),
  );
  const result = runPackager(project);
  write(join(project, 'fn/stop'), '');
  while (!existsSync(join(project, 'fn/stopped'))) spawnSync('sleep', ['0.1']);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the output of fn changed while it was packaged; run the plan again/);
  assert.equal(existsSync(join(project, 'builds')), false);
});

// Real builds of four kinds of Lambda: one with only its own sources, one that
// imports lambda/shared, one with the cedar copy step, and the
// managed-environments bundle with four entry points.
const bundles = {
  plain: 'lambda/ws-message',
  shared: 'lambda/ws-connection',
  cedar: 'lambda/users',
  environments: 'lambda/environments',
};
const linkEntries = (from, to) => {
  mkdirSync(to);
  for (const name of readdirSync(from)) symlinkSync(join(from, name), join(to, name));
};
// A copy of the repository with those workspaces, lambda/shared and the cedar
// script. node_modules links each installed package, so one can be swapped.
const checkout = (t) => {
  const directory = temporary(t);
  const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  write(
    join(directory, 'package.json'),
    JSON.stringify({ ...rootPackage, workspaces: Object.values(bundles) }),
  );
  for (const path of [...Object.values(bundles), 'lambda/shared', 'scripts/package-cedar.mjs']) {
    cpSync(join(root, path), join(directory, path), {
      recursive: true,
      filter: (source) => !/\/(node_modules|\.build)$/.test(source),
    });
  }
  linkEntries(realpathSync(join(root, 'node_modules')), join(directory, 'node_modules'));
  return directory;
};
// Another version of a bundled dependency, with package-lock.json unchanged.
// The whole scope is copied: esbuild follows links to the installed tree, from
// where the logger would import the original commons package.
const driftPowertoolsVersion = (directory) => {
  const scope = join(directory, 'node_modules/@aws-lambda-powertools');
  const installed = realpathSync(scope);
  rmSync(scope);
  cpSync(installed, scope, { recursive: true });
  const version = join(scope, 'commons/lib/esm/version.js');
  const source = readFileSync(version, 'utf8');
  writeFileSync(version, source.replace(/PT_VERSION = '[^']+'/, "PT_VERSION = '0.0.0-drift'"));
  assert.notEqual(readFileSync(version, 'utf8'), source);
};
const packBundle = (directory, kind, options) =>
  pack(directory, { sourceDir: bundles[kind], ...options });
const assertRenamed = (before, after) => {
  assert.notEqual(after.content_sha256, before.content_sha256);
  assert.notDeepEqual(readZip(after.filename), readZip(before.filename));
};

for (const kind of Object.keys(bundles)) {
  test(`unchanged ${kind} bundle: same name and zip bytes in two checkouts`, (t) => {
    const first = packBundle(checkout(t), kind);
    const second = packBundle(checkout(t), kind);
    assert.equal(second.content_sha256, first.content_sha256);
    assert.equal(sha256(second.filename), sha256(first.filename));
  });
}

test('a change to the Lambda source renames the package', (t) => {
  const directory = checkout(t);
  const before = packBundle(directory, 'plain');
  appendFileSync(join(directory, 'lambda/ws-message/index.js'), "export const marker = 'v2';\n");
  assertRenamed(before, packBundle(directory, 'plain'));
});

test('a change to a Lambda test file keeps the package', (t) => {
  const directory = checkout(t);
  const before = packBundle(directory, 'plain');
  appendFileSync(join(directory, 'lambda/ws-message/test/ws-message.test.js'), '// edited\n');
  assert.deepEqual(packBundle(directory, 'plain'), before);
});

test('a change to a lambda/shared file the Lambda imports renames the package', (t) => {
  const directory = checkout(t);
  const before = packBundle(directory, 'shared');
  appendFileSync(join(directory, 'lambda/shared/realtime-token.js'), "console.log('v2');\n");
  assertRenamed(before, packBundle(directory, 'shared'));
});

test('a lambda/shared file the Lambda does not import keeps the package', (t) => {
  const directory = checkout(t);
  const before = packBundle(directory, 'shared');
  write(join(directory, 'lambda/shared/not-imported.js'), 'export const unused = 1;\n');
  assert.deepEqual(packBundle(directory, 'shared'), before);
});

test('a dependency in node_modules that drifted from the lockfile renames the package', (t) => {
  const directory = checkout(t);
  const before = packBundle(directory, 'shared');
  driftPowertoolsVersion(directory);
  assertRenamed(before, packBundle(directory, 'shared'));
});

test('a file left in the output folder does not ship', (t) => {
  const clean = packBundle(checkout(t), 'plain');
  const directory = checkout(t);
  write(join(directory, 'lambda/ws-message/.build/old-entry.mjs'), 'export const stale = 1;\n');
  const rebuilt = packBundle(directory, 'plain');
  assert.equal(rebuilt.content_sha256, clean.content_sha256);
  assert.deepEqual(entryNames(rebuilt), ['index.mjs']);
});

test('a new step in a build script outside the Lambda folder renames the package', (t) => {
  const directory = checkout(t);
  const before = packBundle(directory, 'cedar');
  appendFileSync(
    join(directory, 'scripts/package-cedar.mjs'),
    "await cp(policy, resolve('.build/policies/copy.cedar'));\n",
  );
  const after = packBundle(directory, 'cedar');
  assertRenamed(before, after);
  assert.ok(entryNames(after).includes('policies/copy.cedar'));
});

test('a build under umask 077 keeps the name and ships readable files', (t) => {
  const usual = packBundle(checkout(t), 'environments');
  const restricted = packBundle(checkout(t), 'environments', { umask: '077' });
  assert.equal(restricted.content_sha256, usual.content_sha256);
  assert.deepEqual(
    readZip(restricted.filename).map(({ name, mode }) => [name, mode]),
    [
      ['index.mjs', '644'],
      ['status.mjs', '644'],
      ['tools-index.mjs', '644'],
      ['tools-status.mjs', '644'],
    ],
  );
});
