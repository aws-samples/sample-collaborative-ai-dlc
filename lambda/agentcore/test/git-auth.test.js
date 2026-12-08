import { afterEach, describe, expect, it, vi } from 'vitest';
import { devNull } from 'node:os';
import { CREDENTIAL_HELPER_BODY, resolveGitCommitter, withGitCredential } from '../git-auth.js';
import { runWithGatewayGrant } from '../mcp/gateway-context.js';

afterEach(() => vi.unstubAllEnvs());

const context = {
  executionId: 'exec-1',
  projectId: 'project-1',
  provider: 'github',
  repository: 'owner/repo',
};

const fsHarness = () => {
  const calls = [];
  return {
    calls,
    fsOps: {
      mkdtemp: vi.fn(async (prefix) => {
        calls.push(['mkdtemp', prefix]);
        return '/tmp/askpass-test';
      }),
      mkdir: vi.fn(async (...args) => calls.push(['mkdir', ...args])),
      writeFile: vi.fn(async (...args) => calls.push(['writeFile', ...args])),
      chmod: vi.fn(async (...args) => calls.push(['chmod', ...args])),
      readFile: vi.fn(async () => 'ref: refs/heads/main\n'),
      symlink: vi.fn(async (...args) => calls.push(['symlink', ...args])),
      // The checkout's Git directory is one; the link to its shallow boundary
      // is still there after the command.
      lstat: vi.fn(async () => ({ isDirectory: () => true })),
      rm: vi.fn(async (...args) => calls.push(['rm', ...args])),
    },
  };
};

// The configuration the environment passes to Git, in order.
const configOf = (env) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) => [
    env[`GIT_CONFIG_KEY_${index}`],
    env[`GIT_CONFIG_VALUE_${index}`],
  ]);

describe('AgentCore git credential isolation', () => {
  it('attaches the current invocation grant independently on every enabled-mode request', async () => {
    vi.stubEnv('ENGINE_DATA_FUNCTION', 'engine-data');
    const broker = vi.fn(async () => ({ committer: null, username: 'user', password: 'inert' }));
    await Promise.all(
      ['grant-one', 'grant-two'].map((grant) =>
        runWithGatewayGrant(grant, async () => {
          await resolveGitCommitter(context, { broker });
          await withGitCredential({ ...context, requiredAccess: 'read' }, async () => {}, {
            broker,
            ...fsHarness(),
          });
        }),
      ),
    );
    for (const gatewayGrant of ['grant-one', 'grant-two']) {
      for (const requiredAccess of ['identity', 'read']) {
        expect(broker).toHaveBeenCalledWith({
          ...context,
          requiredAccess,
          action: 'source-control',
          gatewayGrant,
        });
      }
    }
    await resolveGitCommitter(context, { broker });
    expect(broker).toHaveBeenLastCalledWith({
      ...context,
      requiredAccess: 'identity',
      action: 'source-control',
      gatewayGrant: null,
    });
  });

  it('declares the stage attempt only on grant-less requests', async () => {
    const broker = vi.fn(async () => ({ committer: null, username: 'user', password: 'inert' }));
    const attempt = { ...context, stageCallbackId: 'cb-1' };
    await resolveGitCommitter(attempt, { broker });
    await withGitCredential(attempt, async () => {}, { broker, ...fsHarness() });
    expect(broker).toHaveBeenNthCalledWith(1, {
      ...context,
      requiredAccess: 'identity',
      stageCallbackId: 'cb-1',
    });
    expect(broker).toHaveBeenNthCalledWith(2, {
      ...context,
      requiredAccess: 'write',
      stageCallbackId: 'cb-1',
    });
    // No attempt to declare: the legacy shape is unchanged.
    await resolveGitCommitter(context, { broker });
    expect(broker).toHaveBeenLastCalledWith({ ...context, requiredAccess: 'identity' });
    // With engine data the verified grant names the attempt; nothing is declared.
    vi.stubEnv('ENGINE_DATA_FUNCTION', 'engine-data');
    await runWithGatewayGrant('grant-one', () => resolveGitCommitter(attempt, { broker }));
    expect(broker).toHaveBeenLastCalledWith({
      ...context,
      requiredAccess: 'identity',
      action: 'source-control',
      gatewayGrant: 'grant-one',
    });
  });
  // A repository that is not one of the execution's own is asked for with the
  // purpose it is fetched for, which the broker judges the request by.
  it('names the purpose of a request that has one, and no other request gains the field', async () => {
    const broker = vi.fn(async () => ({ committer: null, username: 'user', password: 'inert' }));
    const purposed = { ...context, requiredAccess: 'read', purpose: 'methodology' };
    await withGitCredential(purposed, async () => {}, { broker, ...fsHarness() });
    expect(broker).toHaveBeenLastCalledWith({
      ...context,
      requiredAccess: 'read',
      purpose: 'methodology',
    });

    await withGitCredential({ ...context, requiredAccess: 'read' }, async () => {}, {
      broker,
      ...fsHarness(),
    });
    expect(broker).toHaveBeenLastCalledWith({ ...context, requiredAccess: 'read' });
    expect(broker.mock.lastCall[0]).not.toHaveProperty('purpose');

    // With engine data the purpose travels beside the grant.
    vi.stubEnv('ENGINE_DATA_FUNCTION', 'engine-data');
    await runWithGatewayGrant('grant-one', () =>
      withGitCredential(purposed, async () => {}, { broker, ...fsHarness() }),
    );
    expect(broker).toHaveBeenLastCalledWith({
      ...context,
      requiredAccess: 'read',
      purpose: 'methodology',
      action: 'source-control',
      gatewayGrant: 'grant-one',
    });
  });

  it('uses a temporary helper for one host and destroys its environment and directory', async () => {
    const secret = ['temporary', 'broker', 'secret'].join('-');
    const broker = vi.fn(async () => ({
      ok: true,
      username: 'x-access-token',
      password: secret,
      committer: { name: 'Project App', email: 'app@example.com' },
    }));
    const { calls, fsOps } = fsHarness();
    let childEnv;

    const result = await withGitCredential(
      context,
      async ({ env, committer }) => {
        childEnv = env;
        expect(env).toMatchObject({
          GIT_CONFIG_GLOBAL: devNull,
          GIT_ALLOW_PROTOCOL: 'https',
          GIT_ASKPASS: '',
          GIT_TERMINAL_PROMPT: '0',
          AIDLC_GIT_PROTOCOL: 'https',
          AIDLC_GIT_HOST: 'github.com',
          AIDLC_GIT_USERNAME: 'x-access-token',
          AIDLC_GIT_PASSWORD: secret,
        });
        expect(configOf(env)).toEqual(
          expect.arrayContaining([
            ['credential.helper', ''],
            ['credential.helper', "!'/tmp/askpass-test/credential-helper.sh'"],
          ]),
        );
        expect(committer).toEqual({ name: 'Project App', email: 'app@example.com' });
        return 'done';
      },
      { broker, fsOps, tempRoot: '/tmp' },
    );

    expect(result).toBe('done');
    expect(broker).toHaveBeenCalledWith({ ...context, requiredAccess: 'write' });
    expect(calls[0]).toEqual(['mkdir', '/tmp', { recursive: true, mode: 0o700 }]);
    expect(calls[1]).toEqual(['mkdtemp', '/tmp/git-credential-']);
    expect(calls.find(([name]) => name === 'writeFile')).toEqual([
      'writeFile',
      '/tmp/askpass-test/credential-helper.sh',
      CREDENTIAL_HELPER_BODY,
      { encoding: 'utf8', mode: 0o700 },
    ]);
    expect(calls.at(-1)).toEqual(['rm', '/tmp/askpass-test', { recursive: true, force: true }]);
    expect(childEnv).toEqual({});
    expect(CREDENTIAL_HELPER_BODY).not.toContain(secret);
  });

  it.each(['github', 'gitlab'])(
    'disables Git HTTP redirects for self-managed %s checkouts',
    async (provider) => {
      const scope = {
        ...context,
        provider,
        repository: `${provider}:git.example.org/group/web`,
      };
      await withGitCredential(
        scope,
        async ({ env }) => {
          expect(configOf(env)).toContainEqual(['http.followRedirects', 'false']);
          expect(env.AIDLC_GIT_HOST).toBe('git.example.org');
        },
        { broker: async () => ({ username: 'oauth2', password: 'ephemeral' }), ...fsHarness() },
      );
    },
  );

  it('cleans up when the git operation fails', async () => {
    const { fsOps } = fsHarness();
    const broker = async () => ({ username: 'oauth2', password: 'ephemeral' });

    await expect(
      withGitCredential(
        { ...context, provider: 'gitlab', requiredAccess: 'read' },
        async () => {
          throw new Error('clone failed');
        },
        { broker, fsOps },
      ),
    ).rejects.toThrow('clone failed');
    expect(fsOps.rm).toHaveBeenCalledWith('/tmp/askpass-test', {
      recursive: true,
      force: true,
    });
  });

  it('does not create a helper or invoke git when the broker denies access', async () => {
    const { fsOps } = fsHarness();
    const operation = vi.fn();
    const broker = vi.fn(async () => {
      throw Object.assign(new Error('denied'), { code: 'SOURCE_CONTROL_NOT_READY' });
    });

    await expect(withGitCredential(context, operation, { broker, fsOps })).rejects.toMatchObject({
      code: 'SOURCE_CONTROL_NOT_READY',
    });
    expect(operation).not.toHaveBeenCalled();
    expect(fsOps.mkdtemp).not.toHaveBeenCalled();
  });

  it('runs the commands of a checkout in a Git directory of its own making', async () => {
    const { calls, fsOps } = fsHarness();
    // The checkout's configuration names no object format.
    const git = vi.fn(async () => ({ code: 1, stdout: '' }));

    await withGitCredential(
      { ...context, directory: '/workspace/repo' },
      async ({ env }) => {
        expect(env).toMatchObject({
          GIT_DIR: '/tmp/askpass-test/git',
          GIT_OBJECT_DIRECTORY: '/workspace/repo/.git/objects',
        });
        expect(configOf(env)).toEqual(
          expect.arrayContaining([
            ['remote.origin.url', 'https://github.com/owner/repo.git'],
            ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
            ['gc.auto', '0'],
            ['maintenance.auto', 'false'],
          ]),
        );
      },
      {
        broker: async () => ({ username: 'user', password: 'inert' }),
        fsOps,
        tempRoot: '/tmp',
        git,
      },
    );

    expect(git).toHaveBeenCalledExactlyOnceWith(
      'git',
      ['config', '--file', '/workspace/repo/.git/config', '--get', 'extensions.objectformat'],
      { captureOutput: true },
    );
    expect(calls).toEqual(
      expect.arrayContaining([
        ['mkdir', '/tmp/askpass-test/git'],
        [
          'writeFile',
          '/tmp/askpass-test/git/config',
          '[core]\n\trepositoryformatversion = 0\n\tbare = true\n',
        ],
        ['writeFile', '/tmp/askpass-test/git/HEAD', 'ref: refs/heads/main\n'],
        ['symlink', '/workspace/repo/.git/refs', '/tmp/askpass-test/git/refs'],
        ['symlink', '/workspace/repo/.git/packed-refs', '/tmp/askpass-test/git/packed-refs'],
        ['symlink', '/workspace/repo/.git/shallow', '/tmp/askpass-test/git/shallow'],
      ]),
    );
    // The link to the shallow boundary is still there: the boundary stays.
    expect(calls.filter(([name]) => name === 'rm')).toEqual([
      ['rm', '/tmp/askpass-test', { recursive: true, force: true }],
    ]);
  });

  it.each([
    [
      'sha256\n',
      '[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n',
    ],
    ['anything else\n', '[core]\n\trepositoryformatversion = 0\n\tbare = true\n'],
  ])('takes nothing but the object format from the checkout: %j', async (stdout, config) => {
    const { calls, fsOps } = fsHarness();

    await withGitCredential({ ...context, directory: '/workspace/repo' }, async () => {}, {
      broker: async () => ({ username: 'user', password: 'inert' }),
      fsOps,
      tempRoot: '/tmp',
      git: async () => ({ code: 0, stdout }),
    });

    expect(calls).toContainEqual(['writeFile', '/tmp/askpass-test/git/config', config]);
  });

  it('gives a clone no Git directory', async () => {
    const { fsOps } = fsHarness();

    await withGitCredential(
      context,
      async ({ env }) => {
        expect(env).not.toHaveProperty('GIT_DIR');
        expect(env).not.toHaveProperty('GIT_OBJECT_DIRECTORY');
        expect(configOf(env).map(([key]) => key)).not.toContain('remote.origin.url');
      },
      { broker: async () => ({ username: 'user', password: 'inert' }), fsOps, tempRoot: '/tmp' },
    );

    expect(fsOps.symlink).not.toHaveBeenCalled();
  });

  it('refuses a remote URL that cannot be passed to Git as written', async () => {
    const { fsOps } = fsHarness();
    const broker = vi.fn();

    await expect(
      withGitCredential(
        { ...context, remoteUrl: 'https://github.com/owner/repo.git\n[url "x"]' },
        vi.fn(),
        { broker, fsOps },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL_CONTEXT' });
    expect(broker).not.toHaveBeenCalled();
  });

  it('refuses a credential that cannot be handed to Git line by line', async () => {
    const { fsOps } = fsHarness();
    const operation = vi.fn();

    await expect(
      withGitCredential(context, operation, {
        broker: async () => ({ username: 'user', password: 'first\nsecond' }),
        fsOps,
      }),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_BROKER_FAILED' });
    expect(operation).not.toHaveBeenCalled();
    expect(fsOps.mkdtemp).not.toHaveBeenCalled();
  });

  it('requests identity without minting a git credential', async () => {
    const broker = vi.fn(async () => ({
      ok: true,
      committer: { name: 'GitHub App', email: 'app@example.com' },
    }));
    await expect(resolveGitCommitter(context, { broker })).resolves.toEqual({
      name: 'GitHub App',
      email: 'app@example.com',
    });
    expect(broker).toHaveBeenCalledWith({ ...context, requiredAccess: 'identity' });
  });
});
