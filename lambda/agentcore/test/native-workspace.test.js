import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

// The calls with which the runtime empties a workspace go to the file system
// itself. Two things are added in front of them. The moves of a directory are
// written down, because a directory that was moved and removed leaves no trace
// to read afterwards. And a test can let the storage refuse one named entry
// (`refuses`), because nothing a test can make lets this file system refuse a
// removal: see "when an entry cannot be removed".
const storage = vi.hoisted(() => ({ refuses: null, moves: [] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal();
  const asked =
    (operation) =>
    (path, ...rest) => {
      const refusal = storage.refuses?.(operation, path);
      if (refusal) return Promise.reject(refusal);
      if (operation === 'rename') {
        storage.moves.push({ from: Buffer.from(path), to: Buffer.from(rest[0]) });
      }
      return real[operation](path, ...rest);
    };
  return {
    ...real,
    chmod: asked('chmod'),
    readdir: asked('readdir'),
    rename: asked('rename'),
    rmdir: asked('rmdir'),
    unlink: asked('unlink'),
  };
});
import {
  emptyNativeWorkspace,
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

// Emptying a workspace before it is set up from nothing
// (commands/native-prepare.js). The runtime does it in its own process, where
// it sees the whole storage, and Git runs in the workspace afterwards without
// the sandbox. So two things are held: everything that a process of the intent
// can leave is removed, and nothing outside the workspace is touched.
describe('emptyNativeWorkspace', () => {
  const ids = { projectId: 'p1', intentId: 'i1' };
  let root;
  let workspace;
  // Where a link in a workspace can lead: the workspace of another intent of
  // the space, the cache of the space and a directory that is not on the
  // storage. Each holds a checkout and a file.
  let other;
  let cache;
  let outside;
  let kept;

  // Everything below a directory, with no link followed: what each entry is,
  // the rights of a directory, the text of a file, where a link leads.
  const treeOf = async (directory) => {
    const tree = { '.': `directory ${((await lstat(directory)).mode & 0o777).toString(8)}` };
    for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
      const path = join(entry.parentPath, entry.name);
      const name = relative(directory, path);
      if (entry.isSymbolicLink()) tree[name] = `link to ${await readlink(path)}`;
      else if (entry.isDirectory()) {
        tree[name] = `directory ${((await lstat(path)).mode & 0o777).toString(8)}`;
      } else if (entry.isFile()) tree[name] = `file: ${await readFile(path, 'utf8')}`;
      else tree[name] = 'neither file nor directory';
    }
    return tree;
  };
  const elsewhere = () => [other, cache, outside];
  const untouched = async () => expect(await Promise.all(elsewhere().map(treeOf))).toEqual(kept);
  const empty = () => emptyNativeWorkspace({ ...ids, root });
  const modeOf = async (path) => (await lstat(path)).mode & 0o777;
  // Whether the workspace is still the directory that `held` was opened on. A
  // directory that was removed has no name left, also where one made in its
  // place gets its number.
  const stillThere = async (held) => {
    const [then, now] = await Promise.all([held.stat(), stat(workspace)]);
    return then.nlink > 0 && then.ino === now.ino;
  };

  // Remove a temporary directory with all it holds. A test that fails leaves
  // directories without rights behind, so each gets them back first.
  const discard = async (directory) => {
    const giveBack = async (path) => {
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await giveBack(join(path, entry.name));
      }
    };
    await giveBack(directory).catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {
      // A test that failed has left a tree that lies deeper than a path can
      // be long. Node names every entry by its whole path; the tools of the
      // system go down directory by directory.
      spawnSync('chmod', ['-R', 'u+rwx', '--', directory]);
      spawnSync('rm', ['-rf', '--', directory]);
    });
  };

  beforeEach(async () => {
    storage.refuses = null;
    storage.moves.length = 0;
    // As the system names them: a temporary directory can lie behind a link.
    root = await realpath(await mkdtemp(join(tmpdir(), 'native-empty-')));
    outside = await realpath(await mkdtemp(join(tmpdir(), 'native-empty-outside-')));
    workspace = await ensureNativeWorkspace({ ...ids, root });
    other = await ensureNativeWorkspace({ projectId: 'p1', intentId: 'i2', root });
    cache = await ensureNativeCache({ projectId: 'p1', name: 'aidlc', root });
    for (const directory of elsewhere()) {
      await mkdir(join(directory, 'acme', 'api', '.git'), { recursive: true });
      await writeFile(join(directory, 'acme', 'api', '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(join(directory, 'acme', 'api', 'work.txt'), 'not delivered');
      await writeFile(join(directory, 'theirs.txt'), 'theirs');
    }
    kept = await Promise.all(elsewhere().map(treeOf));
  });
  afterEach(() => Promise.all([root, outside].map(discard)));

  describe('removes everything and keeps the directory', () => {
    it('removes files, directories, hidden entries, an empty directory and a deep tree', async () => {
      await mkdir(join(workspace, 'acme', 'api', '.git', 'objects', 'pack'), { recursive: true });
      await writeFile(join(workspace, 'acme', 'api', '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await writeFile(join(workspace, 'acme', 'api', 'README.md'), 'readme');
      await mkdir(join(workspace, '.aidlc', 'claude', 'projects'), { recursive: true });
      await writeFile(join(workspace, '.aidlc', 'claude', 'projects', 'session.jsonl'), '{}\n');
      await writeFile(join(workspace, '.hidden'), 'hidden');
      await writeFile(join(workspace, 'beside-the-repositories.txt'), 'beside');
      await mkdir(join(workspace, 'empty'));
      const deep = join(workspace, ...Array.from({ length: 40 }, (_, level) => `level-${level}`));
      await mkdir(deep, { recursive: true });
      await writeFile(join(deep, 'bottom.txt'), 'bottom');
      const entries = await readdir(workspace, { recursive: true });
      const held = await open(workspace);
      try {
        await expect(empty()).resolves.toEqual({ removed: entries.length });
        expect(entries.length).toBeGreaterThan(50);
        expect(await readdir(workspace)).toEqual([]);
        // The directory that was there, and not one made in its place.
        expect(await stillThere(held)).toBe(true);
        expect(await modeOf(workspace)).toBe(0o700);
      } finally {
        await held.close();
      }
      await untouched();
    });

    it('counts every entry once: a file, a directory and a link', async () => {
      await writeFile(join(workspace, 'file.txt'), 'file');
      await mkdir(join(workspace, 'directory', 'below'), { recursive: true });
      await writeFile(join(workspace, 'directory', 'file.txt'), 'file');
      await symlink(other, join(workspace, 'directory', 'link'));
      await expect(empty()).resolves.toEqual({ removed: 5 });
      await untouched();
    });

    it('answers 0 for a workspace that is empty, and the workspace stays', async () => {
      const held = await open(workspace);
      try {
        await expect(empty()).resolves.toEqual({ removed: 0 });
        expect(await readdir(workspace)).toEqual([]);
        expect(await stillThere(held)).toBe(true);
      } finally {
        await held.close();
      }
      // Nor is anything beside it touched: the other intent of the space.
      expect(await readdir(dirname(workspace))).toEqual(['i1', 'i2']);
      await untouched();
    });

    // The path with the limit on directories at a time: many more directories
    // than places.
    it('empties a tree of a few thousand files in a few hundred directories', async () => {
      const directories = [];
      for (let top = 0; top < 20; top += 1) {
        for (let below = 0; below < 15; below += 1) {
          directories.push(join(workspace, `top-${top}`, `below-${below}`));
        }
      }
      await Promise.all(
        directories.map(async (directory) => {
          await mkdir(directory, { recursive: true });
          for (let file = 0; file < 10; file += 1) {
            await writeFile(join(directory, `file-${file}.txt`), '');
          }
        }),
      );
      await expect(empty()).resolves.toEqual({ removed: 20 + 300 + 3000 });
      expect(await readdir(workspace)).toEqual([]);
    });
  });

  // A process of the intent can leave a link anywhere in its workspace, and
  // the runtime could go wherever it leads.
  describe('follows nothing', () => {
    it.each([
      ['the workspace of another intent of the space', () => other],
      ['the cache of the space', () => cache],
      ['a directory that is not on the storage', () => outside],
    ])(
      'removes a link to %s as a link, at the top and nested, and leaves what it led to',
      async (_name, target) => {
        await symlink(target(), join(workspace, 'elsewhere'));
        await mkdir(join(workspace, 'acme', 'api', 'vendor'), { recursive: true });
        await symlink(target(), join(workspace, 'acme', 'api', 'vendor', 'elsewhere'));
        // Through the link the checkout of the other side is in reach.
        expect(
          await readFile(join(workspace, 'elsewhere', 'acme', 'api', 'work.txt'), 'utf8'),
        ).toBe('not delivered');
        await expect(empty()).resolves.toEqual({ removed: 5 });
        expect(await readdir(workspace)).toEqual([]);
        await untouched();
      },
    );

    // `acme` is the directory of the owner, and `acme/api` the checkout that
    // prepare is about to make. Behind the link it is the checkout of the
    // other intent.
    it('removes a link in the place of the owner directory of a checkout, and leaves the checkout behind it', async () => {
      await symlink(join(other, 'acme'), join(workspace, 'acme'));
      expect((await lstat(join(workspace, 'acme', 'api', '.git'))).isDirectory()).toBe(true);
      await expect(empty()).resolves.toEqual({ removed: 1 });
      expect(await readdir(workspace)).toEqual([]);
      await untouched();
    });

    it('removes a link to a file, a link that leads nowhere, a link to itself and a link back to the workspace', async () => {
      await symlink(join(other, 'theirs.txt'), join(workspace, 'to-a-file'));
      await symlink(join(root, 'not-there'), join(workspace, 'to-nowhere'));
      await symlink('to-itself', join(workspace, 'to-itself'));
      await mkdir(join(workspace, 'acme'));
      await symlink(workspace, join(workspace, 'acme', 'back'));
      // From `acme`, two levels up: the directory of all intents of the space.
      await symlink(join('..', '..'), join(workspace, 'acme', 'up'));
      expect(await readdir(join(workspace, 'acme', 'up'))).toEqual(['i1', 'i2']);
      await expect(empty()).resolves.toEqual({ removed: 6 });
      expect(await readdir(workspace)).toEqual([]);
      expect(await readdir(dirname(workspace))).toEqual(['i1', 'i2']);
      await untouched();
    });
  });

  // A process of the intent runs as the user of the runtime: it can take every
  // right from what it made, and make more than files and directories. Root is
  // not held by the rights of a directory, and CI runs the suite as root; the
  // directories are removed there all the same, without the rights mattering.
  describe('removes what a process of the intent can leave', () => {
    // A directory that holds a file and a directory with a file, both
    // directories with `mode`.
    const leave = async (directory, mode) => {
      await mkdir(join(directory, 'inner'), { recursive: true });
      await writeFile(join(directory, 'file.txt'), 'file');
      await writeFile(join(directory, 'inner', 'file.txt'), 'file');
      await chmod(join(directory, 'inner'), mode);
      await chmod(directory, mode);
      expect(await modeOf(directory)).toBe(mode);
    };

    it.each([
      ['without the right to write', 0o555],
      ['without the right to read', 0o333],
      ['without the right to enter', 0o600],
      ['without any right', 0o000],
    ])('a directory %s, at the top and nested, with what it holds', async (_name, mode) => {
      await leave(join(workspace, 'left'), mode);
      await leave(join(workspace, 'acme', 'api', 'build', 'left'), mode);
      await expect(empty()).resolves.toEqual({ removed: 4 + 3 + 4 });
      expect(await readdir(workspace)).toEqual([]);
    });

    // attachments.js: the directory at 0555 and each file at 0444.
    it('the files of the intent, read-only as the runtime itself places them', async () => {
      const references = join(workspace, '.aidlc', 'references');
      await mkdir(references, { recursive: true });
      for (const name of ['a1-notes.md', 'manifest.json']) {
        await writeFile(join(references, name), 'placed');
        await chmod(join(references, name), 0o444);
      }
      await chmod(references, 0o555);
      await expect(empty()).resolves.toEqual({ removed: 4 });
      expect(await readdir(workspace)).toEqual([]);
    });

    it('a file without any right', async () => {
      await writeFile(join(workspace, 'closed.txt'), 'closed');
      await chmod(join(workspace, 'closed.txt'), 0o000);
      await expect(empty()).resolves.toEqual({ removed: 1 });
      expect(await readdir(workspace)).toEqual([]);
    });

    // Neither is opened: a pipe would hold whoever opens it until somebody
    // writes to it.
    it('a named pipe and a socket, at the top and nested', async () => {
      await mkdir(join(workspace, 'acme', 'api'), { recursive: true });
      for (const directory of [workspace, join(workspace, 'acme', 'api')]) {
        execFileSync('mkfifo', [join(directory, 'pipe')]);
        // A process that listens and ends without closing leaves the socket.
        // It is named from the directory: the path of a socket is short.
        execFileSync(
          process.execPath,
          ['-e', "require('node:net').createServer().listen('socket', () => process.exit(0))"],
          { cwd: directory },
        );
        expect((await lstat(join(directory, 'pipe'))).isFIFO()).toBe(true);
        expect((await lstat(join(directory, 'socket'))).isSocket()).toBe(true);
      }
      await expect(empty()).resolves.toEqual({ removed: 6 });
      expect(await readdir(workspace)).toEqual([]);
    });

    it.each([
      ['spaces and a tab', 'two words and a\ttab'],
      ['a newline', 'one line\nand another'],
      ['characters outside ASCII', 'ünïcödé 日本語 🙂'],
      ['a dash at its start, as an option has', '-rf'],
      ['nothing but two dashes', '--'],
      ['a pattern of a shell', '*'],
      ['a variable of a shell', '$HOME'],
      ['the greatest length a name can have', 'n'.repeat(255)],
    ])('a file and a directory whose name has %s', async (_name, name) => {
      await writeFile(join(workspace, name), 'file');
      await mkdir(join(workspace, 'below', name), { recursive: true });
      await writeFile(join(workspace, 'below', name, name), 'file');
      await expect(empty()).resolves.toEqual({ removed: 4 });
      expect(await readdir(workspace)).toEqual([]);
    });

    // Linux takes every byte but `/` and NUL in a name, and Git checks a name
    // out byte for byte: a repository with a file name in Latin-1 is enough.
    // Read as text, such a name comes back changed and names nothing.
    describe('with a name that is not valid UTF-8', () => {
      // "café" and "naïve" in Latin-1.
      const cafe = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
      const naive = Buffer.from([0x6e, 0x61, 0xef, 0x76, 0x65]);
      // A path below the workspace, in bytes.
      const below = (...names) =>
        Buffer.concat(
          [workspace, ...names].flatMap((name) => [Buffer.from('/'), Buffer.from(name)]).slice(1),
        );
      // macOS takes no such name, so there the case cannot be.
      const made = async (skip, make) => {
        try {
          await make();
        } catch (error) {
          if (error.code === 'EILSEQ') skip('this file system takes no name that is not UTF-8');
          throw error;
        }
      };

      it('a file', async ({ skip }) => {
        await made(skip, () => writeFile(below(cafe), 'file'));
        expect(await readdir(workspace, { encoding: 'buffer' })).toEqual([cafe]);
        await expect(empty()).resolves.toEqual({ removed: 1 });
        expect(await readdir(workspace)).toEqual([]);
      });

      it('a directory that holds a file, a directory and a link with such names', async ({
        skip,
      }) => {
        await made(skip, () => mkdir(below(cafe)));
        await writeFile(below(cafe, naive), 'file');
        await mkdir(below(cafe, cafe));
        await writeFile(below(cafe, cafe, 'plain.txt'), 'file');
        await symlink(other, below(cafe, Buffer.concat([naive, Buffer.from('-link')])));
        await expect(empty()).resolves.toEqual({ removed: 5 });
        expect(await readdir(workspace)).toEqual([]);
        await untouched();
      });
    });
  });

  // The path of the workspace is built from the ids, and a link in it would
  // lead the removal to wherever it points. Behind each link here lies a
  // directory with entries, which a removal would empty.
  describe('refuses a workspace that is no real directory, before it removes anything', () => {
    const moved = async (directory) => {
      const to = join(dirname(directory), 'moved');
      await rename(directory, to);
      await symlink(to, directory);
    };
    it.each([
      [
        'the workspace is a link to the workspace of another intent',
        async () => {
          await rm(workspace, { recursive: true });
          await symlink(other, workspace);
        },
      ],
      ['the directory of the intents is a link', () => moved(dirname(workspace))],
      ['the directory of the space is a link', () => moved(join(root, 'spaces', 'p1'))],
      ['the directory of the spaces is a link', () => moved(join(root, 'spaces'))],
    ])('when %s', async (_name, plant) => {
      await writeFile(join(workspace, 'work.txt'), 'of the intent');
      await plant();
      // What the removal would find at the path of the workspace.
      expect(await readdir(workspace)).not.toEqual([]);
      const before = await treeOf(root);
      await expect(empty()).rejects.toMatchObject({ code: 'native_workspace_invalid' });
      expect(await treeOf(root)).toEqual(before);
      expect(await treeOf(outside)).toEqual(kept[2]);
    });

    it('when a file is in the place of the workspace', async () => {
      await rm(workspace, { recursive: true });
      await writeFile(workspace, 'a file');
      await expect(empty()).rejects.toMatchObject({ code: 'native_workspace_invalid' });
      expect(await readFile(workspace, 'utf8')).toBe('a file');
      await untouched();
    });

    // A workspace that is not there is refused as well, and not made: prepare
    // makes the directory before it empties it.
    it.each([
      ['of this intent', { projectId: 'p1', intentId: 'i1' }],
      ['of an intent of a space that has no directory', { projectId: 'p9', intentId: 'i1' }],
    ])('when the workspace %s is not there, and makes none', async (_name, missing) => {
      await rm(workspace, { recursive: true });
      const before = await treeOf(root);
      await expect(emptyNativeWorkspace({ ...missing, root })).rejects.toMatchObject({
        code: 'native_workspace_invalid',
      });
      expect(await treeOf(root)).toEqual(before);
      expect(existsSync(workspace)).toBe(false);
    });

    // Joined into a path, each of these would name another directory of the
    // storage: the workspace of the other intent, the directory of all
    // intents of the space, the space with its cache.
    it.each([
      { projectId: 'p1', intentId: '../intents/i2' },
      { projectId: 'p1', intentId: '.' },
      { projectId: 'p1', intentId: '..' },
      { projectId: '..', intentId: 'i1' },
      { projectId: 'p1/intents/i2', intentId: '..' },
      { projectId: 'p1', intentId: '' },
      { projectId: 'p1' },
    ])('refuses an id that is no path segment, before any path is built: %j', async (bad) => {
      await writeFile(join(workspace, 'work.txt'), 'of the intent');
      const before = await treeOf(root);
      await expect(emptyNativeWorkspace({ ...bad, root })).rejects.toMatchObject({
        code: 'native_identifier_invalid',
      });
      expect(await treeOf(root)).toEqual(before);
    });
  });

  // The name under which the runtime moves a directory that lies too deep
  // (below). An attempt that did not finish leaves such a directory at the top
  // of the workspace, and a process of the intent can give any entry such a
  // name. Neither is anything but an entry.
  describe('removes an entry under a name of the runtime', () => {
    const named = () => join(workspace, `.emptying-${randomUUID()}`);

    it('a directory that an attempt before left at the top, with what it holds', async () => {
      const unfinished = named();
      await mkdir(join(unfinished, 'd'.repeat(200), 'inner'), { recursive: true });
      await writeFile(join(unfinished, 'd'.repeat(200), 'file.txt'), 'file');
      await symlink(other, join(unfinished, 'd'.repeat(200), 'inner', 'out'));
      await chmod(join(unfinished, 'd'.repeat(200)), 0o000);
      await chmod(unfinished, 0o555);
      await expect(empty()).resolves.toEqual({ removed: 5 });
      expect(await readdir(workspace)).toEqual([]);
      await untouched();
    });

    it('a file and a link, each as what it is', async () => {
      await writeFile(named(), 'a file');
      await symlink(other, named());
      await symlink(join(other, 'theirs.txt'), named());
      await expect(empty()).resolves.toEqual({ removed: 3 });
      expect(await readdir(workspace)).toEqual([]);
      await untouched();
    });
  });

  // A tree in a workspace can lie deeper than a path can be long: the system
  // takes no path of more than 4,096 bytes, and a run can nest directories
  // without end, each under a short name. What lies that deep has no path, for
  // the runtime and for a test alike. So a process makes it here as a process
  // of an intent would, level by level, each level from inside the one above.
  // The runtime moves a directory whose path has more than 2,048 bytes to the
  // top of the workspace, under a name of its own, and empties it from there.
  //
  // `names` are the directories below each other. Each holds a file, unless
  // the tree is `bare`, and with `sides` every fourth a directory beside the
  // way down, with a file and an empty directory. `rights` are taken from
  // every level on the way back up.
  // At the bottom, as `bottom` says: a link that leads `out` of the workspace,
  // a `file` of that name, `bytes`, which is a file and a directory with a
  // file whose names are no text, `closed`, a directory without any right
  // that holds a file, and `held`, a directory with the one file "held.txt".
  // It answers how many entries it made.
  const NEST = `
    const fs = require('node:fs');
    const { names, rights = null, bare = false, sides = false, bottom = {} } = JSON.parse(
      process.argv[1],
    );
    let made = 0;
    const make = (how, ...args) => {
      fs[how](...args);
      made += 1;
    };
    names.forEach((name, level) => {
      make('mkdirSync', name);
      process.chdir(name);
      if (!bare) make('writeFileSync', 'file.txt', 'file');
      if (sides && level % 4 === 3) {
        make('mkdirSync', 'side');
        make('writeFileSync', 'side/file.txt', 'file');
        make('mkdirSync', 'side/empty');
      }
    });
    if (bottom.out) make('symlinkSync', bottom.out, 'out');
    if (bottom.file) make('writeFileSync', bottom.file, 'file');
    if (bottom.bytes) {
      // "café" in Latin-1, which is not valid UTF-8.
      const cafe = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
      make('writeFileSync', cafe, 'file');
      make('mkdirSync', Buffer.concat([cafe, Buffer.from('-directory')]));
      make('writeFileSync', Buffer.concat([cafe, Buffer.from('-directory/'), cafe]), 'file');
    }
    if (bottom.closed) {
      make('mkdirSync', 'closed');
      make('writeFileSync', 'closed/file.txt', 'file');
      fs.chmodSync('closed', 0);
    }
    if (bottom.held) {
      make('mkdirSync', 'held');
      make('writeFileSync', 'held/held.txt', 'file');
    }
    for (const name of names.toReversed()) {
      process.chdir('..');
      if (rights !== null) fs.chmodSync(name, rights);
    }
    process.stdout.write(String(made));
  `;
  // With an environment of its own: nothing of the test run reaches it.
  const nest = (directory, tree) =>
    Number(
      execFileSync(process.execPath, ['-e', NEST, JSON.stringify(tree)], {
        cwd: directory,
        env: {},
        encoding: 'utf8',
      }),
    );
  // Names of directories below each other, of `each` bytes, whose path from
  // the root of the storage on has `bytes` bytes: the last name takes what is
  // left, which is one byte more than `each` at most.
  const namesTo = (bytes, each) => {
    const names = [];
    let room = bytes - Buffer.byteLength(workspace);
    for (; room > each + 2; room -= each + 1) names.push('d'.repeat(each));
    return [...names, 'd'.repeat(room - 1)];
  };
  // The path of a directory that the runtime moved, by its directory and name.
  const MOVED_NAME = /^\.emptying-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const movedTo = () => storage.moves.map(({ to }) => to.toString());
  // The limit of the runtime is set for Linux, where it runs. macOS takes no
  // path of more than 1,024 bytes, so a directory there is out of reach before
  // the runtime moves it, and none of these cases can be made.
  const pathsTooShort = process.platform === 'darwin';

  describe.skipIf(pathsTooShort)('a tree that lies deeper than a path can be long', () => {
    const everything = () => ({ out: other, file: 'n'.repeat(255), bytes: true, closed: true });

    it.each([
      ['few long names', () => namesTo(7000, 254), { sides: true }],
      // About 3,500 levels, so with nothing but the next one in each.
      ['many short names', () => namesTo(7000, 1), { bare: true }],
      [
        'names outside ASCII, which have more bytes than characters',
        () => Array.from({ length: 27 }, () => '日'.repeat(85)),
        { sides: true },
      ],
      [
        'directories without the right to write, as a cache of modules has them',
        () => namesTo(7000, 200),
        { sides: true, rights: 0o555 },
      ],
      ['directories without any right', () => namesTo(7000, 200), { sides: true, rights: 0o000 }],
    ])('is emptied completely, with every entry counted: %s', async (_name, chain, tree) => {
      const names = chain();
      await writeFile(join(workspace, 'beside.txt'), 'beside');
      const made = nest(workspace, { names, ...tree, bottom: everything() });
      // More than a path can hold: the bottom cannot be named.
      const bottom = join(workspace, ...names);
      expect(Buffer.byteLength(bottom)).toBeGreaterThan(6000);
      await expect(lstat(bottom)).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
      const held = await open(workspace);
      try {
        await expect(empty()).resolves.toEqual({ removed: made + 1 });
        // Nothing is left, under a name of the runtime either.
        expect(await readdir(workspace)).toEqual([]);
        expect(await stillThere(held)).toBe(true);
      } finally {
        await held.close();
      }
      // The directories went to the top of this workspace, each under a name
      // of its own, and nowhere else.
      const moved = movedTo();
      expect(moved.length).toBeGreaterThanOrEqual(3);
      expect(new Set(moved).size).toBe(moved.length);
      for (const to of moved) {
        expect(dirname(to)).toBe(workspace);
        expect(basename(to)).toMatch(MOVED_NAME);
      }
      expect(await readdir(dirname(workspace))).toEqual(['i1', 'i2']);
      // The link at the bottom led to the workspace of another intent.
      await untouched();
    });

    // A directory is moved when its path has more than 2,048 bytes, and
    // emptied in its place up to there. Either way its entries are in reach:
    // a name has 255 bytes at most.
    describe.each([
      ['many short names', 1],
      ['few long names', 254],
    ])('at the limit of 2,048 bytes, on a path of %s', (_name, each) => {
      it.each([
        [2047, 'in its place', false],
        [2048, 'in its place', false],
        [2049, 'from the top of the workspace', true],
      ])('empties a directory whose path has %d bytes %s', async (bytes, _where, isMoved) => {
        const names = namesTo(bytes, each);
        expect(Buffer.byteLength(join(workspace, ...names))).toBe(bytes);
        // In it a file with the longest name there is, and a link out.
        const made = nest(workspace, {
          names,
          bottom: { out: other, file: 'n'.repeat(255) },
        });
        await expect(empty()).resolves.toEqual({ removed: made });
        expect(await readdir(workspace)).toEqual([]);
        expect(storage.moves.map(({ from }) => from.length)).toEqual(isMoved ? [bytes] : []);
        expect(movedTo().map(dirname)).toEqual(isMoved ? [workspace] : []);
        await untouched();
      });
    });

    // A directory beside the way down that crosses the limit is moved as well,
    // while the directory that holds it stays in its place.
    it('moves each directory that lies past the limit, and none that does not', async () => {
      const names = namesTo(2044, 200);
      const made = nest(workspace, { names, bottom: { out: other, bytes: true, closed: true } });
      await expect(empty()).resolves.toEqual({ removed: made });
      expect(await readdir(workspace)).toEqual([]);
      // "closed" and the directory whose name is no text, in the directory at
      // the bottom, which has 2,044 bytes of path itself.
      expect(storage.moves.map(({ from }) => from.length).toSorted()).toEqual(
        [2044 + 1 + 'closed'.length, 2044 + 1 + 'caf?-directory'.length].toSorted(),
      );
      await untouched();
    });
  });

  // An entry that cannot be removed. What the storage refuses is its own
  // matter: a file that a process still holds, a server that does not answer.
  // Nothing a test can make lets this file system refuse a removal, so the
  // answer of the storage is replaced for one named entry (`storage.refuses`,
  // at the top of this file). Every other call is the file system itself.
  describe('when an entry cannot be removed', () => {
    const refuse = (operation, name, code) => {
      storage.refuses = (asked, path) =>
        asked === operation && basename(path.toString()) === name
          ? Object.assign(new Error(`${code}: the storage refused, ${operation}`), { code })
          : null;
    };
    const letGo = () => {
      storage.refuses = null;
    };
    afterEach(letGo);
    // Every entry below the workspace, by its path from there.
    const holds = async () => (await readdir(workspace, { recursive: true })).toSorted();
    // The entry lies in a directory of its own. What else a directory holds
    // whose entry is refused stays with it for the next attempt, as far as the
    // storage listed it behind that entry.
    const HELD = ['acme', 'acme/held', 'acme/held/held.txt'];

    it.each([
      ['a file that is not let go', 'unlink', 'held.txt', 'EBUSY', HELD],
      ['a directory that is not removed', 'rmdir', 'held', 'EIO', HELD.slice(0, 2)],
      ['a directory that cannot be read', 'readdir', 'held', 'EIO', HELD],
      ['a directory whose rights cannot be changed', 'chmod', 'held', 'EPERM', HELD],
    ])(
      'answers the error of the storage and no success: %s',
      async (_name, operation, entry, code, left) => {
        await mkdir(join(workspace, 'acme', 'held'), { recursive: true });
        await writeFile(join(workspace, 'acme', 'held', 'held.txt'), 'held');
        await mkdir(join(workspace, 'acme', 'api', '.git'), { recursive: true });
        await writeFile(join(workspace, 'acme', 'api', 'README.md'), 'readme');
        await writeFile(join(workspace, 'beside.txt'), 'beside');
        await symlink(other, join(workspace, 'neighbour'));
        refuse(operation, entry, code);
        await expect(empty()).rejects.toMatchObject({ code });
        // The workspace is not empty: the entry is there, in its place, with
        // the directories above it. Everything else is gone.
        expect(await holds()).toEqual(left);
        expect(storage.moves).toEqual([]);
        await untouched();
        // Once the storage lets go, the next attempt removes the rest.
        letGo();
        await expect(empty()).resolves.toEqual({ removed: left.length });
        expect(await readdir(workspace)).toEqual([]);
        await untouched();
      },
    );

    // Directories are emptied side by side. The failure is answered when all
    // of them are done, so that nothing is still being removed afterwards.
    it('has removed everything else by the time it answers', async () => {
      // A chain of directories, read one after the other on the way down and
      // removed one after the other on the way up: hundreds of steps, where
      // the directory beside it fails with its first file.
      const chain = Array.from({ length: 100 }, (_, level) => `level-${level}`);
      await mkdir(join(workspace, 'chain', ...chain), { recursive: true });
      await mkdir(join(workspace, 'acme', 'held'), { recursive: true });
      await writeFile(join(workspace, 'acme', 'held', 'held.txt'), 'held');
      refuse('unlink', 'held.txt', 'EBUSY');
      await expect(empty()).rejects.toMatchObject({ code: 'EBUSY' });
      expect(await holds()).toEqual(HELD);
    });

    describe.skipIf(pathsTooShort)('in a tree that lies deeper than a path can be long', () => {
      // The directories that the runtime moved are still there, each with the
      // rest of its way down in it, and beside them the top of the tree.
      const leftAtTheTop = async (top) => {
        const moved = movedTo();
        for (const to of moved) expect(dirname(to)).toBe(workspace);
        expect((await readdir(workspace)).toSorted()).toEqual(
          [...moved.map((to) => basename(to)), top].toSorted(),
        );
        // And nowhere else: not beside the workspace, not in another one.
        expect(await readdir(dirname(workspace))).toEqual(['i1', 'i2']);
        expect(await readdir(root)).toEqual(['spaces']);
        await untouched();
      };

      it('leaves a directory that it moved at the top of this workspace, and the next attempt removes it with the rest', async () => {
        const names = namesTo(7000, 200);
        nest(workspace, { names, bottom: { held: true } });
        await writeFile(join(workspace, 'beside.txt'), 'beside');
        refuse('unlink', 'held.txt', 'EBUSY');
        await expect(empty()).rejects.toMatchObject({ code: 'EBUSY' });
        expect(storage.moves.length).toBeGreaterThanOrEqual(3);
        await leftAtTheTop(names[0]);
        // What is left are the directories on the way down, emptied, and at
        // the bottom the file in its directory.
        letGo();
        await expect(empty()).resolves.toEqual({ removed: names.length + 2 });
        expect(await readdir(workspace)).toEqual([]);
        await untouched();
      });

      // The second one leaves a directory at the top that still holds a tree
      // deeper than a path can be long: the next attempt moves out of it.
      it.each([
        ['the first on the way down', 0, 3],
        ['the second, out of a directory that was moved itself', 1, 2],
      ])(
        'answers the error when a directory cannot be moved, and the next attempt removes the tree: %s',
        async (_name, before, after) => {
          const names = namesTo(7000, 200);
          const made = nest(workspace, {
            names,
            bare: true,
            bottom: { out: other, closed: true },
          });
          storage.refuses = (asked) =>
            asked === 'rename' && storage.moves.length === before
              ? Object.assign(new Error('EIO: the storage refused, rename'), { code: 'EIO' })
              : null;
          await expect(empty()).rejects.toMatchObject({ code: 'EIO' });
          expect(storage.moves).toHaveLength(before);
          await leftAtTheTop(names[0]);
          // Nothing but directories lay on the way, and none of them is gone.
          letGo();
          storage.moves.length = 0;
          await expect(empty()).resolves.toEqual({ removed: made });
          expect(await readdir(workspace)).toEqual([]);
          expect(storage.moves.length).toBeGreaterThanOrEqual(after);
          await untouched();
        },
      );
    });
  });
});
