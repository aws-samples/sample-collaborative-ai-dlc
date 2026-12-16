// The AI-DLC adapter, driven with a host of the test's own that records what
// it is asked. No process starts and no remote is reached here: that AI-DLC's
// tools do what these command lines ask of them is proven in the image, where
// Bun is (scripts/native-prepare-probe.mjs).
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAidlc, newestStableRelease } from '../aidlc-adapter.js';

const UPSTREAM = 'https://github.com/awslabs/aidlc-workflows';
const CORE = 'c'.repeat(40);
const PLUGIN_A = 'a'.repeat(40);
const PLUGIN_B = 'b'.repeat(40);

let scratch;
let project;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'aidlc-adapter-'));
  project = path.join(scratch, 'workspace', 'acme', 'app');
  await mkdir(project, { recursive: true });
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const writeJson = async (file, value) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
};

// A host that records. `commits` says which commit a repository resolves to.
// A package is "built" by running the adapter's build against a checkout the
// test prepared (`checkouts`, by repository), unless the test says the package
// is in the cache (`cached`), where it names the directory of the package.
const hostOf = ({ commits, checkouts = {}, cached = {}, answers = {} } = {}) => {
  const events = [];
  const host = {
    events,
    resolve: async (reference, { defaultRef } = {}) => {
      events.push({ op: 'resolve', reference, picksDefault: defaultRef });
      const { ref: _ref, ...identity } = reference;
      return {
        ...identity,
        ref: reference.ref || 'refs/tags/v2.11.5',
        commit: commits[reference.repository],
      };
    },
    packaged: async (source, { variant, build }) => {
      events.push({ op: 'packaged', repository: source.repository, variant });
      if (cached[source.repository]) return cached[source.repository];
      const steps = [];
      const run = async (command, args, options) => {
        steps.push({ command, args, ...options });
        events.push({ op: 'build-step', command, args, ...options });
        await answers.build?.({ command, args });
        return { stdout: '', stderr: '' };
      };
      const fail = (detail) => {
        throw Object.assign(new Error(detail), { refused: 'source' });
      };
      return build(checkouts[source.repository], { run, fail });
    },
    run: async (command, args, options = {}) => {
      events.push({ op: 'run', command, args, ...options });
      return { stdout: (await answers.run?.({ command, args })) ?? '', stderr: '' };
    },
    fail: (detail) => {
      throw Object.assign(new Error(detail), { refused: 'install' });
    },
  };
  return host;
};

// The package of AI-DLC for Claude Code, as far as the adapter reads it.
const corePackage = async (stamp = { frameworkVersion: '2.11.5' }) => {
  const checkout = path.join(scratch, 'source-1', 'checkout');
  const directory = path.join(checkout, 'dist', 'claude');
  if (stamp !== null) {
    await writeJson(path.join(directory, '.claude', 'tools', 'data', 'aidlc-stamp.json'), stamp);
  } else {
    await mkdir(directory, { recursive: true });
  }
  return { checkout, directory };
};

// A fetched plugin: a directory with the manifest AI-DLC wants.
const pluginCheckout = async (number, manifest) => {
  const checkout = path.join(scratch, `source-${number}`, 'checkout');
  await mkdir(checkout, { recursive: true });
  if (manifest !== undefined) {
    await writeJson(path.join(checkout, '.aidlc-plugin', 'plugin.json'), manifest);
  }
  return checkout;
};
// AI-DLC's build puts the manifest into what it builds.
const buildsPlugins = async ({ command, args }) => {
  if (command !== 'bun' || !args[0].endsWith('aidlc-plugin-build.ts')) return;
  const [, source, , built] = args;
  await writeJson(path.join(built, '.aidlc-plugin', 'plugin.json'), {
    name: path.basename(source),
  });
};
const synced = (...names) => JSON.stringify({ ok: true, data: { synced: names, held: [] } });

describe('newestStableRelease', () => {
  it('is the tag with the highest version, compared part by part as numbers', () => {
    expect(
      newestStableRelease([
        'refs/tags/v2.9.9',
        'refs/tags/v2.11.5',
        'refs/tags/v2.11.4',
        'refs/tags/v2.2.30',
        'refs/tags/v1.99.0',
      ]),
    ).toBe('refs/tags/v2.11.5');
  });

  it('leaves out previews, other tags and every branch', () => {
    expect(
      newestStableRelease([
        'refs/tags/v2.11.5',
        'refs/tags/v2.11.6-preview.20261201.1',
        'refs/tags/v3.0.0-rc1',
        'refs/tags/3.0.0',
        'refs/tags/release-9.9.9',
        'refs/tags/v9.9',
        'refs/heads/v9.9.9',
        'refs/heads/main',
      ]),
    ).toBe('refs/tags/v2.11.5');
  });

  it('is nothing for a repository without such a tag', () => {
    expect(newestStableRelease(['refs/heads/main', 'refs/tags/latest'])).toBeNull();
    expect(newestStableRelease([])).toBeNull();
  });
});

describe('installAidlc', () => {
  it('packages upstream AI-DLC for Claude Code and installs it with its own config', async () => {
    const { checkout, directory } = await corePackage();
    const host = hostOf({ commits: { [UPSTREAM]: CORE }, checkouts: { [UPSTREAM]: checkout } });

    const installed = await installAidlc({ settings: null, project }, host);

    const core = { repository: UPSTREAM, ref: 'refs/tags/v2.11.5', commit: CORE };
    expect(installed).toEqual({ version: '2.11.5', sources: [core] });
    expect(host.events).toEqual([
      // A space that set nothing: upstream, at its newest stable release.
      {
        op: 'resolve',
        reference: { repository: UPSTREAM, ref: '' },
        picksDefault: newestStableRelease,
      },
      { op: 'packaged', repository: UPSTREAM, variant: 'claude' },
      { op: 'build-step', command: 'bun', args: ['install', '--frozen-lockfile'], cwd: checkout },
      { op: 'build-step', command: 'bun', args: ['scripts/package.ts', 'claude'], cwd: checkout },
      {
        op: 'run',
        command: 'bun',
        args: [
          path.join(directory, '.claude', 'tools', 'aidlc.ts'),
          'config',
          '--project-dir',
          project,
          '--from',
          directory,
          '--harness',
          'claude',
          '--mcp',
          'none',
          '--yes',
          '--json',
        ],
      },
    ]);
  });

  it('takes the source the space names, with its provider and ref', async () => {
    const { checkout } = await corePackage();
    const settings = {
      provider: 'gitlab',
      repository: 'acme/aidlc-fork',
      ref: 'house',
      plugins: [],
    };
    const host = hostOf({
      commits: { 'acme/aidlc-fork': CORE },
      checkouts: { 'acme/aidlc-fork': checkout },
    });
    const installed = await installAidlc({ settings, project }, host);
    expect(host.events[0].reference).toEqual({
      provider: 'gitlab',
      repository: 'acme/aidlc-fork',
      ref: 'house',
    });
    expect(installed.sources).toEqual([
      { provider: 'gitlab', repository: 'acme/aidlc-fork', ref: 'house', commit: CORE },
    ]);
  });

  it('installs a package of the cache without a build', async () => {
    const { directory } = await corePackage();
    const host = hostOf({ commits: { [UPSTREAM]: CORE }, cached: { [UPSTREAM]: directory } });
    const installed = await installAidlc({ settings: null, project }, host);
    expect(installed.version).toBe('2.11.5');
    expect(host.events.map(({ op }) => op)).toEqual(['resolve', 'packaged', 'run']);
  });

  describe('with plugins', () => {
    const one = 'https://example.com/acme/rules';
    const two = 'https://example.com/acme/metrics';
    const settings = {
      ref: '',
      plugins: [
        { repository: one, ref: 'v1' },
        { repository: two, ref: '' },
      ],
    };
    const prepared = async () => {
      const core = await corePackage();
      const checkouts = {
        [UPSTREAM]: core.checkout,
        [one]: await pluginCheckout(2, { name: 'house-rules' }),
        [two]: await pluginCheckout(3, { name: 'metrics' }),
      };
      return { core, checkouts, commits: { [UPSTREAM]: CORE, [one]: PLUGIN_A, [two]: PLUGIN_B } };
    };

    it('builds every plugin with the tools of the package, and composes them in their order', async () => {
      const { core, checkouts, commits } = await prepared();
      const host = hostOf({
        commits,
        checkouts,
        answers: {
          build: buildsPlugins,
          run: ({ args }) =>
            args[1] === 'sync'
              ? synced(args[3].includes('source-2') ? 'house-rules' : 'metrics')
              : '',
        },
      });

      const installed = await installAidlc({ settings, project }, host);

      expect(installed).toEqual({
        version: '2.11.5',
        sources: [
          { repository: UPSTREAM, ref: 'refs/tags/v2.11.5', commit: CORE },
          { repository: one, ref: 'v1', commit: PLUGIN_A },
          { repository: two, ref: 'refs/tags/v2.11.5', commit: PLUGIN_B },
        ],
      });
      const tools = path.join(core.directory, '.claude', 'tools');
      const named = (number, name) => path.join(scratch, `source-${number}`, 'plugin', name);
      const built = (number) => path.join(scratch, `source-${number}`, 'built');
      expect(host.events.filter(({ op }) => op !== 'resolve' && op !== 'packaged')).toEqual([
        {
          op: 'build-step',
          command: 'bun',
          args: ['install', '--frozen-lockfile'],
          cwd: core.checkout,
        },
        {
          op: 'build-step',
          command: 'bun',
          args: ['scripts/package.ts', 'claude'],
          cwd: core.checkout,
        },
        // The plugin's directory carries the plugin's name, which the build
        // wants. The build starts beside that directory, never in it.
        {
          op: 'build-step',
          command: 'bun',
          args: [
            path.join(tools, 'aidlc-plugin-build.ts'),
            named(2, 'house-rules'),
            'claude',
            built(2),
            '--json',
          ],
          cwd: path.join(scratch, 'source-2'),
        },
        {
          op: 'build-step',
          command: 'bun',
          args: [
            path.join(tools, 'aidlc-plugin-build.ts'),
            named(3, 'metrics'),
            'claude',
            built(3),
            '--json',
          ],
          cwd: path.join(scratch, 'source-3'),
        },
        expect.objectContaining({ op: 'run', args: expect.arrayContaining(['config']) }),
        {
          op: 'run',
          command: 'bun',
          args: [
            path.join(project, '.claude', 'tools', 'aidlc-plugin.ts'),
            'sync',
            '--plugin-root',
            built(2),
            '--harness-dir',
            '.claude',
            '--project-dir',
            project,
            '--json',
          ],
        },
        expect.objectContaining({ op: 'run', args: expect.arrayContaining(['sync', built(3)]) }),
      ]);
      expect(await readdir(path.join(scratch, 'source-2'))).toEqual(['built', 'plugin']);
    });

    it('resolves and packages everything before it installs anything', async () => {
      const { checkouts, commits } = await prepared();
      const host = hostOf({
        commits,
        checkouts,
        answers: {
          build: buildsPlugins,
          run: ({ args }) => synced(args[3]?.includes('source-2') ? 'house-rules' : 'metrics'),
        },
      });
      await installAidlc({ settings, project }, host);
      const order = host.events.map(({ op }) => op).filter((op) => op !== 'build-step');
      expect(order).toEqual([
        'resolve',
        'resolve',
        'resolve',
        'packaged',
        'packaged',
        'packaged',
        'run',
        'run',
        'run',
      ]);
      // A plugin's package is of that plugin and of the AI-DLC that built it.
      expect(host.events.filter(({ op }) => op === 'packaged')).toEqual([
        { op: 'packaged', repository: UPSTREAM, variant: 'claude' },
        { op: 'packaged', repository: one, variant: `claude-${CORE}` },
        { op: 'packaged', repository: two, variant: `claude-${CORE}` },
      ]);
      // The plugins take the default of AI-DLC's own source for a ref left out.
      expect(host.events.slice(0, 3).map(({ picksDefault }) => picksDefault)).toEqual([
        newestStableRelease,
        newestStableRelease,
        newestStableRelease,
      ]);
    });

    it.each([
      ['no manifest', undefined],
      ['a manifest that is no JSON', '{'],
      ['a manifest without a name', { version: '1' }],
      ['a name that is a path', { name: '../../outside' }],
      ['a name with a separator', { name: 'a/b' }],
      ['a name that is not text', { name: 7 }],
    ])('refuses a plugin with %s as a source, before any build', async (_name, manifest) => {
      const { checkouts, commits } = await prepared();
      checkouts[one] = await pluginCheckout(4, manifest);
      const host = hostOf({ commits, checkouts, answers: { build: buildsPlugins } });
      await expect(installAidlc({ settings, project }, host)).rejects.toMatchObject({
        refused: 'source',
        message: expect.stringContaining('.aidlc-plugin/plugin.json'),
      });
      expect(host.events.some(({ op }) => op === 'run')).toBe(false);
      expect(host.events.some(({ args }) => args?.[0]?.endsWith?.('aidlc-plugin-build.ts'))).toBe(
        false,
      );
    });

    it('does not follow a link in the place of a manifest', async () => {
      const { checkouts, commits } = await prepared();
      const outside = path.join(scratch, 'outside.json');
      await writeJson(outside, { name: 'from-outside' });
      checkouts[one] = await pluginCheckout(4);
      await mkdir(path.join(checkouts[one], '.aidlc-plugin'));
      await symlink(outside, path.join(checkouts[one], '.aidlc-plugin', 'plugin.json'));
      const host = hostOf({ commits, checkouts, answers: { build: buildsPlugins } });
      await expect(installAidlc({ settings, project }, host)).rejects.toMatchObject({
        refused: 'source',
      });
    });

    it.each([
      [
        'holds back',
        JSON.stringify({
          ok: true,
          data: {
            synced: [],
            held: [{ name: 'house-rules', reason: 'base plugin core-x is missing' }],
          },
        }),
        'base plugin core-x is missing',
      ],
      [
        'does not name among those it composed',
        JSON.stringify({
          ok: true,
          message: 'nothing to sync',
          data: { synced: ['other'], held: [] },
        }),
        'nothing to sync',
      ],
      [
        'answers nothing that can be read about',
        'Composed 1 plugin.',
        'its answer could not be read',
      ],
    ])('ends the install for a plugin that sync %s', async (_name, answer, why) => {
      const { checkouts, commits } = await prepared();
      const host = hostOf({
        commits,
        checkouts,
        answers: { build: buildsPlugins, run: ({ args }) => (args[1] === 'sync' ? answer : '') },
      });
      await expect(installAidlc({ settings, project }, host)).rejects.toMatchObject({
        refused: 'install',
        message: `AI-DLC did not compose the plugin ${one}: ${why}`,
      });
      // The second plugin is not composed after the first failed.
      expect(host.events.filter(({ args }) => args?.[1] === 'sync')).toHaveLength(1);
    });
  });

  it.each([
    ['has no stamp', null],
    ['has a stamp that is no JSON', '{'],
    ['has a stamp without a version', { distribution: 'claude' }],
    ['has a version that is not text', { frameworkVersion: 2 }],
  ])('ends the install for a package that %s', async (_name, stamp) => {
    const { checkout } = await corePackage(stamp);
    const host = hostOf({ commits: { [UPSTREAM]: CORE }, checkouts: { [UPSTREAM]: checkout } });
    await expect(installAidlc({ settings: null, project }, host)).rejects.toMatchObject({
      refused: 'install',
      message: 'the AI-DLC package does not say which version it is',
    });
    // The package is read before a step runs in the workspace: nothing is
    // installed from one that does not say what it is.
    expect(host.events.some(({ op }) => op === 'run')).toBe(false);
  });
});
