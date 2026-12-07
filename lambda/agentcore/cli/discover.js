// Discover which supported agent CLIs are actually installed in the image, by
// probing each driver's binary with `--version`. The image installs all of them;
// this lets selectCli pick from what's present (and lets a slimmer image work).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SUPPORTED_CLIS, getDriver } from './drivers.js';

const execFileAsync = promisify(execFile);

// 'installed' when `--version` ran, 'absent' when there is no such binary, and
// 'failed' when the check itself did not work out: it timed out, or the binary
// could not be started or exited with an error. A failed check says nothing
// about the image, so it is reported apart from an absent binary.
const probe = async (cli, exec = execFileAsync) => {
  const command = getDriver(cli).buildInvocation({ prompt: '', mcpConfigPath: '' }).command;
  try {
    await exec(command, ['--version'], { timeout: 10_000 });
    return 'installed';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'absent' : 'failed';
  }
};

// `installed`: the CLIs that can be run. `failed`: the ones whose check failed.
// Neither list has a CLI whose binary is absent.
export const checkInstalledClis = async ({ execFileFn = execFileAsync } = {}) => {
  const results = await Promise.all(
    SUPPORTED_CLIS.map(async (cli) => [cli, await probe(cli, execFileFn)]),
  );
  const clisWith = (outcome) =>
    results.filter(([, result]) => result === outcome).map(([cli]) => cli);
  return { installed: clisWith('installed'), failed: clisWith('failed') };
};

export const discoverInstalledClis = async (options) =>
  (await checkInstalledClis(options)).installed;
