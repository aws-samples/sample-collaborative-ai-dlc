// The AI-DLC adapter: what the runtime knows about AI-DLC, and the only module
// of the runtime that names a file, a script or a command of it
// (docs/development/native-execution-plan.md, D83 and D91). The rules of
// AI-DLC's settings are in shared/aidlc-source.js.
//
// It answers one question so far, how AI-DLC is installed (D6):
//
//   1. The AI-DLC source is fetched at its commit and packaged with its own
//      script, for Claude Code.
//   2. Each plugin of the space is fetched and built with the tools of that
//      package.
//   3. AI-DLC's own `config` installs the package into the primary repository.
//      It merges with what the repository holds, which a copy would not.
//   4. AI-DLC's own `sync` composes each plugin, in the order of the setting.
//
// Every package is built before anything is installed. The packages go into
// the cache of the space, and a plugin brings code that runs when it is
// composed; none of it has run by the time the last package is cached.
//
// The host (native-install.js) fetches, caches and runs; nothing here starts a
// process or reaches a remote itself.

import { lstat, mkdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { aidlcSourceRepositories } from '../shared/aidlc-source.js';

// The coding CLI a package is made for. AI-DLC calls it a harness.
const HARNESS = 'claude';
// Where a package for Claude Code keeps AI-DLC's files in a project.
const HARNESS_DIRECTORY = '.claude';

// AI-DLC tags a stable release `vX.Y.Z` and a preview `vX.Y.Z-preview.<date>.<n>`.
const STABLE_RELEASE = /^refs\/tags\/v(\d+)\.(\d+)\.(\d+)$/;

// The ref of a source that names none: its newest stable release, which is the
// tag with the highest version and not the one made last. For a repository
// without a stable release the host takes the default branch.
export const newestStableRelease = (refs) => {
  let newest = null;
  for (const ref of refs) {
    const match = STABLE_RELEASE.exec(ref);
    if (!match) continue;
    const version = match.slice(1).map(Number);
    const order =
      newest === null
        ? 1
        : version.map((part, index) => part - newest.version[index]).find(Boolean);
    if (order > 0) newest = { ref, version };
  }
  return newest?.ref ?? null;
};

// A file of a package or of a fetched source, read without following a link:
// both come from outside the platform, and the runtime reads them itself.
const readPlainFile = async (directory, ...names) => {
  let at = directory;
  for (const [index, name] of names.entries()) {
    at = path.join(at, name);
    const entry = await lstat(at).catch(() => null);
    if (!(index < names.length - 1 ? entry?.isDirectory() : entry?.isFile())) return null;
  }
  return readFile(at, 'utf8');
};

const readJson = async (directory, ...names) => {
  try {
    return JSON.parse(await readPlainFile(directory, ...names));
  } catch {
    return null;
  }
};

// The name a plugin gives itself. AI-DLC's build wants the plugin's directory
// to carry it, and its `sync` reports under it.
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const pluginName = async (directory) => {
  const name = (await readJson(directory, '.aidlc-plugin', 'plugin.json'))?.name;
  return typeof name === 'string' && PLUGIN_NAME.test(name) && !name.includes('..') ? name : null;
};

export const installAidlc = async ({ settings, project }, host) => {
  const [source, ...plugins] = aidlcSourceRepositories(settings);
  const resolve = (reference) => host.resolve(reference, { defaultRef: newestStableRelease });
  const core = await resolve(source);
  const resolvedPlugins = [];
  for (const plugin of plugins) resolvedPlugins.push(await resolve(plugin));

  const packageDirectory = await host.packaged(core, {
    variant: HARNESS,
    build: async (checkout, { run }) => {
      // The packaging script loads every harness, and one of them needs a
      // package of the registry. The lockfile says which.
      await run('bun', ['install', '--frozen-lockfile'], { cwd: checkout });
      await run('bun', ['scripts/package.ts', HARNESS], { cwd: checkout });
      return path.join(checkout, 'dist', HARNESS);
    },
  });
  const tool = (name) => path.join(packageDirectory, HARNESS_DIRECTORY, 'tools', name);
  // What a package says of itself is read before any step runs in the
  // workspace.
  const version = (
    await readJson(packageDirectory, HARNESS_DIRECTORY, 'tools', 'data', 'aidlc-stamp.json')
  )?.frameworkVersion;
  if (typeof version !== 'string' || version === '') {
    host.fail('the AI-DLC package does not say which version it is');
  }

  const builtPlugins = [];
  for (const plugin of resolvedPlugins) {
    const directory = await host.packaged(plugin, {
      // What the build makes depends on the AI-DLC that builds it.
      variant: `${HARNESS}-${core.commit}`,
      build: async (checkout, { run, fail }) => {
        const name = await pluginName(checkout);
        if (!name) fail('it is no AI-DLC plugin: it has no .aidlc-plugin/plugin.json with a name');
        const named = path.join(path.dirname(checkout), 'plugin', name);
        const built = path.join(path.dirname(checkout), 'built');
        await mkdir(path.dirname(named), { mode: 0o700 });
        await rename(checkout, named);
        // Started beside the plugin and not in it: Bun runs what a
        // `bunfig.toml` of its working directory names, and no code of a
        // plugin is to run while packages are built.
        await run('bun', [tool('aidlc-plugin-build.ts'), named, HARNESS, built, '--json'], {
          cwd: path.dirname(checkout),
        });
        return built;
      },
    });
    builtPlugins.push({ directory, name: await pluginName(directory), source: plugin });
  }

  await host.run('bun', [
    tool('aidlc.ts'),
    'config',
    '--project-dir',
    project,
    '--from',
    packageDirectory,
    '--harness',
    HARNESS,
    // AI-DLC's own list of MCP servers is not added to the repository. The
    // servers of a native turn are the space's.
    '--mcp',
    'none',
    '--yes',
    '--json',
  ]);

  for (const { directory, name, source: plugin } of builtPlugins) {
    const { stdout } = await host.run('bun', [
      path.join(project, HARNESS_DIRECTORY, 'tools', 'aidlc-plugin.ts'),
      'sync',
      '--plugin-root',
      directory,
      '--harness-dir',
      HARNESS_DIRECTORY,
      '--project-dir',
      project,
      '--json',
    ]);
    // `sync` exits 0 also for a plugin it holds back, one whose base plugin is
    // missing for example. Its answer says which plugins it composed.
    let answer = null;
    try {
      answer = JSON.parse(stdout);
    } catch {
      // Not an answer; reported below.
    }
    if (!name || !answer?.data?.synced?.includes?.(name)) {
      const held = answer?.data?.held?.find?.((entry) => entry?.name === name);
      const why = held?.reason ?? answer?.message ?? 'its answer could not be read';
      host.fail(
        `AI-DLC did not compose the plugin ${plugin.repository}: ${String(why).slice(0, 500)}`,
      );
    }
  }

  return { version, sources: [core, ...resolvedPlugins] };
};
