import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { normalizeCredentialLease } from '../../shared/agent-credential-lease.js';
import { createCredentialSession } from '../credential-session.js';

/**
 * Invocation-scoped credential preparation, not a production CLI registration
 * or sandbox. The hosted runner still needs separate runtime qualification.
 */
export async function createCopilotCredentialSession({
  lease,
  root,
  pathValue,
  now = Date.now,
  logger = console,
}) {
  const normalized = normalizeCredentialLease(lease);
  if (
    !path.isAbsolute(root ?? '') ||
    typeof pathValue !== 'string' ||
    !pathValue ||
    normalized.material?.type !== 'github-user-token' ||
    !/^(gho_|ghu_)[A-Za-z0-9_]+$/.test(normalized.material.value ?? '') ||
    !normalized.expiresAt ||
    normalized.expiresAt <= now() ||
    !normalized.authorizationExpiresAt ||
    normalized.authorizationExpiresAt <= now() ||
    normalized.expiresAt > normalized.authorizationExpiresAt
  )
    throw Object.assign(
      new Error('An unexpired invocation-scoped Copilot user lease is required'),
      { code: 'COPILOT_CREDENTIAL_UNAVAILABLE' },
    );
  const home = await mkdtemp(path.join(root, 'copilot-auth-'));
  const session = createCredentialSession({
    now,
    expiresAt: normalized.expiresAt,
    authorizationExpiresAt: normalized.authorizationExpiresAt,
    expirationCode: 'COPILOT_CREDENTIAL_EXPIRED',
    authorizationExpirationCode: 'COPILOT_AUTHORIZATION_EXPIRED',
    env: {
      PATH: pathValue,
      HOME: home,
      COPILOT_HOME: home,
      GH_CONFIG_DIR: path.join(home, 'gh'),
      XDG_CONFIG_HOME: path.join(home, 'xdg'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      COPILOT_AUTO_UPDATE: 'false',
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_EC2_METADATA_DISABLED: 'true',
    },
    credentialEnvironment: { COPILOT_GITHUB_TOKEN: normalized.material.value },
  });
  const cleanup = async () => {
    try {
      await rm(home, { recursive: true, force: true });
    } catch (error) {
      logger.error('Copilot invocation directory cleanup failed', {
        code: error.code ?? error.name,
      });
      throw error;
    }
  };
  try {
    session.own(cleanup);
  } catch (error) {
    await session.release();
    await cleanup();
    throw error;
  }
  return session;
}
