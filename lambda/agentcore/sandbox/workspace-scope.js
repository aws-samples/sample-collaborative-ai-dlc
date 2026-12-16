// The workspace scope: what a child process of this runtime sees of the native
// workspace storage (native-workspace.js).
//
// AgentCore mounts the storage into every session, and every child runs as the
// same user, so nothing but this module keeps one workspace from another. The
// Admin sandbox cannot do it: it is optional, and its policy does not name the
// mount. While the storage is mounted, the runtime therefore starts every child
// in a user and mount namespace of its own (bubblewrap):
//
//   - No scope (a platform intent): an empty read-only directory covers the
//     mount.
//   - A scope (a native intent): the same, with that one workspace bound back.
//
// The cover cannot be taken off from inside. A child has no capability in the
// namespace that owns the mounts, a nested user namespace gets them locked, and
// /proc/<pid>/root of a process outside is refused across user namespaces.
//
// The cover hides a path. It does not take the network away: only a process in
// the Admin sandbox is kept from the ports that lead to the file system itself
// (storageNetworkDenies). A native intent is always sandboxed (launcher.js).
//
// A runtime without the storage starts its children exactly as before.

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { NATIVE_WORKSPACE_ROOT, nativeWorkspaceDir } from '../native-workspace.js';

const BWRAP = '/usr/bin/bwrap';
const NFS_PORT = 2049;
const RUNTIME_CODE = ['..', '../../shared'].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)).replace(/\/$/, ''),
);

const context = new AsyncLocalStorage();
const scopeError = (code, message) => Object.assign(new Error(message), { code });

// The mount table of this process. An object, so that a test can replace the
// read. Only a host that is not Linux may lack it; there is no mount to hide
// then. On Linux a table that cannot be read fails the launch.
export const mountTable = {
  read: () => {
    try {
      return readFileSync('/proc/self/mountinfo', 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' && process.platform !== 'linux') return '';
      throw error;
    }
  },
};

// Every mount at the storage root or below it. Read per launch: AgentCore
// attaches the mount with the invocation, not at container start.
export const storageMounts = ({ root = NATIVE_WORKSPACE_ROOT, table = mountTable.read() } = {}) =>
  table.split('\n').flatMap((line) => {
    // <id> <parent> <dev> <root> <mount point> <options> ... - <type> <source> <super options>
    const [mount, filesystem] = line.split(' - ');
    const mountPoint = mount.split(' ')[4];
    if (!filesystem || (mountPoint !== root && !mountPoint?.startsWith(`${root}/`))) return [];
    const [type, , superOptions = ''] = filesystem.split(' ');
    return [{ mountPoint, type, superOptions }];
  });

// The sandbox proxy must not open a way to the file system itself: NFS on a
// mount target, and the local port an NFS mount of the storage talks to
// (AgentCore mounts through a TLS proxy on loopback). Entries for the sandbox's
// `deniedDomains`; a deny there wins over every allow.
export const storageNetworkDenies = (mounts) => {
  const ports = mounts
    .filter(({ type }) => type === 'nfs' || type === 'nfs4')
    .map(({ superOptions }) => Number(/(?:^|,)port=(\d+)(?:,|$)/.exec(superOptions)?.[1]))
    .filter((port) => port > 0);
  return [...new Set([NFS_PORT, ...ports])].map((port) => `*:${port}`);
};

export const currentWorkspaceScope = () => context.getStore() ?? null;

// Run `operation` with the workspace of one native intent as the scope of every
// child it starts. Only trusted runtime code enters this, with ids it has
// checked against the execution. The ids must be safe path segments, and the
// workspace must already be a real directory of the storage: bubblewrap binds
// whatever the path resolves to, so a link in its place is refused here.
//
// `root` is for tests. It is not part of the ids, so that an object built from
// a request can never choose it.
export const withWorkspaceScope = async (
  { projectId, intentId },
  operation,
  { root = NATIVE_WORKSPACE_ROOT } = {},
) => {
  const workspace = nativeWorkspaceDir({ projectId, intentId, root });
  if (context.getStore()) {
    throw scopeError('native_scope_active', 'A workspace scope is already active');
  }
  if (storageMounts({ root }).length === 0) {
    throw scopeError('native_storage_unavailable', 'The native workspace storage is not mounted');
  }
  const [stat, resolved] = await Promise.all([lstat(workspace), realpath(workspace)]).catch(
    () => [],
  );
  if (!stat?.isDirectory() || resolved !== workspace) {
    throw scopeError('native_workspace_invalid', 'The native workspace is not a directory');
  }
  return context.run(Object.freeze({ root, workspace }), operation);
};

// The command line that starts `command` inside the current scope. Every place
// in the runtime that starts a process for an intent passes its command through
// here. Without the storage the command is returned unchanged.
//
// Code of the runtime that already runs inside a cover must not call this: a
// second namespace cannot be made inside the Admin sandbox.
export const scopedCommand = (
  command,
  args = [],
  { scope = currentWorkspaceScope(), mounts = storageMounts({ root: scope?.root }) } = {},
) => {
  if (mounts.length === 0) {
    if (!scope) return [command, args];
    throw scopeError('native_storage_unavailable', 'The native workspace storage is not mounted');
  }
  const root = scope?.root ?? NATIVE_WORKSPACE_ROOT;
  return [
    BWRAP,
    [
      '--unshare-user',
      '--dev-bind',
      '/',
      '/',
      '--tmpfs',
      root,
      ...(scope ? ['--bind', scope.workspace, scope.workspace] : []),
      '--remount-ro',
      root,
      // The image's user owns the runtime's code. A process must not change
      // what the runtime starts later with more access than the process has.
      ...RUNTIME_CODE.flatMap((path) => ['--ro-bind', path, path]),
      // The wrapper stays as the parent of the command. Without this, killing
      // the wrapper alone would leave the command running.
      '--die-with-parent',
      '--',
      command,
      ...args,
    ],
  ];
};

// bubblewrap reports a failure of its own, the namespace or a command it cannot
// start, as exit code 1 with a message that begins `bwrap: `. For a caller that
// reads exit codes, that is a launch that did not happen, as a failed spawn was
// before, and not an answer of the command.
export const launchFailed = (command, exitCode, stderr) =>
  command === BWRAP && exitCode === 1 && String(stderr).startsWith('bwrap: ');
