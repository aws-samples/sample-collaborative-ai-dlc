import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Logger } from '@aws-lambda-powertools/logger';
import { describe, expect, it, vi } from 'vitest';
import { captureChild, runChild } from '../cli/spawn.js';
import {
  currentSandbox,
  DEFAULT_SANDBOX_CONFIG,
  resolveInvocationSandbox,
  withSandbox,
} from '../sandbox/launcher.js';
import { createCredentialSession } from '../credential-session.js';
import { ENGINE_PRIVATE_DIRECTORY } from '../engine-private.js';

const settings = {
  network: { strictAllowlist: true, allowedDomains: [], deniedDomains: [] },
  filesystem: { allowWrite: ['/work'], denyRead: [], denyWrite: [] },
};
const fakeWorker = () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    setImmediate(() => child.emit('close', null));
    return true;
  });
  return child;
};

describe('selecting sandbox settings', () => {
  const pinned = { enabled: true, version: 5, settings };
  it.each(['RUNNING', 'FAILED', 'WAITING', 'CREATED'])(
    'retains the captured policy for %s and ignores payload overrides',
    async (status) => {
      const readSettings = vi.fn();
      const store = {
        getExecution: vi.fn().mockResolvedValue({ status, projectId: 'p', agentSandbox: pinned }),
      };
      const selected = await resolveInvocationSandbox({
        payload: { executionId: 'e', projectId: 'p', sandbox: { enabled: false } },
        store,
        readSettings,
      });
      expect(selected).toEqual(pinned);
      selected.settings.network.allowedDomains.push('changed.invalid');
      expect(pinned.settings.network.allowedDomains).toEqual([]);
      expect(readSettings).not.toHaveBeenCalled();
    },
  );

  it('keeps legacy started intents disabled but uses current settings for draft and one-shot agents', async () => {
    const store = {
      getExecution: vi.fn().mockResolvedValue({ status: 'RUNNING', projectId: 'p' }),
    };
    const readSettings = vi.fn().mockResolvedValue({
      enabled: true,
      applied: { version: 5, settings },
    });
    expect(
      await resolveInvocationSandbox({ payload: { intentId: 'e' }, store, readSettings }),
    ).toEqual(DEFAULT_SANDBOX_CONFIG);
    store.getExecution.mockResolvedValue({ status: 'DRAFT', projectId: 'p' });
    for (const payload of [{ intentId: 'e' }, { command: 'capabilities' }]) {
      expect(await resolveInvocationSandbox({ payload, store, readSettings })).toEqual(pinned);
    }
  });

  it('fails when execution state is missing, belongs to another space, or settings cannot be read', async () => {
    const readSettings = vi.fn().mockRejectedValue(new Error('AccessDenied'));
    for (const meta of [null, { projectId: 'other' }]) {
      await expect(
        resolveInvocationSandbox({
          payload: { executionId: 'e', projectId: 'p' },
          store: { getExecution: vi.fn().mockResolvedValue(meta) },
          readSettings,
        }),
      ).rejects.toThrow('context');
    }
    await expect(resolveInvocationSandbox({ payload: {}, readSettings })).rejects.toThrow(
      'AccessDenied',
    );
  });
});

describe('sandbox launch context', () => {
  it('does not give script sensors the session inference credentials', async () => {
    const session = createCredentialSession({
      credentialEnvironment: { AWS_ACCESS_KEY_ID: 'inference-key' },
    });
    let request;
    const spawnFn = () => {
      const child = fakeWorker();
      child.send = (message) => {
        request = message;
        setImmediate(() => {
          child.emit('message', { type: 'sandbox.starting' });
          child.emit('close', 0);
        });
      };
      return child;
    };
    try {
      await session.run(() =>
        withSandbox({ enabled: true, settings }, () =>
          captureChild({
            command: 'python3',
            args: ['sensor.py'],
            env: {},
            inheritCredentialEnvironment: false,
            spawnFn,
          }),
        ),
      );
      expect(request.env.AWS_ACCESS_KEY_ID).toBeUndefined();
    } finally {
      await session.release();
    }
  });
  it.each([
    ['sandbox.starting', 'info'],
    ['sandbox.file_observation', 'info'],
    ['sandbox.denied', 'warn'],
    ['sandbox.cleanup_failed', 'warn'],
    ['sandbox.log_gap', 'warn'],
    ['sandbox.observation', 'warn'],
    ['sandbox.error', 'error'],
  ])('logs %s at %s and still delivers it to the event consumer', async (type, level) => {
    const logs = {
      info: vi.spyOn(Logger.prototype, 'info').mockImplementation(() => {}),
      warn: vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
      error: vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
    };
    const onEvent = vi.fn();
    const spawnFn = () => {
      const child = fakeWorker();
      child.send = () => {
        setImmediate(() => {
          child.emit('message', { type });
          child.emit('close', type === 'sandbox.error' ? 1 : 0);
        });
      };
      return child;
    };
    try {
      await withSandbox({ enabled: true, settings, onEvent }, () =>
        captureChild({ command: 'fixture', args: [], env: {}, spawnFn }),
      );
      expect(logs[level]).toHaveBeenCalledExactlyOnceWith(
        'sandbox event',
        expect.objectContaining({ type, invocationId: expect.any(String) }),
      );
      expect(onEvent).toHaveBeenCalledExactlyOnceWith(logs[level].mock.calls[0][1]);
      for (const other of Object.keys(logs).filter((key) => key !== level)) {
        expect(logs[other]).not.toHaveBeenCalled();
      }
    } finally {
      for (const log of Object.values(logs)) log.mockRestore();
    }
  });

  it('keeps concurrent settings separate and leaves ordinary commands unwrapped', async () => {
    const workers = [];
    const settingsByRun = ['first.invalid', 'second.invalid'].map((host) => ({
      ...settings,
      network: { ...settings.network, allowedDomains: [host] },
    }));
    const spawnFn = vi.fn((command, args, options) => {
      const child = fakeWorker();
      child.send = vi.fn((request, callback) => {
        workers.push({ command, args, options, request });
        callback();
        setImmediate(() => {
          child.emit('message', { type: 'sandbox.starting' });
          child.stdout.write(request.settings.network.allowedDomains[0]);
          child.emit('close', 0);
        });
      });
      return child;
    });
    const results = await Promise.all(
      settingsByRun.map((policy) =>
        withSandbox({ enabled: true, settings: policy }, async () => {
          await new Promise((resolve) => setImmediate(resolve));
          return captureChild({ command: 'codex', args: ['exec'], env: {}, spawnFn });
        }),
      ),
    );
    expect(results.map((result) => result.stdout)).toEqual(['first.invalid', 'second.invalid']);
    expect(new Set(workers.map(({ request }) => request.invocationId)).size).toBe(2);
    expect(new Set(workers.map(({ options }) => options.env.TMPDIR)).size).toBe(2);
    for (const { options, request } of workers) {
      expect(options.detached).toBe(true);
      expect(options.stdio).toContain('ipc');
      expect(existsSync(options.env.TMPDIR)).toBe(false);
      expect(request.settings.filesystem.allowWrite).toContain(options.env.TMPDIR);
      // The engine's own files stay out of reach whatever the policy says.
      expect(request.settings.filesystem.denyRead).toContain(ENGINE_PRIVATE_DIRECTORY);
      expect(request.settings.filesystem.denyWrite).toContain(ENGINE_PRIVATE_DIRECTORY);
      expect(existsSync(ENGINE_PRIVATE_DIRECTORY)).toBe(true);
    }
    expect(currentSandbox()).toBe(DEFAULT_SANDBOX_CONFIG);
    expect(currentSandbox().enabled).toBe(false);

    const directSpawn = vi.fn(() => {
      const child = fakeWorker();
      setImmediate(() => child.emit('close', 0));
      return child;
    });
    await captureChild({ command: 'codex', args: ['exec'], env: {}, spawnFn: directSpawn });
    expect(directSpawn.mock.calls[0].slice(0, 2)).toEqual(['codex', ['exec']]);
    expect(directSpawn.mock.calls[0][2].stdio).not.toContain('ipc');
  });

  it.each([captureChild, runChild])(
    'reports namespace setup failures before the worker starts',
    async (launch) => {
      const spawnFn = vi.fn(() => {
        const child = fakeWorker();
        child.send = vi.fn(() => {
          setImmediate(() => {
            child.stderr.write('unshare: mount /proc failed: Operation not permitted\n');
            child.emit('close', 1);
          });
        });
        return child;
      });
      const result = await withSandbox({ enabled: true, settings }, () =>
        launch({
          command: 'kiro-cli',
          args: ['--version'],
          env: {},
          captureStderr: true,
          captureStderrTail: 4096,
          spawnFn,
        }),
      );
      expect(result).toMatchObject({ exitCode: 1, sandboxError: 'sandbox_start_failed' });
      expect(result.stderr ?? result.stderrTail).toContain('mount /proc failed');
      expect(spawnFn).toHaveBeenCalledOnce();
    },
  );

  it.each([captureChild, runChild])(
    'preserves stdin and reports setup failures without retrying',
    async (launch) => {
      const child = fakeWorker();
      let prompt = '';
      child.stdin.on('data', (chunk) => (prompt += chunk));
      let scratch;
      const spawnFn = vi.fn((command, args, options) => {
        scratch = options.env.TMPDIR;
        child.send = vi.fn(() => {
          setImmediate(() => {
            child.emit('message', { type: 'sandbox.error', code: 'sandbox_start_failed' });
            child.emit('close', 1);
          });
        });
        return child;
      });
      const result = await withSandbox({ enabled: true, settings }, () =>
        launch({
          command: 'claude',
          args: ['-p'],
          env: { ANTHROPIC_API_KEY: 'fixture-only', NODE_OPTIONS: '--bad-hook' },
          promptViaStdin: true,
          prompt: 'test prompt',
          spawnFn,
        }),
      );
      expect(result).toMatchObject({ exitCode: 1, sandboxError: 'sandbox_start_failed' });
      expect(prompt).toBe('test prompt');
      expect(spawnFn).toHaveBeenCalledOnce();
      expect(spawnFn.mock.calls[0][2].env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(spawnFn.mock.calls[0][2].env.NODE_OPTIONS).toBeUndefined();
      expect(child.send.mock.calls[0][0].env.ANTHROPIC_API_KEY).toBe('fixture-only');
      expect(child.send.mock.calls[0][0].env.NODE_OPTIONS).toBeUndefined();
      expect(existsSync(scratch)).toBe(false);
    },
  );

  it.each(['callback', 'throw'])(
    'kills the worker and cleans up when IPC send fails: %s',
    async (mode) => {
      const child = fakeWorker();
      let scratch;
      const spawnFn = (command, args, options) => {
        scratch = options.env.TMPDIR;
        child.send = (request, callback) => {
          if (mode === 'throw') throw new Error('IPC failed');
          callback(new Error('IPC failed'));
        };
        return child;
      };
      const result = await withSandbox({ enabled: true, settings }, () =>
        captureChild({ command: 'kiro-cli', args: [], env: {}, spawnFn }),
      );
      expect(result.sandboxError).toBe('sandbox_start_failed');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(existsSync(scratch)).toBe(false);
    },
  );

  it.each([captureChild, runChild])(
    'logs cleanup failures without relabeling the command as a start failure',
    async (launch) => {
      const onEvent = vi.fn();
      const spawnFn = () => {
        const child = fakeWorker();
        child.send = () => {
          setImmediate(() => {
            child.emit('message', { type: 'sandbox.starting' });
            child.emit('message', { type: 'sandbox.cleanup_failed', step: 'manager' });
            child.emit('close', 7);
          });
        };
        return child;
      };
      const result = await withSandbox({ enabled: true, settings, onEvent }, () =>
        launch({ command: 'claude', args: [], env: {}, spawnFn }),
      );
      expect(result.exitCode).toBe(7);
      expect(result.sandboxError).toBeUndefined();
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'sandbox.cleanup_failed', step: 'manager' }),
      );
    },
  );

  it.each([captureChild, runChild])(
    'uses the enabled boolean even when settings are present',
    async (launch) => {
      const spawnFn = vi.fn(() => {
        const child = fakeWorker();
        setImmediate(() => child.emit('close', 0));
        return child;
      });
      await withSandbox({ enabled: false, settings }, () =>
        launch({ command: 'claude', args: ['--version'], env: {}, spawnFn }),
      );
      expect(spawnFn.mock.calls[0].slice(0, 2)).toEqual(['claude', ['--version']]);
      expect(spawnFn.mock.calls[0][2].stdio).not.toContain('ipc');
    },
  );

  it.each(
    [captureChild, runChild].flatMap((launch) =>
      ['timeout', 'credential'].map((trigger) => ({ launch, trigger })),
    ),
  )('waits for sandbox cleanup on $trigger ($launch.name)', async ({ launch, trigger }) => {
    vi.useFakeTimers();
    const session = createCredentialSession();
    const child = fakeWorker();
    const killProcessGroup = vi.fn();
    child.send = vi.fn((_request, callback) => callback?.());
    let settled = false;
    try {
      const pending = session.run(() =>
        withSandbox({ enabled: true, settings }, () =>
          launch({
            command: 'fixture',
            args: [],
            env: {},
            timeoutMs: trigger === 'timeout' ? 10 : 0,
            spawnFn: () => child,
            killProcessGroup,
          }),
        ),
      );
      void pending.then(() => (settled = true));
      if (trigger === 'credential') session.cancel();
      else await vi.advanceTimersByTimeAsync(10);
      expect(child.send).toHaveBeenCalledWith({ type: 'sandbox.cancel' }, expect.any(Function));
      expect(settled).toBe(false);
      expect(child.kill).not.toHaveBeenCalled();
      expect(killProcessGroup).not.toHaveBeenCalled();
      child.emit('close', 1);
      expect(await pending).toMatchObject({
        exitCode: null,
        ...(trigger === 'timeout' ? { timedOut: true } : { credentialError: 'credential_expired' }),
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(killProcessGroup).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      child.emit('close', 1);
      await session.release();
      vi.useRealTimers();
    }
  });

  it.each([captureChild, runChild])(
    'forces termination if sandbox cleanup hangs ($name)',
    async (launch) => {
      vi.useFakeTimers();
      const child = fakeWorker();
      child.pid = 123456;
      child.send = (_request, callback) => callback?.();
      const killProcessGroup = vi.fn();
      try {
        const pending = withSandbox({ enabled: true, settings }, () =>
          launch({
            command: 'fixture',
            args: [],
            env: {},
            timeoutMs: 10,
            spawnFn: () => child,
            killProcessGroup,
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
        expect(killProcessGroup).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        expect(await pending).toMatchObject({ exitCode: null, timedOut: true });
        expect(killProcessGroup).toHaveBeenCalledExactlyOnceWith(-123456, 'SIGKILL');
      } finally {
        child.emit('close', null);
        vi.useRealTimers();
      }
    },
  );

  it('does not interpret string booleans as enabling or disabling the sandbox', () => {
    expect(() => withSandbox({ enabled: 'false', settings }, () => {})).toThrow(
      'sandbox.enabled must be a boolean',
    );
  });
});

describe("the engine's own files in a sandbox", () => {
  const above = dirname(ENGINE_PRIVATE_DIRECTORY);
  const name = basename(ENGINE_PRIVATE_DIRECTORY);
  // Starts a command under a policy with these file rules and returns the
  // rules its worker received.
  const launchWith = async (filesystem, { launch = captureChild, cwd } = {}) => {
    let request;
    const spawnFn = vi.fn(() => {
      const child = fakeWorker();
      child.send = (message, callback) => {
        request = message;
        callback?.();
        setImmediate(() => {
          child.emit('message', { type: 'sandbox.starting' });
          child.emit('close', 0);
        });
      };
      return child;
    });
    const result = await withSandbox({ enabled: true, settings: { ...settings, filesystem } }, () =>
      launch({ command: 'fixture', args: [], env: {}, cwd, spawnFn }),
    );
    return { result, spawnFn, rules: request?.settings.filesystem, scratch: request?.env.TMPDIR };
  };
  const restricted = { allowWrite: ['/work'], denyRead: ['/secret'], denyWrite: ['/work/.env'] };

  it('are denied under a policy that switches file rules off, which keeps every other path writable', async () => {
    const { rules, scratch } = await launchWith({
      disabled: true,
      allowWrite: [],
      denyRead: [],
      denyWrite: [],
    });
    // SRT would apply no rule at all while `disabled` is true.
    expect(rules).toEqual({
      disabled: false,
      allowWrite: ['/', scratch],
      denyRead: [ENGINE_PRIVATE_DIRECTORY],
      denyWrite: [ENGINE_PRIVATE_DIRECTORY],
    });
  });

  it('are denied next to the rules of a restricted policy, which all stay', async () => {
    const { rules, scratch } = await launchWith({
      ...restricted,
      allowRead: ['/secret/public'],
      allowGitConfig: true,
    });
    expect(rules).toEqual({
      disabled: false,
      allowWrite: ['/work', scratch],
      denyRead: ['/secret', ENGINE_PRIVATE_DIRECTORY],
      allowRead: ['/secret/public'],
      denyWrite: ['/work/.env', ENGINE_PRIVATE_DIRECTORY],
      allowGitConfig: true,
    });
  });

  // SRT gives a read exception precedence over a read deny.
  it.each([
    ENGINE_PRIVATE_DIRECTORY,
    `${ENGINE_PRIVATE_DIRECTORY}/`,
    join(ENGINE_PRIVATE_DIRECTORY, 'git-credential-a1', 'git'),
    { path: ENGINE_PRIVATE_DIRECTORY, literal: true },
    `${ENGINE_PRIVATE_DIRECTORY}/**`,
    `${above}/elsewhere/../${name}`,
    `${above}/*`,
    `${above}/aidlc-*`,
    `${above}/aidlc-engin?`,
    `${above}/[!x]idlc-engine`,
    `${above}/*/git`,
    `${ENGINE_PRIVATE_DIRECTORY}/*/credential-helper.sh`,
    '/**/credential-helper.sh',
  ])('cannot be reopened by a read exception: %j', async (entry) => {
    const { result, spawnFn } = await launchWith({ ...restricted, allowRead: [entry] });
    expect(result).toMatchObject({ exitCode: null, sandboxError: 'sandbox_start_failed' });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('cannot be reopened by a read exception spelled from the working directory, the home directory or through a link', async () => {
    const links = mkdtempSync(join(tmpdir(), 'launcher-links-'));
    symlinkSync(above, join(links, 'temporary'));
    vi.stubEnv('HOME', above);
    try {
      for (const [entry, cwd] of [
        [name, above],
        [`./${name}/git-credential-a1`, above],
        [`~/${name}`],
        [join(links, 'temporary', name)],
        [join(links, 'temporary', '*')],
      ]) {
        const { result, spawnFn } = await launchWith(
          { ...restricted, allowRead: [entry] },
          { cwd },
        );
        expect(result, entry).toMatchObject({ sandboxError: 'sandbox_start_failed' });
        expect(spawnFn, entry).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(links, { recursive: true, force: true });
    }
  });

  it('fail a streamed command the same way', async () => {
    await expect(
      launchWith({ ...restricted, allowRead: [ENGINE_PRIVATE_DIRECTORY] }, { launch: runChild }),
    ).rejects.toThrow("reaches the engine's own files");
  });

  // An exception for a directory above restores nothing below a deny, and
  // these name or match no path in the directory.
  it.each([
    above,
    `${above}/**`,
    join(dirname(above), '*'),
    `${ENGINE_PRIVATE_DIRECTORY}-other`,
    join(above, 'elsewhere', name),
    `${above}/aidlc-srt-*`,
    `${above}/*.log`,
    '/usr/**/git',
    { path: `${above}/*`, literal: true },
  ])('leave a read exception for another path in place: %j', async (entry) => {
    const { rules, spawnFn } = await launchWith({ ...restricted, allowRead: [entry] });
    expect(spawnFn).toHaveBeenCalledOnce();
    expect(rules.allowRead).toEqual([entry]);
    expect(rules.denyRead).toContain(ENGINE_PRIVATE_DIRECTORY);
  });
});
