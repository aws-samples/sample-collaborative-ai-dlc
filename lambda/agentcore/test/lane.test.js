import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initLane, mergeLane, reconcileLane, refreshIntentWorkspace } from '../commands/lane.js';
import { runGit, fetchOrigin } from '../git-engine.js';
import { runGitCommand } from '../git-runner.js';
import { checkoutRepo, ensureWorkspaceSource } from '../workspace.js';

// WP5 lane commands against REAL git (local bare remotes via the urls seam) —
// proving the lane lifecycle end to end: clone → unit branch off intent HEAD →
// push, then the serialized --no-ff merge-back with conflict reporting.

vi.setConfig({ testTimeout: 30_000 });

let root;

const git = (args, cwd) => runGit(args, { cwd });

// Bare remote seeded with main + an intent branch carrying work.
const initRemote = async (name = 'remote') => {
  const remote = path.join(root, `${name}.git`);
  await git(['init', '--bare', '-b', 'main', remote], root);
  const seed = path.join(root, `${name}-seed`);
  await git(['init', '-b', 'main', seed], root);
  await writeFile(path.join(seed, 'README.md'), 'seed\n');
  await git(['add', '-A'], seed);
  await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'seed'], seed);
  await git(['push', remote, 'main'], seed);
  await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
  return remote;
};

const commitOnRemote = async (remote, branch, file, content) => {
  const dir = await mkdtemp(path.join(root, 'peer-'));
  await git(['clone', remote, dir], root);
  const co = await git(['checkout', branch], dir);
  if (co.exitCode !== 0) await git(['checkout', '-b', branch], dir);
  await writeFile(path.join(dir, file), content);
  await git(['add', '-A'], dir);
  await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', `add ${file}`], dir);
  await git(['push', 'origin', `HEAD:refs/heads/${branch}`], dir);
};

const spyStore = () => {
  const events = [];
  return {
    events,
    appendEvent: async (e) => {
      events.push(e);
      return e;
    },
  };
};

// A checkoutRepo stub backed by a real clone from the file:// remote — mirrors
// workspace.js behavior without provider URLs.
const realCheckoutRepo =
  (remote) =>
  async ({ branch, targetDir }) => {
    await mkdir(targetDir, { recursive: true });
    const clone = await git(['clone', remote, targetDir], root);
    if (clone.exitCode !== 0) return { cloned: false };
    await git(['remote', 'set-url', 'origin', 'https://github.com/o/r.git'], targetDir);
    // fetch through the seam then checkout the requested branch.
    await fetchOrigin({
      dir: targetDir,
      repo: 'o/r',
      urls: { auth: remote, clean: 'https://github.com/o/r.git' },
    });
    await git(['checkout', '-B', branch, `refs/remotes/origin/${branch}`], targetDir);
    return { repo: 'o/r', targetDir, cloned: true };
  };

const basePayload = (ws, over = {}) => ({
  projectId: 'p1',
  intentId: 'i1',
  executionId: 'e1',
  unitSlug: 'auth',
  sectionIndex: 1,
  repos: ['o/r'],
  unitBranch: 'aidlc/i1--s1-unit-auth',
  intentBranch: 'aidlc/i1',
  workspaceDir: ws,
  ...over,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'lane-cmd-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('init-lane', () => {
  it('clones the intent branch and creates + pushes the unit branch (fresh lane mount)', async () => {
    const remote = await initRemote();
    const ws = path.join(root, 'lane-ws');
    const store = spyStore();
    const res = await initLane(basePayload(ws), {
      store,
      checkoutRepo: realCheckoutRepo(remote),
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(res.repos).toEqual([expect.objectContaining({ repo: 'o/r', created: true })]);
    // Workspace sits on the unit branch with the intent branch's work.
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], ws);
    expect(branch.stdout.trim()).toBe('aidlc/i1--s1-unit-auth');
    expect(await readFile(path.join(ws, 'intent.txt'), 'utf8')).toBe('intent work\n');
    // The unit branch is registered on the remote (self-heal can re-clone it).
    const ls = await git(['ls-remote', remote, 'aidlc/i1--s1-unit-auth'], root);
    expect(ls.stdout.trim()).not.toBe('');
    // Traceable: the lane-ready event carries the unit.
    expect(store.events).toEqual([
      expect.objectContaining({ type: 'v2.unit.lane_ready', unitSlug: 'auth' }),
    ]);
  });

  it('is idempotent: a re-init after the branch exists checks out the pushed lane work', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'lane work\n');
    const ws = path.join(root, 'lane-ws');
    const res = await initLane(basePayload(ws), {
      store: spyStore(),
      checkoutRepo: realCheckoutRepo(remote),
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(res.repos[0].created).toBe(false);
    expect(await readFile(path.join(ws, 'auth.txt'), 'utf8')).toBe('lane work\n');
  });

  it('trusts a restored checkout before fetching when continuing a lane', async () => {
    const ws = path.join(root, 'restored-lane-ws');
    const calls = [];
    const res = await initLane(basePayload(ws), {
      store: spyStore(),
      statFn: async (candidate) => {
        expect(candidate).toBe(path.join(ws, '.git'));
        return {};
      },
      checkoutRepo: async () => {
        throw new Error('existing checkout must not be cloned');
      },
      trustDirectory: async ({ targetDir }) => {
        calls.push(`trust:${targetDir}`);
        return true;
      },
      ensureLaneBranch: async ({ dir }) => {
        calls.push(`fetch:${dir}`);
        return { ready: true, created: false, sha: 'abc123' };
      },
    });

    expect(res.ok).toBe(true);
    expect(calls).toEqual([`trust:${ws}`, `fetch:${ws}`]);
  });

  it.each([
    [{ restartFromIntent: true }, true],
    [{}, false],
  ])('passes restartFromIntent %o to the lane branch as %s', async (extra, expected) => {
    const ws = path.join(root, 'restored-lane-ws');
    const ensureLaneBranch = vi.fn(async () => ({ ready: true, created: false, sha: 'abc123' }));
    const res = await initLane(basePayload(ws, extra), {
      store: spyStore(),
      statFn: async () => ({}),
      trustDirectory: async () => true,
      ensureLaneBranch,
    });

    expect(res.ok).toBe(true);
    expect(ensureLaneBranch).toHaveBeenCalledWith(
      expect.objectContaining({ restartFromIntent: expected }),
    );
  });

  it('fails before fetching when a restored checkout cannot be trusted', async () => {
    const ws = path.join(root, 'restored-lane-ws');
    const ensureLaneBranch = vi.fn();
    const res = await initLane(basePayload(ws), {
      store: spyStore(),
      statFn: async () => ({}),
      trustDirectory: async () => false,
      ensureLaneBranch,
    });

    expect(res).toMatchObject({
      ok: false,
      reason: 'safe_directory_config_failed',
      detail: `o/r: could not trust restored checkout ${ws}`,
    });
    expect(ensureLaneBranch).not.toHaveBeenCalled();
  });

  it('a repo-less project is a successful no-op', async () => {
    const res = await initLane(basePayload('/nope', { repos: [] }), { store: spyStore() });
    expect(res).toMatchObject({ ok: true, unitSlug: 'auth', repos: [] });
  });

  it('validates its inputs and surfaces clone failures as values', async () => {
    expect(await initLane(basePayload('/ws', { unitSlug: null }), {})).toMatchObject({
      ok: false,
      reason: 'missing_unit_slug',
    });
    expect(await initLane(basePayload('/ws', { unitBranch: null }), {})).toMatchObject({
      ok: false,
      reason: 'missing_branch',
    });
    const res = await initLane(basePayload(path.join(root, 'ws2')), {
      store: spyStore(),
      checkoutRepo: async () => ({ cloned: false }),
    });
    expect(res).toMatchObject({ ok: false, reason: 'lane_clone_failed' });
  });
});

describe('a lane with two repositories', () => {
  const repos = ['acme/api', 'acme/web'];
  const cleanUrl = (repo) => `https://github.com/${repo}.git`;
  const headOf = async (dir) =>
    (await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).stdout.trim();

  // Both real checkouts, with only the clone address swapped for a local remote.
  const prepare = async () => {
    const remotes = {
      'acme/api': await initRemote('api'),
      'acme/web': await initRemote('web'),
    };
    await commitOnRemote(remotes['acme/api'], 'aidlc/i1', 'name.txt', 'api\n');
    await commitOnRemote(remotes['acme/web'], 'aidlc/i1', 'name.txt', 'web\n');
    const local = Object.fromEntries(repos.map((repo) => [cleanUrl(repo), remotes[repo]]));
    const checkout = {
      runner: (command, args, options) =>
        runGitCommand(
          command,
          args.includes('clone') ? args.map((arg) => local[arg] ?? arg) : args,
          options,
        ),
      withGitCredential: async (_context, operation) => operation({ env: {} }),
    };
    const ws = path.join(root, 'lane-ws');
    const store = spyStore();
    const res = await initLane(basePayload(ws, { repos }), {
      store,
      checkoutRepo: (args) => checkoutRepo({ ...args, ...checkout }),
      urlsFor: (repo) => ({ auth: remotes[repo], clean: cleanUrl(repo) }),
    });
    const restore = () =>
      ensureWorkspaceSource({
        repos,
        branch: 'aidlc/i1--s1-unit-auth',
        baseBranch: 'aidlc/i1',
        workspaceDir: ws,
        ...checkout,
      });
    return { remotes, ws, store, res, restore };
  };

  const expectBothCheckouts = async (ws) => {
    for (const [repo, name] of [
      ['acme/api', 'api\n'],
      ['acme/web', 'web\n'],
    ]) {
      expect(await headOf(path.join(ws, repo))).toBe('aidlc/i1--s1-unit-auth');
      expect(await readFile(path.join(ws, repo, 'name.txt'), 'utf8')).toBe(name);
    }
  };

  it('init-lane puts each one on the unit branch in its own directory', async () => {
    const { remotes, ws, store, res } = await prepare();
    expect(res).toMatchObject({
      ok: true,
      repos: repos.map((repo) => ({ repo, created: true })),
    });
    await expectBothCheckouts(ws);
    // The workspace root is only the folder above them.
    expect(await readdir(ws)).toEqual(['acme']);
    for (const repo of repos) {
      const ls = await git(['ls-remote', remotes[repo], 'aidlc/i1--s1-unit-auth'], root);
      expect(ls.stdout.trim()).not.toBe('');
    }
    expect(store.events).toEqual([
      expect.objectContaining({
        type: 'v2.unit.lane_ready',
        summary: expect.stringContaining('2 repo(s)'),
      }),
    ]);
  });

  it('the checkout repair restores a wiped workspace', async () => {
    const { ws, restore } = await prepare();
    await rm(ws, { recursive: true, force: true });
    expect(await restore()).toEqual({ restored: true, repos, failed: [] });
    await expectBothCheckouts(ws);
  });

  it('the checkout repair restores a single lost repository and keeps the other', async () => {
    const { ws, restore } = await prepare();
    await writeFile(path.join(ws, 'acme/api/draft.txt'), 'uncommitted\n');
    await rm(path.join(ws, 'acme/web'), { recursive: true, force: true });
    expect(await restore()).toEqual({ restored: true, repos: ['acme/web'], failed: [] });
    await expectBothCheckouts(ws);
    expect(await readFile(path.join(ws, 'acme/api/draft.txt'), 'utf8')).toBe('uncommitted\n');
  });
});

describe('merge-lane', () => {
  // The intent session workspace: a clone sitting on the intent branch.
  const intentWorkspace = async (remote) => {
    const ws = path.join(root, 'intent-ws');
    await realCheckoutRepo(remote)({ branch: 'aidlc/i1', targetDir: ws });
    return ws;
  };
  const deps = (remote, store = spyStore()) => ({
    store,
    ensureWorkspaceSource: async () => ({ restored: false, repos: [], failed: [] }),
    urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
  });

  it('merges the lane branch --no-ff into the intent branch and records the event', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const ws = await intentWorkspace(remote);
    const store = spyStore();
    const res = await mergeLane(basePayload(ws), deps(remote, store));
    expect(res.ok).toBe(true);
    expect(res.results[0].merged).toBe(true);
    // Deterministic merge message carries unit + execution.
    const msg = await git(['log', '-1', '--format=%s', 'aidlc/i1'], ws);
    expect(msg.stdout.trim()).toBe('chore(aidlc): merge auth lane');
    expect(store.events).toEqual([
      expect.objectContaining({ type: 'v2.git.merged', unitSlug: 'auth' }),
    ]);
  });

  it('appends the Jira key and the attribution trailers to the merge commit', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const ws = await intentWorkspace(remote);
    const store = {
      ...spyStore(),
      getExecution: async () => ({
        source: { provider: 'jira-cloud', resourceType: 'issue', resourceId: 'ABC-12' },
      }),
    };
    const res = await mergeLane(basePayload(ws), deps(remote, store));
    expect(res.ok).toBe(true);
    const msg = await git(['log', '-1', '--format=%B', 'aidlc/i1'], ws);
    expect(msg.stdout.trim()).toBe(
      'chore(aidlc): merge auth lane [ABC-12]\n\nAIDLC-Unit: auth\nAIDLC-Execution: e1',
    );
  });

  it('a payload gitAuthor makes the merge commit authored by the user, committed by the engine', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const ws = await intentWorkspace(remote);
    const gitAuthor = { name: 'Jane Dev', email: '1+jane@users.noreply.github.com' };
    const res = await mergeLane(basePayload(ws, { gitAuthor }), deps(remote));
    expect(res.ok).toBe(true);
    const who = await git(['log', '-1', '--format=%an|%ae|%cn|%ce', 'aidlc/i1'], ws);
    expect(who.stdout.trim()).toBe(
      'Jane Dev|1+jane@users.noreply.github.com|AI-DLC Engine|aidlc-engine@noreply.local',
    );
  });

  it('a conflict fails with the conflicted paths (repo-qualified) and the merge_failed event', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1', 'shared.txt', 'intent version\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'shared.txt', 'lane version\n');
    const ws = await intentWorkspace(remote);
    const store = spyStore();
    const res = await mergeLane(basePayload(ws), deps(remote, store));
    expect(res).toMatchObject({ ok: false, reason: 'merge_conflict' });
    expect(res.conflicts).toEqual(['o/r:shared.txt']);
    expect(store.events).toEqual([
      expect.objectContaining({ type: 'v2.git.merge_failed', unitSlug: 'auth' }),
    ]);
  });

  it('is idempotent under a re-dispatched merge step (up_to_date)', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const ws = await intentWorkspace(remote);
    const first = await mergeLane(basePayload(ws), deps(remote));
    expect(first.ok).toBe(true);
    const second = await mergeLane(basePayload(ws), deps(remote));
    expect(second.ok).toBe(true);
    expect(second.results[0].merged).toBe('up_to_date');
  });

  it('self-heals a wiped intent workspace before merging and fails as a value if it cannot', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    // Wiped mount: the workspace dir does not exist; ensureWorkspaceSource re-clones.
    const ws = path.join(root, 'wiped-ws');
    const res = await mergeLane(basePayload(ws), {
      store: spyStore(),
      ensureWorkspaceSource: async ({ branch }) => {
        await realCheckoutRepo(remote)({ branch, targetDir: ws });
        return { restored: true, repos: ['o/r'], failed: [] };
      },
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);

    const failed = await mergeLane(basePayload(path.join(root, 'nope')), {
      store: spyStore(),
      ensureWorkspaceSource: async () => ({ restored: false, repos: [], failed: ['o/r'] }),
    });
    expect(failed).toMatchObject({ ok: false, reason: 'workspace_restore_failed' });
  });

  it('a repo-less lane merge is a successful no-op', async () => {
    const res = await mergeLane(basePayload('/nope', { repos: [] }), { store: spyStore() });
    expect(res).toMatchObject({ ok: true, merged: 'empty' });
  });
});

describe('PR-per-unit reconciliation', () => {
  it('self-heals a wiped lane, merges the latest intent head, and pushes the unit branch', async () => {
    const remote = await initRemote();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    await commitOnRemote(remote, 'aidlc/i1', 'sibling.txt', 'sibling code\n');
    const ws = path.join(root, 'wiped-lane');
    const res = await reconcileLane(basePayload(ws), {
      store: spyStore(),
      ensureWorkspaceSource: async ({ branch }) => {
        await realCheckoutRepo(remote)({ branch, targetDir: ws });
        return { restored: true, repos: ['o/r'], failed: [] };
      },
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(await readFile(path.join(ws, 'sibling.txt'), 'utf8')).toBe('sibling code\n');

    const verify = await mkdtemp(path.join(root, 'verify-unit-'));
    await git(['clone', '--branch', 'aidlc/i1--s1-unit-auth', remote, verify], root);
    expect(await readFile(path.join(verify, 'sibling.txt'), 'utf8')).toBe('sibling code\n');
  });

  it('reports restore failure before touching a missing lane checkout', async () => {
    const res = await reconcileLane(basePayload(path.join(root, 'missing')), {
      store: spyStore(),
      ensureWorkspaceSource: async () => ({ restored: false, repos: [], failed: ['o/r'] }),
    });
    expect(res).toMatchObject({ ok: false, reason: 'workspace_restore_failed' });
  });

  it('refreshes the intent workspace to the latest provider-merged remote head', async () => {
    const remote = await initRemote();
    const ws = path.join(root, 'intent-refresh');
    await realCheckoutRepo(remote)({ branch: 'aidlc/i1', targetDir: ws });
    await commitOnRemote(remote, 'aidlc/i1', 'provider-merge.txt', 'merged remotely\n');

    const res = await refreshIntentWorkspace(basePayload(ws), {
      ensureWorkspaceSource: async () => ({ restored: false, repos: ['o/r'], failed: [] }),
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(await readFile(path.join(ws, 'provider-merge.txt'), 'utf8')).toBe('merged remotely\n');
  });
});
