import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { sep } from 'node:path';
import { Logger } from '@aws-lambda-powertools/logger';
import { childEnvironment } from './cli/environment.js';
import { currentSandbox, spawnSandbox } from './sandbox/launcher.js';
import { currentWorkspaceScope, launchFailed, scopedCommand } from './sandbox/workspace-scope.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'git-runner' } });

// AgentCore-owned Git commands must never execute hooks from a checked-out
// repository. Apply the override per invocation so repository and global Git
// configuration remain untouched.
export const NO_HOOKS_PATH = '/dev/null';
export const HOOKS_DISABLED_ARGS = Object.freeze(['-c', `core.hooksPath=${NO_HOOKS_PATH}`]);

const HOOKS_DISABLED_RUNNER = Symbol('hooks-disabled-git-runner');
const markHooksDisabled = (runner) =>
  Object.defineProperty(runner, HOOKS_DISABLED_RUNNER, { value: true });

// Preserve injected test-runner contracts while ensuring they observe the same
// command-scoped hook policy as the production process runner. Wrapping is
// idempotent so callers can safely pass an already protected runner through
// multiple orchestration layers.
export const withGitHooksDisabled = (runner) => {
  if (runner[HOOKS_DISABLED_RUNNER]) return runner;
  return markHooksDisabled((command, args, ...runnerArgs) =>
    runner(command, [...HOOKS_DISABLED_ARGS, ...args], ...runnerArgs),
  );
};

// Inherited GIT_* variables can redirect Git to another repository/index or
// override the engine identity. Strip those ambient values for both engine and
// workspace commands, then apply explicit per-command overrides (credentials,
// isolated test configuration, etc.) without mutating either input.
const AMBIENT_GIT_ENV =
  /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|NAMESPACE|CEILING_DIRECTORIES|AUTHOR_|COMMITTER_)/;

const sanitizedGitEnv = (overrides, inheritEnv) => {
  const env = {};
  if (inheritEnv) {
    for (const [key, value] of Object.entries(process.env)) {
      if (!AMBIENT_GIT_ENV.test(key)) env[key] = value;
    }
  }
  return { ...env, ...overrides };
};

// A process of a native intent can write Git configuration that engine Git
// reads later: of its user, and of a checkout. Git starts the programs that
// configuration names. In the workspace of a native intent a Git command
// therefore has one of two shapes, and never both of their powers:
//
//   - It holds a credential and the runtime's network. Then it reads no
//     configuration the intent can write: it is a clone, which has no checkout
//     yet, or it runs in the Git directory the engine makes (git-auth.js).
//   - It reads the checkout. Then it runs in the sandbox, as every process of a
//     native intent does, with the sandbox's network and without the runtime's
//     environment.
//
// The credential reaches Git's helper in this variable (git-auth.js).
const holdsCredential = (env) => Boolean(env.AIDLC_GIT_PASSWORD);
const isInside = (directory, path) => path === directory || path.startsWith(directory + sep);
const readsNativeCheckout = (scope, cwd, env) =>
  Boolean(cwd) && isInside(scope.workspace, cwd) && !env.GIT_DIR;

// The one exception to the second shape: a workspace in which no process of
// the intent has run yet. Its checkouts hold what `git clone` and the remote
// put there, so Git that reads them runs behind the cover only. It has to: the
// sandbox runtime keeps a command from changing some files near its working
// directory on its own, shell and tool settings at the top of a checkout among
// them, and its Git configuration when the checkout lies directly below the
// workspace. Setting up a fresh checkout can change those. Only the code that
// has just cloned may say this.
//
// The user's configuration is not the workspace's: it belongs to the session,
// which may be older than the workspace. So outside the sandbox, Git in a
// native workspace never reads it.
const untouchedWorkspace = new AsyncLocalStorage();
export const withUntouchedWorkspace = (operation) => untouchedWorkspace.run(true, operation);

// The single production choke point for AgentCore-owned Git processes. Engine
// operations request captured output; workspace operations inherit output. Both
// receive the same hook override and ambient environment sanitization.
export const runGitCommand = markHooksDisabled(
  (
    command,
    args,
    {
      cwd,
      env = {},
      spawnFn = spawn,
      captureOutput = false,
      inheritEnv = true,
      // A command that talks to a remote can wait without end. With a limit it
      // is killed, with everything it started, and answers as a command that
      // did not run, with `timedOut`.
      timeoutMs = 0,
    } = {},
  ) =>
    new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let timer = null;
      let stdout = '';
      let stderr = '';
      const settle = (exitCode) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const code = timedOut ? null : exitCode;
        resolve({ code, exitCode: code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
      };

      let child;
      let launched;
      try {
        const gitArgs = [...HOOKS_DISABLED_ARGS, ...args];
        const options = {
          cwd,
          shell: false,
          stdio: captureOutput ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
          // Git talks to a remote through a program of its own, which outlives
          // a kill of Git alone. A command with a limit leads a process group,
          // so that the limit reaches that program too.
          ...(timeoutMs > 0 ? { detached: true } : {}),
        };
        const scope = currentWorkspaceScope();
        if (scope && !holdsCredential(env) && !untouchedWorkspace.getStore()) {
          // The sandbox runtime guards shell and tool settings in its working
          // directory, and puts a placeholder there for each that does not
          // exist. In a checkout, Git would list those as files of the work
          // tree. So the sandbox starts in the workspace, beside the
          // repositories, and Git is told which directory to run in.
          child = spawnSandbox(
            command,
            cwd ? ['-C', cwd, ...gitArgs] : gitArgs,
            {
              ...options,
              cwd: scope.workspace,
              env: childEnvironment(env, inheritEnv ? process.env : {}),
            },
            { sandbox: currentSandbox(), spawnFn },
          );
        } else {
          if (scope && holdsCredential(env) && readsNativeCheckout(scope, cwd, env)) {
            throw Object.assign(new Error('Git with a credential would read a native checkout'), {
              code: 'native_git_credential_in_checkout',
            });
          }
          // Git runs what a checkout's configuration names (a file system
          // monitor, filters, a credential helper), so it gets the workspace
          // scope like every other child.
          const [file, fileArgs] = scopedCommand(command, gitArgs);
          launched = file;
          child = spawnFn(file, fileArgs, {
            ...options,
            env: {
              ...sanitizedGitEnv(env, inheritEnv),
              ...(scope ? { GIT_CONFIG_GLOBAL: devNull } : {}),
            },
          });
        }
      } catch (error) {
        // Arguments can hold a URL; the code says enough.
        logger.error('git was not started', { code: error?.code ?? null });
        settle(null);
        return;
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // No group to signal: the command did not start, or has ended.
            child.kill('SIGKILL');
          }
          // Now, and not when the output closes: a process that got away from
          // the group would hold it open for as long as its remote lets it.
          settle(null);
        }, timeoutMs);
        timer.unref?.();
      }
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('error', () => settle(null));
      // Callers read Git's exit codes as answers, so a launch that failed in
      // the scope's wrapper, or a sandbox that did not start, must not look
      // like one. A command that the sandbox itself cannot start still does:
      // it reports 1 there.
      child.on('close', (exitCode) =>
        settle(child.sandboxError || launchFailed(launched, exitCode, stderr) ? null : exitCode),
      );
    }),
);
