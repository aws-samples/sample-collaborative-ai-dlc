import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  ensureNativeCache,
  ensureNativeWorkspace,
  listWorkspaceDirectory,
  NATIVE_WORKSPACE_ROOT,
  nativeWorkspaceAvailable,
  nativeWorkspaceAvailableWithin,
  readWorkspaceFile,
} from '../native-workspace.js';

const NFS = { type: 0x6969 };

describe('nativeWorkspaceAvailable', () => {
  it('is true for a writable NFS mount at the workspace root', async () => {
    const inspectFilesystem = vi.fn(async () => NFS);
    const checkAccess = vi.fn(async () => undefined);
    await expect(nativeWorkspaceAvailable({ inspectFilesystem, checkAccess })).resolves.toBe(true);
    expect(NATIVE_WORKSPACE_ROOT).toBe('/mnt/aidlc');
    expect(inspectFilesystem).toHaveBeenCalledWith('/mnt/aidlc');
    expect(checkAccess).toHaveBeenCalledWith('/mnt/aidlc', constants.W_OK | constants.X_OK);
  });

  it('accepts the file system type as a bigint', async () => {
    await expect(
      nativeWorkspaceAvailable({
        inspectFilesystem: async () => ({ type: 0x6969n }),
        checkAccess: async () => undefined,
      }),
    ).resolves.toBe(true);
  });

  it('is false when the directory does not exist', async () => {
    const checkAccess = vi.fn();
    await expect(
      nativeWorkspaceAvailable({
        inspectFilesystem: async () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        checkAccess,
      }),
    ).resolves.toBe(false);
    expect(checkAccess).not.toHaveBeenCalled();
  });

  // A directory baked into an image, or the session storage, is not the
  // shared workspace storage even when it is writable.
  it.each([
    ['ext4', 0xef53],
    ['overlayfs', 0x794c7630],
    ['tmpfs', 0x01021994],
  ])('is false for a writable directory on %s', async (_name, type) => {
    const checkAccess = vi.fn(async () => undefined);
    await expect(
      nativeWorkspaceAvailable({ inspectFilesystem: async () => ({ type }), checkAccess }),
    ).resolves.toBe(false);
    expect(checkAccess).not.toHaveBeenCalled();
  });

  it('is false for an NFS mount this process cannot write to', async () => {
    await expect(
      nativeWorkspaceAvailable({
        inspectFilesystem: async () => NFS,
        checkAccess: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      }),
    ).resolves.toBe(false);
  });

  it('is false for a real directory that is not an NFS mount', async () => {
    const root = await mkdtemp(join(tmpdir(), 'native-workspace-'));
    try {
      await expect(nativeWorkspaceAvailable({ root })).resolves.toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is false on a machine without the mount', async () => {
    await expect(nativeWorkspaceAvailable()).resolves.toBe(false);
  });
});

describe('nativeWorkspaceAvailableWithin', () => {
  afterEach(() => vi.useRealTimers());

  it.each([true, false])('gives the answer of the check: %s', async (answer) => {
    await expect(nativeWorkspaceAvailableWithin(1000, async () => answer)).resolves.toBe(answer);
  });

  it('is false when the check fails', async () => {
    const check = async () => {
      throw new Error('EIO');
    };
    await expect(nativeWorkspaceAvailableWithin(1000, check)).resolves.toBe(false);
  });

  it('is false once the limit has passed on a mount that does not answer', async () => {
    vi.useFakeTimers();
    const answer = vi.fn();
    const waiting = nativeWorkspaceAvailableWithin(5000, () => new Promise(() => {})).then(answer);
    await vi.advanceTimersByTimeAsync(4999);
    expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(answer).toHaveBeenCalledWith(false);
  });

  it('leaves no timer behind when the check answers in time', async () => {
    vi.useFakeTimers();
    await nativeWorkspaceAvailableWithin(5000, async () => true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ensureNativeWorkspace', () => {
  const ids = { projectId: 'p1', intentId: 'i1' };
  let root;
  let elsewhere;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'native-ensure-'));
    elsewhere = await mkdtemp(join(tmpdir(), 'native-elsewhere-'));
  });
  afterEach(() =>
    Promise.all([root, elsewhere].map((dir) => rm(dir, { recursive: true, force: true }))),
  );

  it('makes the directory of the intent, for the runtime user alone', async () => {
    const workspace = await ensureNativeWorkspace({ ...ids, root });
    expect(workspace).toBe(join(root, 'spaces', 'p1', 'intents', 'i1'));
    for (const level of ['spaces', 'spaces/p1', 'spaces/p1/intents', 'spaces/p1/intents/i1']) {
      expect((await stat(join(root, level))).mode & 0o777).toBe(0o700);
    }
  });

  it('keeps a workspace that is there, with what it holds', async () => {
    const workspace = await ensureNativeWorkspace({ ...ids, root });
    await writeFile(join(workspace, 'kept.txt'), 'kept');
    await expect(ensureNativeWorkspace({ ...ids, root })).resolves.toBe(workspace);
    expect(await readFile(join(workspace, 'kept.txt'), 'utf8')).toBe('kept');
    // A second intent of the space shares the levels above.
    await ensureNativeWorkspace({ projectId: 'p1', intentId: 'i2', root });
    expect((await readdir(join(root, 'spaces', 'p1', 'intents'))).toSorted()).toEqual(['i1', 'i2']);
  });

  it.each([
    ['spaces', []],
    ['spaces/p1', ['spaces']],
    ['spaces/p1/intents', ['spaces', 'spaces/p1']],
    ['spaces/p1/intents/i1', ['spaces', 'spaces/p1', 'spaces/p1/intents']],
  ])('refuses a link in the place of %s and makes nothing behind it', async (level, above) => {
    for (const directory of above) await mkdir(join(root, directory));
    await symlink(elsewhere, join(root, level));
    await expect(ensureNativeWorkspace({ ...ids, root })).rejects.toMatchObject({
      code: 'native_workspace_invalid',
    });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('refuses a file in the place of a level', async () => {
    await writeFile(join(root, 'spaces'), '');
    await expect(ensureNativeWorkspace({ ...ids, root })).rejects.toMatchObject({
      code: 'native_workspace_invalid',
    });
  });

  it.each([
    { projectId: '..', intentId: 'i1' },
    { projectId: 'p1', intentId: 'a/b' },
    { projectId: 'p1' },
  ])('makes nothing for an id that is no path segment: %j', async (bad) => {
    await expect(ensureNativeWorkspace({ ...bad, root })).rejects.toMatchObject({
      code: 'native_identifier_invalid',
    });
    expect(await readdir(root)).toEqual([]);
  });
});

describe('ensureNativeCache', () => {
  let root;
  let elsewhere;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'native-cache-'));
    elsewhere = await mkdtemp(join(tmpdir(), 'native-elsewhere-'));
  });
  afterEach(() =>
    Promise.all([root, elsewhere].map((dir) => rm(dir, { recursive: true, force: true }))),
  );

  it('makes the cache of a methodology beside the intents of its space, for the runtime user alone', async () => {
    const cache = await ensureNativeCache({ projectId: 'p1', name: 'aidlc', root });
    expect(cache).toBe(join(root, 'spaces', 'p1', 'aidlc-cache'));
    expect((await stat(cache)).mode & 0o777).toBe(0o700);
    // In no workspace: the workspaces of the space are below `intents`.
    const workspace = await ensureNativeWorkspace({ projectId: 'p1', intentId: 'i1', root });
    expect((await readdir(join(root, 'spaces', 'p1'))).toSorted()).toEqual([
      'aidlc-cache',
      'intents',
    ]);
    expect(cache.startsWith(workspace)).toBe(false);
  });

  it('keeps a cache that is there, and keeps the caches of two spaces apart', async () => {
    const cache = await ensureNativeCache({ projectId: 'p1', name: 'aidlc', root });
    await writeFile(join(cache, 'kept.txt'), 'kept');
    await expect(ensureNativeCache({ projectId: 'p1', name: 'aidlc', root })).resolves.toBe(cache);
    expect(await readFile(join(cache, 'kept.txt'), 'utf8')).toBe('kept');
    const other = await ensureNativeCache({ projectId: 'p2', name: 'aidlc', root });
    expect(await readdir(other)).toEqual([]);
  });

  it.each([
    ['spaces', []],
    ['spaces/p1', ['spaces']],
    ['spaces/p1/aidlc-cache', ['spaces', 'spaces/p1']],
  ])('refuses a link in the place of %s and makes nothing behind it', async (level, above) => {
    for (const directory of above) await mkdir(join(root, directory));
    await symlink(elsewhere, join(root, level));
    await expect(ensureNativeCache({ projectId: 'p1', name: 'aidlc', root })).rejects.toMatchObject(
      { code: 'native_workspace_invalid' },
    );
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it.each([
    { projectId: '..', name: 'aidlc' },
    { projectId: 'p1/other', name: 'aidlc' },
    { projectId: 'p1', name: '../intents/i1' },
    { projectId: 'p1', name: '' },
    { projectId: 'p1', name: undefined },
  ])('refuses %j before any directory is made', async (ids) => {
    await expect(ensureNativeCache({ ...ids, root })).rejects.toMatchObject({
      code: 'native_identifier_invalid',
    });
    expect(await readdir(root)).toEqual([]);
  });
});

describe('reading what a process of an intent wrote', () => {
  let root;
  let workspace;
  let other;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'native-read-'));
    workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
    other = join(root, 'spaces', 'p1', 'intents', 'i2');
    await mkdir(join(workspace, 'owner', 'repo', 'records'), { recursive: true });
    await mkdir(other, { recursive: true });
    await writeFile(join(workspace, 'owner', 'repo', 'records', 'state.md'), 'the state\n');
    await writeFile(join(other, 'secret.md'), 'of another intent\n');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads a file below the workspace', async () => {
    await expect(readWorkspaceFile(workspace, 'owner/repo/records/state.md')).resolves.toBe(
      'the state\n',
    );
  });

  it('answers null for a path that is not there, a directory and a file that is too large', async () => {
    await expect(readWorkspaceFile(workspace, 'owner/repo/records/none.md')).resolves.toBeNull();
    await expect(readWorkspaceFile(workspace, 'owner/none/state.md')).resolves.toBeNull();
    await expect(readWorkspaceFile(workspace, 'owner/repo/records')).resolves.toBeNull();
    await expect(
      readWorkspaceFile(workspace, 'owner/repo/records/state.md', { maxBytes: 4 }),
    ).resolves.toBeNull();
  });

  it('does not leave the workspace through its path', async () => {
    for (const path of [
      '../i2/secret.md',
      'owner/../../i2/secret.md',
      join(other, 'secret.md'),
      '',
    ]) {
      await expect(readWorkspaceFile(workspace, path)).resolves.toBeNull();
      await expect(listWorkspaceDirectory(workspace, path)).resolves.toBeNull();
    }
  });

  it('takes no absolute path, also not one that names a file of the workspace', async () => {
    // The path of a file that is there, and one whose levels name it from the
    // workspace: a path is always one below the workspace.
    for (const path of [
      join(workspace, 'owner', 'repo', 'records', 'state.md'),
      '/owner/repo/records/state.md',
    ]) {
      await expect(readWorkspaceFile(workspace, path)).resolves.toBeNull();
    }
    for (const path of [join(workspace, 'owner', 'repo', 'records'), '/owner/repo/records']) {
      await expect(listWorkspaceDirectory(workspace, path)).resolves.toBeNull();
    }
  });

  it('answers null for a named pipe in the place of a file, without waiting for its writer', async () => {
    const pipe = join(workspace, 'owner', 'repo', 'records', 'pipe.md');
    execFileSync('mkfifo', [pipe]);
    const read = readWorkspaceFile(workspace, 'owner/repo/records/pipe.md');
    let timer;
    const waited = new Promise((resolve) => {
      timer = setTimeout(resolve, 2000, 'still waiting for a writer');
    });
    try {
      await expect(Promise.race([read, waited])).resolves.toBeNull();
    } finally {
      clearTimeout(timer);
      // A read that does wait is let go: a writer opens the pipe and closes it.
      await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK).then(
        (writer) => writer.close(),
        () => {},
      );
      await read;
    }
    await expect(listWorkspaceDirectory(workspace, 'owner/repo/records')).resolves.toContainEqual({
      name: 'pipe.md',
      type: 'other',
    });
  }, 5000);

  it('does not follow a link in the place of the file', async () => {
    await symlink(join(other, 'secret.md'), join(workspace, 'owner', 'repo', 'records', 'link.md'));
    await expect(readWorkspaceFile(workspace, 'owner/repo/records/link.md')).resolves.toBeNull();
  });

  it('does not follow a link in the place of a directory on the way', async () => {
    await symlink(other, join(workspace, 'owner', 'repo', 'elsewhere'));
    await expect(
      readWorkspaceFile(workspace, 'owner/repo/elsewhere/secret.md'),
    ).resolves.toBeNull();
    await expect(listWorkspaceDirectory(workspace, 'owner/repo/elsewhere')).resolves.toBeNull();
  });

  it('lists a directory with what each entry is, a link as neither file nor directory', async () => {
    await symlink(join(other, 'secret.md'), join(workspace, 'owner', 'repo', 'records', 'link.md'));
    await mkdir(join(workspace, 'owner', 'repo', 'records', 'audit'));
    const entries = await listWorkspaceDirectory(workspace, 'owner/repo/records');
    expect(entries.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'audit', type: 'directory' },
      { name: 'link.md', type: 'other' },
      { name: 'state.md', type: 'file' },
    ]);
    await expect(listWorkspaceDirectory(workspace, 'owner/repo/none')).resolves.toBeNull();
    await expect(
      listWorkspaceDirectory(workspace, 'owner/repo/records/state.md'),
    ).resolves.toBeNull();
  });

  it('lists the workspace itself', async () => {
    await expect(listWorkspaceDirectory(workspace, '.')).resolves.toEqual([
      { name: 'owner', type: 'directory' },
    ]);
  });
});
