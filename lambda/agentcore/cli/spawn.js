// Headless CLI spawn shell — runs a driver invocation as a child process and
// resolves the exit contract the runner cares about: { exitCode, stderrTail }.
//
// shell:false (argv comes from the driver, never concatenated). The prompt is
// either on argv (default) or piped on stdin (promptViaStdin). Harness JSON stdout
// produces tool-only runtime logs; callers still receive full output through
// `onStdout` or captureChild. Other commands inherit stdout as before.
//
// stderr: when `captureStderrTail` is set, stderr is TEE'd — still written to
// the container log AND buffered (last N bytes) so the runner can inspect the
// CLI's final error line (e.g. Kiro's ACP empty-completion signature) without
// losing the log. Otherwise stderr is inherited as before.
//
// Shutdown: `processGroup` spawns register in `liveProcessGroups`, but this module
// installs NO signal handler by itself. The composition root calls
// `installProcessGroupShutdown` once (see its contract below).

import { Logger } from '@aws-lambda-powertools/logger';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { childEnvironment } from './environment.js';
import { currentCredentialSession } from '../credential-session.js';
import { currentSandbox, spawnSandbox } from '../sandbox/launcher.js';
import { scopedCommand } from '../sandbox/workspace-scope.js';
import { createCliToolLogSink } from '../output-normalizer.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'spawn' } });
const usesPosixProcessGroups = process.platform !== 'win32';
const toolLogsFor = ({ command, args, env, invocationId, sandboxEnabled, logContext }) =>
  createCliToolLogSink({
    command,
    args,
    env,
    context: {
      invocationId,
      sandboxEnabled,
      ...Object.fromEntries(
        ['executionId', 'stageInstanceId', 'intentId', 'projectId']
          .filter((key) => typeof logContext[key] === 'string')
          .map((key) => [key, logContext[key]]),
      ),
    },
    log: (record) =>
      record.status === 'error'
        ? logger.warn('harness event', record)
        : logger.info('harness event', record),
  });
const SHUTDOWN_GRACE_MS = 250;
// Persona-session process groups still running, killed if the runner is stopped.
const liveProcessGroups = new Map();
let shutdownHandlersInstalled = false;
let shuttingDown = false;

// Signal a CLI's whole process group (it is the group leader), falling back to
// the CLI itself when the group is already gone.
const signalGroup = (child, signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill?.(signal);
    } catch {
      /* the child exited while cleanup was running */
    }
  }
};

const signalLiveProcessGroups = (signal) => {
  for (const child of liveProcessGroups.values()) signalGroup(child, signal);
};

// Install the process-wide shutdown policy for persona-session process groups.
// Called ONCE from the composition root (http-server.js) — never lazily from a
// spawn — so a container's signal disposition does not depend on whether it ever
// happened to host an ensemble stage.
//
// The handler reaps the persona groups and then RESTORES the default disposition
// and re-raises the signal to itself, rather than calling `process.exit`. That is
// what keeps a non-persona run byte-identical to a runner with no handler at all:
// with no live group the signal is re-raised immediately, and if node is PID 1 the
// kernel still ignores an unhandled SIGTERM exactly as it did before.
export const installProcessGroupShutdown = ({
  // Each signal's listener is remembered so `reraise` can detach OURS and leave
  // every other listener on that signal alone: `removeAllListeners` would silently
  // disarm unrelated shutdown work owned by someone else in this process.
  onSignal = (handler) => {
    for (const signal of ['SIGTERM', 'SIGINT']) {
      const listener = () => handler(signal, listener);
      process.once(signal, listener);
    }
  },
  reraise = (signal, listener) => {
    if (listener) process.removeListener(signal, listener);
    process.kill(process.pid, signal);
  },
  graceMs = SHUTDOWN_GRACE_MS,
  onExit = (handler) => process.once('exit', handler),
} = {}) => {
  if (shutdownHandlersInstalled) return;
  shutdownHandlersInstalled = true;
  onSignal((signal, listener) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (liveProcessGroups.size === 0) {
      reraise(signal, listener);
      return;
    }
    logger.warn('stopping persona session process groups', {
      signal,
      groups: liveProcessGroups.size,
    });
    signalLiveProcessGroups('SIGTERM');
    // Deliberately NOT unref'd: this timer IS the rest of the shutdown, so it has
    // to hold the event loop open even after the last persona promise settles.
    setTimeout(() => {
      signalLiveProcessGroups('SIGKILL');
      reraise(signal, listener);
    }, graceMs);
  });
  onExit(() => signalLiveProcessGroups('SIGKILL'));
};

const trackProcessGroup = (child) => {
  const pid = child?.pid;
  if (!pid) return () => {};
  liveProcessGroups.set(pid, child);
  return () => liveProcessGroups.delete(pid);
};

// Keep only the last `max` bytes of a growing string — the tail is where a CLI
// prints its terminating error, and it bounds memory on a chatty child.
const clampTail = (s, max) => (s.length > max ? s.slice(s.length - max) : s);

// Session-owned process groups include tool/MCP descendants. Killing just the
// CLI parent would let those children keep using credentials the session
// already delivered.
const terminateChild = async (child, detached, killProcessGroup, sandboxEnabled) => {
  const kill = () => {
    try {
      if (detached && child.pid) killProcessGroup(-child.pid, 'SIGKILL');
      else child.kill?.('SIGKILL');
    } catch {
      /* group has already exited */
    }
  };
  if (!sandboxEnabled) return kill();
  // Keep the worker alive to remove SRT's host-side mount points. IPC also
  // reaches it through an unshare supervisor without killing that supervisor.
  await new Promise((resolve) => {
    let done = false;
    const finished = () => {
      done = true;
      clearTimeout(timer);
      child.removeListener('close', finished);
      resolve();
    };
    const force = () => {
      if (done) return;
      kill();
      finished();
    };
    const timer = setTimeout(force, 2000);
    child.once('close', finished);
    try {
      child.send({ type: 'sandbox.cancel' }, (error) => {
        if (error) force();
      });
    } catch {
      force();
    }
  });
};

export const runChild = ({
  command,
  args,
  env,
  cwd,
  prompt,
  promptViaStdin = false,
  captureStderrTail = 0,
  onStdout = null,
  logContext = {},
  // Persona sessions only: run the CLI as its own process group, reaped when it
  // exits, killed whole on `timeoutMs` or runner shutdown. Every other caller
  // spawns exactly as before.
  processGroup = false,
  timeoutMs = 0,
  // Where the launch starts, when that is not where the command runs. The
  // sandbox runtime guards some files in and near the directory it starts in,
  // and puts a placeholder there for each one that is missing. A turn of a
  // native intent therefore starts beside its repositories and runs in one of
  // them (T49 of docs/development/native-execution-plan.md).
  startIn = null,
  spawnFn = spawn,
  killProcessGroup = (pid, signal) => process.kill(pid, signal),
}) =>
  new Promise((resolve, reject) => {
    const capture = captureStderrTail > 0;
    const sandbox = currentSandbox();
    const sandboxEnabled = sandbox.enabled;
    const grouped = (processGroup || sandboxEnabled) && usesPosixProcessGroups;
    const session = currentCredentialSession();
    try {
      session?.assertAvailable();
    } catch {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        stderrTail: '',
        timedOut: false,
        credentialError: session.signal.reason?.code ?? 'credential_unavailable',
      });
      return;
    }
    // A persona session or a credential-session child leads its own group.
    const detached = (grouped || Boolean(session)) && usesPosixProcessGroups;
    const mergedEnv = childEnvironment(env, process.env, session?.credentialEnvironment);
    const invocationId = randomUUID();
    const toolLogs = toolLogsFor({
      command,
      args,
      env: mergedEnv,
      invocationId,
      sandboxEnabled,
      logContext,
    });
    // The tool log above reads the command itself; what is started may be a
    // shell that changes to the command's directory first.
    const launch =
      startIn && startIn !== cwd
        ? {
            command: '/bin/sh',
            args: ['-c', 'cd -- "$1" && shift && exec "$@"', 'sh', cwd, command, ...args],
            cwd: startIn,
          }
        : { command, args, cwd };
    let child;
    try {
      const options = {
        cwd: launch.cwd,
        env: mergedEnv,
        shell: false,
        ...(detached ? { detached: true } : {}),
        stdio: [
          promptViaStdin ? 'pipe' : 'ignore',
          onStdout || toolLogs ? 'pipe' : 'inherit',
          capture ? 'pipe' : 'inherit',
        ],
      };
      child = sandboxEnabled
        ? spawnSandbox(launch.command, launch.args, options, { sandbox, spawnFn, invocationId })
        : spawnFn(...scopedCommand(launch.command, launch.args), options);
    } catch (e) {
      // spawn() throws SYNCHRONOUSLY for E2BIG (argv/env too large) — it never
      // reaches child.on('error'). Log the code loudly, then reject so the
      // runner's catch maps it to cli_error (was previously an invisible throw).
      logger.error('runChild failed', e, { command });
      reject(e);
      return;
    }
    const untrackProcessGroup = grouped ? trackProcessGroup(child) : () => {};
    let stderrTail = '';
    if (onStdout || toolLogs) {
      child.stdout?.on('data', (c) => {
        if (!toolLogs) process.stdout.write(c);
        toolLogs?.write(c.toString());
        onStdout?.(c.toString());
      });
    }
    if (capture) {
      child.stderr?.on('data', (c) => {
        // Tee: preserve the container-log behaviour, then buffer the tail.
        process.stderr.write(c);
        stderrTail = clampTail(stderrTail + c.toString(), captureStderrTail);
      });
    }
    const cancel = async () => {
      if (settled || stopping) return;
      stopping = true;
      if (timer) clearTimeout(timer);
      await terminateChild(child, detached, killProcessGroup, sandboxEnabled);
      finish(null);
    };
    session?.signal.addEventListener('abort', cancel, { once: true });
    let settled = false;
    let stopping = false;
    let timedOut = false;
    let timer = null;
    const finish = (exitCode, error) => {
      if (settled) return;
      settled = true;
      toolLogs?.flush();
      if (timer) clearTimeout(timer);
      session?.signal.removeEventListener('abort', cancel);
      if (error) {
        reject(error);
        return;
      }
      resolve({
        exitCode: timedOut || session?.signal.aborted ? null : exitCode,
        stderrTail,
        ...(child.sandboxError ? { sandboxError: child.sandboxError } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        ...(session?.signal.aborted
          ? {
              credentialError: session.signal.reason?.code ?? 'credential_unavailable',
            }
          : {}),
      });
    };
    if (session?.signal.aborted) cancel();
    child.on('error', (error) => {
      untrackProcessGroup();
      finish(null, error);
    }); // spawn failure → runner maps to FAILED
    if (grouped) {
      // A CLI may exit after leaving background tools behind: reap the rest of
      // its group as soon as it exits, before inherited descriptors delay close.
      child.on('exit', () => {
        if (child.pid) signalGroup(child, 'SIGKILL');
        untrackProcessGroup();
      });
    }
    child.on('close', (code) => {
      untrackProcessGroup();
      finish(code);
    });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        if (sandboxEnabled) void cancel();
        else if (grouped && child.pid) signalGroup(child, 'SIGKILL');
        else void terminateChild(child, detached, killProcessGroup, false);
      }, timeoutMs);
      timer.unref?.();
    }
    if (promptViaStdin) {
      try {
        child.stdin?.end(prompt ?? '');
      } catch {
        /* stdin may already be closed */
      }
    }
  });

// Run a short command and CAPTURE its stdout — used for the Kiro post-run session
// id capture (`--list-sessions --format json`), which the long-lived runChild
// can't do (it inherits stdout to the log). `captureStderr` additionally buffers
// stderr (kiro-cli prints its `/usage` report there). The prompt is either on
// argv (default) or piped on stdin (promptViaStdin) — the one-shot path pipes it
// so a large prompt never overflows ARG_MAX (spawn E2BIG). `timeoutMs` (optional)
// SIGKILLs a hung child — one-shot LLM calls must never wedge the derive
// command or the backfill route. Resolves { exitCode, stdout, stderr,
// timedOut }; a spawn error yields { exitCode: null, stdout: '', stderr: '' }
// so the caller degrades.
export const captureChild = ({
  command,
  args,
  env,
  cwd,
  prompt,
  promptViaStdin = false,
  captureStderr = false,
  inheritCredentialEnvironment = true,
  logContext = {},
  timeoutMs = 0,
  spawnFn = spawn,
  killProcessGroup = (pid, signal) => process.kill(pid, signal),
}) =>
  new Promise((resolve) => {
    const sandbox = currentSandbox();
    const sandboxEnabled = sandbox.enabled;
    const session = currentCredentialSession();
    try {
      session?.assertAvailable();
    } catch {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        stderrTail: '',
        timedOut: false,
        credentialError: session.signal.reason?.code ?? 'credential_unavailable',
      });
      return;
    }
    const detached = Boolean(session || sandboxEnabled) && process.platform !== 'win32';
    const mergedEnv = childEnvironment(
      env,
      process.env,
      inheritCredentialEnvironment ? session?.credentialEnvironment : {},
    );
    const invocationId = randomUUID();
    const toolLogs = toolLogsFor({
      command,
      args,
      env: mergedEnv,
      invocationId,
      sandboxEnabled,
      logContext,
    });
    let child;
    try {
      const options = {
        cwd,
        env: mergedEnv,
        shell: false,
        ...(detached ? { detached: true } : {}),
        stdio: [promptViaStdin ? 'pipe' : 'ignore', 'pipe', captureStderr ? 'pipe' : 'inherit'],
      };
      child = sandboxEnabled
        ? spawnSandbox(command, args, options, { sandbox, spawnFn, invocationId })
        : spawnFn(...scopedCommand(command, args), options);
    } catch (e) {
      // E2BIG throws synchronously here too. Log + degrade (this path resolves
      // rather than rejects — the caller treats exitCode null as a soft failure).
      logger.error('captureChild failed', e, { command });
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        ...(sandboxEnabled ? { sandboxError: 'sandbox_start_failed' } : {}),
      });
      return;
    }
    const untrackProcessGroup = sandboxEnabled ? trackProcessGroup(child) : () => {};
    let stdout = '';
    child.stdout?.on('data', (c) => {
      stdout += c.toString();
      toolLogs?.write(c.toString());
    });
    let stderr = '';
    if (captureStderr) child.stderr?.on('data', (c) => (stderr += c.toString()));
    const cancel = async () => {
      if (settled || stopping) return;
      stopping = true;
      if (timer) clearTimeout(timer);
      await terminateChild(child, detached, killProcessGroup, sandboxEnabled);
      finish(null);
    };
    session?.signal.addEventListener('abort', cancel, { once: true });
    let settled = false;
    let stopping = false;
    let timedOut = false;
    let timer = null;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      toolLogs?.flush();
      session?.signal.removeEventListener('abort', cancel);
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: timedOut || session?.signal.aborted ? null : exitCode,
        stdout,
        stderr,
        timedOut,
        ...(child.sandboxError ? { sandboxError: child.sandboxError } : {}),
        ...(session?.signal.aborted
          ? {
              credentialError: session.signal.reason?.code ?? 'credential_unavailable',
            }
          : {}),
      });
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void cancel();
      }, timeoutMs);
      // Never hold the event loop open for the watchdog alone.
      timer.unref?.();
    }
    if (session?.signal.aborted) cancel();
    child.on('error', () => {
      untrackProcessGroup();
      finish(null);
    });
    if (sandboxEnabled) {
      child.on('exit', () => {
        if (child.pid) signalGroup(child, 'SIGKILL');
        untrackProcessGroup();
      });
    }
    child.on('close', (code) => {
      untrackProcessGroup();
      finish(code);
    });
    if (promptViaStdin) {
      try {
        child.stdin?.end(prompt ?? '');
      } catch {
        /* stdin may already be closed */
      }
    }
  });
