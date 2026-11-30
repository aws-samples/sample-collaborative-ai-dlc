// The workspace storage of native intents: an EFS access point that AgentCore
// mounts into every session of the runtime at /mnt/aidlc, when the deployment
// has it (terraform/modules/compute/agentcore/native-workspace-storage.tf).
//
// AgentCore attaches the mount with the invocation, not at container start, so
// whether it is there is asked per call and never cached at boot.

import { constants } from 'node:fs';
import { access, statfs } from 'node:fs/promises';
import { join } from 'node:path';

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
