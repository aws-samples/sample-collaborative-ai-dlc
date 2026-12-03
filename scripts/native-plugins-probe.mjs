// Image check of the AI-DLC plugins of a native intent
// (docs/development/native-execution-plan.md, PR 8, D124). It runs in a
// container of the runtime image and installs AI-DLC with the code of that
// image, through the real adapter and the real host, inside the workspace
// scope and its sandbox:
//
//   1 AI-DLC from upstream, without a plugin
//   2 two plugin repositories at a Git server in the container: the plugin
//     AI-DLC ships, and one made with AI-DLC's own tool for a new plugin
//   3 AI-DLC with both plugins for a second intent: fetched through the
//     engine's credential path, built, composed, and judged by AI-DLC's doctor
//   4 the same for a third intent, which has to come from the cache alone
//   5 a plugin whose base plugin is not there: AI-DLC holds it back and exits
//     0, and the install has to fail with AI-DLC's reason
//
// It is not part of the image tests: it needs Bun and three hosts outside the
// container, github.com twice (AI-DLC's source, and a clone for the bundled
// plugin) and registry.npmjs.org. The credential broker and the provider's
// URL of a plugin are replaced, as in the workspace scope fixture.
//
// From the repository root, with an image built from this checkout:
//   docker run --rm --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
//     --tmpfs /mnt/aidlc:rw,exec,uid=1000,gid=1000,mode=0700 \
//     --volume "$PWD/scripts/native-plugins-probe.mjs:/probe/plugins.mjs:ro" \
//     --volume "$PWD/lambda/agentcore/test/git-http-server.js:/opt/agentcore/test/git-http-server.js:ro" \
//     --entrypoint node <image> /probe/plugins.mjs
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runtime = process.env.PROBE_RUNTIME_DIR || '/opt/agentcore';
const { installMethodology } = await import(`${runtime}/native-install.js`);
const { ensureNativeWorkspace } = await import(`${runtime}/native-workspace.js`);
const { withWorkspaceScope } = await import(`${runtime}/sandbox/workspace-scope.js`);
const { runGitCommand } = await import(`${runtime}/git-runner.js`);
const { withGitCredential } = await import(`${runtime}/git-auth.js`);
const { captureChild } = await import(`${runtime}/cli/spawn.js`);
const { cleanGitEnv, startGitServer } = await import(`${runtime}/test/git-http-server.js`);

const say = (title, value) => console.log(`${title}: ${JSON.stringify(value)}`);
let failed = false;
const expect = (title, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAILED'} ${title}`);
  if (!ok) failed = true;
};
const git = (args, cwd) => {
  const result = spawnSync('git', args, { cwd, env: cleanGitEnv, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const token = ['plugins', 'probe', 'token'].join('-');
const served = await mkdtemp(join(tmpdir(), 'plugins-served-'));
const publish = async (name, from, tag) => {
  const work = join(served, 'work', name);
  await mkdir(join(served, 'work'), { recursive: true });
  await cp(from, work, { recursive: true });
  git(['init', '-q', '-b', 'main'], work);
  git(['add', '-A'], work);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'first'], work);
  if (tag) git(['tag', tag], work);
  const bare = join(served, 'acme', `${name}.git`);
  await mkdir(join(served, 'acme'), { recursive: true });
  git(['clone', '-q', '--bare', work, bare]);
  return git(['rev-parse', 'HEAD'], work);
};

const projectId = 'plugins-probe';
const rowOf = (intentId, settings) => ({
  projectId,
  intentId,
  executionId: intentId,
  engine: 'native',
  nativeWorkspace: { repos: [] },
  nativeMethodology: { id: 'aidlc', settings },
});
const storeOf = (row) => ({
  recordNativeInstall: async ({ install }) => {
    row.nativeInstall = install;
  },
});
const prepared = async (intentId) => {
  const ids = { projectId, intentId };
  const workspace = await ensureNativeWorkspace(ids);
  const project = join(workspace, 'acme', 'app');
  await mkdir(project, { recursive: true });
  const init = await withWorkspaceScope(ids, () =>
    runGitCommand('git', ['init', '--quiet'], { cwd: project, captureOutput: true }),
  );
  if (init.exitCode !== 0) throw new Error('git init failed');
  return { ids, workspace, project };
};
let server;
const install = (target, row, verbs = []) =>
  withWorkspaceScope(target.ids, () =>
    installMethodology(
      {
        meta: row,
        projectId,
        executionId: row.executionId,
        workspace: target.workspace,
        project: target.project,
      },
      {
        store: storeOf(row),
        git: (command, args, options) => {
          verbs.push(args[0]);
          return runGitCommand(
            command,
            args.map((arg) =>
              arg.startsWith('https://github.com/acme/')
                ? `${server.url}/acme/${arg.slice('https://github.com/acme/'.length)}`
                : arg,
            ),
            options,
          );
        },
        withGitCredential: (context, operation) =>
          withGitCredential(
            { ...context, remoteUrl: `${server.url}/${context.repository}.git` },
            operation,
            { broker: async () => ({ username: 'x-access-token', password: token }) },
          ),
      },
    ),
  );

try {
  console.log('== 1 AI-DLC without a plugin');
  const first = await prepared('one');
  const started = Date.now();
  const plain = await install(first, rowOf('one', null));
  say('result', plain);
  say('milliseconds', Date.now() - started);
  expect('AI-DLC is installed', plain.install?.sources?.length === 1);

  console.log('== 2 two plugin repositories');
  // The plugin AI-DLC ships, as a repository of its own, and one made with
  // AI-DLC's own tool for a new plugin.
  const tools = join(first.project, '.claude', 'tools');
  const made = join(served, 'made', 'house-rules');
  await mkdir(join(served, 'made'), { recursive: true });
  const create = spawnSync('bun', [join(tools, 'aidlc-plugin-create.ts'), 'house-rules', made], {
    encoding: 'utf8',
  });
  say('create exit code', create.status);
  if (create.status !== 0) say('create said', (create.stdout + create.stderr).slice(-600));
  // The plugin AI-DLC ships lies in its source, which the install does not
  // keep: a clone of the installed release has it.
  const upstream = join(served, 'upstream');
  git([
    'clone',
    '--quiet',
    '--depth=1',
    '--branch',
    `v${plain.install.version}`,
    plain.install.sources[0].repository,
    upstream,
  ]);
  const commits = {
    'test-pro': await publish('test-pro', join(upstream, 'plugins', 'test-pro'), 'v0.1.1'),
    'house-rules': await publish('house-rules', made, null),
  };
  say('commits', commits);
  server = await startGitServer(served, `x-access-token:${token}`);

  console.log('== 3 AI-DLC with both plugins, for a second intent');
  const second = await prepared('two');
  const row = rowOf('two', {
    ref: '',
    plugins: [
      { provider: 'github', repository: 'acme/test-pro', ref: '' },
      { provider: 'github', repository: 'acme/house-rules', ref: 'main' },
    ],
  });
  const verbs = [];
  const startedTwo = Date.now();
  const composed = await install(second, row, verbs);
  say('result', composed);
  say('milliseconds', Date.now() - startedTwo);
  say('Git of the install', verbs);
  expect(
    'the install names AI-DLC and both plugins, each at its commit',
    composed.install?.sources?.length === 3 &&
      composed.install.sources[1].commit === commits['test-pro'] &&
      composed.install.sources[1].ref === 'refs/tags/v0.1.1' &&
      composed.install.sources[2].commit === commits['house-rules'] &&
      composed.install.sources[2].ref === 'refs/heads/main',
  );
  const data = join(second.project, '.claude', 'tools', 'data');
  const records = (await readdir(data)).filter((name) => name.startsWith('plugin-compose-'));
  say('compose records', records);
  expect(
    'both plugins are composed into the project',
    records.includes('plugin-compose-test-pro.json') &&
      records.includes('plugin-compose-house-rules.json'),
  );
  const cache = join('/mnt/aidlc/spaces', projectId, 'aidlc-cache');
  const cached = {};
  for (const commit of await readdir(cache)) cached[commit] = await readdir(join(cache, commit));
  say('cache of the space', cached);
  const doctor = await withWorkspaceScope(second.ids, () => {
    return captureChild({
      command: 'bun',
      args: [
        join(second.project, '.claude/tools/aidlc.ts'),
        'doctor',
        '--project-dir',
        second.project,
        '--json',
      ],
      cwd: second.workspace,
      captureStderr: true,
    });
  });
  const verdict = JSON.parse(doctor.stdout || '{}');
  say('doctor', { exitCode: doctor.exitCode, message: verdict.message });
  expect("AI-DLC's doctor reports no failure", doctor.exitCode === 0 && verdict.ok === true);

  console.log('== 4 the same again for a third intent');
  const third = await prepared('three');
  const again = [];
  const startedThree = Date.now();
  const cachedInstall = await install(third, rowOf('three', row.nativeMethodology.settings), again);
  say('milliseconds', Date.now() - startedThree);
  say('Git of the install', again);
  expect('it is installed', cachedInstall.install?.sources?.length === 3);
  expect('every package comes from the cache: nothing is fetched', !again.includes('fetch'));

  console.log('== 5 a plugin whose base plugin is not there');
  // AI-DLC holds such a plugin back and exits 0 all the same.
  const dependent = join(served, 'made', 'dependent');
  spawnSync('bun', [join(tools, 'aidlc-plugin-create.ts'), 'dependent', dependent], {
    encoding: 'utf8',
  });
  const manifestFile = join(dependent, '.aidlc-plugin', 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.dependencies = ['core', 'missing-base'];
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  // The server serves what is below `served`, so a repository made now is there.
  await publish('dependent', dependent, null);
  const fourth = await prepared('four');
  const heldRow = rowOf('four', {
    ref: '',
    plugins: [{ provider: 'github', repository: 'acme/dependent', ref: 'main' }],
  });
  const held = await install(fourth, heldRow);
  say('result', held);
  expect(
    "the install fails and names the plugin and AI-DLC's reason",
    held.ok === false &&
      held.reason === 'native_methodology_install_failed' &&
      /acme\/dependent/.test(held.detail ?? ''),
  );
  expect('nothing is recorded', heldRow.nativeInstall === undefined);
} catch (error) {
  failed = true;
  console.log(`FAILED ${error.code ?? error.name}: ${error.message}`);
} finally {
  await server?.close();
  await rm(served, { recursive: true, force: true });
}
console.log(failed ? 'PROBE FAILED' : 'PROBE PASSED');
process.exit(failed ? 1 : 0);
