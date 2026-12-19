import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateProjectBindings } from '../index.js';
import { getProvider } from '../../shared/git-providers.js';

// #1210: readiness of a GitLab platform identity binding. The token is one
// deployment-wide credential, so its own faults never invalidate a binding,
// while losing a repository (a role downgrade, or removal from a private
// project, which GitLab answers with 404) does.

vi.mock('../../shared/git-providers.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getProvider: vi.fn(),
}));

const SECRET = 'arn:aws:secretsmanager:us-east-1:111122223333:secret:gitlab-platform';
const BINDING = {
  projectId: 'p1',
  bindingKey: 'gitlab#group/web',
  provider: 'gitlab',
  repo: 'group/web',
  authType: 'gitlab-platform',
  credentialRef: 'gitlab-platform#gitlab.com',
  boundByUserId: 'member',
  actorId: 42,
  actorLogin: 'platform-bot',
  actorName: 'Platform Bot',
  actorEmail: '42+platform-bot@users.noreply.gitlab.com',
  status: 'active',
  capabilities: { repositoryWrite: true },
};

const ddbClient = () => {
  const updates = [];
  return {
    updates,
    send: vi.fn(async (command) => {
      if (command.constructor.name === 'UpdateCommand') {
        updates.push(command.input);
        return {};
      }
      return { Items: [BINDING] };
    }),
  };
};

const secretsClient = { send: vi.fn(async () => ({ SecretString: 'platform-token' })) };

let adapter;
const validate = (ddb) =>
  validateProjectBindings({
    projectId: 'p1',
    repos: [{ provider: 'gitlab', repo: 'group/web' }],
    ddbClient: ddb,
    ssmClient: {},
    secretsClient,
    stsClient: {},
  });

beforeEach(() => {
  vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
  vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', JSON.stringify({ 'gitlab.com': SECRET }));
  adapter = {
    instanceFor: () => undefined,
    oauth: { secretNameFor: vi.fn() },
    getRepositoryAccess: vi.fn(async () => ({ canRead: true, canWrite: true, accessLevel: 30 })),
    getAuthenticatedUser: vi.fn(async () => ({ id: 42, login: 'platform-bot' })),
  };
  vi.mocked(getProvider).mockReturnValue(adapter);
});
afterEach(() => vi.unstubAllEnvs());

describe('GitLab platform identity readiness', () => {
  it('is ready when the identity still reaches the repository as the same account', async () => {
    const ddb = ddbClient();
    await expect(validate(ddb)).resolves.toMatchObject({ ready: true });
    expect(adapter.getRepositoryAccess).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'platform-token' }),
      'group/web',
    );
    expect(ddb.updates).toEqual([]);
  });

  it('keeps the binding active on a rejected token and says a platform admin must act', async () => {
    adapter.getRepositoryAccess.mockRejectedValue(
      Object.assign(new Error('401 Unauthorized'), { status: 401 }),
    );
    const ddb = ddbClient();
    const result = await validate(ddb);
    expect(result.ready).toBe(false);
    expect(result.repositories[0]).toMatchObject({
      code: 'GITLAB_PLATFORM_UNAUTHORIZED',
      reason: expect.stringContaining('platform administrator'),
    });
    expect(ddb.updates).toEqual([]);
  });

  it('invalidates the binding when the identity loses Developer access', async () => {
    adapter.getRepositoryAccess.mockResolvedValue({ canRead: true, canWrite: false });
    const ddb = ddbClient();
    const result = await validate(ddb);
    expect(result.repositories[0].code).toBe('INSUFFICIENT_REPOSITORY_ACCESS');
    expect(ddb.updates).toHaveLength(1);
    expect(ddb.updates[0].ExpressionAttributeValues[':reason']).toBe('repository_access_revoked');
  });

  it('invalidates the binding when the identity is removed from a private project', async () => {
    adapter.getRepositoryAccess.mockRejectedValue(
      Object.assign(new Error('404 Project Not Found'), { status: 404 }),
    );
    const ddb = ddbClient();
    const result = await validate(ddb);
    expect(result.repositories[0].code).toBe('INSUFFICIENT_REPOSITORY_ACCESS');
    expect(ddb.updates[0].ExpressionAttributeValues[':reason']).toBe('repository_access_revoked');
  });

  it('is not ready, and invalidates nothing, when the token is another account', async () => {
    adapter.getAuthenticatedUser.mockResolvedValue({ id: 7, login: 'someone-else' });
    const ddb = ddbClient();
    const result = await validate(ddb);
    expect(result.repositories[0]).toMatchObject({
      code: 'GITLAB_PLATFORM_ACCOUNT_CHANGED',
      reason: expect.stringContaining('Rebind'),
    });
    expect(ddb.updates).toEqual([]);
  });

  it('keeps the AWS error out of the result when the secret cannot be read', async () => {
    secretsClient.send.mockRejectedValueOnce(
      Object.assign(new Error(`not authorized on ${SECRET}`), { name: 'AccessDeniedException' }),
    );
    const ddb = ddbClient();
    const result = await validate(ddb);
    expect(result.repositories[0].code).toBe('GITLAB_PLATFORM_UNAVAILABLE');
    expect(JSON.stringify(result)).not.toContain('arn:');
    expect(ddb.updates).toEqual([]);
  });
});
