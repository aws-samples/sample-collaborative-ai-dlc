// The workspace storage of native intents: an EFS access point that AgentCore
// mounts into every session of the runtime at /mnt/aidlc, when the deployment
// has it (terraform/modules/compute/agentcore/native-workspace-storage.tf).
//
// AgentCore attaches the mount with the invocation, not at container start, so
// whether it is there is asked per call and never cached at boot.

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  statfs,
  unlink,
} from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { repoTargetDirs } from './repo-paths.js';

export const NATIVE_WORKSPACE_ROOT = '/mnt/aidlc';

// A project or intent id becomes one directory name on the storage. Letters,
// digits, `_` and `-` only, starting with a letter or digit: no separator, no
// `.` or `..`, nothing a shell or a mount table would read differently. The ids
// the platform creates are UUIDs.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// The directory of one native intent: <root>/spaces/<projectId>/intents/<intentId>.
// Both ids are checked before any path is built, so a caller cannot name a
// directory outside the intent's own.
export const nativeWorkspaceDir = ({ projectId, intentId, root = NATIVE_WORKSPACE_ROOT }) => {
  for (const [name, value] of [
    ['projectId', projectId],
    ['intentId', intentId],
  ]) {
    if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) {
      throw Object.assign(new Error(`${name} is not a valid workspace path segment`), {
        code: 'native_identifier_invalid',
      });
    }
  }
  return join(root, 'spaces', projectId, 'intents', intentId);
};

// statfs f_type of an NFS mount (NFS_SUPER_MAGIC). EFS is mounted over NFS.
const NFS_SUPER_MAGIC = 0x6969;

// True when the storage is mounted at the root and the runtime's user may write
// there. This asks for the permission and writes nothing. A runtime without the
// storage has no directory there, or a directory of the image or of another
// file system; neither counts.
export const nativeWorkspaceAvailable = async ({
  root = NATIVE_WORKSPACE_ROOT,
  inspectFilesystem = statfs,
  checkAccess = access,
} = {}) => {
  try {
    const filesystem = await inspectFilesystem(root);
    if (Number(filesystem.type) !== NFS_SUPER_MAGIC) return false;
    await checkAccess(root, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// The same question with a limit, for a command in a session that lives long.
// On a mount that stops answering, the calls above wait without end. The wait
// cannot be taken back: it keeps one of Node's file system threads until the
// mount answers. The caller gets `false` after `timeoutMs` and goes on.
export const nativeWorkspaceAvailableWithin = (timeoutMs, check = nativeWorkspaceAvailable) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const settle = (available) => {
      clearTimeout(timer);
      resolve(available);
    };
    Promise.resolve()
      .then(check)
      .then(settle, () => settle(false));
  });

// How long the storage may take to answer before a command of a native intent
// gives up on it, and the check with that limit.
const STORAGE_CHECK_TIMEOUT_MS = 5000;
export const nativeStorageAvailable = ({ root = NATIVE_WORKSPACE_ROOT } = {}) =>
  nativeWorkspaceAvailableWithin(STORAGE_CHECK_TIMEOUT_MS, () =>
    nativeWorkspaceAvailable({ root }),
  );

// What the workspace scope refuses to enter (sandbox/workspace-scope.js). A
// command of a native intent answers these as its own refusal.
export const NATIVE_SCOPE_REFUSALS = Object.freeze(
  new Set(['native_storage_unavailable', 'native_workspace_invalid', 'native_scope_active']),
);

// Where the repositories of a native intent lie in its workspace, and which
// one is primary: the one the intent names when it has several, and its only
// one otherwise. The methodology is installed into the primary repository and
// a turn runs there, so both ask here. `primary` is undefined for a named
// repository that is not one of the intent's. Throws for a repository id that
// is no path, or two repositories in one directory.
export const nativeCheckouts = ({ meta, workspace }) => {
  const targets = repoTargetDirs({ repos: meta.repos, workspaceDir: workspace, nested: true });
  return {
    targets,
    primary: meta.primaryRepo ? targets.find(({ url }) => url === meta.primaryRepo) : targets[0],
  };
};

// Make a directory of the storage, level by level below the root. Each level
// has to be a real directory. A link in the place of one would lead a recursive
// mkdir to wherever it points.
const ensureDirectory = async (root, directory, refusal) => {
  let level = root;
  for (const name of relative(root, directory).split(sep)) {
    level = join(level, name);
    await mkdir(level, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(level)).isDirectory()) throw refusal();
  }
  return directory;
};

// Make the directory of one native intent. The workspace scope refuses a
// workspace with a link in its path too, but only once it exists.
export const ensureNativeWorkspace = async ({
  projectId,
  intentId,
  root = NATIVE_WORKSPACE_ROOT,
}) =>
  ensureDirectory(root, nativeWorkspaceDir({ projectId, intentId, root }), () =>
    Object.assign(new Error('The native workspace is not a directory'), {
      code: 'native_workspace_invalid',
    }),
  );

// ── Emptying a workspace ──
//
// A workspace is set up from nothing whenever its checkouts are not recorded
// (commands/native-prepare.js): on a first start, where it is empty, after a
// run that did not finish, and when an intent is started over, where runs of
// the coding CLI have written in it. Git then runs there outside the sandbox,
// so nothing that a process of the intent wrote may be left.
//
// The runtime removes the entries itself and sees the whole storage, so it
// follows nothing: an entry that is no directory is unlinked as what it is, a
// link included, and a directory is entered only as an entry of the directory
// above it. A process of the intent runs as the user of the runtime and can
// have taken the right to write from a directory, as the runtime itself does
// for the files of the intent (attachments.js), so each directory gets it
// back first. A check and then a use, which holds while no process of the
// intent runs: prepare shares its reservation with a turn, and a loop that
// starts an intent again stops its session first.

// How many directories are emptied at a time. Removing a file costs about
// five milliseconds on the storage, and removals in one directory wait for
// each other, so the files of a directory go one after the other and the
// directories side by side. Four is the number of threads Node gives its
// file system calls: with it 20,000 files in 2,000 directories took 32
// seconds on such a mount, against 115 one after the other, and sixteen at a
// time were no faster.
const DIRECTORIES_AT_A_TIME = 4;

// Run `work` when one of `limit` places is free.
const limiter = (limit) => {
  let free = limit;
  const waiting = [];
  return async (work) => {
    if (free > 0) free -= 1;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
};

// A name on the storage is bytes, and need not be text: Git checks the names
// of a repository out byte for byte. Read as text, such a name comes back
// changed and names nothing. So a path below the workspace is built from the
// bytes of its names.
const SEPARATOR = Buffer.from(sep);
const entryOf = (directory, name) => Buffer.concat([directory, SEPARATOR, name]);

// The system takes no path of more than 4,096 bytes, and a tree can lie
// deeper than that: a run can nest directories without end, each under a name
// that is short. Its entries far down then have no path to remove them by. So
// a directory whose path has grown long is first moved to the top of the
// workspace, under a name of the runtime, and emptied from there. The move
// names the directory alone, which is possible at that length: a name has at
// most 255 bytes, so a path that is checked at every level never grows past
// the limit before it is seen here. A directory that an attempt moved and did
// not finish is an entry at the top like any other for the next attempt.
const LONG_PATH_BYTES = 2048;
const reachable = async (directory, workspace) => {
  if (directory.length <= LONG_PATH_BYTES) return directory;
  const moved = entryOf(workspace, Buffer.from(`.emptying-${randomUUID()}`));
  // A directory is moved to another parent only by who may write in it.
  await chmod(directory, 0o700);
  await rename(directory, moved);
  return moved;
};

// Remove what a directory holds, and say how many entries that were. The
// directory itself stays. `directory` and `workspace` are paths in bytes.
const removeEntriesOf = async (directory, turn, workspace) => {
  const below = await turn(async () => {
    await chmod(directory, 0o700);
    const entries = await readdir(directory, { withFileTypes: true, encoding: 'buffer' });
    for (const entry of entries) {
      if (!entry.isDirectory()) await unlink(entryOf(directory, entry.name));
    }
    return {
      removed: entries.length,
      directories: entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entryOf(directory, entry.name)),
    };
  });
  // Every directory below is worked on to its end before this one answers, so
  // that nothing is still being removed once a failure is reported.
  const emptied = await Promise.allSettled(
    below.directories.map(async (child) => {
      const at = await turn(() => reachable(child, workspace));
      const removed = await removeEntriesOf(at, turn, workspace);
      await turn(() => rmdir(at));
      return removed;
    }),
  );
  const failed = emptied.find((outcome) => outcome.status === 'rejected');
  if (failed) throw failed.reason;
  return emptied.reduce((sum, outcome) => sum + outcome.value, below.removed);
};

// Empty the workspace of one native intent: everything in it is removed, and
// the directory stays. Answers how many entries were removed. Throws
// `native_workspace_invalid` for a workspace that is no real directory at
// every level below the root, before anything is removed.
export const emptyNativeWorkspace = async ({
  projectId,
  intentId,
  root = NATIVE_WORKSPACE_ROOT,
}) => {
  const workspace = nativeWorkspaceDir({ projectId, intentId, root });
  if ((await realDirectory(root, relative(root, workspace))) !== true) {
    throw Object.assign(new Error('The native workspace is not a directory'), {
      code: 'native_workspace_invalid',
    });
  }
  const top = Buffer.from(workspace);
  return { removed: await removeEntriesOf(top, limiter(DIRECTORIES_AT_A_TIME), top) };
};

// The cache of one methodology in one space: <root>/spaces/<projectId>/<name>-cache,
// beside the space's intents and outside every workspace. No process of an
// intent sees it (sandbox/workspace-scope.js); the runtime copies into it and
// out of it itself. `name` is the id of a methodology the runtime knows, and is
// held to the rule of a path segment all the same.
export const ensureNativeCache = async ({ projectId, name, root = NATIVE_WORKSPACE_ROOT }) => {
  for (const [label, value] of [
    ['projectId', projectId],
    ['name', name],
  ]) {
    if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) {
      throw Object.assign(new Error(`${label} is not a valid workspace path segment`), {
        code: 'native_identifier_invalid',
      });
    }
  }
  return ensureDirectory(root, join(root, 'spaces', projectId, `${name}-cache`), () =>
    Object.assign(new Error('The methodology cache is not a directory'), {
      code: 'native_workspace_invalid',
    }),
  );
};

// ── What a process of an intent wrote, read by the runtime ──
//
// The runtime sees the whole storage, and a process of an intent can leave a
// link anywhere in its workspace. Followed, it would lead the runtime into
// another workspace or into a cache. So a path below a workspace is walked
// level by level: every level has to be a real directory, and the last one a
// regular file or a real directory, never a link.
//
// A check and then a use. That holds while no process of the intent runs: a
// native process ends with its launch (the sandbox's process namespace), so
// the caller reads after the launch has ended and not beside it.

// The directory a relative path names below the workspace, with the levels
// above it checked. `null` when a level is missing or is no real directory.
const walkTo = async (workspace, path) => {
  const names = normalize(path)
    .split(sep)
    .filter((name) => name && name !== '.');
  if (isAbsolute(path) || names.length === 0 || names.includes('..')) return null;
  let directory = workspace;
  for (const name of names.slice(0, -1)) {
    directory = join(directory, name);
    const entry = await lstat(directory).catch(() => null);
    if (!entry?.isDirectory()) return null;
  }
  return join(directory, names.at(-1));
};

// Walk from the workspace down a path, never through a link: `true` when every
// level is a real directory, `false` when one is something else, `null` when a
// level is not there. The runtime sees the whole storage, and a turn can leave
// a link anywhere in its workspace; followed, it would lead the runtime into
// another workspace.
export const realDirectory = async (workspace, path) => {
  let directory = workspace;
  for (const name of path.split(sep)) {
    directory = join(directory, name);
    const entry = await lstat(directory).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) return null;
    if (!entry.isDirectory()) return false;
  }
  return true;
};

// The text of a file below a workspace, or `null`: when the path is not there,
// leaves the workspace, passes a link, names no regular file, or holds more
// than `maxBytes`.
export const readWorkspaceFile = async (workspace, path, { maxBytes = 1024 * 1024 } = {}) => {
  const file = await walkTo(workspace, path);
  if (!file) return null;
  let handle;
  try {
    // Without O_NOFOLLOW a link put in the place of the file between the walk
    // and the read would be followed. Without O_NONBLOCK a named pipe in its
    // place would hold the open, and the runtime with it, until somebody
    // writes to it.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const entry = await handle.stat();
    if (!entry.isFile() || entry.size > maxBytes) return null;
    return await handle.readFile('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
};

// The entries of a directory below a workspace, each with what it is, or
// `null` when the path is no real directory there. `.` is the workspace itself.
export const listWorkspaceDirectory = async (workspace, path) => {
  const directory = path === '.' ? workspace : await walkTo(workspace, path);
  if (!directory) return null;
  const entry = await lstat(directory).catch(() => null);
  if (!entry?.isDirectory()) return null;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
  return (
    entries?.map((found) => ({
      name: found.name,
      type: found.isFile() ? 'file' : found.isDirectory() ? 'directory' : 'other',
    })) ?? null
  );
};
