import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  collectTaskDiff,
  hash,
  normalizeTask,
  planFiles,
  prepareTaskWorktree,
  readWorkspaceFile,
  safeTaskPath,
  writeJson,
  writeWorkspaceFile,
} from '../local-copilot/workspace.mjs';
import { createRunHistory } from '../local-copilot/history.mjs';
import { isolatedEnvironment } from '../copilot-agent-e2e.mjs';

const fixture = async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'copilot-task-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, 'source');
  const runDir = path.join(root, 'copilot-run');
  await mkdir(repository);
  await mkdir(runDir);
  const env = {
    ...isolatedEnvironment(),
    GIT_AUTHOR_NAME: 'Local fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Local fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repository,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git(['init', '-q']);
  await writeFile(path.join(repository, 'value.js'), 'export const value = 1;\n');
  git(['add', 'value.js']);
  git([
    'commit',
    '-qm',
    'Test fixture\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>',
  ]);
  return { root, repository, runDir, git };
};

test('a real task changes only its detached worktree and only after explicit file approval', async (t) => {
  const f = await fixture(t);
  const task = await prepareTaskWorktree(
    {
      repository: f.repository,
      title: 'Update value',
      prompt: 'Change value to two.',
      checks: 'none',
    },
    { id: randomUUID(), runDir: f.runDir },
  );
  const before = await readWorkspaceFile(task, 'value.js');
  await assert.rejects(
    writeWorkspaceFile(task, {
      filename: 'value.js',
      content: 'export const value = 2;\n',
      expectedSha256: before.sha256,
    }),
    /human-approved/,
  );
  const approved = { ...task, approvedFiles: ['value.js', 'new.js'], writeEnabled: true };
  await assert.rejects(
    writeWorkspaceFile(approved, {
      filename: 'value.js',
      content: 'wrong',
      expectedSha256: hash('old'),
    }),
    /changed since/,
  );
  await writeWorkspaceFile(approved, {
    filename: 'value.js',
    content: 'export const value = 2;\n',
    expectedSha256: before.sha256,
  });
  await writeWorkspaceFile(approved, {
    filename: 'new.js',
    content: 'export const added = true;\n',
    expectedSha256: null,
  });
  assert.equal(await readFile(path.join(f.repository, 'value.js'), 'utf8'), before.content);
  assert.equal(f.git(['status', '--porcelain']).trim(), '');
  assert.equal(f.git(['rev-parse', 'HEAD']).trim(), task.baseSha);
  const review = await collectTaskDiff(approved);
  assert.match(review.diff, /-export const value = 1/);
  assert.match(review.diff, /\+export const value = 2/);
  assert.match(review.diff, /new file mode/);
});

test('dynamic route paths remain literal through preparation, approval, edits and diff review', async (t) => {
  const f = await fixture(t);
  const routes = {
    'src/pages/[...id].astro': 'original page\n',
    'src/pages/[...id].md.ts': 'export const GET = () => "original";\n',
    'src/pages/i.astro': 'unrelated page\n',
  };
  await mkdir(path.join(f.repository, 'src/pages'), { recursive: true });
  for (const [filename, content] of Object.entries(routes))
    await writeFile(path.join(f.repository, filename), content);
  f.git(['add', 'src']);
  f.git([
    'commit',
    '-qm',
    'Route fixture\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>',
  ]);
  const task = await prepareTaskWorktree(
    {
      repository: f.repository,
      title: 'Update routes',
      prompt: 'Update the dynamic routes without changing the static route.',
      checks: 'none',
    },
    { id: randomUUID(), runDir: f.runDir },
  );
  const approvedFiles = planFiles(
    JSON.stringify({
      summary: 'Update the dynamic routes.',
      files: ['src/pages/[...id].astro', 'src/pages/[...id].md.ts', 'src/pages/[new].astro'],
    }),
  );
  const approved = { ...task, approvedFiles, writeEnabled: true };
  for (const filename of approvedFiles.slice(0, 2)) {
    const before = await readWorkspaceFile(task, filename);
    assert.equal(before.content, routes[filename]);
    await writeWorkspaceFile(approved, {
      filename,
      content: `${before.content}updated\n`,
      expectedSha256: before.sha256,
    });
  }
  await writeWorkspaceFile(approved, {
    filename: 'src/pages/[new].astro',
    content: 'new page\n',
    expectedSha256: null,
  });
  assert.equal(
    (await readWorkspaceFile(approved, 'src/pages/i.astro')).content,
    routes['src/pages/i.astro'],
  );
  for (const [filename, content] of Object.entries(routes))
    assert.equal(await readFile(path.join(f.repository, filename), 'utf8'), content);
  assert.equal(f.git(['status', '--porcelain']).trim(), '');
  const review = await collectTaskDiff(approved);
  assert.match(review.diff, /src\/pages\/\[\.\.\.id\]\.astro/);
  assert.match(review.diff, /src\/pages\/\[\.\.\.id\]\.md\.ts/);
  assert.match(review.diff, /src\/pages\/\[new\]\.astro/);
  assert.doesNotMatch(review.diff, /src\/pages\/i\.astro/);
});

test('unsupported tracked paths identify the file as a client error before preparing a worktree', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.repository, 'unsupported*.js'), 'fixture\n');
  f.git(['add', '--', 'unsupported*.js']);
  f.git([
    'commit',
    '-qm',
    'Unsupported path fixture\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>',
  ]);
  await assert.rejects(
    prepareTaskWorktree(
      {
        repository: f.repository,
        title: 'Invalid path',
        prompt: 'Do not start.',
        checks: 'none',
      },
      { id: randomUUID(), runDir: f.runDir },
    ),
    (error) => error.status === 400 && error.message.includes('"unsupported*.js"'),
  );
  await assert.rejects(readFile(path.join(f.runDir, 'worktree/value.js')), { code: 'ENOENT' });
});

test('dirty sources require explicit HEAD-only opt-in and keep all local edits unchanged', async (t) => {
  const f = await fixture(t);
  const baseSha = f.git(['rev-parse', 'HEAD']).trim();
  await writeFile(path.join(f.repository, 'value.js'), 'export const value = 2;\n');
  await writeFile(path.join(f.repository, 'staged-only.js'), 'staged addition\n');
  f.git(['add', 'value.js', 'staged-only.js']);
  await writeFile(path.join(f.repository, 'value.js'), 'export const value = 3;\n');
  await writeFile(path.join(f.repository, 'untracked.txt'), 'untracked work\n');
  const indexBefore = await readFile(path.join(f.repository, '.git/index'));
  const input = {
    repository: f.repository,
    title: 'Committed snapshot',
    prompt: 'Use committed code.',
    checks: 'none',
  };
  const run = { id: randomUUID(), runDir: f.runDir };
  await assert.rejects(
    prepareTaskWorktree(input, run),
    (error) => error.status === 400 && /Use committed HEAD only/.test(error.message),
  );
  const task = await prepareTaskWorktree({ ...input, useCommittedHead: true }, run);
  assert.equal(task.useCommittedHead, true);
  assert.equal(task.baseSha, baseSha);
  assert.deepEqual(task.sourceFiles, ['value.js']);
  assert.equal(
    await readFile(path.join(task.workspaceDir, 'value.js'), 'utf8'),
    'export const value = 1;\n',
  );
  for (const name of ['staged-only.js', 'untracked.txt'])
    await assert.rejects(readFile(path.join(task.workspaceDir, name)), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path.join(f.repository, '.git/index')), indexBefore);
  assert.equal(
    await readFile(path.join(f.repository, 'value.js'), 'utf8'),
    'export const value = 3;\n',
  );
  assert.equal(
    await readFile(path.join(f.repository, 'staged-only.js'), 'utf8'),
    'staged addition\n',
  );
  assert.equal(
    await readFile(path.join(f.repository, 'untracked.txt'), 'utf8'),
    'untracked work\n',
  );
  assert.equal(f.git(['show', ':value.js']), 'export const value = 2;\n');
  assert.equal(f.git(['rev-parse', 'HEAD']).trim(), baseSha);
  assert.equal(JSON.parse(await readFile(task.taskFile, 'utf8')).useCommittedHead, true);
});

test('HEAD-only selection is default-off and never enabled by truthy non-boolean input', () => {
  const input = { repository: '/tmp/repo', title: 'Task', prompt: 'Goal', checks: 'none' };
  assert.equal(normalizeTask(input).useCommittedHead, false);
  assert.equal(normalizeTask({ ...input, useCommittedHead: false }).useCommittedHead, false);
  for (const useCommittedHead of ['true', 'false', 1, null])
    assert.throws(() => normalizeTask({ ...input, useCommittedHead }));
});

test('workspace tools reject traversal, unapproved paths and symlinks', async (t) => {
  const f = await fixture(t);
  const task = await prepareTaskWorktree(
    {
      repository: f.repository,
      title: 'Safe edits',
      prompt: 'Update value.',
      checks: 'none',
    },
    { id: randomUUID(), runDir: f.runDir },
  );
  for (const name of [
    '../outside',
    '/tmp/outside',
    '.git/config',
    '.env',
    'x/../../y',
    'x/*',
    'src/[id]/../../outside',
    'src/[id]/.env.local',
    'src/[id]/node_modules/module.js',
  ])
    assert.throws(() => safeTaskPath(name));
  const outside = path.join(f.root, 'outside');
  await writeFile(outside, 'untouched');
  await symlink(outside, path.join(task.workspaceDir, 'link.js'));
  const approved = { ...task, approvedFiles: ['link.js'], writeEnabled: true };
  await assert.rejects(
    writeWorkspaceFile(approved, {
      filename: 'link.js',
      content: 'changed',
      expectedSha256: null,
    }),
  );
  assert.equal(await readFile(outside, 'utf8'), 'untouched');
  await assert.rejects(readWorkspaceFile(task, 'not-listed.js'), /outside/);
  await writeFile(path.join(task.workspaceDir, 'invalid.js'), Buffer.from([0xff]));
  await assert.rejects(
    readWorkspaceFile(
      {
        ...task,
        approvedFiles: ['invalid.js'],
      },
      'invalid.js',
    ),
  );
  await assert.rejects(
    writeWorkspaceFile(
      {
        ...task,
        approvedFiles: ['value.js'],
        writeEnabled: true,
      },
      { filename: 'value.js', content: 'x'.repeat(100_001), expectedSha256: null },
    ),
    /100 KB/,
  );
});

test('plans cannot approve hidden control paths or exceed the bounded file scope', () => {
  assert.deepEqual(planFiles('```json\n{"summary":"Fix value","files":["value.js"]}\n```'), [
    'value.js',
  ]);
  for (const files of [['../outside'], ['.git/config'], ['value.js', 'value.js'], []])
    assert.throws(() => planFiles(JSON.stringify({ summary: 'Plan', files })));
});

test('checkout filters in included configuration and lazy-fetch repositories are refused', async (t) => {
  for (const kind of ['included-filter', 'partial-clone']) {
    const f = await fixture(t);
    if (kind === 'included-filter') {
      const included = path.join(f.root, 'extra.gitconfig');
      await writeFile(included, '[filter "custom"]\nsmudge = echo not-allowed\n');
      f.git(['config', 'include.path', included]);
    } else {
      f.git(['config', 'remote.origin.promisor', 'true']);
    }
    await assert.rejects(
      prepareTaskWorktree(
        {
          repository: f.repository,
          title: 'Refused',
          prompt: 'Do not execute.',
          checks: 'none',
        },
        { id: randomUUID(), runDir: f.runDir },
      ),
      /Checkout filters/,
    );
  }
});

test('filter commands are refused before checking whether a source checkout is clean', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.repository, '.gitattributes'), 'value.js filter=fixture\n');
  f.git(['add', '.gitattributes']);
  f.git([
    'commit',
    '-qm',
    'Filter fixture\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>',
  ]);
  const marker = path.join(f.root, 'filter-was-run');
  f.git(['config', 'filter.fixture.clean', `tee ${marker}`]);
  await writeFile(path.join(f.repository, 'value.js'), 'changed source\n');
  await assert.rejects(
    prepareTaskWorktree(
      {
        repository: f.repository,
        title: 'Refused',
        prompt: 'Do not execute.',
        checks: 'none',
      },
      { id: randomUUID(), runDir: f.runDir },
    ),
    /Checkout filters/,
  );
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('history preserves parked runs but never automatically resumes interrupted work', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'copilot-history-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const history = createRunHistory(directory);
  const runDir = path.join(directory, 'copilot-fixture');
  await mkdir(runDir);
  const id = randomUUID();
  const taskFile = path.join(runDir, 'task.json');
  const localTask = { taskFile, workspaceDir: path.join(runDir, 'worktree') };
  await writeJson(taskFile, { ...localTask, runId: id, writeEnabled: true });
  const run = {
    id,
    runDir,
    localTask,
    phase: 'waiting',
    startedAt: new Date().toISOString(),
    results: {},
    cliVersion: 'pinned',
  };
  await history.save(run, { runId: id, phase: 'waiting', outputs: [] });
  const [parked] = await history.load({ DYNAMODB_LOCAL_ENDPOINT: 'http://127.0.0.1:9999' });
  assert.equal(parked.phase, 'waiting');
  assert.equal(parked.env.DYNAMODB_LOCAL_ENDPOINT, 'http://127.0.0.1:9999');
  assert.equal(JSON.parse(await readFile(taskFile, 'utf8')).writeEnabled, false);
  await history.save({ ...run, phase: 'resuming' }, { runId: id, phase: 'resuming' });
  const [interrupted] = await history.load({});
  assert.equal(interrupted.phase, 'interrupted');
  assert.match(interrupted.error, /Nothing resumed automatically/);
});
