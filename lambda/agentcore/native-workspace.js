// The workspace storage of native intents: an EFS access point that AgentCore
// mounts into every session of the runtime at /mnt/aidlc, when the deployment
// has it (terraform/modules/compute/agentcore/native-workspace-storage.tf).
//
// AgentCore attaches the mount with the invocation, not at container start, so
// whether it is there is asked per call and never cached at boot.

import { constants } from 'node:fs';
import { access, lstat, mkdir, statfs } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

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
