import { expect, it } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCopilotCredentialSession } from '../../../agentcore/cli/copilot-credentials.js';
import { currentCredentialSession } from '../../../agentcore/credential-session.js';

it('isolates per-user credentials and cancels expired invocations without an ambient credential fallback', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'aidlc-copilot-lease-test-'));
  let time = Date.now();
  const lease = (value) => ({
    version: 1,
    material: { type: 'github-user-token', value },
    expiresAt: time + 10000,
    authorizationExpiresAt: time + 20000,
  });
  let first, second;
  try {
    first = await createCopilotCredentialSession({
      root,
      pathValue: '/usr/bin',
      lease: lease('gho_fixtureA'),
      now: () => time,
    });
    second = await createCopilotCredentialSession({
      root,
      pathValue: '/usr/bin',
      lease: lease('gho_fixtureB'),
      now: () => time,
    });
    expect(first.env.COPILOT_HOME).not.toBe(second.env.COPILOT_HOME);
    expect(first.env).not.toHaveProperty('GH_TOKEN');
    expect(first.env).not.toHaveProperty('GITHUB_TOKEN');
    expect(first.env).not.toHaveProperty('AZURE_CLIENT_SECRET');
    expect(first.credentialEnvironment).toEqual({ COPILOT_GITHUB_TOKEN: 'gho_fixtureA' });
    await Promise.all([
      first.run(async () =>
        expect(currentCredentialSession().credentialEnvironment.COPILOT_GITHUB_TOKEN).toBe(
          'gho_fixtureA',
        ),
      ),
      second.run(async () =>
        expect(currentCredentialSession().credentialEnvironment.COPILOT_GITHUB_TOKEN).toBe(
          'gho_fixtureB',
        ),
      ),
    ]);
    const home = first.env.HOME;
    await first.release();
    await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(second.credentialEnvironment.COPILOT_GITHUB_TOKEN).toBe('gho_fixtureB');
    time += 10001;
    expect(() => second.credentialEnvironment).toThrow(/no longer available/);
    expect(second.signal.aborted).toBe(true);
  } finally {
    if (first && !first.disposed) await first.release();
    if (second && !second.disposed) await second.release();
    await rm(root, { recursive: true, force: true });
  }
});
