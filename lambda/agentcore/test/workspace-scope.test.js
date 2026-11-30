import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeWorkspaceDir } from '../native-workspace.js';
import {
  currentWorkspaceScope,
  launchFailed,
  mountTable,
  scopedCommand,
  storageMounts,
  storageNetworkDenies,
  withWorkspaceScope,
} from '../sandbox/workspace-scope.js';

// Shape captured from AgentCore: the access point is mounted through a TLS
// proxy on loopback, stacked over an overlay at the same path, and the table
// does not list the two in their stacking order.
const overlay =
  '579 554 0:22 /mnt/aidlc /mnt/aidlc rw,noatime master:1 - overlay overlayfs:/overlay/root rw,lowerdir=/,upperdir=/overlay/root,workdir=/overlay/work';
const nfs =
  '521 579 0:51 / /mnt/aidlc rw,relatime master:263 - nfs4 127.0.0.1:/ rw,vers=4.1,rsize=1048576,wsize=1048576,proto=tcp,port=20362';
const session =
  '578 554 0:49 / /mnt/workspace rw,relatime master:247 - nfs4 127.0.0.1:/export rw,vers=4.0';
const withStorage = [session, nfs, overlay].join('\n');
const runtimeCode = ['..', '../../shared'].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)).replace(/\/$/, ''),
);
const readOnlyRuntimeCode = runtimeCode.flatMap((path) => ['--ro-bind', path, path]);

afterEach(() => vi.restoreAllMocks());

describe('nativeWorkspaceDir', () => {
  it('builds the directory of one intent below the storage root', () => {
    expect(
      nativeWorkspaceDir({
        projectId: '3f0c1f0e-6f5b-4c55-9d2a-0d4f7b9f2a11',
        intentId: 'b7b0b1a4-2f7e-4c1c-8a35-4a2f1f6f0c9d',
      }),
    ).toBe(
      '/mnt/aidlc/spaces/3f0c1f0e-6f5b-4c55-9d2a-0d4f7b9f2a11/intents/b7b0b1a4-2f7e-4c1c-8a35-4a2f1f6f0c9d',
    );
    expect(nativeWorkspaceDir({ projectId: 'p_1', intentId: 'i-2', root: '/data' })).toBe(
      '/data/spaces/p_1/intents/i-2',
    );
  });

  it.each([
    ['..'],
    ['.'],
    [''],
    ['a/b'],
    ['a/../b'],
    ['../p2'],
    ['/mnt/aidlc'],
    ['a\\b'],
    ['a b'],
    ['a\nb'],
    ['a\0b'],
    ['-rf'],
    ['.hidden'],
    ['p1.'],
    ['ü'],
    ['a'.repeat(129)],
    [undefined],
    [null],
    [7],
    [['p1']],
    [{ toString: () => 'p1' }],
  ])('refuses the id %j before a path is built', (id) => {
    for (const ids of [
      { projectId: id, intentId: 'i1' },
      { projectId: 'p1', intentId: id },
    ]) {
      expect(() => nativeWorkspaceDir(ids)).toThrow(
        expect.objectContaining({ code: 'native_identifier_invalid' }),
      );
    }
  });
});

describe('storageMounts', () => {
  it('finds nothing on a runtime without the storage, and on a host without /proc', () => {
    expect(storageMounts({ table: session })).toEqual([]);
    expect(storageMounts({ table: '' })).toEqual([]);
    expect(storageMounts({ table: `${session}\n\nnot a mount line\n` })).toEqual([]);
  });

  it('finds the mounts at the root and below it, in either order of the table', () => {
    for (const table of [withStorage, [overlay, nfs, session].join('\n')]) {
      expect(
        storageMounts({ table })
          .map(({ type }) => type)
          .toSorted(),
      ).toEqual(['nfs4', 'overlay']);
    }
    const below = '700 521 0:60 / /mnt/aidlc/spaces rw - ext4 /dev/x rw';
    expect(storageMounts({ table: below }).map(({ mountPoint }) => mountPoint)).toEqual([
      '/mnt/aidlc/spaces',
    ]);
  });

  it('does not take a neighbouring path for the root', () => {
    const neighbour = '700 554 0:60 / /mnt/aidlc-other rw - nfs4 127.0.0.1:/ rw,port=1';
    expect(storageMounts({ table: neighbour })).toEqual([]);
    expect(storageMounts({ table: nfs, root: '/mnt' }).length).toBe(1);
  });

  it('takes any mount at the root for the storage, whatever its type or options', () => {
    // Nothing in the table can make the runtime believe there is nothing to hide.
    for (const line of [
      '837 521 0:58 / /mnt/aidlc ro,nosuid,nodev,relatime - tmpfs tmpfs rw,mode=755',
      '837 521 0:58 / /mnt/aidlc rw - tmpfs tmpfs rw',
      '837 521 0:58 / /mnt/aidlc rw - xfs /dev/x rw',
    ]) {
      expect(storageMounts({ table: line }).length).toBe(1);
      expect(storageMounts({ table: [nfs, overlay, line].join('\n') }).length).toBe(3);
    }
  });

  it('reads the table of this process and fails when it cannot', () => {
    const read = vi.spyOn(mountTable, 'read').mockReturnValue(withStorage);
    expect(storageMounts().length).toBe(2);
    read.mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    expect(() => storageMounts()).toThrow('EACCES');
    expect(() => scopedCommand('git', ['status'])).toThrow('EACCES');
  });
});

describe('storageNetworkDenies', () => {
  it('denies NFS and the local port of every NFS mount of the storage', () => {
    expect(storageNetworkDenies(storageMounts({ table: withStorage }))).toEqual([
      '*:2049',
      '*:20362',
    ]);
  });

  it('denies NFS alone when the storage is not an NFS mount or names no port', () => {
    const local = '700 554 0:60 / /mnt/aidlc rw - xfs /dev/x rw,port=4444';
    expect(storageNetworkDenies(storageMounts({ table: local }))).toEqual(['*:2049']);
    const defaultPort = '700 554 0:60 / /mnt/aidlc rw - nfs4 10.0.0.7:/ rw,vers=4.1,port=2049';
    expect(storageNetworkDenies(storageMounts({ table: defaultPort }))).toEqual(['*:2049']);
    const noPort = '700 554 0:60 / /mnt/aidlc rw - nfs4 10.0.0.7:/ rw,vers=4.1,mountport=9';
    expect(storageNetworkDenies(storageMounts({ table: noPort }))).toEqual(['*:2049']);
  });
});

describe('scopedCommand', () => {
  it('leaves a command unchanged on a runtime without the storage', () => {
    vi.spyOn(mountTable, 'read').mockReturnValue(session);
    const args = ['status'];
    const [command, scopedArgs] = scopedCommand('git', args);
    expect(command).toBe('git');
    expect(scopedArgs).toBe(args);
  });

  it('covers the whole mount for a process without a scope', () => {
    vi.spyOn(mountTable, 'read').mockReturnValue(withStorage);
    expect(scopedCommand('claude', ['-p', '--flag'])).toEqual([
      '/usr/bin/bwrap',
      [
        '--unshare-user',
        '--dev-bind',
        '/',
        '/',
        '--tmpfs',
        '/mnt/aidlc',
        '--remount-ro',
        '/mnt/aidlc',
        ...readOnlyRuntimeCode,
        '--die-with-parent',
        '--',
        'claude',
        '-p',
        '--flag',
      ],
    ]);
  });

  it('keeps an argument that looks like an option of the wrapper as an argument', () => {
    vi.spyOn(mountTable, 'read').mockReturnValue(withStorage);
    const [, args] = scopedCommand('sh', ['-c', 'true', '--bind', '/mnt/aidlc', '/tmp/x']);
    expect(args.slice(args.indexOf('--') + 1)).toEqual([
      'sh',
      '-c',
      'true',
      '--bind',
      '/mnt/aidlc',
      '/tmp/x',
    ]);
    expect(args.indexOf('--bind')).toBeGreaterThan(args.indexOf('--'));
  });
});

describe('withWorkspaceScope', () => {
  let root;
  let workspace;
  const ids = { projectId: 'p1', intentId: 'i1' };
  // The storage root is a temporary directory here, named beside the ids.
  const enter = (scope, operation) => withWorkspaceScope(scope, operation, { root });
  const mounted = () =>
    vi
      .spyOn(mountTable, 'read')
      .mockReturnValue(`700 554 0:51 / ${root} rw - nfs4 127.0.0.1:/ rw,port=20362`);

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'scope-')));
    workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
    await mkdir(workspace, { recursive: true });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('binds that one workspace back and keeps the runtime code read-only', async () => {
    mounted();
    expect(currentWorkspaceScope()).toBeNull();
    const launched = await enter(ids, async () => {
      expect(currentWorkspaceScope()).toEqual({ root, workspace });
      await new Promise((resolve) => setImmediate(resolve));
      return scopedCommand('bun', ['scripts/package.ts']);
    });
    expect(launched).toEqual([
      '/usr/bin/bwrap',
      [
        '--unshare-user',
        '--dev-bind',
        '/',
        '/',
        '--tmpfs',
        root,
        '--bind',
        workspace,
        workspace,
        '--remount-ro',
        root,
        ...readOnlyRuntimeCode,
        '--die-with-parent',
        '--',
        'bun',
        'scripts/package.ts',
      ],
    ]);
    expect(runtimeCode[0].endsWith('/agentcore')).toBe(true);
    expect(runtimeCode[1].endsWith('/shared')).toBe(true);
    expect(currentWorkspaceScope()).toBeNull();
  });

  it('keeps concurrent scopes apart', async () => {
    mounted();
    await mkdir(join(root, 'spaces', 'p2', 'intents', 'i9'), { recursive: true });
    const seen = await Promise.all(
      [ids, { projectId: 'p2', intentId: 'i9' }].map((scope) =>
        enter(scope, async () => {
          await new Promise((resolve) => setImmediate(resolve));
          return currentWorkspaceScope().workspace;
        }),
      ),
    );
    expect(seen).toEqual([workspace, join(root, 'spaces', 'p2', 'intents', 'i9')]);
  });

  it('refuses unsafe ids before it looks at the storage', async () => {
    const read = mounted();
    const operation = vi.fn();
    for (const bad of [
      { projectId: '..', intentId: 'i1' },
      { projectId: 'p1', intentId: '../../p2/intents/i9' },
      { projectId: 'p1/intents/i9', intentId: 'i1' },
      { projectId: 'p1' },
    ]) {
      await expect(enter(bad, operation)).rejects.toMatchObject({
        code: 'native_identifier_invalid',
      });
    }
    expect(read).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
  });

  it('takes no storage root from the ids, where a request could name one', async () => {
    mounted();
    const operation = vi.fn();
    // The default root has no such workspace, whatever the ids say beside them.
    await expect(withWorkspaceScope({ ...ids, root }, operation)).rejects.toMatchObject({
      code: expect.stringMatching(/^native_(storage_unavailable|workspace_invalid)$/),
    });
    await expect(
      withWorkspaceScope({ ...ids, root: '/', workspace: root }, operation),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^native_(storage_unavailable|workspace_invalid)$/),
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it('refuses a scope on a runtime without the storage', async () => {
    vi.spyOn(mountTable, 'read').mockReturnValue(session);
    const operation = vi.fn();
    await expect(enter(ids, operation)).rejects.toMatchObject({
      code: 'native_storage_unavailable',
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it('refuses to launch when the storage went away under a scope', async () => {
    const read = mounted();
    await enter(ids, async () => {
      read.mockReturnValue(session);
      expect(() => scopedCommand('claude', [])).toThrow(
        expect.objectContaining({ code: 'native_storage_unavailable' }),
      );
    });
  });

  it('refuses a workspace that is missing, a file, or a link to another workspace', async () => {
    mounted();
    const operation = vi.fn();
    const other = join(root, 'spaces', 'p1', 'intents', 'other');
    await mkdir(other);
    await writeFile(join(root, 'spaces', 'p1', 'intents', 'file'), '');
    await symlink(other, join(root, 'spaces', 'p1', 'intents', 'link'));
    await symlink(join(root, 'spaces', 'p1'), join(root, 'spaces', 'alias'));
    for (const scope of [
      { projectId: 'p1', intentId: 'missing' },
      { projectId: 'p1', intentId: 'file' },
      { projectId: 'p1', intentId: 'link' },
      // A link further up the path resolves elsewhere as well.
      { projectId: 'alias', intentId: 'other' },
    ]) {
      await expect(enter(scope, operation)).rejects.toMatchObject({
        code: 'native_workspace_invalid',
      });
    }
    expect(operation).not.toHaveBeenCalled();
  });

  it('cannot be widened or replaced from inside', async () => {
    mounted();
    await mkdir(join(root, 'spaces', 'p2', 'intents', 'i9'), { recursive: true });
    await enter(ids, async () => {
      for (const scope of [ids, { projectId: 'p2', intentId: 'i9' }]) {
        await expect(enter(scope, vi.fn())).rejects.toMatchObject({
          code: 'native_scope_active',
        });
      }
      expect(Object.isFrozen(currentWorkspaceScope())).toBe(true);
      expect(currentWorkspaceScope().workspace).toBe(workspace);
    });
  });
});

describe('launchFailed', () => {
  it('tells a failure of the wrapper from an answer of the command', () => {
    const wrapper = '/usr/bin/bwrap';
    expect(launchFailed(wrapper, 1, 'bwrap: execvp git: No such file or directory\n')).toBe(true);
    expect(
      launchFailed(wrapper, 1, "bwrap: Can't find source path /mnt/aidlc/x: No such file"),
    ).toBe(true);
    // Git answering 1, with or without a message of its own.
    expect(launchFailed(wrapper, 1, '')).toBe(false);
    expect(launchFailed(wrapper, 1, 'fatal: not a git repository\n')).toBe(false);
    expect(launchFailed(wrapper, 1, 'warning: bwrap: mentioned later\n')).toBe(false);
    // Another exit code is the command's, also when it was killed.
    expect(launchFailed(wrapper, 0, 'bwrap: ')).toBe(false);
    expect(launchFailed(wrapper, 137, 'bwrap: ')).toBe(false);
    expect(launchFailed(wrapper, null, 'bwrap: ')).toBe(false);
    // Without the wrapper there is nothing to tell apart.
    expect(launchFailed('git', 1, 'bwrap: execvp git: No such file or directory')).toBe(false);
  });
});
