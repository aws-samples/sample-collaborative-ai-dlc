import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { isolatedEnvironment } from '../copilot-agent-e2e.mjs';

const exec = promisify(execFile);
const MAX_FILE_BYTES = 100_000;
const MAX_DIFF_BYTES = 250_000;
export const TEST_IMAGE = 'node:24.22.3-trixie-slim';
export const hash = (value) => createHash('sha256').update(value).digest('hex');
const gitEnvironment = () => ({
  ...isolatedEnvironment(),
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
});
const git = async (cwd, args, diffExit = false) => {
  try {
    const { stdout } = await exec(
      'git',
      [
        '--no-pager',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'submodule.recurse=false',
        ...args,
      ],
      { cwd, env: gitEnvironment(), timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
    );
    return stdout;
  } catch (error) {
    if (diffExit && error.code === 1) return error.stdout;
    throw error;
  }
};

export const writeJson = async (filename, value) => {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, filename);
};

export const safeTaskPath = (value) => {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 200 ||
    !/^[A-Za-z0-9_./[\]-]+$/.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part === '.git' ||
          part.startsWith('.env') ||
          part === 'node_modules',
      )
  )
    throw Object.assign(
      new Error(
        `Only ordinary relative source-file paths are supported${typeof value === 'string' ? `: ${JSON.stringify(value.slice(0, 200))}` : ''}`,
      ),
      { status: 400 },
    );
  return value;
};

export const normalizeTask = (input) => {
  if (
    !input ||
    typeof input.repository !== 'string' ||
    !path.isAbsolute(input.repository) ||
    typeof input.title !== 'string' ||
    !input.title.trim() ||
    input.title.length > 200 ||
    typeof input.prompt !== 'string' ||
    !input.prompt.trim() ||
    input.prompt.length > 4000 ||
    !['node-test', 'none'].includes(input.checks) ||
    (input.useCommittedHead !== undefined && typeof input.useCommittedHead !== 'boolean') ||
    Object.keys(input).some(
      (key) => !['repository', 'title', 'prompt', 'checks', 'useCommittedHead'].includes(key),
    )
  )
    throw new Error(
      'Provide an absolute repository path, title, goal, and supported check selection',
    );
  return {
    repository: input.repository,
    title: input.title.trim(),
    prompt: input.prompt.trim(),
    checks: input.checks,
    useCommittedHead: input.useCommittedHead ?? false,
  };
};

export const prepareTaskWorktree = async (input, run) => {
  const task = normalizeTask(input);
  const repository = await realpath(task.repository);
  const root = (await git(repository, ['rev-parse', '--show-toplevel'])).trim();
  if ((await realpath(root)) !== repository)
    throw new Error('Select the repository root, not a subdirectory');
  const config = await git(repository, ['config', '--includes', '--list']);
  if (
    /^filter\..*\.(process|smudge|clean)=/im.test(config) ||
    /^(extensions\.partialclone|remote\..*\.promisor)=/im.test(config) ||
    /^includeif\./im.test(config)
  )
    throw new Error(
      'Checkout filters, conditional Git configuration, and partial clones are not supported',
    );
  if (
    !task.useCommittedHead &&
    (
      await git(repository, [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignore-submodules=all',
      ])
    ).trim()
  )
    throw Object.assign(
      new Error(
        'This checkout has uncommitted changes. Select a clean checkout or explicitly choose "Use committed HEAD only". Local edits will remain untouched and will not be copied into the task.',
      ),
      { status: 400 },
    );
  const baseSha = (await git(repository, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  const entries = (await git(repository, ['ls-tree', '-r', '-z', '--full-tree', baseSha]))
    .split('\0')
    .filter(Boolean);
  if (!entries.length || entries.length > 1000)
    throw new Error('Use a repository with 1-1000 tracked files for this bounded local milestone');
  if (entries.some((entry) => /^(120000|160000) /.test(entry)))
    throw new Error('Symlinked files and submodules are not supported by the local runner');
  const sourceFiles = entries.map((entry) => safeTaskPath(entry.slice(entry.indexOf('\t') + 1)));
  let testImage = null;
  if (task.checks === 'node-test') {
    try {
      await exec('docker', ['image', 'inspect', TEST_IMAGE]);
    } catch (error) {
      if (!String(error.stderr).includes('No such image')) throw error;
      await exec('docker', ['pull', TEST_IMAGE], { timeout: 180_000, maxBuffer: 1024 * 1024 });
    }
    testImage = (
      await exec('docker', ['image', 'inspect', TEST_IMAGE, '--format', '{{.Id}}'])
    ).stdout.trim();
  }
  const workspaceDir = path.join(run.runDir, 'worktree');
  await git(repository, ['worktree', 'add', '--detach', workspaceDir, baseSha]);
  const manifest = {
    ...task,
    repository,
    baseSha,
    workspaceDir,
    sourceFiles,
    runId: run.id,
    approvedFiles: null,
    planHash: null,
    writeEnabled: false,
    testImage,
  };
  const taskFile = path.join(run.runDir, 'task.json');
  await writeJson(taskFile, manifest);
  return { ...manifest, taskFile };
};

export const planFiles = (content) => {
  const text = String(content).trim();
  const body = text.startsWith('```json\n') && text.endsWith('\n```') ? text.slice(8, -4) : text;
  const plan = JSON.parse(body);
  if (
    !plan ||
    typeof plan.summary !== 'string' ||
    !plan.summary.trim() ||
    !Array.isArray(plan.files) ||
    plan.files.length < 1 ||
    plan.files.length > 10 ||
    new Set(plan.files).size !== plan.files.length
  )
    throw new Error('The plan must contain a summary and 1-10 unique source-file paths');
  return plan.files.map(safeTaskPath);
};

const resolveFile = async (manifest, filename, createParents = false) => {
  safeTaskPath(filename);
  const root = await realpath(manifest.workspaceDir);
  const segments = filename.split('/');
  let directory = root;
  for (const segment of segments.slice(0, -1)) {
    directory = path.join(directory, segment);
    if (createParents)
      await mkdir(directory, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('Task paths may not pass through symbolic links');
  }
  return path.join(directory, segments.at(-1));
};

export const readWorkspaceFile = async (manifest, filename) => {
  if (![...manifest.sourceFiles, ...(manifest.approvedFiles ?? [])].includes(filename))
    throw new Error("The file is outside this task's source and approved-file lists");
  const target = await resolveFile(manifest, filename);
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES)
      throw new Error('Only regular text files up to 100 KB can be read');
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await file.readFile(),
    );
    if (content.includes('\0')) throw new Error('Binary files are not supported');
    return { path: filename, content, sha256: hash(content) };
  } finally {
    await file.close();
  }
};

export const writeWorkspaceFile = async (manifest, { filename, content, expectedSha256 }) => {
  if (!manifest.writeEnabled || !manifest.approvedFiles?.includes(filename))
    throw new Error('The human-approved plan does not permit this write');
  if (
    typeof content !== 'string' ||
    Buffer.byteLength(content) > MAX_FILE_BYTES ||
    content.includes('\0')
  )
    throw new Error('Writes must be UTF-8 text no larger than 100 KB');
  const target = await resolveFile(manifest, filename, true);
  let previous = null;
  try {
    previous = await readWorkspaceFile(manifest, filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if ((previous?.sha256 ?? null) !== expectedSha256)
    throw new Error('File changed since it was read. Read it again before writing.');
  const flags =
    constants.O_WRONLY |
    constants.O_NOFOLLOW |
    (previous ? constants.O_TRUNC : constants.O_CREAT | constants.O_EXCL);
  const file = await open(target, flags, 0o600);
  try {
    await file.writeFile(content, 'utf8');
  } finally {
    await file.close();
  }
  return { path: filename, sha256: hash(content), bytes: Buffer.byteLength(content) };
};

export const collectTaskDiff = async (manifest) => {
  const changed = (
    await git(manifest.workspaceDir, ['diff', '--name-only', '-z', manifest.baseSha, '--'])
  )
    .split('\0')
    .filter(Boolean);
  const untracked = (
    await git(manifest.workspaceDir, ['ls-files', '--others', '--exclude-standard', '-z'])
  )
    .split('\0')
    .filter(Boolean);
  for (const file of [...changed, ...untracked]) {
    if (!manifest.approvedFiles?.includes(file))
      throw new Error(`A file outside the approved plan changed: ${file}`);
  }
  let diff = await git(manifest.workspaceDir, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    manifest.baseSha,
    '--',
  ]);
  for (const file of manifest.approvedFiles ?? []) {
    if (manifest.sourceFiles.includes(file)) continue;
    let added;
    try {
      added = await readWorkspaceFile(manifest, file);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (added)
      diff += await git(
        manifest.workspaceDir,
        ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', file],
        true,
      );
  }
  if (Buffer.byteLength(diff) > MAX_DIFF_BYTES)
    throw new Error(
      'The diff exceeds the 250 KB local review limit; inspect the retained worktree',
    );
  return { baseSha: manifest.baseSha, workspaceDir: manifest.workspaceDir, diff };
};

export const runTaskChecks = async (manifest, signal) => {
  if (manifest.checks === 'none')
    return { status: 'not_run', command: null, output: 'Checks were not requested.' };
  const name = `aidlc-copilot-check-${manifest.runId}`;
  if (!/^sha256:[a-f0-9]{64}$/.test(manifest.testImage ?? ''))
    throw new Error('The task has no pinned local test image');
  await exec('docker', ['image', 'inspect', manifest.testImage]);
  const args = [
    'run',
    '--rm',
    '--name',
    name,
    '--label',
    `aidlc.local-check=${manifest.runId}`,
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--cpus',
    '1',
    '--memory',
    '256m',
    '--user',
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '--mount',
    `type=bind,source=${manifest.workspaceDir},target=/workspace,readonly`,
    '--workdir',
    '/workspace',
    manifest.testImage,
    'node',
    '--test',
    '--test-reporter=tap',
  ];
  if (signal.aborted) throw new Error('Task checks were cancelled');
  let output = '';
  let timedOut = false;
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => {
    child.kill('SIGTERM');
    void exec('docker', ['rm', '--force', name]).catch((error) => {
      if (!String(error.stderr).includes('No such container'))
        console.error('Could not stop task checks:', error.message);
    });
  };
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, 60_000);
  const capture = (chunk) => {
    output += chunk;
    if (Buffer.byteLength(output) > MAX_DIFF_BYTES) {
      timedOut = true;
      stop();
      output = output.slice(0, MAX_DIFF_BYTES);
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (signal.aborted) throw new Error('Task checks were cancelled');
    const count = Number(output.match(/^# tests (\d+)$/m)?.[1] ?? 0);
    return {
      command: 'node --test --test-reporter=tap',
      exitCode,
      output,
      status: timedOut
        ? 'timed_out'
        : exitCode !== 0
          ? 'failed'
          : count > 0
            ? 'passed'
            : 'no_tests',
      tests: count,
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    if (timedOut || signal.aborted) {
      await exec('docker', ['rm', '--force', name]).catch((error) => {
        if (!String(error.stderr).includes('No such container')) throw error;
      });
    }
  }
};
