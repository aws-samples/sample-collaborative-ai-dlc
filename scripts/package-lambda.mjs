// Builds one Lambda workspace and names its zip after the files it ships.
//
// Terraform runs this at plan time through terraform/modules/lambda-package
// (data "external"). The query arrives as JSON on stdin:
//   source_dir     workspace directory relative to project_root (lambda/ws-message)
//   project_root   directory that holds the root package.json
//   artifacts_dir  where the zips go, relative to the working directory
// and the result goes to stdout as {"filename", "content_sha256"}.
//
// The name is a hash of the shipped files (relative path, normalized mode and
// sha256 of each), so any byte that changes in the package renames it and the
// function is updated in the same apply, while a build that ships the same
// bytes keeps the name whatever input changed. A failing build fails the plan.
//
// One packager at a time builds a workspace: <source_dir>/.build.lock is held
// from the build to the zip, and another packager waits for it up to
// AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS (600). A lock left by a process
// that no longer runs is removed, and so is a lock with no process recorded
// (a run killed while it created the lock) once it is 30 s old.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

// Part of every package name: change it when the manifest or the zip layout
// changes, so that every package is renamed once.
const FORMAT_VERSION = 'aidlc-lambda-package/1';
// 1980-01-01 00:00, the earliest time a zip entry can hold.
const DOS_DATE = (1 << 5) | 1;
const UNIX_FILE = 0o100000;
// General purpose flag 11: entry names are UTF-8.
const UTF8_NAMES = 0x0800;
// A packager writes its pid right after creating the lock: a lock still
// without one after this long was left by a run killed in between.
const NO_OWNER_GRACE_MS = 30_000;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function readQuery() {
  const query = JSON.parse(readFileSync(0, 'utf8'));
  for (const key of ['source_dir', 'project_root', 'artifacts_dir']) {
    if (typeof query[key] !== 'string' || query[key] === '') throw new Error(`missing ${key}`);
  }
  // The build empties <source_dir>/.build: it must stay inside the project.
  if (isAbsolute(query.source_dir) || query.source_dir.split(/[/\\]/).includes('..')) {
    throw new Error(`source_dir must be a path inside project_root: ${query.source_dir}`);
  }
  return query;
}

// The lock's text, or null when there is no lock. A lock that exists but
// cannot be read may belong to a live build of another user, so it fails the
// packaging instead of being taken over.
const readLock = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    // A broken symbolic link reads as missing but blocks creating the lock.
    if (error.code === 'ENOENT' && !pathEntryExists(path)) return null;
    throw new Error(`cannot read ${path}: ${error.code}; delete it if no build is running`, {
      cause: error,
    });
  }
};

// Milliseconds since the lock was written, or 0 when it is gone.
// Whether anything, a broken symbolic link included, sits at the path.
const pathEntryExists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

const lockAge = (path) => {
  try {
    return Date.now() - lstatSync(path).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
};

function lockTimeoutSeconds() {
  const value = process.env.AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS ?? '600';
  const seconds = value.trim() === '' ? Number.NaN : Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(
      'AIDLC_LAMBDA_PACKAGE_LOCK_TIMEOUT_SECONDS must be a number of seconds, 0 or more: ' +
        JSON.stringify(value),
    );
  }
  return seconds;
}

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// Moves the lock aside and removes it if it is still stale there; a lock
// taken in between is put back.
function removeStaleLock(lockPath, isStale) {
  const aside = `${lockPath}.${randomUUID()}.stale`;
  try {
    renameSync(lockPath, aside);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  let stale = false;
  let failure = null;
  try {
    stale = isStale(aside);
  } catch (error) {
    failure = error;
  }
  if (!stale) {
    // Not stale, or it could not be told: put it back.
    try {
      linkSync(aside, lockPath);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  rmSync(aside, { force: true });
  if (failure) throw failure;
}

// Two plans from one checkout, or a test run building in place, would
// otherwise empty .build while this packager reads it. Returns the release.
function lockWorkspace(lockPath) {
  const owner = `${process.pid} ${randomUUID()}`;
  const timeout = lockTimeoutSeconds();
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    try {
      writeFileSync(lockPath, owner, { flag: 'wx' });
      return () => {
        if (readLock(lockPath) === owner) rmSync(lockPath, { force: true });
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const holder = readLock(lockPath);
    if (holder === null) continue;
    // A lock with no pid (empty, or not a pid) may be one being written
    // right now: only its age tells that its writer is gone.
    const pid = /^\d+ /.test(holder) ? Number.parseInt(holder, 10) : null;
    const isStale =
      pid === null
        ? (path) => readLock(path) === holder && lockAge(path) > NO_OWNER_GRACE_MS
        : (path) => readLock(path) === holder && !isRunning(pid);
    if (isStale(lockPath)) {
      removeStaleLock(lockPath, isStale);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `${lockPath} has been held by process ${pid ?? 'unknown'} for over ${timeout} s; ` +
          'wait for that build to finish, or delete the file if no build is running',
      );
    }
    sleep(200);
  }
}

// Starts from an empty output folder: a file left by an earlier build would
// otherwise ship, and the manifest would follow it.
function build(projectRoot, sourceDir) {
  const outputDir = join(projectRoot, sourceDir, '.build');
  rmSync(outputDir, { recursive: true, force: true });
  // npm's own output goes to stderr: stdout is the answer to Terraform.
  const result = spawnSync('npm', ['run', 'build', '-w', sourceDir], {
    cwd: projectRoot,
    stdio: ['ignore', 2, 2],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm run build -w ${sourceDir} exited ${result.status}`);
  return outputDir;
}

function listFiles(directory, prefix = '') {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    const entry = prefix + name;
    const stats = lstatSync(path);
    if (stats.isDirectory()) return listFiles(path, `${entry}/`);
    if (stats.isFile()) return [{ entry, path, isExecutable: (stats.mode & 0o111) !== 0 }];
    throw new Error(`${path}: only files and folders can be packaged`);
  });
}

// Each file is read once: its manifest line and its zip entry come from the
// same bytes. Modes are 0644 or 0755, so the umask of the build host never
// changes the package.
function readOutput(outputDir) {
  const files = listFiles(outputDir).toSorted((a, b) => (a.entry < b.entry ? -1 : 1));
  if (files.length === 0) throw new Error(`${outputDir} is empty after the build`);
  return files.map(({ entry, path, isExecutable }) => ({
    name: entry,
    mode: isExecutable ? '0755' : '0644',
    data: readFileSync(path),
  }));
}

// [relative path, mode, sha256] per file, sorted by path.
const manifestOf = (files) => files.map(({ name, mode, data }) => [name, mode, sha256(data)]);

function zipEntry({ name, mode, data }, offset) {
  const fileName = Buffer.from(name);
  const compressed = deflateRawSync(data);
  // Shared by the local header (from byte 4) and the central directory entry (from byte 6).
  const common = Buffer.alloc(26);
  common.writeUInt16LE(20, 0); // version needed to extract: 2.0
  common.writeUInt16LE(UTF8_NAMES, 2);
  common.writeUInt16LE(8, 4); // deflate; time (6) stays 0
  common.writeUInt16LE(DOS_DATE, 8);
  common.writeUInt32LE(crc32(data), 10);
  common.writeUInt32LE(compressed.length, 14);
  common.writeUInt32LE(data.length, 18);
  common.writeUInt16LE(fileName.length, 22);
  const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), common, fileName]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode below is read
  common.copy(central, 6);
  central.writeUInt32LE((UNIX_FILE | Number.parseInt(mode, 8)) * 0x10000, 38);
  central.writeUInt32LE(offset, 42);
  return { local: Buffer.concat([local, compressed]), central: Buffer.concat([central, fileName]) };
}

// Same files, same bytes: sorted entries, fixed times and modes, no extra fields.
function zipBytes(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const entry = zipEntry(file, offset);
    locals.push(entry.local);
    centrals.push(entry.central);
    offset += entry.local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// Written next to the final name and renamed, so a zip is whole or absent.
function writeAtomically(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, path);
}

// A zip already on disk is reused only when its record lists the same files
// and its bytes are still the ones recorded. A record that cannot be read as
// one (a write cut short) is rewritten.
function isReusable(zipPath, recordPath, manifest) {
  if (!existsSync(zipPath) || !existsSync(recordPath)) return false;
  let record;
  try {
    record = JSON.parse(readFileSync(recordPath, 'utf8'));
  } catch {
    return false;
  }
  const sameFiles = JSON.stringify(record?.manifest) === JSON.stringify(manifest);
  return sameFiles && record.zip_sha256 === sha256(readFileSync(zipPath));
}

// Anything else that writes to .build (a build not run by this packager)
// fails the packaging instead of shipping a mix of two builds.
function assertUnchanged(outputDir, sourceDir, manifest) {
  let current;
  try {
    current = JSON.stringify(manifestOf(readOutput(outputDir)));
  } catch {
    current = null;
  }
  if (current !== JSON.stringify(manifest)) {
    throw new Error(`the output of ${sourceDir} changed while it was packaged; run the plan again`);
  }
}

function packageLambda({ source_dir: sourceDir, project_root: root, artifacts_dir: artifacts }) {
  const projectRoot = resolve(root);
  const release = lockWorkspace(join(projectRoot, sourceDir, '.build.lock'));
  try {
    const outputDir = build(projectRoot, sourceDir);
    const files = readOutput(outputDir);
    const manifest = manifestOf(files);
    const contentSha256 = sha256(`${FORMAT_VERSION}\n${JSON.stringify(manifest)}`);
    const filename = `${artifacts}/${contentSha256}.zip`;
    const recordPath = `${artifacts}/${contentSha256}.manifest.json`;
    const zip = isReusable(filename, recordPath, manifest) ? null : zipBytes(files);
    assertUnchanged(outputDir, sourceDir, manifest);
    if (zip) {
      mkdirSync(artifacts, { recursive: true });
      writeAtomically(filename, zip);
      writeAtomically(recordPath, JSON.stringify({ manifest, zip_sha256: sha256(zip) }));
    }
    return { filename, content_sha256: contentSha256 };
  } finally {
    release();
  }
}

try {
  process.stdout.write(JSON.stringify(packageLambda(readQuery())));
} catch (error) {
  process.stderr.write(`package-lambda: ${error.message}\n`);
  process.exitCode = 1;
}
