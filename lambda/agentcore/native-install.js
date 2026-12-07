// native-install — the host's part of installing a methodology into the
// workspace of a native intent (docs/development/native-execution-plan.md, D83
// and D86).
//
// The host knows no methodology. It reads which one the intent was started
// with, and hands that methodology's adapter three operations:
//
//   - `resolve` turns a repository and a ref into a commit.
//   - `packaged` gives the directory of a package of that commit: from the
//     cache of the space, or fetched and built now and put into the cache.
//   - `run` starts a command in the workspace.
//
// The adapter says what is fetched, what is run and what the version is. What
// the operations keep is the platform's:
//
//   - A methodology's code comes from outside the platform. Every process
//     started here runs in the intent's workspace scope and is sandboxed as a
//     turn is. The one exception is Git that holds a credential, which runs no
//     code of what it fetches.
//   - A repository of a provider is fetched with a credential of the broker,
//     which gives one only for a repository the intent's setting names. A
//     public URL is fetched without one, from inside the sandbox, so the
//     sandbox's network rules decide which hosts it reaches.
//   - A package is shared by every intent of a space, so nothing an intent can
//     have written takes part in building one: Git reads no configuration but
//     that of a directory made here, every process gets a home directory of
//     its own and may write one directory beside the workspace, and the cache
//     is outside every workspace.
//   - Fetching and building happen on the runtime's own disk. The workspace
//     storage answers every small file in milliseconds, and a build writes
//     thousands (T50 of the plan).

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildCloneUrl } from '../shared/git-providers.js';
import { AIDLC_METHODOLOGY, parseCapturedNativeMethodology } from '../shared/native-methodology.js';
import { GIT_OBJECT_ID, NATIVE_INSTALL_LIMITS } from '../shared/v2-process-store.js';
import { installAidlc } from './aidlc-adapter.js';
import { captureChild } from './cli/spawn.js';
import { withGitCredential as defaultWithGitCredential } from './git-auth.js';
import { runGitCommand } from './git-runner.js';
import { ensureNativeCache, NATIVE_WORKSPACE_ROOT } from './native-workspace.js';
import { currentSandbox, withSandbox } from './sandbox/launcher.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'native-install' } });

// Why an install ends without success. The names carry no methodology: the
// host reports them for whichever one the intent runs.
export const INSTALL_REASONS = Object.freeze({
  // The intent has no methodology setting, or one that does not pass the rules.
  setting: 'native_methodology_setting_invalid',
  // A repository could not be asked or fetched.
  unreachable: 'native_methodology_source_unreachable',
  // The repository answered, and what it holds cannot be used: no such ref, a
  // packaging step that failed, a package that is not a plain tree.
  invalid: 'native_methodology_source_invalid',
  // A step in the workspace failed.
  failed: 'native_methodology_install_failed',
  record: 'native_methodology_record_failed',
});

const GIT_TIMEOUT_MS = 5 * 60 * 1000;
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
const DETAIL_LINES = 20;
const DETAIL_CHARACTERS = 2000;
// A package is copied into the cache and into every workspace that uses it.
const MAX_PACKAGE_FILES = 20_000;
const MAX_PACKAGE_BYTES = 500 * 1024 * 1024;
const VARIANT = /^[a-z0-9][a-z0-9-]{0,127}$/;

// AI-DLC is the only methodology (shared/native-methodology.js). A second one
// adds its adapter here.
const adapterOf = (id) => (id === AIDLC_METHODOLOGY ? installAidlc : null);

// What a methodology calls its version, within what the record of an install
// takes (the process store).
const isVersion = (version) =>
  typeof version === 'string' &&
  version !== '' &&
  version.length <= NATIVE_INSTALL_LIMITS.versionLength &&
  !NATIVE_INSTALL_LIMITS.controlCharacter.test(version);

const refusal = (reason, detail) => Object.assign(new Error(detail), { installReason: reason });
const failure = (reason, detail) => ({ ok: false, reason, ...(detail ? { detail } : {}) });

// The remote of a source: the provider's URL of a repository, or the public
// URL the setting names. Neither carries a credential.
const urlOf = ({ provider, repository }) =>
  provider ? buildCloneUrl(provider, repository, '') : repository;

// The end of what a process printed, as text for a member to read: without
// colour codes and control characters, and short.
const COLOUR_CODE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const lastLines = (text) =>
  String(text ?? '')
    .replace(COLOUR_CODE, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\p{Cc}/gu, ' ').trimEnd())
    .filter(Boolean)
    .slice(-DETAIL_LINES)
    .join('\n')
    .slice(-DETAIL_CHARACTERS);

// A resolved source in the words of a detail: the repository, the ref that
// was taken for it, and the start of its commit. A setting without a ref
// leaves the choice to the methodology, so only this says which version a
// package was built from.
const COMMIT_CHARACTERS = 8;
const sourceName = ({ repository, ref, commit }) => {
  const short = commit.slice(0, COMMIT_CHARACTERS);
  return `${repository} at ${ref ? `${ref} (${short})` : short}`;
};

const isInside = (directory, target) => {
  const relative = path.relative(directory, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

// Copy a tree that holds regular files and directories and nothing else. A
// package is written by code from outside the platform, and the runtime, which
// sees the whole storage, copies it: a link in it would be followed to
// wherever it points. So a link, a device or a socket refuses the whole tree.
const copyTree = async (from, to, budget = { files: 0, bytes: 0 }) => {
  await mkdir(to, { mode: 0o700 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await copyTree(source, target, budget);
    } else if (entry.isFile()) {
      budget.files += 1;
      budget.bytes += (await lstat(source)).size;
      if (budget.files > MAX_PACKAGE_FILES || budget.bytes > MAX_PACKAGE_BYTES) {
        throw refusal(INSTALL_REASONS.invalid, 'the package is larger than a package may be');
      }
      await copyFile(source, target, constants.COPYFILE_EXCL);
    } else {
      throw refusal(
        INSTALL_REASONS.invalid,
        'the package holds something that is neither a file nor a directory',
      );
    }
  }
};

const isDirectory = async (directory) =>
  (await lstat(directory).catch(() => null))?.isDirectory() === true;

// The refs a remote lists, by name. For an annotated tag the remote lists the
// tag and, under `<name>^{}`, the commit it stands for; the commit is kept.
const listedRefs = (output) => {
  const refs = new Map();
  for (const line of output.split('\n')) {
    const [id, name] = line.split('\t');
    if (!name || !GIT_OBJECT_ID.test(id)) continue;
    if (name.endsWith('^{}')) refs.set(name.slice(0, -3), id);
    else if (!refs.has(name)) refs.set(name, id);
  }
  return refs;
};

const TAG_OR_BRANCH = /^refs\/(?:tags|heads)\//;

// The branch a remote calls its default: the one its HEAD points to, which
// `ls-remote --symref` says in a line of its own. A remote that does not say
// which branch that is still lists HEAD itself.
const defaultBranchOf = (output, refs) => {
  const branch = /^ref: (\S+)\tHEAD$/m.exec(output)?.[1];
  if (branch && refs.has(branch)) return branch;
  return refs.has('HEAD') ? 'HEAD' : null;
};

// The sandbox of one process of the install. The policy of the invocation
// stays, with one change: of all the paths it lets a process write, the
// process gets none, and the one directory made for it instead. The launcher
// adds the workspace and a temporary directory of the process's own.
//
// So a step cannot reach what the next one reads: not the package another
// step was given, not the build of another source, and nothing above the
// directories of the run, where a tool looks for settings on its way up.
const withOnlyWritable = (sandbox, directory) => ({
  ...sandbox,
  settings: {
    ...sandbox.settings,
    filesystem: { ...sandbox.settings?.filesystem, disabled: false, allowWrite: [directory] },
  },
});

// Every level from a directory down to a path in it is a real directory. A
// build may leave a link in the place of one, and the runtime would follow it.
const realDirectoriesDownTo = async (directory, target) => {
  let level = directory;
  for (const name of path.relative(directory, target).split(path.sep)) {
    level = path.join(level, name);
    if (!(await isDirectory(level))) return false;
  }
  return true;
};

const createHost = ({
  ids: { projectId, executionId },
  workspace,
  runDirectory,
  cacheDirectory,
  git,
  withGitCredential,
  capture,
}) => {
  const resolved = new Set();
  let serial = 0;
  const privateDirectory = async (name) => {
    serial += 1;
    const directory = path.join(runDirectory, `${name}-${serial}`);
    await mkdir(directory, { mode: 0o700 });
    return directory;
  };

  // Git for a source runs in a directory made here, and looks for a repository
  // no further up. So the only configuration it reads is the one its own
  // `git init` wrote: not the system's, not the user's, and none that a process
  // of an intent could have left on the way to the directory.
  const gitOptions = ({ cwd, home }) => ({
    cwd,
    captureOutput: true,
    timeoutMs: GIT_TIMEOUT_MS,
    env: {
      HOME: home,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: path.dirname(cwd),
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    },
  });

  // Git that talks to the remote of a source: with the broker's credential for
  // a repository of a provider, without one for a public URL.
  const remoteGit = async (source, args, at) => {
    const options = gitOptions(at);
    if (!source.provider) {
      const protocol = new URL(urlOf(source)).protocol.slice(0, -1);
      return git('git', args, {
        ...options,
        env: { ...options.env, GIT_ALLOW_PROTOCOL: protocol },
      });
    }
    try {
      return await withGitCredential(
        {
          executionId,
          projectId,
          provider: source.provider,
          repository: source.repository,
          requiredAccess: 'read',
          purpose: 'methodology',
        },
        ({ env }) => git('git', args, { ...options, env: { ...options.env, ...env } }),
      );
    } catch (error) {
      return {
        code: null,
        stdout: '',
        stderr: '',
        refused: error.code ?? 'credential_unavailable',
      };
    }
  };

  const unreachable = (source, result) => {
    logger.warn('a methodology source did not answer', {
      provider: source.provider ?? null,
      refused: result.refused ?? null,
      timedOut: result.timedOut ?? false,
      // The remote's URL carries no credential: a helper supplies it.
      detail: result.stderr?.trim().split('\n').at(-1),
    });
    const why = result.refused
      ? `the space has no connection that may read it (${result.refused})`
      : result.timedOut
        ? 'it did not answer in time'
        : lastLines(result.stderr).split('\n').at(-1) || 'it did not answer';
    return refusal(INSTALL_REASONS.unreachable, `${source.repository}: ${why}`);
  };

  // A directory of the host's own for the Git of one source, with a home
  // directory beside it. Git may write there and nowhere else.
  const sourceDirectory = async () => {
    const directory = await privateDirectory('source');
    const at = { cwd: path.join(directory, 'checkout'), home: path.join(directory, 'home') };
    await mkdir(at.cwd, { mode: 0o700 });
    await mkdir(at.home, { mode: 0o700 });
    const sandbox = withOnlyWritable(currentSandbox(), directory);
    return {
      directory,
      checkout: at.cwd,
      local: (args) => withSandbox(sandbox, () => git('git', args, gitOptions(at))),
      remote: (source, args) => withSandbox(sandbox, () => remoteGit(source, args, at)),
    };
  };

  const resolve = async (source, { defaultRef } = {}) => {
    const identity = {
      ...(source.provider ? { provider: source.provider } : {}),
      repository: source.repository,
    };
    const keep = (answer) => {
      resolved.add(answer);
      return answer;
    };
    // A full object id names a commit, and no remote is asked for it. Whether
    // the remote gives it shows when it is fetched. A commit whose package is
    // in the cache is not fetched again, so the space installs what it has
    // fetched before, also from a repository it can no longer read (D120).
    if (GIT_OBJECT_ID.test(source.ref)) {
      return keep({ ...identity, ref: null, commit: source.ref });
    }

    const { directory, remote } = await sourceDirectory();
    try {
      // A pattern is held against the end of a ref's name, and the commit of
      // an annotated tag is listed under a name of its own. Without a ref the
      // remote lists what a default is picked from: its tags, its branches,
      // and which branch is its default.
      const listed = await remote(
        source,
        source.ref
          ? ['ls-remote', urlOf(source), source.ref, `${source.ref}^{}`]
          : ['ls-remote', '--symref', urlOf(source), 'HEAD', 'refs/tags/*', 'refs/heads/*'],
      );
      if (listed.code !== 0) throw unreachable(source, listed);
      const refs = listedRefs(listed.stdout);
      // A named ref means what Git takes it for: the ref of exactly that name,
      // then a tag, then a branch. Without a ref it is what the methodology
      // picks from the tags and branches, and the default branch where it
      // picks none.
      const name = source.ref
        ? [source.ref, `refs/tags/${source.ref}`, `refs/heads/${source.ref}`].find((candidate) =>
            refs.has(candidate),
          )
        : (defaultRef?.([...refs.keys()].filter((ref) => TAG_OR_BRANCH.test(ref))) ??
          defaultBranchOf(listed.stdout, refs));
      if (!name || !refs.has(name)) {
        throw refusal(
          INSTALL_REASONS.invalid,
          source.ref
            ? `${source.repository} has no tag, branch or ref '${source.ref}'; a commit is named by its full id`
            : `${source.repository}: no ref is named, and the repository has no default branch to take; name a tag, a branch or a commit`,
        );
      }
      return keep({ ...identity, ref: name, commit: refs.get(name) });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  // The tree of one commit, in a directory of its own.
  const fetched = async (source) => {
    const { directory, checkout, local, remote } = await sourceDirectory();
    const init = await local(['init', '--quiet']);
    if (init.code !== 0) {
      throw refusal(INSTALL_REASONS.failed, 'Git could not make a repository for the source');
    }
    const fetch = await remote(source, [
      'fetch',
      '--quiet',
      '--depth=1',
      '--no-tags',
      urlOf(source),
      source.ref ?? source.commit,
    ]);
    if (fetch.code !== 0) {
      // A remote that answers and does not give a commit by its id: it has no
      // such commit, or it serves none that way. That is not a repository
      // that cannot be reached.
      const answers =
        source.ref === null &&
        !fetch.refused &&
        !fetch.timedOut &&
        (await remote(source, ['ls-remote', urlOf(source), 'HEAD'])).code === 0;
      if (!answers) throw unreachable(source, fetch);
      throw refusal(
        INSTALL_REASONS.invalid,
        `${source.repository} does not give commit ${source.commit}: it may not have it, or it serves no commit by its id; name a tag or a branch`,
      );
    }
    const out = await local(['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
    if (out.code !== 0) {
      // A tag can name something that is no commit.
      const said = lastLines(out.stderr).split('\n').at(-1);
      throw refusal(
        INSTALL_REASONS.invalid,
        `${source.repository}: ${source.ref ?? source.commit} cannot be checked out${said ? `: ${said}` : ''}`,
      );
    }
    // A detached HEAD holds the id of its commit.
    const head = await readFile(path.join(checkout, '.git', 'HEAD'), 'utf8');
    if (head.trim() !== source.commit) {
      throw refusal(
        INSTALL_REASONS.unreachable,
        `${source.repository}: what was fetched is not commit ${source.commit}; the ref may have moved`,
      );
    }
    return { directory, checkout };
  };

  // One command of the methodology, sandboxed, with a home directory of its
  // own and one directory it may write. `of` goes in front of what a failed
  // command reports: the source it worked on, where that is not the workspace.
  const step =
    ({ writable, home, reason, startIn, of = '' }) =>
    async (command, args = [], { cwd = startIn } = {}) => {
      const result = await withSandbox(withOnlyWritable(currentSandbox(), writable), () =>
        capture({
          command,
          args,
          cwd,
          env: { HOME: home },
          captureStderr: true,
          timeoutMs: STEP_TIMEOUT_MS,
        }),
      );
      if (result.exitCode !== 0) {
        const how = result.sandboxError
          ? 'could not be started in the sandbox'
          : result.timedOut
            ? 'did not end in time'
            : `ended with exit code ${result.exitCode}`;
        const said = lastLines(result.stderr) || lastLines(result.stdout);
        // The start of the command line, without the directories of this run.
        const words = [command, ...args.slice(0, 2)].map((word) => path.basename(word));
        throw refusal(reason, `${of}${words.join(' ')} ${how}${said ? `:\n${said}` : ''}`);
      }
      return { stdout: result.stdout, stderr: result.stderr };
    };

  const packaged = async (source, { variant, build }) => {
    if (!resolved.has(source) || !VARIANT.test(variant ?? '')) {
      throw new TypeError('A package is of a resolved source and a named variant');
    }
    const entry = path.join(cacheDirectory, source.commit, variant);
    const stage = await privateDirectory('package');
    const directory = path.join(stage, 'tree');
    if (await isDirectory(entry)) {
      await copyTree(entry, directory);
      return directory;
    }

    const work = await fetched(source);
    try {
      const home = path.join(work.directory, 'home');
      const of = `${sourceName(source)}: `;
      const fail = (detail) => {
        throw refusal(INSTALL_REASONS.invalid, `${of}${lastLines(detail)}`);
      };
      const output = await build(work.checkout, {
        run: step({
          writable: work.directory,
          home,
          reason: INSTALL_REASONS.invalid,
          startIn: work.checkout,
          of,
        }),
        fail,
      });
      if (typeof output !== 'string' || !isInside(work.directory, output)) {
        throw new TypeError('A build answers with a directory of its own');
      }
      if (!(await realDirectoriesDownTo(work.directory, output))) {
        fail('the packaging left no package');
      }
      await copyTree(output, directory);
    } finally {
      await rm(work.directory, { recursive: true, force: true });
    }

    // Into the cache under a name of its own first, and then to its place in
    // one step: an entry is whole or not there. Another run of the space may
    // have put the same package there meanwhile; it is the same commit.
    await mkdir(path.join(cacheDirectory, source.commit), { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const unfinished = `${entry}.${randomUUID()}`;
    try {
      await copyTree(directory, unfinished);
      await rename(unfinished, entry);
    } catch (error) {
      await rm(unfinished, { recursive: true, force: true });
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    return directory;
  };

  return {
    resolve,
    packaged,
    isResolved: (source) => resolved.has(source),
    workspaceStep: async () => {
      const home = await privateDirectory('home');
      return step({ writable: home, home, reason: INSTALL_REASONS.failed, startIn: workspace });
    },
  };
};

// Install the methodology the intent was started with into its workspace, and
// record what was installed on the execution row (`nativeInstall`). The caller
// has entered the workspace scope.
//
// The record is written last and once. It is the mark that the install is
// complete: without it, an earlier run did not finish, and the install runs
// again from the start; with it, nothing is fetched, run or written.
//
// Answers `{ install, reused }`, or `{ ok: false, reason, detail }`.
export const installMethodology = async (
  { meta, projectId, executionId, workspace, project },
  {
    store,
    git = runGitCommand,
    withGitCredential = defaultWithGitCredential,
    capture = captureChild,
    adapter = adapterOf,
    // The two below are for tests.
    root = NATIVE_WORKSPACE_ROOT,
    temporary = tmpdir(),
  },
) => {
  if (meta.nativeInstall) {
    const { id, version, sources } = meta.nativeInstall;
    return { install: { id, version, sources }, reused: true };
  }
  const setting = parseCapturedNativeMethodology(meta.nativeMethodology);
  if (setting.invalid) {
    return failure(
      INSTALL_REASONS.setting,
      meta.nativeMethodology
        ? 'the methodology setting of the intent does not pass the rules'
        : 'the intent has no methodology setting',
    );
  }
  const { id, settings } = setting.value;
  const install = adapter(id);
  if (!install) return failure(INSTALL_REASONS.setting, `no methodology '${id}' is known`);

  let runDirectory;
  let answer;
  try {
    const cacheDirectory = await ensureNativeCache({ projectId, name: id, root });
    runDirectory = await mkdtemp(path.join(temporary, 'aidlc-install-'));
    const host = createHost({
      ids: { projectId, executionId },
      workspace,
      runDirectory,
      cacheDirectory,
      git,
      withGitCredential,
      capture,
    });
    const run = await host.workspaceStep();
    const installed = await install(
      { settings, project },
      {
        resolve: host.resolve,
        packaged: host.packaged,
        run,
        // The adapter's words can hold what a methodology's tool answered.
        fail: (detail) => {
          throw refusal(INSTALL_REASONS.failed, lastLines(detail));
        },
      },
    );
    if (
      !isVersion(installed?.version) ||
      !Array.isArray(installed.sources) ||
      installed.sources.length === 0 ||
      !installed.sources.every(host.isResolved)
    ) {
      throw new TypeError('An adapter answers with a version and the sources it resolved');
    }
    answer = { id, version: installed.version, sources: installed.sources };
  } catch (error) {
    if (error.installReason) return failure(error.installReason, error.message);
    logger.error('the methodology was not installed', error);
    return failure(INSTALL_REASONS.failed, error.code ?? error.name);
  } finally {
    if (runDirectory) await rm(runDirectory, { recursive: true, force: true }).catch(() => {});
  }

  try {
    await store.recordNativeInstall({ executionId, install: answer });
  } catch (error) {
    logger.error('the installed methodology was not recorded', error);
    return failure(INSTALL_REASONS.record, error.code ?? error.name);
  }
  return { install: answer, reused: false };
};
