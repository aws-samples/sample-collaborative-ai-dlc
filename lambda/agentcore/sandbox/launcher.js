import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { Logger } from '@aws-lambda-powertools/logger';
import { fileURLToPath } from 'node:url';
import { childEnvironment } from '../cli/environment.js';
import { ENGINE_PRIVATE_DIRECTORY } from '../engine-private.js';
import { DEFAULT_SANDBOX_CONFIG } from '../../shared/sandbox-settings.js';
import {
  currentWorkspaceScope,
  scopedCommand,
  storageMounts,
  storageNetworkDenies,
} from './workspace-scope.js';

export { DEFAULT_SANDBOX_CONFIG };
export { resolveInvocationSandbox } from '../../shared/sandbox-settings.js';

const context = new AsyncLocalStorage();
const workerPath = fileURLToPath(new URL('./worker.js', import.meta.url));
const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'sandbox' } });

// Only trusted runtime code enters this context. Request payloads and child
// environment variables cannot enable, replace or disable the sandbox.
export const withSandbox = (
  {
    enabled = DEFAULT_SANDBOX_CONFIG.enabled,
    settings = DEFAULT_SANDBOX_CONFIG.settings,
    version = null,
    onEvent,
    observeFileWrites = false,
  },
  operation,
) => {
  if (typeof enabled !== 'boolean') throw new TypeError('sandbox.enabled must be a boolean');
  return context.run(
    { enabled, settings: structuredClone(settings), version, onEvent, observeFileWrites },
    operation,
  );
};

// A native workspace is isolated only while its processes are sandboxed: the
// workspace scope hides the rest of the storage, and the sandbox's network
// namespace closes the way round it. So inside a workspace scope the sandbox is
// on, with the starter settings, even when the invocation selected it off.
export const currentSandbox = () => {
  const sandbox = context.getStore() ?? DEFAULT_SANDBOX_CONFIG;
  if (sandbox.enabled || !currentWorkspaceScope()) return sandbox;
  return {
    ...sandbox,
    enabled: true,
    version: null,
    settings: structuredClone(DEFAULT_SANDBOX_CONFIG.settings),
  };
};

const isInside = (path, directory) => path === directory || path.startsWith(directory + sep);

// The part of a path that exists, with its links followed, and the rest as
// written.
const linksFollowed = (path) => {
  const rest = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      if (at === dirname(at)) return path;
      rest.unshift(basename(at));
    }
  }
};

// Whether an SRT pattern can match the directory or a path in it. `*` and `?`
// stay within one name and `**` crosses names; a set (`[…]`) counts as a match.
// A pattern that ends above the directory matches nothing in it.
const patternReaches = (pattern, directory) => {
  const segments = pattern.split(sep).filter(Boolean);
  for (const [index, name] of directory.split(sep).filter(Boolean).entries()) {
    const segment = segments[index];
    if (segment === undefined) return false;
    if (segment.includes('**')) return true;
    if (/[[\]]/.test(segment)) continue;
    const names = segment
      .replace(/[\\^$.+|(){}]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.');
    if (!new RegExp(`^${names}$`).test(name)) return false;
  }
  return true;
};

// SRT lets a read exception (`allowRead`) take precedence over a read deny, at
// the denied path and below it. One that names the engine's directory or a
// path in it, or a pattern that can match there, would give the command what
// the deny hides. An exception for a directory above it does not.
const reopensEngineDirectory = (entry, cwd) => {
  const marked = typeof entry !== 'string';
  // SRT reads `<directory>/**` as the directory.
  const written = marked ? entry.path : entry.replace(/\/\*\*$/, '') || sep;
  const expanded = written.replace(/^~(?=\/|$)/, homedir());
  const path = isAbsolute(expanded) ? expanded : cwd + sep + expanded;
  const isPattern = !marked && /[*?[\]]/.test(written);
  // A pattern names one directory up to its first segment with a wildcard.
  const firstWildcard = isPattern ? path.search(/\/[^/]*[*?[\]]/) : -1;
  const fixed = firstWildcard < 0 ? path : path.slice(0, firstWildcard) || sep;
  const spellings = [resolve(path), join(linksFollowed(fixed), path.slice(fixed.length))];
  return [ENGINE_PRIVATE_DIRECTORY, realpathSync(ENGINE_PRIVATE_DIRECTORY)].some((directory) =>
    spellings.some((spelling) =>
      isPattern ? patternReaches(spelling, directory) : isInside(spelling, directory),
    ),
  );
};

// The file rules a command runs under: the policy's, and the engine's own. No
// policy opens the engine's files to the command: the helper that hands out a
// Git credential, and the Git directory that command runs in.
const filesystemRules = ({ filesystem = {} }, { scratch, cwd, workspace }) => {
  if ((filesystem.allowRead ?? []).some((entry) => reopensEngineDirectory(entry, cwd))) {
    throw new Error("A read exception of the sandbox policy reaches the engine's own files");
  }
  return {
    ...filesystem,
    // SRT applies no file rule while this is true, the engine's included. Such
    // a policy keeps every other path writable instead.
    disabled: false,
    allowWrite: [
      ...(filesystem.disabled === true ? ['/'] : (filesystem.allowWrite ?? [])),
      scratch,
      // The workspace of a native intent, whatever the policy names.
      ...(workspace ? [workspace] : []),
    ],
    denyRead: [...(filesystem.denyRead ?? []), ENGINE_PRIVATE_DIRECTORY],
    denyWrite: [...(filesystem.denyWrite ?? []), ENGINE_PRIVATE_DIRECTORY],
  };
};

export const spawnSandbox = (
  command,
  args,
  options,
  { sandbox, spawnFn = spawn, invocationId = randomUUID() },
) => {
  const scratch = mkdtempSync(join(tmpdir(), 'aidlc-srt-'));
  // A path the sandbox denies has to exist when the sandbox starts.
  mkdirSync(ENGINE_PRIVATE_DIRECTORY, { recursive: true, mode: 0o700 });
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  let child;
  let filesystem;
  let mounts;
  try {
    const scope = currentWorkspaceScope();
    mounts = storageMounts({ root: scope?.root });
    filesystem = filesystemRules(sandbox.settings, {
      scratch,
      cwd: options.cwd ?? process.cwd(),
      workspace: scope?.workspace,
    });
    // AgentCore mounts /proc/sys read-only. SRT's bwrap --disable-userns
    // needs a writable sysctl in its own user namespace. Give the worker a
    // private /proc first; host mounts and namespace limits stay unchanged.
    // Keep the caller's uid, and kill the worker if its supervisor exits.
    // The workspace scope goes round the worker as well, so that nothing the
    // sandbox policy allows can name the storage.
    child = spawnFn(
      ...scopedCommand(
        '/usr/bin/unshare',
        [
          '--user',
          '--map-current-user',
          '--mount',
          '--pid',
          '--fork',
          '--kill-child',
          '--mount-proc',
          process.execPath,
          workerPath,
        ],
        { scope, mounts },
      ),
      {
        ...options,
        // The worker does not inherit platform/model credentials or loader hooks.
        // The filtered harness environment travels over private IPC instead.
        env: {
          ...childEnvironment({}, process.env),
          TMPDIR: scratch,
          CLAUDE_CODE_TMPDIR: scratch,
        },
        stdio: [...options.stdio, 'ipc'],
      },
    );
  } catch (error) {
    cleanup();
    throw error;
  }
  let starting = false;
  child.on('message', (event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'sandbox.starting') starting = true;
    if (event.type === 'sandbox.error') child.sandboxError = 'sandbox_start_failed';
    const record = { ...event, invocationId, sandboxVersion: sandbox.version ?? null };
    if (event.type === 'sandbox.error') {
      logger.error('sandbox event', record);
    } else if (
      [
        'sandbox.denied',
        'sandbox.cleanup_failed',
        'sandbox.log_gap',
        'sandbox.observation',
      ].includes(event.type)
    ) {
      logger.warn('sandbox event', record);
    } else {
      logger.info('sandbox event', record);
    }
    try {
      sandbox.onEvent?.(record);
    } catch {
      logger.warn('sandbox event consumer failed', { invocationId });
    }
  });
  child.on('close', () => {
    if (!starting) child.sandboxError ??= 'sandbox_start_failed';
    cleanup();
  });
  child.on('error', () => {
    child.sandboxError = 'sandbox_start_failed';
  });
  const sendFailed = () => {
    child.sandboxError = 'sandbox_start_failed';
    child.kill('SIGKILL');
  };
  try {
    child.send(
      {
        command,
        args,
        env: { ...options.env, TMPDIR: scratch, CLAUDE_CODE_TMPDIR: scratch },
        settings: {
          ...sandbox.settings,
          // With the storage mounted, the proxy refuses the ports that lead to
          // the file system itself, whatever the policy allows.
          ...(mounts.length > 0
            ? {
                network: {
                  ...sandbox.settings.network,
                  deniedDomains: [
                    ...(sandbox.settings.network?.deniedDomains ?? []),
                    ...storageNetworkDenies(mounts),
                  ],
                },
              }
            : {}),
          filesystem,
        },
        invocationId,
        observeFileWrites: sandbox.observeFileWrites,
      },
      (error) => {
        if (error) sendFailed();
      },
    );
  } catch {
    sendFailed();
  }
  return child;
};
