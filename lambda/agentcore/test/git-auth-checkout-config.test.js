// Real Git against local servers: the remote a credential was issued for, and
// another host. A process of the intent can write the checkout's and the
// user's Git configuration at any time; none of it may move the credential.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CREDENTIAL_HELPER_BODY, withGitCredential } from '../git-auth.js';
import {
  deepenUntil,
  fetchOrigin,
  isShallowRepository,
  pushBranch,
  remoteBranchExists,
} from '../git-engine.js';
import { runGitCommand } from '../git-runner.js';
import { cleanGitEnv, gitHttpBackend, startGitServer } from './git-http-server.js';

const secret = ['temporary', 'broker', 'secret'].join('-');
const username = 'x-access-token';
const basic = (header) => (header ? Buffer.from(header.split(' ')[1], 'base64').toString() : null);
const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// Answers like a Git host that wants Basic authentication and records what
// each request carried. A request that names another host is one a client
// sent here as its proxy.
const startServer = async () => {
  const seen = [];
  const server = createServer((req, res) => {
    const header = req.headers.authorization;
    seen.push(basic(header));
    req.resume();
    res.writeHead(header ? 403 : 401, header ? {} : { 'WWW-Authenticate': 'Basic realm="test"' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
};

describe('AgentCore git credential and checkout configuration', () => {
  let root;
  let repo;
  let engineFiles;
  let remote;
  let other;
  let remoteUrl;
  let marker;
  let broker;

  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'protocol.file.allow=always',
      ].concat(args),
      { env: cleanGitEnv, encoding: 'utf8' },
    ).trim();
  const config = (...args) => git('-C', repo, 'config', ...args);
  const checkoutConfig = () => readFile(path.join(repo, '.git', 'config'), 'utf8');
  // A bare repository that holds the checkout's commit, and a clone of it that
  // can add commits the checkout does not have.
  const fileRemote = (name) => {
    const bare = path.join(root, `${name}.git`);
    const seed = path.join(root, `${name}-seed`);
    git('init', '-q', '--bare', '-b', 'main', bare);
    git('-C', repo, 'push', '-q', bare, 'HEAD:refs/heads/main');
    git('clone', '-q', bare, seed);
    return {
      bare,
      seed,
      advance: () => {
        git('-C', seed, 'commit', '-q', '--allow-empty', '-m', 'next');
        git('-C', seed, 'push', '-q', bare, 'HEAD:refs/heads/main');
        return git('-C', seed, 'rev-parse', 'HEAD');
      },
    };
  };
  const context = (extra = {}) => ({
    executionId: 'exec-1',
    projectId: 'project-1',
    provider: 'github',
    repository: 'owner/repo',
    requiredAccess: 'write',
    remoteUrl,
    ...extra,
  });
  // The production path with the broker call and the place of the engine's
  // files replaced.
  const credentialed = (credentialContext, operation, dependencies = {}) =>
    withGitCredential(credentialContext, operation, {
      broker,
      tempRoot: engineFiles,
      ...dependencies,
    });
  const push = ({ env }) =>
    runGitCommand('git', ['push', 'origin', 'HEAD:refs/heads/intent'], {
      cwd: repo,
      env,
      captureOutput: true,
    });
  const engine = (extra = {}) => ({
    dir: repo,
    repo: 'owner/repo',
    gitProvider: 'github',
    projectId: 'project-1',
    executionId: 'exec-1',
    urls: { clean: remoteUrl },
    withGitCredential: credentialed,
    log: () => {},
    ...extra,
  });
  const writesMarker = async (name) => {
    const program = path.join(root, name);
    await writeFile(program, `#!/bin/sh\nprintf '%s' "$AIDLC_GIT_PASSWORD" > '${marker}'\n`);
    await chmod(program, 0o700);
    return program;
  };
  const markerContent = () => readFile(marker, 'utf8').catch(() => null);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'git-auth-config-'));
    repo = path.join(root, 'checkout');
    engineFiles = path.join(root, 'engine');
    marker = path.join(root, 'marker');
    [remote, other] = await Promise.all([startServer(), startServer()]);
    remoteUrl = `${remote.url}/owner/repo.git`;
    broker = vi.fn(async () => ({ username, password: secret }));
    git('init', '-q', '-b', 'main', repo);
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    git('-C', repo, 'remote', 'add', 'origin', remoteUrl);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all([remote.close(), other.close()]);
    await rm(root, { recursive: true, force: true });
  });

  it('releases the credential to the remote it was issued for', async () => {
    await credentialed(context({ directory: repo }), push);

    expect(remote.seen).toContain(`${username}:${secret}`);
    expect(other.seen).toEqual([]);
  });

  it('leaves the checkout as it was and none of its own files behind', async () => {
    const before = await checkoutConfig();
    const head = git('-C', repo, 'rev-parse', 'HEAD');

    await credentialed(context({ directory: repo }), push);

    expect(await readdir(engineFiles)).toEqual([]);
    expect(await checkoutConfig()).toBe(before);
    expect(git('-C', repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git('-C', repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses a checkout whose Git directory is somewhere else', async () => {
    await rename(path.join(repo, '.git'), path.join(root, 'moved'));
    await symlink(path.join(root, 'moved'), path.join(repo, '.git'));
    const operation = vi.fn();

    await expect(credentialed(context({ directory: repo }), operation)).rejects.toMatchObject({
      code: 'INVALID_CREDENTIAL_CONTEXT',
    });
    expect(operation).not.toHaveBeenCalled();
    expect(await readdir(engineFiles)).toEqual([]);
  });

  describe.skipIf(!existsSync(gitHttpBackend))('against a Git server', () => {
    let server;
    let bare;
    let url;
    let clone;

    beforeEach(async () => {
      const projectRoot = path.join(root, 'server');
      bare = path.join(projectRoot, 'owner', 'repo.git');
      git('init', '-q', '--bare', '-b', 'main', bare);
      for (const message of ['two', 'three', 'four']) {
        git('-C', repo, 'commit', '-q', '--allow-empty', '-m', message);
      }
      git('-C', repo, 'push', '-q', bare, 'HEAD:refs/heads/main');
      git('-C', bare, 'branch', 'stale', 'main');
      server = await startGitServer(projectRoot, `${username}:${secret}`);
      url = `${server.url}/owner/repo.git`;
      clone = path.join(root, 'clone');
    });
    afterEach(() => server.close());

    const cloned = (...args) =>
      credentialed(context({ remoteUrl: url, requiredAccess: 'read' }), ({ env }) =>
        runGitCommand('git', ['clone', '-q', ...args, url, clone], { env, captureOutput: true }),
      );
    const atServer = (extra = {}) => engine({ dir: clone, urls: { clean: url }, ...extra });

    it('clones, pushes, fetches, prunes and lists', async () => {
      expect((await cloned()).code).toBe(0);
      git('-C', clone, 'pack-refs', '--all');
      git('-C', clone, 'commit', '-q', '--allow-empty', '-m', 'stage work');
      const head = git('-C', clone, 'rev-parse', 'HEAD');

      await expect(pushBranch(atServer({ branch: 'intent', attempts: 1 }))).resolves.toEqual({
        pushed: true,
        sha: head,
        verified: true,
      });
      expect(git('--git-dir', bare, 'rev-parse', 'intent')).toBe(head);
      // What the engine reads to know that nothing is left to push.
      expect(git('-C', clone, 'rev-parse', 'refs/remotes/origin/intent')).toBe(head);

      git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'elsewhere');
      git('-C', repo, 'tag', 'v1');
      git('-C', repo, 'push', '-q', bare, 'HEAD:refs/heads/main', 'v1');
      git('-C', bare, 'branch', '-D', 'stale');
      await expect(fetchOrigin(atServer())).resolves.toEqual({ fetched: true });
      const elsewhere = git('-C', repo, 'rev-parse', 'HEAD');
      expect(git('-C', clone, 'rev-parse', 'origin/main')).toBe(elsewhere);
      expect(git('-C', clone, 'rev-parse', 'v1')).toBe(elsewhere);
      expect(git('-C', clone, 'branch', '-r', '--list', 'origin/stale')).toBe('');

      await expect(remoteBranchExists(atServer({ branch: 'intent' }))).resolves.toEqual({
        exists: true,
      });
      expect(git('-C', clone, 'fsck', '--connectivity-only')).toBe('');
      expect(await readdir(engineFiles)).toEqual([]);
    });

    it('pushes and fetches a checkout whose objects are named by SHA-256', async () => {
      const sha256 = path.join(root, 'server', 'owner', 'sha256.git');
      const seed = path.join(root, 'sha256-seed');
      git('init', '-q', '--bare', '--object-format=sha256', '-b', 'main', sha256);
      git('init', '-q', '--object-format=sha256', '-b', 'main', seed);
      git('-C', seed, 'commit', '-q', '--allow-empty', '-m', 'init');
      git('-C', seed, 'push', '-q', sha256, 'HEAD:refs/heads/main');
      const sha256Url = `${server.url}/owner/sha256.git`;
      const atSha256 = (extra = {}) => engine({ dir: clone, urls: { clean: sha256Url }, ...extra });
      const cloning = await credentialed(
        context({ remoteUrl: sha256Url, requiredAccess: 'read' }),
        ({ env }) =>
          runGitCommand('git', ['clone', '-q', sha256Url, clone], { env, captureOutput: true }),
      );
      expect(cloning.code).toBe(0);
      git('-C', clone, 'commit', '-q', '--allow-empty', '-m', 'stage work');
      const head = git('-C', clone, 'rev-parse', 'HEAD');
      expect(head).toHaveLength(64);

      await expect(pushBranch(atSha256({ branch: 'intent', attempts: 1 }))).resolves.toEqual({
        pushed: true,
        sha: head,
        verified: true,
      });
      expect(git('--git-dir', sha256, 'rev-parse', 'intent')).toBe(head);

      git('-C', seed, 'commit', '-q', '--allow-empty', '-m', 'elsewhere');
      git('-C', seed, 'push', '-q', sha256, 'HEAD:refs/heads/main');
      await expect(fetchOrigin(atSha256())).resolves.toEqual({ fetched: true });
      expect(git('-C', clone, 'rev-parse', 'origin/main')).toBe(
        git('-C', seed, 'rev-parse', 'HEAD'),
      );
    });

    it('completes the history of a shallow checkout', async () => {
      expect((await cloned('--depth', '1', '--no-single-branch')).code).toBe(0);
      expect(await isShallowRepository({ dir: clone })).toBe(true);

      await expect(deepenUntil(atServer({ satisfied: async () => false }))).resolves.toMatchObject({
        ok: true,
        exhausted: true,
      });

      expect(await isShallowRepository({ dir: clone })).toBe(false);
      expect(git('-C', clone, 'rev-list', '--count', 'origin/main')).toBe('4');
    });

    it('deepens a shallow checkout step by step', async () => {
      expect((await cloned('--depth', '1', '--no-single-branch')).code).toBe(0);

      await expect(
        deepenUntil(
          atServer({
            steps: [1],
            satisfied: async () => git('-C', clone, 'rev-list', '--count', 'origin/main') === '2',
          }),
        ),
      ).resolves.toEqual({ ok: true, deepened: 1 });
      expect(await isShallowRepository({ dir: clone })).toBe(true);
    });
  });

  // Written by a process of the intent, before the engine's command or while
  // it runs. The command does not read the checkout's configuration.
  const written = [
    ['a rewrite of the remote URL', () => config(`url.${other.url}/.insteadOf`, `${remote.url}/`)],
    [
      'a rewrite of the push URL',
      () => config(`url.${other.url}/.pushInsteadOf`, `${remote.url}/`),
    ],
    ['a push URL', () => config('remote.origin.pushurl', `${other.url}/x.git`)],
    ['a second remote URL', () => config('--add', 'remote.origin.url', `${other.url}/x.git`)],
    ['another remote URL', () => config('remote.origin.url', `${other.url}/x.git`)],
    [
      'a rewrite in an included file',
      async () => {
        const included = path.join(root, 'included');
        await writeFile(included, `[url "${other.url}/"]\n\tinsteadOf = ${remote.url}/\n`);
        config('include.path', included);
      },
    ],
    [
      'a proxy for one worktree',
      () => {
        config('extensions.worktreeConfig', 'true');
        config('--worktree', 'http.proxy', other.url);
      },
    ],
    ['a proxy', () => config('http.proxy', other.url)],
    [
      'a proxy and no certificate check',
      () => {
        config('http.proxy', other.url);
        config('http.sslVerify', 'false');
      },
    ],
    ['a header for the remote', () => config(`http.${remoteUrl}.extraHeader`, 'X-Test: 1')],
    [
      'a credential helper',
      async () => config('credential.helper', `!'${await writesMarker('helper')}'`),
    ],
  ];
  const expectOnlyTheRemote = async () => {
    expect(remote.seen).toContain(`${username}:${secret}`);
    expect(other.seen).toEqual([]);
    expect(await markerContent()).toBeNull();
  };

  it.each(written)('ignores %s that the checkout configures', async (_name, write) => {
    await write();
    const before = await checkoutConfig();

    await credentialed(context({ directory: repo }), push);

    await expectOnlyTheRemote();
    expect(await checkoutConfig()).toBe(before);
  });

  it.each(written)(
    'ignores %s written while the engine waits for the credential',
    async (_name, write) => {
      broker = vi.fn(async () => {
        await write();
        return { username, password: secret };
      });

      await expect(pushBranch(engine({ branch: 'intent', attempts: 1 }))).resolves.toMatchObject({
        // The stand-in remote refuses every push; what matters is where it went.
        pushed: false,
        reason: 'push_failed',
      });

      await expectOnlyTheRemote();
    },
  );

  it.each(written)('ignores %s written while the command is prepared', async (_name, write) => {
    await credentialed(context({ directory: repo }), async (credential) => {
      await write();
      return push(credential);
    });

    await expectOnlyTheRemote();
  });

  // The reported sequence: a proxy and a disabled certificate check appear in
  // the checkout after the engine asked for the credential; the proxy leads to
  // a server that presents a certificate nobody signed for the remote's name.
  it.skipIf(!hasOpenssl)(
    'sends no credential through a proxy to a server it cannot authenticate',
    async () => {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'].concat(
          ['-subj', '/CN=remote.test'],
          ['-keyout', path.join(root, 'key.pem'), '-out', path.join(root, 'cert.pem')],
        ),
        { stdio: 'ignore' },
      );
      const received = [];
      const impostor = createTlsServer(
        {
          key: await readFile(path.join(root, 'key.pem')),
          cert: await readFile(path.join(root, 'cert.pem')),
        },
        (req, res) => {
          const header = req.headers.authorization;
          received.push(basic(header));
          req.resume();
          res.writeHead(
            header ? 403 : 401,
            header ? {} : { 'WWW-Authenticate': 'Basic realm="test"' },
          );
          res.end();
        },
      );
      const proxy = createServer();
      const sockets = new Set();
      proxy.on('connect', (_req, client, head) => {
        const target = connect(impostor.address().port, '127.0.0.1', () => {
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
          if (head.length) target.write(head);
          client.pipe(target).pipe(client);
        });
        for (const socket of [client, target]) {
          sockets.add(socket);
          socket.on('error', () => {});
        }
      });
      await Promise.all(
        [impostor, proxy].map((server) => new Promise((r) => server.listen(0, '127.0.0.1', r))),
      );
      try {
        // Nothing listens at the remote itself: only the proxy leads anywhere.
        const unreachable = 'https://127.0.0.1:1/owner/repo.git';
        config('remote.origin.url', unreachable);
        broker = vi.fn(async () => {
          config('http.proxy', `http://127.0.0.1:${proxy.address().port}`);
          config('http.sslVerify', 'false');
          return { username, password: secret };
        });

        await expect(
          pushBranch(engine({ branch: 'intent', attempts: 1, urls: { clean: unreachable } })),
        ).resolves.toMatchObject({ pushed: false, reason: 'push_failed' });

        expect(broker).toHaveBeenCalled();
        expect(received).toEqual([]);
      } finally {
        for (const socket of sockets) socket.destroy();
        impostor.closeAllConnections();
        proxy.closeAllConnections();
        await Promise.all([impostor, proxy].map((server) => new Promise((r) => server.close(r))));
      }
    },
  );

  // Where a process of the intent can write the engine's own files too (no
  // sandbox hides them), the credential still goes to its host only.
  describe('when the configuration of the command itself is changed', () => {
    const changed = (lines) => async (credential) => {
      await appendFile(path.join(credential.env.GIT_DIR, 'config'), `${lines}\n`);
      return push(credential);
    };

    it('sends no credential to another host', async () => {
      const result = await credentialed(
        context({ directory: repo }),
        changed(`[url "${other.url}/"]\n\tinsteadOf = ${remote.url}/`),
      );

      expect(result.code).not.toBe(0);
      expect(other.seen).toEqual([null]);
      expect(remote.seen).toEqual([]);
    });

    it('answers no proxy that asks for a password', async () => {
      const proxy = new URL(other.url);
      proxy.username = username;
      const result = await credentialed(
        context({ directory: repo }),
        changed(`[http]\n\tproxy = ${proxy.href}`),
      );

      expect(result.code).not.toBe(0);
      expect([...remote.seen, ...other.seen].filter(Boolean)).toEqual([]);
    });
  });

  // A clone has no checkout yet: its command reads the configuration of the
  // directory it runs in. What that configuration names must not start.
  describe('without a checkout', () => {
    const inCheckout = (args, env) =>
      runGitCommand('git', args, { cwd: repo, env, captureOutput: true });
    // On a local remote: these tests are about the programs Git starts, not
    // about the transport.
    const onLocalRemote = (args) =>
      credentialed(context(), ({ env }) =>
        inCheckout(['-c', 'protocol.file.allow=always', ...args], {
          ...env,
          GIT_ALLOW_PROTOCOL: 'file',
        }),
      );

    it('runs no credential helper that the directory names', async () => {
      config('credential.helper', `!'${await writesMarker('helper')}'`);

      await credentialed(context(), push);

      expect(remote.seen).toContain(`${username}:${secret}`);
      expect(await markerContent()).toBeNull();
    });

    it('runs no askpass program that the directory names', async () => {
      config('core.askPass', await writesMarker('askpass'));

      // Git turns to askpass when no helper answers: here the helper is missing.
      const result = await credentialed(context(), push, {
        fsOps: { mkdir, mkdtemp, rm, chmod: async () => {}, writeFile: async () => {} },
      });

      expect(result.code).not.toBe(0);
      expect(remote.seen).toEqual([null]);
      expect(await markerContent()).toBeNull();
    });

    it('runs no file system monitor that the directory names', async () => {
      config('core.fsmonitor', await writesMarker('fsmonitor'));

      await credentialed(context(), ({ env }) => inCheckout(['status', '--porcelain'], env));

      expect(await markerContent()).toBeNull();
    });

    it('runs no command that the directory names for the refs of an alternate', async () => {
      const { bare, seed, advance } = fileRemote('remote');
      await writeFile(
        path.join(repo, '.git', 'objects', 'info', 'alternates'),
        `${path.join(seed, '.git', 'objects')}\n`,
      );
      config('core.alternateRefsCommand', await writesMarker('alternate-refs'));
      advance();

      const result = await onLocalRemote(['fetch', bare, 'main']);

      expect(result.code).toBe(0);
      expect(await markerContent()).toBeNull();
    });

    it('signs no push with a program that the directory names', async () => {
      const { bare } = fileRemote('remote');
      git('-C', bare, 'config', 'receive.certNonceSeed', 'seed');
      config('push.gpgSign', 'true');
      config('gpg.program', await writesMarker('gpg'));

      const result = await onLocalRemote(['push', bare, 'HEAD:refs/heads/intent']);

      expect(result.code).toBe(0);
      expect(await markerContent()).toBeNull();
    });

    describe('with a submodule', () => {
      let submodule;
      let checkedOut;

      beforeEach(() => {
        submodule = fileRemote('submodule');
        git('-C', repo, 'submodule', 'add', '-q', submodule.bare, 'sub');
        git('-C', repo, 'commit', '-q', '-m', 'add submodule');
        checkedOut = path.join(repo, 'sub');
      });

      it.each(['fetch.recurseSubmodules', 'submodule.recurse'])(
        'fetches no submodule although the directory sets %s',
        async (key) => {
          const { bare } = fileRemote('remote');
          config(key, 'true');
          const before = git('-C', checkedOut, 'rev-parse', 'origin/main');
          submodule.advance();

          const result = await onLocalRemote(['fetch', bare, 'main']);

          expect(result.code).toBe(0);
          expect(git('-C', checkedOut, 'rev-parse', 'origin/main')).toBe(before);
        },
      );

      it.each([
        ['push.recurseSubmodules', 'on-demand'],
        ['submodule.recurse', 'true'],
      ])('pushes no submodule although the directory sets %s', async (key, value) => {
        const { bare } = fileRemote('remote');
        config(key, value);
        git('-C', checkedOut, 'commit', '-q', '--allow-empty', '-m', 'local');
        git('-C', repo, 'commit', '-q', '-am', 'move submodule');
        const before = git('-C', submodule.bare, 'rev-parse', 'main');

        const result = await onLocalRemote(['push', bare, 'HEAD:refs/heads/intent']);

        expect(result.code).toBe(0);
        expect(git('-C', submodule.bare, 'rev-parse', 'main')).toBe(before);
      });
    });

    it('uses no transport but the one of the remote', async () => {
      config('protocol.ext.allow', 'always');
      const program = await writesMarker('transport');

      const result = await credentialed(context(), ({ env }) =>
        inCheckout(['ls-remote', `ext::${program}`], env),
      );

      expect(result.code).not.toBe(0);
      expect(await markerContent()).toBeNull();
    });
  });

  it.each([
    ['with a checkout', () => ({ directory: repo })],
    ['without a checkout', () => ({})],
  ])('ignores the Git configuration of the user %s', async (_name, extra) => {
    const home = path.join(root, 'home');
    await mkdir(path.join(home, '.config', 'git'), { recursive: true });
    const helper = await writesMarker('user-helper');
    const settings = [
      `[url "${other.url}/"]\n\tinsteadOf = ${remote.url}/`,
      `[credential]\n\thelper = "!'${helper}'"`,
      `[http]\n\tproxy = ${other.url}\n`,
    ].join('\n');
    await writeFile(path.join(home, '.gitconfig'), settings);
    await writeFile(path.join(home, '.config', 'git', 'config'), settings);
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    // This case deliberately tests HOME/XDG config, not the suite's empty config.
    vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);

    await credentialed(context(extra()), push);

    await expectOnlyTheRemote();
  });

  describe('credential helper', () => {
    const ask = async (operation, input, env = {}) => {
      const helper = path.join(root, 'credential-helper.sh');
      await writeFile(helper, CREDENTIAL_HELPER_BODY, { mode: 0o700 });
      return execFileSync(helper, [operation], {
        input,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          AIDLC_GIT_PROTOCOL: 'https',
          AIDLC_GIT_HOST: 'github.com',
          AIDLC_GIT_USERNAME: username,
          AIDLC_GIT_PASSWORD: secret,
          ...env,
        },
      });
    };

    it('answers for its protocol and host', async () => {
      await expect(
        ask('get', 'protocol=https\nhost=github.com\npath=owner/repo.git\n'),
      ).resolves.toBe(`username=${username}\npassword=${secret}\n`);
    });

    it.each([
      ['another host', 'protocol=https\nhost=github.com.example\n'],
      ['another port', 'protocol=https\nhost=github.com:8443\n'],
      ['another protocol', 'protocol=http\nhost=github.com\n'],
      ['a host named twice', 'protocol=https\nhost=example.com\nhost=github.com\n'],
      ['no host', 'protocol=https\n'],
    ])('tells Git to stop asking for %s', async (_name, input) => {
      await expect(ask('get', input)).resolves.toBe('quit=true\n');
    });

    it('answers nothing without a host of its own', async () => {
      await expect(ask('get', 'protocol=https\nhost=\n', { AIDLC_GIT_HOST: '' })).resolves.toBe(
        'quit=true\n',
      );
    });

    it.each(['store', 'erase'])('ignores %s', async (operation) => {
      await expect(
        ask(operation, `protocol=https\nhost=github.com\nusername=u\npassword=p\n`),
      ).resolves.toBe('');
    });
  });
});
