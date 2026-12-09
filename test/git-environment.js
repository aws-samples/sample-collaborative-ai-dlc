import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';

// Fixture repositories must not inherit signing, credential helpers, URL
// rewrites, templates, or the repository/index exported by a committing hook.
// Tests of Git configuration can still supply explicit per-command overrides.
export const gitTestEnvironment = (inherited = process.env) => ({
  ...Object.fromEntries(Object.entries(inherited).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

export const isolateGitForTests = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aidlc-test-git-config-'));
  const environment = gitTestEnvironment();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) delete process.env[key];
  }
  // Runtime trustDirectory writes safe.directory here. Give each suite its own
  // writable config, while fixture builders can use the read-only default.
  const config = path.join(root, 'config');
  writeFileSync(config, '');
  Object.assign(process.env, environment, { GIT_CONFIG_GLOBAL: config });
  return () => rmSync(root, { recursive: true, force: true });
};
