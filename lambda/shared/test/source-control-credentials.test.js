import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../git-token.js', () => ({
  discoverGitHubInstallation: vi.fn(),
  ensureFreshGitToken: vi.fn(),
  getGitHubAppIdentity: vi.fn(),
  getInstallationToken: vi.fn(),
  validateGitHubAppInstallation: vi.fn(),
}));
vi.mock('../git-connection-store.js', () => ({
  getGitConnection: vi.fn(),
}));
vi.mock('../github-auth-config.js', () => ({
  getGitHubAppConfig: vi.fn(),
}));
vi.mock('../git-providers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getProvider: vi.fn(actual.getProvider) };
});

import {
  missingScopes,
  parseScopes,
  verifyBindingCredential,
  verifyCodeCommitRoleBinding,
  verifyOAuthBinding,
  verifyGitHubAppBinding,
  resolveBindingCredential,
} from '../source-control-credentials.js';
import {
  discoverGitHubInstallation,
  ensureFreshGitToken,
  getGitHubAppIdentity,
  getInstallationToken,
  validateGitHubAppInstallation,
} from '../git-token.js';
import { getGitConnection } from '../git-connection-store.js';
import { getGitHubAppConfig } from '../github-auth-config.js';
import { getProvider } from '../git-providers.js';

describe('source-control credential validation', () => {
  it('normalizes comma and whitespace separated OAuth scopes', () => {
    expect([...parseScopes('repo, workflow read:user')]).toEqual(['repo', 'workflow', 'read:user']);
  });

  it('requires the complete GitHub private-repository scope set', () => {
    expect(missingScopes({ scope: 'workflow read:user' }, 'github')).toEqual(['repo']);
    expect(missingScopes({ scope: 'repo workflow read:user' }, 'github')).toEqual([]);
  });

  it('requires GitLab api and read_user scopes', () => {
    expect(missingScopes({ scope: 'api' }, 'gitlab')).toEqual(['read_user']);
    expect(missingScopes({ scope: 'api read_user' }, 'gitlab')).toEqual([]);
  });
});

describe('Azure Repos space delegation', () => {
  const provider = 'azure-devops';
  const repo = 'azure-devops:example/team/app';
  const scope = '499b84ac-1321-427f-aa17-267ca6975798/vso.code_write vso.profile vso.work_write';
  const input = {
    ddb: {},
    ssm: {},
    secrets: {},
    userId: 'owner',
    provider,
    repo,
    confirmDelegation: true,
  };
  const identity = { login: 'user', authorName: 'Developer', authorEmail: 'dev@example.org' };
  beforeEach(async () => {
    const adapter = (await vi.importActual('../git-providers.js')).getProvider(provider);
    getProvider.mockReturnValue({
      ...adapter,
      getRepositoryAccess: vi.fn().mockResolvedValue({ canRead: true, canWrite: true }),
      getAuthenticatedUser: vi.fn().mockResolvedValue(identity),
    });
    getGitConnection.mockResolvedValue({
      parameterName: '/test/dev/git-token/owner/azure-devops',
      scope,
    });
    ensureFreshGitToken.mockResolvedValue('test-access');
  });
  it('resolves a verified delegated identity for Git and refreshes on rejection', async () => {
    const binding = await verifyOAuthBinding(input);
    expect(binding).toMatchObject({
      authType: 'azure-devops-oauth',
      actorName: 'Developer',
      capabilities: { repositoryWrite: true, issues: 'none' },
    });
    const credential = await resolveBindingCredential({
      ddb: input.ddb,
      ssm: input.ssm,
      secrets: input.secrets,
      binding: {
        status: 'active',
        repo,
        provider,
        authType: binding.authType,
        credentialRef: binding.credentialRef,
        connectionUserId: binding.connectionUserId,
        actorLogin: binding.actorLogin,
        actorName: binding.actorName,
        actorEmail: binding.actorEmail,
      },
    });
    expect(credential).toMatchObject({
      token: 'test-access',
      username: 'x-access-token',
      actor: identity.login,
      committer: { name: identity.authorName, email: identity.authorEmail },
    });
    await credential.refresh();
    expect(ensureFreshGitToken).toHaveBeenLastCalledWith(
      expect.objectContaining({ staleToken: 'test-access', gitProvider: provider }),
    );
  });
  it('rejects scope from another resource, unconfirmed delegation and read-only access', async () => {
    expect(
      missingScopes(
        { scope: scope.replace('499b84ac-1321-427f-aa17-267ca6975798', 'another-resource') },
        provider,
      ),
    ).toEqual(['vso.code_write']);
    await expect(verifyOAuthBinding({ ...input, confirmDelegation: false })).rejects.toMatchObject({
      code: 'DELEGATION_CONFIRMATION_REQUIRED',
    });
    getProvider().getRepositoryAccess.mockResolvedValue({ canRead: true, canWrite: false });
    await expect(verifyOAuthBinding(input)).rejects.toMatchObject({
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
    });
  });
  // The connection of a repository of the methodology, which is only fetched.
  it('verifies a repository that is only read: read access is enough, and no more is recorded', async () => {
    getProvider().getRepositoryAccess.mockResolvedValue({ canRead: true, canWrite: false });
    expect(await verifyOAuthBinding({ ...input, access: 'read' })).toMatchObject({
      authType: 'azure-devops-oauth',
      connectionUserId: 'owner',
      capabilities: { contents: 'read', repositoryWrite: false, workflows: 'none' },
    });
    // An identity that could write gives the space a read connection all the same.
    getProvider().getRepositoryAccess.mockResolvedValue({ canRead: true, canWrite: true });
    expect((await verifyOAuthBinding({ ...input, access: 'read' })).capabilities).toMatchObject({
      contents: 'read',
      pullRequests: 'read',
      repositoryWrite: false,
    });
  });
  it('refuses a read connection without read access, without the confirmation, and for an unknown access', async () => {
    getProvider().getRepositoryAccess.mockResolvedValue({ canRead: false, canWrite: false });
    await expect(verifyOAuthBinding({ ...input, access: 'read' })).rejects.toMatchObject({
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
      message: 'Repository read access is required',
    });
    await expect(
      verifyOAuthBinding({ ...input, access: 'read', confirmDelegation: false }),
    ).rejects.toMatchObject({ code: 'DELEGATION_CONFIRMATION_REQUIRED' });
    await expect(
      verifyBindingCredential({ ...input, authType: 'azure-devops-oauth', access: 'admin' }),
    ).rejects.toThrow('Unsupported binding access');
  });
});

describe('verifyGitHubAppBinding without workflows:write', () => {
  const ssm = {};
  const secrets = {};

  beforeEach(() => {
    vi.clearAllMocks();
    getGitHubAppConfig.mockResolvedValue({ appId: '12345' });
    discoverGitHubInstallation.mockResolvedValue({
      installationId: '67890',
      installationAccount: 'my-org',
    });
    getInstallationToken.mockResolvedValue('ghs_token');
    getGitHubAppIdentity.mockResolvedValue({
      login: 'app[bot]',
      name: 'App',
      email: 'app@users.noreply.github.com',
    });
    getProvider.mockReturnValue({
      getRepositoryAccess: vi.fn().mockResolvedValue({ canRead: true, canWrite: true }),
    });
  });

  // The connection of a repository of the methodology, which is only fetched.
  it('verifies a repository that is only read with the read mint, and asks the installation for no write permission', async () => {
    // An installation that could not be bound for delivery.
    validateGitHubAppInstallation.mockRejectedValue(
      new Error('GitHub App installation is missing required permissions: contents:write'),
    );
    getProvider.mockReturnValue({
      getRepositoryAccess: vi.fn().mockResolvedValue({ canRead: true, canWrite: false }),
    });

    const binding = await verifyGitHubAppBinding({
      ssm,
      secrets,
      repo: 'my-org/methodology',
      access: 'read',
    });

    expect(validateGitHubAppInstallation).not.toHaveBeenCalled();
    // The permissions a read is given later, for this one repository.
    expect(getInstallationToken).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        installationId: '67890',
        repositories: ['my-org/methodology'],
        permissions: { contents: 'read', metadata: 'read', issues: 'read', pull_requests: 'read' },
      }),
    );
    expect(binding).toMatchObject({
      authType: 'github-app',
      credentialRef: 'github-app#67890',
      installationId: '67890',
      installationAccount: 'my-org',
      capabilities: { contents: 'read', repositoryWrite: false, workflows: 'none' },
    });
    expect(binding.capabilities).not.toHaveProperty('appPermissions');
  });

  it('refuses a read connection for a repository the installation does not give a token for', async () => {
    getInstallationToken.mockRejectedValue(
      Object.assign(new Error('not accessible'), { code: 'APP_INSTALLATION_UNAVAILABLE' }),
    );

    await expect(
      verifyGitHubAppBinding({ ssm, secrets, repo: 'my-org/elsewhere', access: 'read' }),
    ).rejects.toMatchObject({ code: 'APP_INSTALLATION_UNAVAILABLE' });
  });

  it('binds successfully and records the reduced workflows capability', async () => {
    validateGitHubAppInstallation.mockResolvedValue({
      accountLogin: 'my-org',
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
      missingOptionalPermissions: ['workflows:write'],
    });

    const credential = await verifyGitHubAppBinding({ ssm, secrets, repo: 'my-org/repo' });

    expect(credential.capabilities.workflows).toBe('none');
    // The verification mint must not request the permission GitHub would reject.
    expect(getInstallationToken).toHaveBeenCalledWith(
      expect.objectContaining({
        permissions: { contents: 'write', pull_requests: 'write' },
      }),
    );
  });

  it('records workflows:write and requests it when granted', async () => {
    validateGitHubAppInstallation.mockResolvedValue({
      accountLogin: 'my-org',
      permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
      missingOptionalPermissions: [],
    });

    const credential = await verifyGitHubAppBinding({ ssm, secrets, repo: 'my-org/repo' });

    expect(credential.capabilities.workflows).toBe('write');
    expect(getInstallationToken).toHaveBeenCalledWith(
      expect.objectContaining({
        permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
      }),
    );
  });

  it('does not require user-style push/admin permissions on the repo probe', async () => {
    validateGitHubAppInstallation.mockResolvedValue({
      accountLogin: 'my-org',
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
      missingOptionalPermissions: ['workflows:write'],
    });
    // GET /repos with an installation token: `permissions` is user-authority
    // shaped and comes back absent/all-false even when the App has
    // Contents: Read & write — canWrite:false despite full write authority.
    getProvider.mockReturnValue({
      getRepositoryAccess: vi
        .fn()
        .mockResolvedValue({ canRead: true, canWrite: false, permissions: {} }),
    });

    const credential = await verifyGitHubAppBinding({ ssm, secrets, repo: 'my-org/repo' });

    expect(credential.capabilities.repositoryWrite).toBe(true);
    expect(credential.capabilities.contents).toBe('write');
  });

  it('still fails when the installation cannot see the repository at all', async () => {
    validateGitHubAppInstallation.mockResolvedValue({
      accountLogin: 'my-org',
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
      missingOptionalPermissions: [],
    });
    getProvider.mockReturnValue({
      getRepositoryAccess: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 })),
    });

    await expect(verifyGitHubAppBinding({ ssm, secrets, repo: 'my-org/repo' })).rejects.toThrow(
      /Not Found/,
    );
  });
});

describe('resolveBindingCredential app-binding permission scoping', () => {
  const base = {
    authType: 'github-app',
    provider: 'github',
    repo: 'my-org/repo',
    status: 'active',
    installationId: '67890',
    credentialRef: 'app#67890',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getGitHubAppConfig.mockResolvedValue({ appId: '12345' });
    getInstallationToken.mockResolvedValue('ghs_token');
  });

  it('requests issue and pull-request permissions for read operations', async () => {
    await resolveBindingCredential({
      ddb: {},
      ssm: {},
      secrets: {},
      binding: { ...base, capabilities: { repositoryWrite: true, workflows: 'none' } },
      requiredAccess: 'read',
    });
    expect(getInstallationToken).toHaveBeenCalledWith(
      expect.objectContaining({
        permissions: {
          contents: 'read',
          metadata: 'read',
          issues: 'read',
          pull_requests: 'read',
        },
      }),
    );
  });

  it('omits workflows:write for a binding verified without it', async () => {
    await resolveBindingCredential({
      ddb: {},
      ssm: {},
      secrets: {},
      binding: { ...base, capabilities: { repositoryWrite: true, workflows: 'none' } },
    });
    expect(getInstallationToken).toHaveBeenCalledWith(
      expect.objectContaining({
        permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
      }),
    );
  });

  it('requests workflows:write for a binding verified with it', async () => {
    await resolveBindingCredential({
      ddb: {},
      ssm: {},
      secrets: {},
      binding: { ...base, capabilities: { repositoryWrite: true, workflows: 'write' } },
    });
    expect(getInstallationToken).toHaveBeenCalledWith(
      expect.objectContaining({
        permissions: {
          contents: 'write',
          pull_requests: 'write',
          issues: 'write',
          workflows: 'write',
        },
      }),
    );
  });
});

describe('resolveBindingCredential GitLab 401 retry support', () => {
  const binding = {
    authType: 'gitlab-oauth',
    provider: 'gitlab',
    repo: 'group/web',
    status: 'active',
    connectionUserId: 'u1',
    credentialRef: 'oauth#gitlab#u1',
    capabilities: { repositoryWrite: true },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getProvider.mockReset();
    getGitConnection.mockResolvedValue({
      userId: 'u1',
      provider: 'gitlab',
      parameterName: '/proj/dev/git-token/gitlab/u1',
      scope: 'api read_user',
    });
    ensureFreshGitToken.mockResolvedValue('gl-token');
  });

  it('requires the delegated credential reference for the repository host', async () => {
    const instance = 'git.example.org';
    vi.stubEnv('GITLAB_INSTANCE_SECRETS', JSON.stringify({ [instance]: 'gitlab-example' }));
    try {
      const scoped = { ...binding, repo: `gitlab:${instance}/${binding.repo}` };
      const resolve = (b) =>
        resolveBindingCredential({ ddb: {}, ssm: {}, secrets: {}, binding: b });
      await expect(resolve(scoped)).rejects.toMatchObject({ code: 'CONNECTION_REQUIRED' });
      expect(ensureFreshGitToken).not.toHaveBeenCalled();
      await expect(
        resolve({ ...scoped, credentialRef: `oauth#gitlab#u1#${instance}` }),
      ).resolves.toMatchObject({ token: 'gl-token' });
      expect(getGitConnection).toHaveBeenLastCalledWith({}, 'u1', 'gitlab', instance);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('exposes a refresh callback that forces past the rejected token', async () => {
    const credential = await resolveBindingCredential({ ddb: {}, ssm: {}, secrets: {}, binding });
    expect(credential.token).toBe('gl-token');
    expect(typeof credential.refresh).toBe('function');

    ensureFreshGitToken.mockResolvedValue('gl-rotated');
    await expect(credential.refresh()).resolves.toBe('gl-rotated');
    expect(ensureFreshGitToken).toHaveBeenLastCalledWith(
      expect.objectContaining({ staleToken: 'gl-token', gitProvider: 'gitlab' }),
    );
  });

  it('does not expose a refresh callback for github-app bindings', async () => {
    getGitHubAppConfig.mockResolvedValue({ appId: '12345' });
    getInstallationToken.mockResolvedValue('ghs_token');
    const credential = await resolveBindingCredential({
      ddb: {},
      ssm: {},
      secrets: {},
      binding: {
        authType: 'github-app',
        provider: 'github',
        repo: 'org/repo',
        status: 'active',
        installationId: '67890',
        credentialRef: 'github-app#67890',
        capabilities: { repositoryWrite: true, workflows: 'write' },
      },
    });
    expect(credential.refresh).toBeUndefined();
  });
});

describe('verifyCodeCommitRoleBinding (platform connection, #531)', () => {
  const ROLE = 'arn:aws:iam::123456789012:role/aidlc-codecommit-access';
  const OTHER_ROLE = 'arn:aws:iam::210987654321:role/someone-elses-role';
  const EXTERNAL_ID = 'aidlc:0f8fad5b-d9cb-469f-a165-70867728950e';
  const REPO = 'arn:aws:codecommit:eu-west-1:123456789012:demo';

  const ssmReturning = (value) => ({
    async send(command) {
      if (command.constructor.name === 'GetParameterCommand') {
        return { Parameter: { Value: value } };
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    },
  });

  const stsOk = () => ({
    calls: [],
    async send(command) {
      this.calls.push(command);
      return {
        Credentials: {
          AccessKeyId: 'ASIA',
          SecretAccessKey: 's',
          SessionToken: 't',
          Expiration: new Date(),
        },
        AssumedRoleUser: { Arn: 'arn:aws:sts::123456789012:assumed-role/x/y' },
      };
    },
  });

  let env;
  beforeEach(() => {
    env = { ...process.env };
    process.env.CODECOMMIT_EXTERNAL_ID = EXTERNAL_ID;
    process.env.CODECOMMIT_CONNECTION_PARAM = '/aidlc/dev/codecommit-connection';
    getProvider.mockImplementation((provider) => {
      if (provider === 'codecommit') {
        return { getRepositoryAccess: async () => ({ canRead: true, canWrite: true }) };
      }
      throw new Error(`unexpected provider ${provider}`);
    });
  });

  it('takes the role from the connection and the external id from the env, ignoring the selection', async () => {
    const sts = stsOk();
    const credential = await verifyCodeCommitRoleBinding({
      ssm: ssmReturning(JSON.stringify({ roleArn: ROLE, region: 'eu-west-1' })),
      sts,
      repo: REPO,
      // A selection that tries to name a different role/external id is ignored.
      selection: { roleArn: OTHER_ROLE, externalId: 'aidlc:ffffffff-ffff-ffff-ffff-ffffffffffff' },
    });
    expect(credential.authType).toBe('codecommit-role');
    expect(credential.roleArn).toBe(ROLE);
    expect(credential.externalId).toBe(EXTERNAL_ID);
    expect(sts.calls[0].input.RoleArn).toBe(ROLE);
    expect(sts.calls[0].input.ExternalId).toBe(EXTERNAL_ID);
  });

  // The connection of a repository of the methodology, which is only fetched.
  it('verifies a repository that is only read with the read session policy, and records no write', async () => {
    const sts = stsOk();
    const ssm = ssmReturning(JSON.stringify({ roleArn: ROLE, region: 'eu-west-1' }));

    const read = await verifyCodeCommitRoleBinding({ ssm, sts, repo: REPO, access: 'read' });
    const written = await verifyCodeCommitRoleBinding({ ssm, sts, repo: REPO });

    const sids = (call) =>
      JSON.parse(call.input.Policy).Statement.map((statement) => statement.Sid);
    expect(sids(sts.calls[0])).toEqual(['GitRead', 'ApiRead']);
    expect(sids(sts.calls[1])).toEqual(['GitRead', 'ApiRead', 'GitWrite', 'ApiWrite']);
    expect(read.capabilities).toMatchObject({ contents: 'read', repositoryWrite: false });
    expect(written.capabilities).toMatchObject({ contents: 'write', repositoryWrite: true });
    expect(read.credentialRef).toBe(written.credentialRef);
  });

  it('throws CODECOMMIT_NOT_CONFIGURED when no connection is set (bind returns the 409)', async () => {
    const sts = stsOk();
    await expect(
      verifyCodeCommitRoleBinding({
        ssm: ssmReturning('{}'),
        sts,
        repo: REPO,
        selection: {},
      }),
    ).rejects.toMatchObject({ code: 'CODECOMMIT_NOT_CONFIGURED' });
    // Nothing is assumed when there is no connection.
    expect(sts.calls).toHaveLength(0);
  });

  it('binds only in the connection region, even when the role allows more (review #578)', async () => {
    // One role that AWS would let reach both regions: the connection region
    // binds, the other is refused before STS (no write: see the handler test).
    const connectionSsm = ssmReturning(JSON.stringify({ roleArn: ROLE, region: 'eu-west-1' }));
    const okSts = stsOk();
    const bound = await verifyCodeCommitRoleBinding({
      ssm: connectionSsm,
      sts: okSts,
      repo: REPO,
      selection: {},
    });
    expect(bound.region).toBe('eu-west-1');
    expect(okSts.calls).toHaveLength(1);

    const deniedSts = stsOk();
    await expect(
      verifyCodeCommitRoleBinding({
        ssm: connectionSsm,
        sts: deniedSts,
        repo: 'arn:aws:codecommit:us-west-2:123456789012:demo',
        selection: {},
      }),
    ).rejects.toMatchObject({ code: 'CODECOMMIT_REGION_MISMATCH' });
    expect(deniedSts.calls).toHaveLength(0);
  });

  // Guard, not proof of the fix: runtime never read the connection region.
  // It pins that the region check stays a bind-time check only.
  it('resolveBindingCredential keeps a binding pinned to its stored region after the connection region changes', async () => {
    const sts = stsOk();
    const binding = {
      status: 'active',
      authType: 'codecommit-role',
      provider: 'codecommit',
      repo: REPO,
      roleArn: ROLE,
      externalId: EXTERNAL_ID,
      region: 'eu-west-1',
      credentialRef: `codecommit-role#${ROLE}#${EXTERNAL_ID}`,
      actorName: 'AIDLC',
      actorEmail: 'aidlc@example.com',
      actorLogin: ROLE,
    };
    const resolved = await resolveBindingCredential({
      ddb: {},
      ssm: ssmReturning(JSON.stringify({ roleArn: ROLE, region: 'us-west-2' })),
      secrets: {},
      sts,
      binding,
      requiredAccess: 'write',
      executionId: 'exec-1',
    });
    expect(resolved.token.accessKeyId).toBe('ASIA');
    expect(sts.calls).toHaveLength(1);
  });

  it('rejects an unreadable repository with INSUFFICIENT_REPOSITORY_ACCESS', async () => {
    getProvider.mockImplementation(() => ({
      getRepositoryAccess: async () => ({ canRead: false, canWrite: false }),
    }));
    await expect(
      verifyCodeCommitRoleBinding({
        ssm: ssmReturning(JSON.stringify({ roleArn: ROLE, region: 'eu-west-1' })),
        sts: stsOk(),
        repo: REPO,
        selection: {},
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_REPOSITORY_ACCESS' });
  });

  it('resolveBindingCredential keeps assuming the role recorded on the binding, not the one the connection now names', async () => {
    // A binding verified under role A keeps A even after the admin saves role B
    // The runtime resolver reads the binding, never the connection.
    const ROLE_B = 'arn:aws:iam::555555555555:role/new-platform-role';
    const sts = stsOk();
    getProvider.mockImplementation(() => ({
      getRepositoryAccess: async () => ({ canRead: true, canWrite: true }),
    }));
    const binding = {
      status: 'active',
      authType: 'codecommit-role',
      provider: 'codecommit',
      repo: REPO,
      roleArn: ROLE,
      externalId: EXTERNAL_ID,
      credentialRef: `codecommit-role#${ROLE}#${EXTERNAL_ID}`,
      actorName: 'AIDLC',
      actorEmail: 'aidlc@example.com',
      actorLogin: ROLE,
    };
    // The connection now names role B, but the resolver must ignore it.
    const resolved = await resolveBindingCredential({
      ddb: {},
      ssm: ssmReturning(JSON.stringify({ roleArn: ROLE_B, region: 'eu-west-1' })),
      secrets: {},
      sts,
      binding,
      requiredAccess: 'write',
      executionId: 'exec-1',
    });
    expect(resolved.token.accessKeyId).toBe('ASIA');
    expect(sts.calls[0].input.RoleArn).toBe(ROLE);
    expect(sts.calls[0].input.RoleArn).not.toBe(ROLE_B);
  });

  afterEach(() => {
    process.env = env;
  });
});

describe('GitHub Enterprise credential isolation', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('refuses a GitHub.com App binding reference on a private host before minting a token', async () => {
    vi.clearAllMocks();
    const repo = 'github:github.example.org/acme/widgets';
    getGitHubAppConfig.mockResolvedValue({ appId: '123' });
    await expect(
      resolveBindingCredential({
        ddb: {},
        ssm: {},
        secrets: {},
        binding: {
          authType: 'github-app',
          provider: 'github',
          repo,
          status: 'active',
          installationId: '1',
          appId: '123',
          credentialRef: 'github-app#1',
        },
      }),
    ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
    expect(discoverGitHubInstallation).not.toHaveBeenCalled();
    expect(getInstallationToken).not.toHaveBeenCalled();
  });
  it('will not resolve an enterprise binding through a public credential reference', async () => {
    const actual = await vi.importActual('../git-providers.js');
    vi.mocked(getProvider).mockImplementation(actual.getProvider);
    vi.clearAllMocks();
    const instance = 'github.example.org';
    vi.stubEnv('GITHUB_INSTANCE_SECRETS', JSON.stringify({ [instance]: 'enterprise-app' }));
    vi.mocked(getGitConnection).mockResolvedValue({
      parameterName: '/private',
      instance,
      scope: 'repo workflow read:user user:email',
    });
    vi.mocked(ensureFreshGitToken).mockResolvedValue('enterprise-token');
    const binding = {
      provider: 'github',
      repo: `github:${instance}/acme/widgets`,
      authType: 'github-oauth',
      status: 'active',
      connectionUserId: 'u1',
      credentialRef: 'oauth#github#u1',
    };
    await expect(
      resolveBindingCredential({ ddb: {}, ssm: {}, secrets: {}, binding }),
    ).rejects.toMatchObject({ code: 'CONNECTION_REQUIRED' });
    expect(ensureFreshGitToken).not.toHaveBeenCalled();
    await expect(
      resolveBindingCredential({
        ddb: {},
        ssm: {},
        secrets: {},
        binding: { ...binding, credentialRef: `oauth#github#u1#${instance}` },
      }),
    ).resolves.toMatchObject({ token: 'enterprise-token' });
    expect(getGitConnection).toHaveBeenLastCalledWith({}, 'u1', 'github', instance);
  });
});

describe('GitLab platform identity bindings (#1210)', () => {
  const repo = 'group/web';
  const SECRET = 'arn:aws:secretsmanager:us-east-1:111122223333:secret:gitlab-platform';
  const bot = {
    id: 42,
    login: 'platform-bot',
    authorName: 'Platform Bot',
    authorEmail: '42+platform-bot@users.noreply.gitlab.com',
  };
  const input = {
    ddb: {},
    ssm: {},
    provider: 'gitlab',
    repo,
    authType: 'gitlab-platform',
    userId: 'member',
    actorName: 'Member Name',
  };
  let memberAccess;
  let platformAccess;
  let secrets;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', JSON.stringify({ 'gitlab.com': SECRET }));
    memberAccess = { canRead: true, canWrite: true, accessLevel: 30 };
    platformAccess = { canRead: true, canWrite: true, accessLevel: 30 };
    const adapter = (await vi.importActual('../git-providers.js')).getProvider('gitlab');
    getProvider.mockReturnValue({
      ...adapter,
      getRepositoryAccess: vi.fn(async ({ token }) =>
        token === 'platform-token' ? platformAccess : memberAccess,
      ),
      getAuthenticatedUser: vi.fn().mockResolvedValue(bot),
    });
    getGitConnection.mockResolvedValue({
      userId: 'member',
      provider: 'gitlab',
      parameterName: '/proj/dev/git-token/gitlab/member',
      scope: 'api read_user',
    });
    ensureFreshGitToken.mockResolvedValue('member-token');
    secrets = { send: vi.fn().mockResolvedValue({ SecretString: 'platform-token' }) };
  });
  afterEach(() => vi.unstubAllEnvs());

  it('binds as the platform identity when the member and the identity can both push', async () => {
    const binding = await verifyBindingCredential({ ...input, secrets });
    expect(binding).toMatchObject({
      authType: 'gitlab-platform',
      credentialRef: 'gitlab-platform#gitlab.com',
      boundByUserId: 'member',
      boundByDisplayName: 'Member Name',
      actorId: 42,
      actorLogin: 'platform-bot',
      actorName: 'Platform Bot',
      actorEmail: bot.authorEmail,
      capabilities: { repositoryWrite: true, accessLevel: 30 },
    });
    expect(binding.connectionUserId).toBeUndefined();
    expect(getProvider('gitlab').getAuthenticatedUser).toHaveBeenCalledWith({
      token: 'platform-token',
      instance: undefined,
    });
  });

  it('needs no delegation confirmation', async () => {
    await expect(
      verifyBindingCredential({ ...input, secrets, confirmDelegation: false }),
    ).resolves.toMatchObject({ authType: 'gitlab-platform' });
  });

  it("refuses a repository the member can't push to, before reading the platform token", async () => {
    memberAccess = { canRead: true, canWrite: false, accessLevel: 20 };
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
    });
    expect(secrets.send).not.toHaveBeenCalled();
  });

  it("refuses a repository the platform identity can't push to", async () => {
    platformAccess = { canRead: true, canWrite: false, accessLevel: 20 };
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
      message: expect.stringContaining('platform identity'),
    });
  });

  it('requires the member to be connected to GitLab', async () => {
    getGitConnection.mockResolvedValue(null);
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'CONNECTION_REQUIRED',
    });
  });

  it('refuses a host with no platform identity', async () => {
    vi.stubEnv('GITLAB_PLATFORM_IDENTITY_SECRETS', '{}');
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'GITLAB_PLATFORM_NOT_CONFIGURED',
    });
    expect(getGitConnection).not.toHaveBeenCalled();
  });

  it('verifies a methodology repository for read only, and records no write', async () => {
    memberAccess = { canRead: true, canWrite: false, accessLevel: 20 };
    platformAccess = { canRead: true, canWrite: true, accessLevel: 30 };
    const binding = await verifyBindingCredential({ ...input, secrets, access: 'read' });
    expect(binding.capabilities).toMatchObject({ repositoryWrite: false, contents: 'read' });
  });

  it('only accepts the platform identity for GitLab', async () => {
    await expect(
      verifyBindingCredential({ ...input, secrets, provider: 'github', repo: 'org/repo' }),
    ).rejects.toThrow('only valid for GitLab');
  });

  it('refuses an identity with a higher role on the repository than the member', async () => {
    platformAccess = { canRead: true, canWrite: true, accessLevel: 40 };
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'GITLAB_PLATFORM_ACCESS_ABOVE_MEMBER',
    });
    memberAccess = { canRead: true, canWrite: true, accessLevel: 40 };
    await expect(verifyBindingCredential({ ...input, secrets })).resolves.toMatchObject({
      authType: 'gitlab-platform',
    });
  });

  it('does not limit the role of the identity on a read-only methodology repository', async () => {
    memberAccess = { canRead: true, canWrite: false, accessLevel: 20 };
    platformAccess = { canRead: true, canWrite: true, accessLevel: 40 };
    await expect(
      verifyBindingCredential({ ...input, secrets, access: 'read' }),
    ).resolves.toMatchObject({ authType: 'gitlab-platform' });
  });

  it('reports a private repository the identity cannot see as missing access', async () => {
    getProvider('gitlab').getRepositoryAccess.mockImplementation(async ({ token }) => {
      if (token === 'platform-token')
        throw Object.assign(new Error('404 Project Not Found'), { status: 404 });
      return memberAccess;
    });
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
    });
  });

  it('reports a rejected platform token as the platform identity fault', async () => {
    getProvider('gitlab').getAuthenticatedUser.mockRejectedValue(
      Object.assign(new Error('401 Unauthorized'), { status: 401 }),
    );
    await expect(verifyBindingCredential({ ...input, secrets })).rejects.toMatchObject({
      code: 'GITLAB_PLATFORM_UNAUTHORIZED',
      message: expect.stringContaining('platform administrator'),
    });
  });

  it('keeps the AWS error text out of a failed secret read', async () => {
    secrets.send.mockRejectedValue(
      Object.assign(
        new Error(
          'User: arn:aws:sts::111122223333:assumed-role/source-control is not authorized to perform: secretsmanager:GetSecretValue on resource: ' +
            SECRET,
        ),
        { name: 'AccessDeniedException' },
      ),
    );
    const error = await verifyBindingCredential({ ...input, secrets }).catch((e) => e);
    expect(error.code).toBe('GITLAB_PLATFORM_UNAVAILABLE');
    expect(error.message).not.toMatch(/arn:|111122223333/);
  });

  it('resolves the platform token fresh from the secret, and commits as the identity', async () => {
    const binding = {
      ...(await verifyBindingCredential({ ...input, secrets })),
      provider: 'gitlab',
      repo,
      status: 'active',
    };
    const credential = await resolveBindingCredential({ ddb: {}, ssm: {}, secrets, binding });
    expect(credential).toMatchObject({
      token: 'platform-token',
      username: 'oauth2',
      actor: 'platform-bot',
      committer: { name: 'Platform Bot', email: bot.authorEmail },
    });
    expect(ensureFreshGitToken).toHaveBeenCalledTimes(1); // the member's, at bind time only
    // The broker path has no 401 retry, so a rotation must show on the very
    // next resolve, not after a cache expires.
    expect(credential.refresh).toBeUndefined();
    secrets.send.mockResolvedValueOnce({ SecretString: 'rotated-token' });
    await expect(
      resolveBindingCredential({ ddb: {}, ssm: {}, secrets, binding }),
    ).resolves.toMatchObject({ token: 'rotated-token' });
  });

  it('stops delivering on a self-managed host that is no longer registered', async () => {
    vi.stubEnv(
      'GITLAB_PLATFORM_IDENTITY_SECRETS',
      JSON.stringify({ 'gitlab.example.com': SECRET }),
    );
    vi.stubEnv('GITLAB_INSTANCE_SECRETS', '{}');
    await expect(
      resolveBindingCredential({
        ddb: {},
        ssm: {},
        secrets,
        binding: {
          authType: 'gitlab-platform',
          provider: 'gitlab',
          repo: 'gitlab:gitlab.example.com/group/web',
          status: 'active',
          credentialRef: 'gitlab-platform#gitlab.example.com',
        },
      }),
    ).rejects.toThrow();
    expect(secrets.send).not.toHaveBeenCalled();
  });

  it('refuses a binding whose credential reference names another host', async () => {
    await expect(
      resolveBindingCredential({
        ddb: {},
        ssm: {},
        secrets,
        binding: {
          authType: 'gitlab-platform',
          provider: 'gitlab',
          repo,
          status: 'active',
          credentialRef: 'gitlab-platform#gitlab.example.com',
        },
      }),
    ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
    expect(secrets.send).not.toHaveBeenCalled();
  });
});
