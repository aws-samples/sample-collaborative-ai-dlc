import { describe, it, expect, vi } from 'vitest';
import { checkInstalledClis, discoverInstalledClis } from '../cli/discover.js';

describe('CLI discovery', () => {
  it('probes Claude, Kiro, OpenCode, and Codex and returns installed binaries in stable order', async () => {
    const execFileFn = vi.fn(async (command) => {
      if (command === 'kiro-cli') throw new Error('ENOENT');
      return { stdout: 'version' };
    });
    expect(await discoverInstalledClis({ execFileFn })).toEqual(['claude', 'opencode', 'codex']);
    expect(execFileFn.mock.calls.map((call) => call[0])).toEqual([
      'claude',
      'kiro-cli',
      'opencode',
      'codex',
    ]);
    for (const call of execFileFn.mock.calls) {
      expect(call[1]).toEqual(['--version']);
    }
  });

  it('tells a check that failed from a binary that is not there', async () => {
    // What execFile rejects with: no such binary, a check killed at its
    // timeout, and a binary that exits with an error.
    const failures = {
      'kiro-cli': Object.assign(new Error('spawn kiro-cli ENOENT'), { code: 'ENOENT' }),
      opencode: Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }),
      codex: Object.assign(new Error('Command failed'), { code: 1 }),
    };
    const execFileFn = vi.fn(async (command) => {
      if (failures[command]) throw failures[command];
      return { stdout: 'version' };
    });

    expect(await checkInstalledClis({ execFileFn })).toEqual({
      installed: ['claude'],
      failed: ['opencode', 'codex'],
    });
    // Neither can be run, so neither is installed for an invocation.
    expect(await discoverInstalledClis({ execFileFn })).toEqual(['claude']);
  });
});
