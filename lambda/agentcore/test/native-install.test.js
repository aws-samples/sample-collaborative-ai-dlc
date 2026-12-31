// native-install: the host's part of installing a methodology, driven with an
// adapter of the test's own. That adapter knows nothing of AI-DLC: its source
// is a repository with a shell script, so the host is shown to work for a
// methodology it has never heard of, and without Bun.
//
// Git is real and talks to a local server: one that serves everyone, as a
// public repository is served, and one behind the engine's credential path.
// The sandbox and the cover of the workspace scope are proven in the image
// (workspace-scope-integration.mjs); here a process starts as it does on a
// runtime without the storage.
import { execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanGitEnv, startGitServer } from './git-http-server.js';

const remote = vi.hoisted(() => ({ calls: [], urls: [], url: null, token: null, refuse: null }));
vi.mock('../clients.js', async (importOriginal) => ({
  ...(await importOriginal()),
  invokeCredentialBroker: vi.fn(async (request) => {
    remote.calls.push(request);
    if (remote.refuse) throw Object.assign(new Error('denied'), { code: remote.refuse });
    return { ok: true, username: 'x-access-token', password: remote.token, committer: null };
  }),
}));
// Every repository of a provider is the one repository of the private server:
// what differs between providers is how they spell a repository, and that is
// recorded here.
vi.mock('../../shared/git-providers.js', async (importOriginal) => ({
  ...(await importOriginal()),
  buildCloneUrl: (provider, repository) => {
    remote.urls.push([provider, repository]);
    return `${remote.url}/acme/method.git`;
  },
}));

const { captureChild } = await import('../cli/spawn.js');
const { currentSandbox, withSandbox } = await import('../sandbox/launcher.js');
const { runGitCommand } = await import('../git-runner.js');
const { INSTALL_REASONS, installMethodology } = await import('../native-install.js');

vi.setConfig({ testTimeout: 60_000 });

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...cleanGitEnv,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    },
  }).trim();

// What the fixture methodology packages: a tree with its version, an installer
// and what the build saw of its surroundings.
const BUILD = `#!/bin/sh
set -e
mkdir -p out/bin
cp VERSION out/VERSION
printf '%s' "$HOME" > out/home.txt
printf '%s' "$PWD" > out/cwd.txt
env | grep -c '^AIDLC_GIT' > out/credential-variables.txt || true
cat > out/bin/install.sh <<'INSTALL'
#!/bin/sh
set -e
cp "$(dirname "$0")/../VERSION" "$1/METHOD_VERSION"
printf '%s' "$HOME" > "$1/install-home.txt"
printf '%s' "$PWD" > "$1/install-cwd.txt"
echo "installed into $1"
INSTALL
chmod 755 out/bin/install.sh
echo "packaged $(cat VERSION)"
`;

let fixtures;
let publicServer;
let privateServer;
const commits = {};
const fakeToken = ['fixture', 'access', 'token', '8d2f'].join('-');

// A repository of the fixture methodology with a history of releases:
//   v1.0.0 (lightweight), v1.2.0 (annotated), v1.10.0, a preview after it, and
//   commits that package nothing usable under tags of their own.
const makeMethod = async (bare) => {
  const work = await mkdtemp(path.join(fixtures, 'work-'));
  git(work, 'init', '--quiet', '--initial-branch=main');
  const release = async (version, { script = BUILD, tag, annotated = false } = {}) => {
    await writeFile(path.join(work, 'VERSION'), `${version}\n`);
    await writeFile(path.join(work, 'build.sh'), script);
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', `release ${version}`);
    if (tag) git(work, 'tag', ...(annotated ? ['-a', '-m', tag] : []), tag);
    return git(work, 'rev-parse', 'HEAD');
  };
  commits['v1.0.0'] = await release('1.0.0', { tag: 'v1.0.0' });
  git(work, 'branch', 'stable');
  commits['v1.2.0'] = await release('1.2.0', { tag: 'v1.2.0', annotated: true });
  commits['v1.10.0'] = await release('1.10.0', { tag: 'v1.10.0' });
  commits.preview = await release('2.0.0-preview', { tag: 'v2.0.0-preview.20261201.1' });
  commits.broken = await release('broken', {
    tag: 'broken',
    script:
      '#!/bin/sh\nfor n in $(seq 1 40); do echo "line $n" >&2; done\necho "no such harness" >&2\nexit 3\n',
  });
  commits.linked = await release('linked', {
    tag: 'linked',
    script: '#!/bin/sh\nmkdir -p out\nln -s /etc/hostname out/leak\n',
  });
  commits.empty = await release('empty', { tag: 'empty', script: '#!/bin/sh\nexit 0\n' });
  // A tag that names a file and no commit.
  git(work, 'tag', 'a-file', git(work, 'rev-parse', 'HEAD:VERSION'));
  // A name that is a tag and a branch: the tag is meant.
  git(work, 'branch', 'v1.0.0', commits['v1.10.0']);
  // What the default branch holds since: a commit under no tag.
  commits.main = await release('1.11.0-dev');
  await mkdir(path.dirname(bare), { recursive: true });
  git(fixtures, 'clone', '--quiet', '--bare', work, bare);
  // A commit that is no tip is served by its id, as GitHub serves it.
  git(bare, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
};

// Repositories without a release:
//   plain     one commit on its default branch, which is not called main, a
//             later one on another branch, and a tag that is no release.
//   detached  the same, with a HEAD that names a commit and no branch.
//   empty     no commit at all.
const makeUnreleased = async (directory) => {
  const work = await mkdtemp(path.join(fixtures, 'plain-'));
  git(work, 'init', '--quiet', '--initial-branch=trunk');
  const commit = async (version) => {
    await writeFile(path.join(work, 'VERSION'), `${version}\n`);
    await writeFile(path.join(work, 'build.sh'), BUILD);
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', version);
    return git(work, 'rev-parse', 'HEAD');
  };
  commits.trunk = await commit('0.1.0-trunk');
  git(work, 'tag', 'latest');
  git(work, 'checkout', '--quiet', '-b', 'next');
  commits.next = await commit('0.2.0-next');
  git(work, 'checkout', '--quiet', 'trunk');
  git(fixtures, 'clone', '--quiet', '--bare', work, path.join(directory, 'plain.git'));
  git(fixtures, 'clone', '--quiet', '--bare', work, path.join(directory, 'detached.git'));
  git(path.join(directory, 'detached.git'), 'update-ref', '--no-deref', 'HEAD', commits.next);
  git(fixtures, 'init', '--quiet', '--bare', path.join(directory, 'empty.git'));
};

// A fork, as it was found in dev: it holds the release tags of the day it was
// forked, from before the methodology had anything to package. Its default
// branch was brought up to date since, and that brought a preview tag and no
// release.
const makeFork = async (bare) => {
  const work = await mkdtemp(path.join(fixtures, 'fork-'));
  git(work, 'init', '--quiet', '--initial-branch=main');
  const commit = async (version, script) => {
    await writeFile(path.join(work, 'VERSION'), `${version}\n`);
    await writeFile(path.join(work, 'build.sh'), script);
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', version);
    return git(work, 'rev-parse', 'HEAD');
  };
  commits.forkRelease = await commit(
    '0.1.8',
    '#!/bin/sh\necho "nothing to package here" >&2\nexit 1\n',
  );
  git(work, 'tag', 'v0.1.8');
  commits.forkMain = await commit('2.0.0-dev', BUILD);
  git(work, 'tag', 'v2.0.0-preview.20261204.1');
  git(fixtures, 'clone', '--quiet', '--bare', work, bare);
};

// Building the real Git histories can exceed the default 10s hook timeout when
// the full suite is running. Give setup the same budget as the install tests.
beforeAll(async () => {
  fixtures = await realpath(await mkdtemp(path.join(tmpdir(), 'native-install-fixtures-')));
  await makeMethod(path.join(fixtures, 'public', 'acme', 'method.git'));
  await makeUnreleased(path.join(fixtures, 'public', 'acme'));
  await makeFork(path.join(fixtures, 'public', 'acme', 'fork.git'));
  git(
    fixtures,
    'clone',
    '--quiet',
    '--bare',
    path.join(fixtures, 'public', 'acme', 'method.git'),
    path.join(fixtures, 'private', 'acme', 'method.git'),
  );
  git(
    path.join(fixtures, 'private', 'acme', 'method.git'),
    'config',
    'uploadpack.allowReachableSHA1InWant',
    'true',
  );
  // Another repository at the public server, for a redirect to land on.
  const decoy = await mkdtemp(path.join(fixtures, 'decoy-'));
  git(decoy, 'init', '--quiet', '--initial-branch=main');
  await writeFile(path.join(decoy, 'VERSION'), 'decoy\n');
  await writeFile(path.join(decoy, 'build.sh'), BUILD);
  git(decoy, 'add', '-A');
  git(decoy, 'commit', '--quiet', '-m', 'decoy');
  git(decoy, 'tag', 'v9.9.9');
  git(
    fixtures,
    'clone',
    '--quiet',
    '--bare',
    decoy,
    path.join(fixtures, 'public', 'acme', 'decoy.git'),
  );
  publicServer = await startGitServer(path.join(fixtures, 'public'), null);
  privateServer = await startGitServer(
    path.join(fixtures, 'private'),
    `x-access-token:${fakeToken}`,
  );
}, 60_000);
afterAll(async () => {
  await publicServer?.close();
  await privateServer?.close();
  await rm(fixtures, { recursive: true, force: true });
});

const ids = { projectId: 'p1', executionId: 'i1' };
let root;
let temporary;
let workspace;
let project;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'native-install-root-')));
  temporary = await realpath(await mkdtemp(path.join(tmpdir(), 'native-install-tmp-')));
  workspace = path.join(root, 'spaces', 'p1', 'intents', 'i1');
  project = path.join(workspace, 'acme', 'app');
  await mkdir(project, { recursive: true });
  remote.calls.length = 0;
  remote.urls.length = 0;
  remote.refuse = null;
  remote.url = privateServer.url;
  remote.token = fakeToken;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
  await rm(temporary, { recursive: true, force: true });
});

const publicUrl = (name = 'method') => `${publicServer.url}/acme/${name}.git`;
// A source the way a detail names it: with the ref that was taken, and the
// start of its commit.
const at = (ref, commit, url = publicUrl()) => `${url} at ${ref} (${commit.slice(0, 8)})`;

// The launch the row names when the install reads it.
const LAUNCH = 'intent-i1-0123456789abcdef';
const nativeMeta = (over = {}) => ({
  executionId: 'i1',
  intentId: 'i1',
  projectId: 'p1',
  engine: 'native',
  status: 'RUNNING',
  repos: ['acme/app'],
  durableExecutionName: LAUNCH,
  nativeWorkspace: { repos: [{ repo: 'acme/app', startCommit: null }] },
  nativeMethodology: { id: 'aidlc', settings: null },
  ...over,
});
// The record as the real store takes it: once, and only in the launch that the
// row names. `row` is the execution as it is now, which is `meta` unless a test
// moves it on meanwhile.
const storeOf = (meta, row = meta) => ({
  recordNativeInstall: vi.fn(async ({ install, ifDurableExecutionName }) => {
    if (
      row.nativeInstall ||
      (ifDurableExecutionName !== undefined && ifDurableExecutionName !== row.durableExecutionName)
    ) {
      throw Object.assign(new Error('refused'), { name: 'ConditionalCheckFailedException' });
    }
    row.nativeInstall = { ...install, installedAt: '2026-12-03T08:00:00.000Z' };
    return row;
  }),
});

// The fixture methodology's adapter: one source, packaged with its script and
// installed with the installer of the package. `source` is what it resolves;
// the host takes that from the adapter, not from the setting.
const newestRelease = (refs) =>
  refs
    .filter((ref) => /^refs\/tags\/v\d+\.\d+\.\d+$/.test(ref))
    .toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .at(-1) ?? null;
const fixtureAdapter = (source, seen = {}) => {
  const build = vi.fn(async (checkout, { run }) => {
    seen.checkout = checkout;
    seen.built = await run('sh', ['build.sh'], { cwd: checkout });
    return path.join(checkout, 'out');
  });
  const install = vi.fn(async ({ settings, project: target }, host) => {
    seen.settings = settings;
    const resolved = await host.resolve(source, { defaultRef: newestRelease });
    seen.resolved = resolved;
    const directory = await host.packaged(resolved, { variant: 'fixture', build });
    seen.package = directory;
    seen.installed = await host.run('sh', [path.join(directory, 'bin', 'install.sh'), target]);
    const version = (await readFile(path.join(directory, 'VERSION'), 'utf8')).trim();
    return { version, sources: [resolved] };
  });
  return Object.assign(install, { build, seen });
};

// Git as the host starts it, recorded.
const recordingGit = () => {
  const launches = [];
  const runner = (command, args, options) => {
    launches.push({ args, env: { ...options.env }, cwd: options.cwd });
    return runGitCommand(command, args, options);
  };
  return Object.assign(runner, { launches, verbs: () => launches.map(({ args }) => args[0]) });
};

const run = (meta, adapter, over = {}) => {
  const store = storeOf(meta);
  return installMethodology(
    { meta, ...ids, workspace, project },
    { store, adapter: () => adapter, root, temporary, ...over },
  ).then((result) => ({ result, store }));
};

const cacheEntries = async () => {
  const cache = path.join(root, 'spaces', 'p1', 'aidlc-cache');
  const out = [];
  for (const commit of await readdir(cache).catch(() => [])) {
    for (const variant of await readdir(path.join(cache, commit))) out.push(`${commit}/${variant}`);
  }
  return out.toSorted();
};
const everyFileBelow = async (directory) => {
  const out = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(path.join(entry.parentPath, entry.name));
  }
  return out;
};

describe('installMethodology', () => {
  describe('the first install of a commit in a space', () => {
    it('fetches the source, packages it, installs it and records what it installed', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const meta = nativeMeta();
      const { result, store } = await run(meta, adapter);

      const source = {
        repository: publicUrl(),
        ref: 'refs/tags/v1.0.0',
        commit: commits['v1.0.0'],
      };
      expect(result).toEqual({
        install: { id: 'aidlc', version: '1.0.0', sources: [source] },
        reused: false,
      });
      // With the launch in which the row was read.
      expect(store.recordNativeInstall.mock.calls).toEqual([
        [
          {
            executionId: 'i1',
            install: { id: 'aidlc', version: '1.0.0', sources: [source] },
            ifDurableExecutionName: LAUNCH,
          },
        ],
      ]);
      // The installer of the package ran against the primary repository.
      expect(await readFile(path.join(project, 'METHOD_VERSION'), 'utf8')).toBe('1.0.0\n');
      expect(adapter.seen.built.stdout).toContain('packaged 1.0.0');
      expect(adapter.seen.installed.stdout).toContain(`installed into ${project}`);
      // The adapter gets the settings of the methodology, not the envelope.
      expect(adapter.seen.settings).toBeNull();
    });

    it('keeps the package in the cache of the space, as a plain tree', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await run(nativeMeta(), adapter);

      expect(await cacheEntries()).toEqual([`${commits['v1.0.0']}/fixture`]);
      const entry = path.join(root, 'spaces', 'p1', 'aidlc-cache', commits['v1.0.0'], 'fixture');
      expect(await readFile(path.join(entry, 'VERSION'), 'utf8')).toBe('1.0.0\n');
      // The mode of a file is kept: the installer is still a program.
      expect((await lstat(path.join(entry, 'bin', 'install.sh'))).mode & 0o111).not.toBe(0);
      // The cache lies beside the intents of the space, in no workspace.
      expect(path.relative(workspace, entry).startsWith('..')).toBe(true);
    });

    it('builds on the disk of the runtime and leaves nothing of the run behind', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await run(nativeMeta(), adapter);

      // The checkout and the package the adapter saw were below the temporary
      // directory, not on the storage, and are gone.
      expect(adapter.seen.checkout.startsWith(temporary + path.sep)).toBe(true);
      expect(adapter.seen.package.startsWith(temporary + path.sep)).toBe(true);
      expect(await readdir(temporary)).toEqual([]);
      // Nothing was written into the workspace but what the installer wrote.
      expect((await readdir(workspace)).toSorted()).toEqual(['acme']);
      expect((await readdir(project)).toSorted()).toEqual([
        'METHOD_VERSION',
        'install-cwd.txt',
        'install-home.txt',
      ]);
    });

    it('starts a step of the workspace in the workspace, beside the repositories', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await run(nativeMeta(), adapter);
      expect(await readFile(path.join(project, 'install-cwd.txt'), 'utf8')).toBe(workspace);
    });

    it('gives every process a home directory of its own, never the one of the session', async () => {
      const sessionHome = await mkdtemp(path.join(fixtures, 'home-'));
      vi.stubEnv('HOME', sessionHome);
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await run(nativeMeta(), adapter);

      const entry = path.join(root, 'spaces', 'p1', 'aidlc-cache', commits['v1.0.0'], 'fixture');
      const buildHome = await readFile(path.join(entry, 'home.txt'), 'utf8');
      const installHome = await readFile(path.join(project, 'install-home.txt'), 'utf8');
      for (const home of [buildHome, installHome]) {
        expect(home.startsWith(temporary + path.sep)).toBe(true);
      }
      expect(buildHome).not.toBe(installHome);
      expect(await readdir(sessionHome)).toEqual([]);
    });
  });

  describe('what a process of the install may write', () => {
    // A policy that lets a process write everywhere, as the starter settings
    // do. The sandbox itself is off here: what is looked at is the policy each
    // process is started under.
    const open = {
      enabled: false,
      version: 4,
      settings: {
        network: { allowedDomains: ['example.com'], deniedDomains: [], strictAllowlist: true },
        filesystem: {
          disabled: true,
          allowWrite: ['/'],
          denyRead: ['/home/node/.ssh'],
          denyWrite: ['/etc'],
        },
      },
    };

    it('is the one directory made for it, whatever the policy of the invocation allows', async () => {
      const steps = [];
      const gits = [];
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await withSandbox(open, () =>
        run(nativeMeta(), adapter, {
          capture: (options) => {
            steps.push({ args: options.args, home: options.env.HOME, sandbox: currentSandbox() });
            return captureChild(options);
          },
          git: (command, args, options) => {
            gits.push({ verb: args[0], cwd: options.cwd, sandbox: currentSandbox() });
            return runGitCommand(command, args, options);
          },
        }),
      );

      const [build, install] = steps;
      const work = path.dirname(adapter.seen.checkout);
      // The build: the directory of its source, with its home directory in it.
      expect(build.sandbox.settings.filesystem.allowWrite).toEqual([work]);
      expect(build.home).toBe(path.join(work, 'home'));
      // The installer: its home directory, and the workspace, which the
      // launcher adds for every process of the intent.
      expect(install.sandbox.settings.filesystem.allowWrite).toEqual([install.home]);
      expect(path.dirname(install.home)).toBe(path.dirname(work));
      // Git for the source: the directory of that source.
      expect(gits.map(({ verb }) => verb)).toEqual(['ls-remote', 'init', 'fetch', 'checkout']);
      for (const { cwd, sandbox } of gits) {
        expect(sandbox.settings.filesystem.allowWrite).toEqual([path.dirname(cwd)]);
      }
      // No process may write the package another one is given, the build of
      // another source, or anything above the directories of the run.
      const allowed = [...steps, ...gits].flatMap(
        ({ sandbox }) => sandbox.settings.filesystem.allowWrite,
      );
      expect(allowed).not.toContain('/');
      for (const directory of allowed) {
        expect(directory).not.toBe(path.dirname(work));
        expect(directory.startsWith(adapter.seen.package)).toBe(false);
        expect(adapter.seen.package.startsWith(directory + path.sep)).toBe(false);
      }
      // The rest of the policy is the invocation's.
      for (const { sandbox } of [...steps, ...gits]) {
        expect(sandbox).toMatchObject({ enabled: false, version: 4 });
        expect(sandbox.settings.network).toEqual(open.settings.network);
        expect(sandbox.settings.filesystem).toMatchObject({
          disabled: false,
          denyRead: ['/home/node/.ssh'],
          denyWrite: ['/etc'],
        });
      }
    });
  });

  describe('a ref', () => {
    const resolvedBy = async (ref) => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref });
      const { result } = await run(nativeMeta(), adapter);
      return result.install?.sources[0] ?? result;
    };

    // An adapter that picks the default of a source with `pick`, or names no
    // way to pick one.
    const picking = (repository, pick) => {
      const adapter = fixtureAdapter({ repository, ref: '' });
      return Object.assign(
        (context, host) =>
          adapter(context, {
            ...host,
            resolve: (source) => host.resolve(source, pick ? { defaultRef: pick } : {}),
          }),
        { build: adapter.build },
      );
    };

    it('that is empty means what the adapter picks from the tags and branches', async () => {
      const offered = [];
      const adapter = picking(publicUrl(), (refs) => {
        offered.push(...refs);
        return newestRelease(refs);
      });
      const { result } = await run(nativeMeta(), adapter);
      // The highest version, not the tag made last and not a preview.
      expect(result.install.sources[0]).toMatchObject({
        ref: 'refs/tags/v1.10.0',
        commit: commits['v1.10.0'],
      });
      // Tags and branches are what it picks from, and nothing else the remote
      // lists.
      expect(offered).toEqual(expect.arrayContaining(['refs/tags/v1.10.0', 'refs/heads/main']));
      expect(offered.filter((ref) => !/^refs\/(tags|heads)\//.test(ref))).toEqual([]);
    });

    it('that is empty means the default branch where the adapter finds nothing to pick', async () => {
      // The branch the remote calls its default: not one called main, and not
      // the branch with the newest commit.
      const { result } = await run(nativeMeta(), picking(publicUrl('plain'), newestRelease));
      expect(result.install).toMatchObject({
        version: '0.1.0-trunk',
        sources: [
          { repository: publicUrl('plain'), ref: 'refs/heads/trunk', commit: commits.trunk },
        ],
      });
    });

    it('that is empty means the default branch for an adapter that names no way to pick', async () => {
      const { result } = await run(nativeMeta(), picking(publicUrl(), null));
      expect(result.install.sources[0]).toMatchObject({
        ref: 'refs/heads/main',
        commit: commits.main,
      });
    });

    it('that is empty means HEAD of a remote that names no default branch', async () => {
      const { result } = await run(nativeMeta(), picking(publicUrl('detached'), newestRelease));
      expect(result.install).toMatchObject({
        version: '0.2.0-next',
        sources: [{ ref: 'HEAD', commit: commits.next }],
      });
    });

    it('that is empty is refused for a repository without a commit', async () => {
      const adapter = picking(publicUrl('empty'), newestRelease);
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.invalid,
        detail: `${publicUrl('empty')}: no ref is named, and the repository has no default branch to take; name a tag, a branch or a commit`,
      });
      expect(adapter.build).not.toHaveBeenCalled();
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
    });

    it('that names an annotated tag gives the commit the tag stands for', async () => {
      expect(await resolvedBy('v1.2.0')).toMatchObject({
        ref: 'refs/tags/v1.2.0',
        commit: commits['v1.2.0'],
      });
    });

    it('that names a branch gives its head', async () => {
      expect(await resolvedBy('stable')).toMatchObject({
        ref: 'refs/heads/stable',
        commit: commits['v1.0.0'],
      });
    });

    it('that is the name of a tag and of a branch means the tag', async () => {
      expect(await resolvedBy('v1.0.0')).toMatchObject({
        ref: 'refs/tags/v1.0.0',
        commit: commits['v1.0.0'],
      });
    });

    it('that is a full ref name or HEAD is taken as it is', async () => {
      expect(await resolvedBy('refs/heads/v1.0.0')).toMatchObject({
        ref: 'refs/heads/v1.0.0',
        commit: commits['v1.10.0'],
      });
      expect(await resolvedBy('HEAD')).toMatchObject({ ref: 'HEAD', commit: commits.main });
    });

    it('that is a full commit id is that commit, also when it is no tip', async () => {
      expect(await resolvedBy(commits['v1.2.0'])).toEqual({
        repository: publicUrl(),
        ref: null,
        commit: commits['v1.2.0'],
      });
    });

    it.each([
      ['a name the repository does not have', 'v7.7.7'],
      ['a short commit id', () => commits['v1.2.0'].slice(0, 12)],
      // Only the last part of a longer ref: Git lists it, and it is not meant.
      ['the end of a ref name', '0.0'],
    ])('that is %s is refused, and nothing is fetched or recorded', async (_name, ref) => {
      const named = typeof ref === 'function' ? ref() : ref;
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: named });
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.invalid });
      expect(result.detail).toContain(publicUrl());
      expect(result.detail).toContain(named);
      expect(adapter.build).not.toHaveBeenCalled();
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      expect(await cacheEntries()).toEqual([]);
    });

    it('that is a commit the repository does not have is refused, not reported as unreachable', async () => {
      const unknown = 'f'.repeat(40);
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: unknown });
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.invalid,
        detail: `${publicUrl()} does not give commit ${unknown}: it may not have it, or it serves no commit by its id; name a tag or a branch`,
      });
      expect(adapter.build).not.toHaveBeenCalled();
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      // The same commit named in a repository that does not answer at all.
      const gone = fixtureAdapter({ repository: publicUrl('gone'), ref: unknown });
      expect((await run(nativeMeta(), gone)).result).toMatchObject({
        ok: false,
        reason: INSTALL_REASONS.unreachable,
      });
    });

    it('that names something that is no commit is refused', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'a-file' });
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.invalid });
      expect(
        result.detail.startsWith(`${publicUrl()}: refs/tags/a-file cannot be checked out`),
      ).toBe(true);
      expect(adapter.build).not.toHaveBeenCalled();
      expect(await readdir(temporary)).toEqual([]);
    });
  });

  describe('the cache', () => {
    it('serves a second intent on the same commit without a fetch and without a build', async () => {
      await run(nativeMeta(), fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' }));

      // Another intent of the space, with a workspace of its own.
      const second = { projectId: 'p1', executionId: 'i2' };
      const secondWorkspace = path.join(root, 'spaces', 'p1', 'intents', 'i2');
      const secondProject = path.join(secondWorkspace, 'acme', 'app');
      await mkdir(secondProject, { recursive: true });
      const meta = nativeMeta({ executionId: 'i2', intentId: 'i2' });
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const recorded = recordingGit();
      const result = await installMethodology(
        { meta, ...second, workspace: secondWorkspace, project: secondProject },
        { store: storeOf(meta), adapter: () => adapter, root, temporary, git: recorded },
      );

      expect(result.install).toMatchObject({
        version: '1.0.0',
        sources: [{ commit: commits['v1.0.0'] }],
      });
      // The ref is asked again, because it may have moved. Nothing is fetched.
      expect(recorded.verbs()).toEqual(['ls-remote']);
      expect(adapter.build).not.toHaveBeenCalled();
      expect(await readFile(path.join(secondProject, 'METHOD_VERSION'), 'utf8')).toBe('1.0.0\n');
    });

    it('asks the remote nothing for a commit that is cached', async () => {
      const commit = commits['v1.0.0'];
      await run(nativeMeta(), fixtureAdapter({ repository: publicUrl(), ref: commit }));
      const meta = nativeMeta();
      const recorded = recordingGit();
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: commit });
      const { result } = await run(meta, adapter, { git: recorded });
      expect(result.install.sources[0]).toMatchObject({ ref: null, commit });
      expect(recorded.launches).toEqual([]);
      expect(adapter.build).not.toHaveBeenCalled();
    });

    it('keeps the packages of two commits, and of two spaces, apart', async () => {
      await run(nativeMeta(), fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' }));
      await run(nativeMeta(), fixtureAdapter({ repository: publicUrl(), ref: 'v1.2.0' }));
      expect(await cacheEntries()).toEqual(
        [`${commits['v1.0.0']}/fixture`, `${commits['v1.2.0']}/fixture`].toSorted(),
      );

      const other = { projectId: 'p2', executionId: 'i9' };
      const otherWorkspace = path.join(root, 'spaces', 'p2', 'intents', 'i9');
      const otherProject = path.join(otherWorkspace, 'acme', 'app');
      await mkdir(otherProject, { recursive: true });
      const meta = nativeMeta({ projectId: 'p2', executionId: 'i9', intentId: 'i9' });
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await installMethodology(
        { meta, ...other, workspace: otherWorkspace, project: otherProject },
        { store: storeOf(meta), adapter: () => adapter, root, temporary },
      );
      // The other space built its own.
      expect(adapter.build).toHaveBeenCalledTimes(1);
      expect(await readdir(path.join(root, 'spaces', 'p2', 'aidlc-cache'))).toEqual([
        commits['v1.0.0'],
      ]);
    });

    it('takes the entry another run finished first, and leaves nothing unfinished', async () => {
      const entry = path.join(root, 'spaces', 'p1', 'aidlc-cache', commits['v1.0.0'], 'fixture');
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      // While this run builds, another one of the space puts the package there.
      const build = adapter.build.getMockImplementation();
      adapter.build.mockImplementation(async (checkout, tools) => {
        const output = await build(checkout, tools);
        await mkdir(entry, { recursive: true });
        await writeFile(path.join(entry, 'VERSION'), 'from the other run\n');
        return output;
      });
      const { result } = await run(nativeMeta(), adapter);

      expect(result.install.version).toBe('1.0.0');
      expect(await readdir(path.dirname(entry))).toEqual(['fixture']);
      expect(await readFile(path.join(entry, 'VERSION'), 'utf8')).toBe('from the other run\n');
    });

    it('refuses a cache directory that is a link, before anything is fetched', async () => {
      const elsewhere = await mkdtemp(path.join(fixtures, 'elsewhere-'));
      await symlink(elsewhere, path.join(root, 'spaces', 'p1', 'aidlc-cache'));
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.failed });
      expect(adapter).not.toHaveBeenCalled();
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      expect(await readdir(elsewhere)).toEqual([]);
    });
  });

  describe('a source that cannot be used', () => {
    it('reports what a failing step printed without colour codes and control characters', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const capture = async () => ({
        exitCode: 2,
        stdout: '',
        stderr: '\u001b[31merror\u001b[0m: no \u0007such harness\r\n',
        timedOut: false,
      });
      const { result } = await run(nativeMeta(), adapter, { capture });
      expect(result.detail).toBe(
        `${at('refs/tags/v1.0.0', commits['v1.0.0'])}: sh build.sh ended with exit code 2:\nerror: no  such harness`,
      );
    });

    it('reports a packaging script that fails, with its last lines', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'broken' });
      const { result, store } = await run(nativeMeta(), adapter);

      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.invalid });
      const lines = result.detail.split('\n');
      expect(lines[0]).toBe(
        `${at('refs/tags/broken', commits.broken)}: sh build.sh ended with exit code 3:`,
      );
      expect(lines.at(-1)).toBe('no such harness');
      // The end of the output, not all of it.
      expect(lines).toHaveLength(21);
      expect(result.detail).not.toContain('line 20\n');
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      expect(await cacheEntries()).toEqual([]);
      expect(await readdir(temporary)).toEqual([]);
      expect(await readdir(project)).toEqual([]);
    });

    it('refuses a package with a link in it, and caches nothing', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'linked' });
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.invalid });
      expect(result.detail).toMatch(/neither a file nor a directory/);
      expect(await cacheEntries()).toEqual([]);
      expect(await readdir(temporary)).toEqual([]);
    });

    it('does not follow a link on the way to the package', async () => {
      // The build leaves a link where a directory of its output should be, to a
      // tree outside its own directory.
      const outside = await mkdtemp(path.join(fixtures, 'outside-'));
      await mkdir(path.join(outside, 'out'));
      await writeFile(path.join(outside, 'out', 'secret.txt'), 'of another workspace');
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      adapter.build.mockImplementation(async (checkout) => {
        await symlink(outside, path.join(checkout, 'nested'));
        return path.join(checkout, 'nested', 'out');
      });
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.invalid,
        detail: `${at('refs/tags/v1.0.0', commits['v1.0.0'])}: the packaging left no package`,
      });
      expect(await cacheEntries()).toEqual([]);
      expect(await readdir(temporary)).toEqual([]);
    });

    it.each([
      [
        'more than 500 MB',
        async (out) => {
          // A file that claims its size and holds nothing: the size is what
          // the host looks at before it copies.
          await writeFile(path.join(out, 'big'), '');
          await truncate(path.join(out, 'big'), 500 * 1024 * 1024 + 1);
        },
      ],
      [
        'more than 20,000 files',
        async (out) => {
          for (let n = 0; n <= 20_000; n += 1) await writeFile(path.join(out, `${n}`), '');
        },
      ],
    ])('refuses a package of %s, and caches nothing', async (_name, fill) => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      adapter.build.mockImplementation(async (checkout) => {
        const out = path.join(checkout, 'out');
        await mkdir(out);
        await fill(out);
        return out;
      });
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.invalid,
        detail: 'the package is larger than a package may be',
      });
      expect(await cacheEntries()).toEqual([]);
      expect(await readdir(temporary)).toEqual([]);
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
    });

    it('refuses a packaging that leaves no package', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'empty' });
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.invalid });
      expect(result.detail).toBe(
        `${at('refs/tags/empty', commits.empty)}: the packaging left no package`,
      );
    });

    // Found in dev: a fork whose newest release is from before the methodology
    // had a package, in a setting without a ref. The page showed what the
    // packaging printed, and nothing said which version had been taken.
    it('names the release it took for a setting without a ref, which the branch gets around', async () => {
      const fork = publicUrl('fork');
      const { result, store } = await run(nativeMeta(), fixtureAdapter({ repository: fork }));
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.invalid,
        detail: `${at('refs/tags/v0.1.8', commits.forkRelease, fork)}: sh build.sh ended with exit code 1:\nnothing to package here`,
      });
      expect(store.recordNativeInstall).not.toHaveBeenCalled();

      const named = await run(nativeMeta(), fixtureAdapter({ repository: fork, ref: 'main' }));
      expect(named.result.install).toMatchObject({
        version: '2.0.0-dev',
        sources: [{ ref: 'refs/heads/main', commit: commits.forkMain }],
      });
    });

    it('names a source that the setting pins to a commit by that commit', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: commits.broken });
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.invalid });
      expect(result.detail.split('\n')[0]).toBe(
        `${publicUrl()} at ${commits.broken.slice(0, 8)}: sh build.sh ended with exit code 3:`,
      );
    });

    it('lets the adapter say why a source is not one of its methodology', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      adapter.build.mockImplementation(async (_checkout, { fail }) => fail('it has no manifest'));
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.invalid,
        detail: `${at('refs/tags/v1.0.0', commits['v1.0.0'])}: it has no manifest`,
      });
    });

    it('takes only a directory of the build for the package', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      adapter.build.mockImplementation(async () => workspace);
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.failed });
      expect(await cacheEntries()).toEqual([]);
    });
  });

  describe('a source that does not answer', () => {
    it('names the repository and what Git said', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl('gone'), ref: 'v1.0.0' });
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.unreachable });
      expect(result.detail.startsWith(`${publicUrl('gone')}: `)).toBe(true);
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      expect(await readdir(temporary)).toEqual([]);
    });

    it('gives up on a remote that does not answer in time', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const slow = vi.fn(async (_command, _args, options) => {
        expect(options.timeoutMs).toBe(5 * 60 * 1000);
        return { code: null, exitCode: null, stdout: '', stderr: '', timedOut: true };
      });
      const { result } = await run(nativeMeta(), adapter, { git: slow });
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.unreachable,
        detail: `${publicUrl()}: it did not answer in time`,
      });
    });

    it('fails when what a ref gives is not the commit it was resolved to', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'stable' });
      // Between the two questions the branch moves.
      const recorded = recordingGit();
      const moving = async (command, args, options) => {
        const answer = await recorded(command, args, options);
        if (args[0] === 'ls-remote') {
          git(
            path.join(fixtures, 'public', 'acme', 'method.git'),
            'update-ref',
            'refs/heads/stable',
            commits['v1.2.0'],
          );
        }
        return answer;
      };
      try {
        const { result } = await run(nativeMeta(), adapter, { git: moving });
        expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.unreachable });
        expect(result.detail).toMatch(/the ref may have moved/);
        expect(adapter.build).not.toHaveBeenCalled();
      } finally {
        git(
          path.join(fixtures, 'public', 'acme', 'method.git'),
          'update-ref',
          'refs/heads/stable',
          commits['v1.0.0'],
        );
      }
    });
  });

  describe('Git for a source', () => {
    it('reads no configuration of the session and none on the way to its directory', async () => {
      // Both would send the fetch to another repository.
      const sessionHome = await mkdtemp(path.join(fixtures, 'home-'));
      const rewrite = `[url "${publicUrl('decoy')}"]\n\tinsteadOf = ${publicUrl()}\n`;
      await writeFile(path.join(sessionHome, '.gitconfig'), rewrite);
      vi.stubEnv('HOME', sessionHome);
      // Keep the hostile session config visible to Git unless production isolates it.
      vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
      git(temporary, 'init', '--quiet');
      await writeFile(path.join(temporary, '.git', 'config'), rewrite, { flag: 'a' });

      const recorded = recordingGit();
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: '' });
      const { result } = await run(nativeMeta(), adapter, { git: recorded });

      expect(result.install).toMatchObject({
        version: '1.10.0',
        sources: [{ ref: 'refs/tags/v1.10.0', commit: commits['v1.10.0'] }],
      });
      for (const { env, cwd } of recorded.launches) {
        expect(env).toMatchObject({
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '',
          GIT_CEILING_DIRECTORIES: path.dirname(cwd),
        });
        expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
        expect(env.HOME.startsWith(temporary + path.sep)).toBe(true);
      }
    });

    it('fetches one commit and no history', async () => {
      const recorded = recordingGit();
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.10.0' });
      let depth;
      const build = adapter.build.getMockImplementation();
      adapter.build.mockImplementation(async (checkout, tools) => {
        depth = git(checkout, 'rev-list', '--count', 'HEAD');
        return build(checkout, tools);
      });
      await run(nativeMeta(), adapter, { git: recorded });
      expect(recorded.verbs()).toEqual(['ls-remote', 'init', 'fetch', 'checkout']);
      expect(depth).toBe('1');
      const fetch = recorded.launches[2];
      expect(fetch.args).toEqual([
        'fetch',
        '--quiet',
        '--depth=1',
        '--no-tags',
        publicUrl(),
        'refs/tags/v1.10.0',
      ]);
      expect(fetch.env.GIT_ALLOW_PROTOCOL).toBe('http');
    });

    it('asks a public URL without a credential and without the broker', async () => {
      const recorded = recordingGit();
      await run(nativeMeta(), fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' }), {
        git: recorded,
      });
      expect(remote.calls).toEqual([]);
      for (const { env } of recorded.launches) expect(env.AIDLC_GIT_PASSWORD).toBeUndefined();
    });
  });

  describe('a repository of a provider', () => {
    const source = { provider: 'github', repository: 'acme/method', ref: 'v1.2.0' };

    it('is fetched with a read credential the broker gives for the methodology', async () => {
      const recorded = recordingGit();
      const adapter = fixtureAdapter(source);
      const { result } = await run(nativeMeta(), adapter, { git: recorded });

      expect(result.install).toEqual({
        id: 'aidlc',
        version: '1.2.0',
        sources: [
          {
            provider: 'github',
            repository: 'acme/method',
            ref: 'refs/tags/v1.2.0',
            commit: commits['v1.2.0'],
          },
        ],
      });
      // Once for the question and once for the fetch, and for nothing else.
      expect(remote.calls).toEqual([
        {
          executionId: 'i1',
          projectId: 'p1',
          provider: 'github',
          repository: 'acme/method',
          requiredAccess: 'read',
          purpose: 'methodology',
        },
        expect.objectContaining({ purpose: 'methodology', requiredAccess: 'read' }),
      ]);
      const withCredential = recorded.launches.filter(({ env }) => env.AIDLC_GIT_PASSWORD);
      expect(withCredential.map(({ args }) => args[0])).toEqual(['ls-remote', 'fetch']);
    });

    // The host takes a repository as its provider spells it: to the broker,
    // to the provider's URL of it, and into the record.
    it.each([
      ['github', 'acme/method'],
      ['gitlab', 'acme/group/method'],
      ['gitlab', 'gitlab:gitlab.example.com/acme/method'],
      ['bitbucket', 'acme/method'],
      ['azure-devops', 'azure-devops:acme/project/method'],
      ['codecommit', 'arn:aws:codecommit:eu-west-1:111122223333:method'],
    ])('of %s is asked for and recorded as %s', async (provider, repository) => {
      const adapter = fixtureAdapter({ provider, repository, ref: 'v1.0.0' });
      const { result, store } = await run(nativeMeta(), adapter);

      const recorded = { provider, repository, ref: 'refs/tags/v1.0.0', commit: commits['v1.0.0'] };
      expect(result.install?.sources).toEqual([recorded]);
      expect(store.recordNativeInstall.mock.calls[0][0].install.sources).toEqual([recorded]);
      for (const asked of remote.calls) {
        expect(asked).toMatchObject({ provider, repository, purpose: 'methodology' });
      }
      expect(remote.calls).toHaveLength(2);
      expect(new Set(remote.urls.map((url) => url.join(' ')))).toEqual(
        new Set([`${provider} ${repository}`]),
      );
    });

    it('leaves the credential in no file, no result and no step of the methodology', async () => {
      const adapter = fixtureAdapter(source);
      const meta = nativeMeta();
      const { result, store } = await run(meta, adapter);

      expect(JSON.stringify([result, store.recordNativeInstall.mock.calls])).not.toContain(
        fakeToken,
      );
      for (const file of await everyFileBelow(root)) {
        expect(await readFile(file, 'utf8'), file).not.toContain(fakeToken);
      }
      const entry = path.join(root, 'spaces', 'p1', 'aidlc-cache', commits['v1.2.0'], 'fixture');
      expect((await readFile(path.join(entry, 'credential-variables.txt'), 'utf8')).trim()).toBe(
        '0',
      );
    });

    it('is asked for a commit once: the fetch, and nothing when its package is cached', async () => {
      const pinned = { ...source, ref: commits['v1.2.0'] };
      const first = recordingGit();
      await run(nativeMeta(), fixtureAdapter(pinned), { git: first });
      expect(first.verbs()).toEqual(['init', 'fetch', 'checkout']);
      expect(remote.calls).toHaveLength(1);
      remote.calls.length = 0;

      const recorded = recordingGit();
      const adapter = fixtureAdapter(pinned);
      const { result } = await run(nativeMeta(), adapter, { git: recorded });
      expect(result.install.sources[0]).toMatchObject({ ref: null, commit: commits['v1.2.0'] });
      expect(recorded.launches).toEqual([]);
      expect(remote.calls).toEqual([]);
      expect(adapter.build).not.toHaveBeenCalled();
    });

    describe('of a space that lost its connection', () => {
      const denied = {
        ok: false,
        reason: INSTALL_REASONS.unreachable,
        detail:
          'acme/method: the space has no connection that may read it (SOURCE_CONTROL_NOT_READY)',
      };
      beforeEach(async () => {
        await run(nativeMeta(), fixtureAdapter({ ...source, ref: commits['v1.2.0'] }));
        remote.calls.length = 0;
        remote.refuse = 'SOURCE_CONTROL_NOT_READY';
      });

      it('still installs a commit whose package is in the cache of the space', async () => {
        const recorded = recordingGit();
        const adapter = fixtureAdapter({ ...source, ref: commits['v1.2.0'] });
        const { result, store } = await run(nativeMeta(), adapter, { git: recorded });
        expect(result.install).toMatchObject({
          version: '1.2.0',
          sources: [
            { provider: 'github', repository: 'acme/method', ref: null, commit: commits['v1.2.0'] },
          ],
        });
        expect(store.recordNativeInstall).toHaveBeenCalledOnce();
        // The provider is not asked, with a credential or without one.
        expect(recorded.launches).toEqual([]);
        expect(remote.calls).toEqual([]);
      });

      it('does not install a commit the cache does not hold', async () => {
        const adapter = fixtureAdapter({ ...source, ref: commits['v1.0.0'] });
        const { result, store } = await run(nativeMeta(), adapter);
        expect(result).toEqual(denied);
        expect(adapter.seen.package).toBeUndefined();
        expect(store.recordNativeInstall).not.toHaveBeenCalled();
      });

      it('does not install by a tag or a branch, also one whose commit is cached', async () => {
        // A name is asked for at every install, because it may have moved.
        const adapter = fixtureAdapter(source);
        const { result, store } = await run(nativeMeta(), adapter);
        expect(result).toEqual(denied);
        // Nothing of the cached package reached the workspace.
        expect(adapter.seen.package).toBeUndefined();
        expect(adapter.seen.installed).toBeUndefined();
        expect(store.recordNativeInstall).not.toHaveBeenCalled();
      });
    });

    it('is not fetched without a credential when the broker refuses', async () => {
      remote.refuse = 'REPOSITORY_NOT_IN_METHODOLOGY';
      const recorded = recordingGit();
      const adapter = fixtureAdapter(source);
      const { result, store } = await run(nativeMeta(), adapter, { git: recorded });

      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.unreachable,
        detail:
          'acme/method: the space has no connection that may read it (REPOSITORY_NOT_IN_METHODOLOGY)',
      });
      expect(recorded.launches).toEqual([]);
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
    });

    it('is unreachable with a credential the remote does not take', async () => {
      remote.token = ['another', 'access', 'token', '51ab'].join('-');
      const { result } = await run(nativeMeta(), fixtureAdapter(source));
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.unreachable });
      expect(result.detail).not.toContain(remote.token);
    });
  });

  describe('a step in the workspace', () => {
    it('that fails ends the install, with its last lines, and records nothing', async () => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      // The installer's first file is a link to nowhere: cp does not write
      // through it. A read-only project would not stop root, as whom the
      // CodeBuild runner runs the suite.
      await symlink(path.join(project, 'missing', 'file'), path.join(project, 'METHOD_VERSION'));
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.failed });
      expect(result.detail.split('\n')[0]).toBe('sh install.sh app ended with exit code 1:');
      expect(result.detail).toMatch(/METHOD_VERSION/);
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      // The package is in the cache all the same: the next run starts there.
      expect(await cacheEntries()).toEqual([`${commits['v1.0.0']}/fixture`]);
    });

    it.each([
      ['does not end in time', { exitCode: null, timedOut: true }, 'did not end in time'],
      [
        'cannot be started in the sandbox',
        { exitCode: null, sandboxError: 'sandbox_start_failed' },
        'could not be started in the sandbox',
      ],
    ])('that %s ends the install', async (_name, outcome, words) => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const capture = vi.fn(async (options) => {
        expect(options.timeoutMs).toBe(10 * 60 * 1000);
        if (options.args[0] === 'build.sh') return captureChild(options);
        return { stdout: '', stderr: '', timedOut: false, ...outcome };
      });
      const { result } = await run(nativeMeta(), adapter, { capture });
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.failed,
        detail: `sh install.sh app ${words}`,
      });
    });

    it('lets the adapter end the install with its own words', async () => {
      const adapter = async (_context, host) => host.fail('the plugin was held back');
      const { result } = await run(nativeMeta(), adapter);
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.failed,
        detail: 'the plugin was held back',
      });
    });

    it("cleans those words as it cleans what a step printed: they can hold a tool's answer", async () => {
      const answer = `held: \u001b[31mbase\u001b[0m is\u0007 missing\n${'x'.repeat(5000)}`;
      const adapter = async (_context, host) => host.fail(answer);
      const { result } = await run(nativeMeta(), adapter);
      expect(result.detail).toHaveLength(2000);
      for (const character of [String.fromCharCode(7), String.fromCharCode(27)]) {
        expect(result.detail).not.toContain(character);
      }
      const sourceWords = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      sourceWords.build.mockImplementation(async (_checkout, { fail }) =>
        fail('no\u0007 manifest'),
      );
      expect((await run(nativeMeta(), sourceWords)).result.detail).toBe(
        `${at('refs/tags/v1.0.0', commits['v1.0.0'])}: no  manifest`,
      );
    });
  });

  describe('the record', () => {
    it('is the mark of a complete install: with it, nothing is asked, run or written', async () => {
      const install = {
        id: 'aidlc',
        version: '1.0.0',
        sources: [{ repository: publicUrl(), ref: 'refs/tags/v1.0.0', commit: commits['v1.0.0'] }],
      };
      const meta = nativeMeta({
        nativeInstall: { ...install, installedAt: '2026-12-01T00:00:00.000Z' },
        // The space has changed its setting since; the intent keeps what it has.
        nativeMethodology: { id: 'aidlc', settings: { repository: publicUrl('decoy'), ref: '' } },
      });
      const adapter = fixtureAdapter({ repository: publicUrl('decoy'), ref: '' });
      const recorded = recordingGit();
      const { result, store } = await run(meta, adapter, { git: recorded });

      expect(result).toEqual({ install, reused: true });
      expect(adapter).not.toHaveBeenCalled();
      expect(recorded.launches).toEqual([]);
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
      expect(await readdir(project)).toEqual([]);
      expect(await readdir(temporary)).toEqual([]);
    });

    // The intent was resumed while this job installed: the row names another
    // launch by now, and the setting of the space as the resume captured it.
    // The job read the setting of before, and its install is not recorded.
    it('is refused for a row that was launched again since the job read it, and fails the run', async () => {
      const meta = nativeMeta();
      const row = structuredClone(meta);
      const store = storeOf(meta, row);
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const resumed = { id: 'aidlc', settings: { repository: publicUrl('fork'), ref: 'v9' } };
      const install = vi.fn(async (context, host) => {
        const installed = await adapter(context, host);
        Object.assign(row, {
          durableExecutionName: 'intent-i1-fedcba9876543210',
          nativeMethodology: resumed,
        });
        return installed;
      });

      const { result } = await run(meta, install, { store });

      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.record,
        detail: 'ConditionalCheckFailedException',
      });
      expect(store.recordNativeInstall).toHaveBeenCalledOnce();
      expect(store.recordNativeInstall.mock.calls[0][0].ifDurableExecutionName).toBe(LAUNCH);
      // The row holds the setting of the resume and no install beside it.
      expect(row.nativeMethodology).toEqual(resumed);
      expect(row).not.toHaveProperty('nativeInstall');
    });

    it('that cannot be written fails the run', async () => {
      const meta = nativeMeta();
      const store = {
        recordNativeInstall: vi.fn(async () => {
          throw Object.assign(new Error('denied'), { code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
        }),
      };
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const { result } = await run(meta, adapter, { store });
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.record,
        detail: 'GATEWAY_GRANT_SCOPE_MISMATCH',
      });
    });

    it.each([
      ['no version', () => ({ sources: [] })],
      [
        'a version of 101 characters',
        (resolved) => ({ version: 'v'.repeat(101), sources: [resolved] }),
      ],
      ['no source', () => ({ version: '1', sources: [] })],
      [
        'a source the host did not resolve',
        (resolved) => ({ version: '1', sources: [{ ...resolved }] }),
      ],
    ])('is not written for an adapter that answers with %s', async (_name, answer) => {
      const adapter = async (_context, host) =>
        answer(await host.resolve({ repository: publicUrl(), ref: 'v1.0.0' }));
      const { result, store } = await run(nativeMeta(), adapter);
      expect(result).toMatchObject({ ok: false, reason: INSTALL_REASONS.failed });
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
    });
  });

  describe('the methodology of the intent', () => {
    it.each([
      ['a row without a setting', undefined, 'the intent has no methodology setting'],
      [
        'a setting that does not pass the rules',
        { id: 'aidlc', settings: { repository: 'http://example.com/a/b' } },
        'the methodology setting of the intent does not pass the rules',
      ],
      [
        'a methodology that is not known',
        { id: 'other', settings: null },
        'the methodology setting of the intent does not pass the rules',
      ],
    ])('is not installed from %s', async (_name, nativeMethodology, detail) => {
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      const recorded = recordingGit();
      const { result, store } = await run(nativeMeta({ nativeMethodology }), adapter, {
        git: recorded,
      });
      // Not the default in its place: the space asked for something else.
      expect(result).toEqual({ ok: false, reason: INSTALL_REASONS.setting, detail });
      expect(adapter).not.toHaveBeenCalled();
      expect(recorded.launches).toEqual([]);
      expect(store.recordNativeInstall).not.toHaveBeenCalled();
    });

    it('is not installed when the runtime has no adapter for it', async () => {
      const { result } = await run(nativeMeta(), null, { adapter: () => null });
      expect(result).toEqual({
        ok: false,
        reason: INSTALL_REASONS.setting,
        detail: "no methodology 'aidlc' is known",
      });
    });

    it('hands the adapter the settings the row holds', async () => {
      const settings = { repository: 'https://example.com/acme/fork', ref: 'v3', plugins: [] };
      const adapter = fixtureAdapter({ repository: publicUrl(), ref: 'v1.0.0' });
      await run(nativeMeta({ nativeMethodology: { id: 'aidlc', settings } }), adapter);
      expect(adapter.seen.settings).toEqual(settings);
    });
  });
});
