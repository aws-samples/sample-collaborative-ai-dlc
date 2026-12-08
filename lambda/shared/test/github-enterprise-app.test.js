import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrivateKey, createSign, generateKeyPairSync, verify } from 'node:crypto';
import { mockClient } from 'aws-sdk-client-mock';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  clearAppAuthCaches,
  getInstallationToken,
  getInstallationReadToken,
} from '../git-token.js';
import {
  verifyGitHubAppBinding,
  verifyOAuthBinding,
  resolveBindingCredential,
} from '../source-control-credentials.js';
import { appCredentialRef } from '../source-control-bindings.js';

const hosts = ['github.com', 'git.example.org', 'other.example.org:8443'];
const keys = Object.fromEntries(
  hosts.map((host) => [
    host,
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }),
  ]),
);
const secrets = new SecretsManagerClient({});
const ssm = new SSMClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secretsMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const repoFor = (instance) => `${instance ? `github:${instance}/` : ''}acme/widgets`;
const result = (body, status = 200) => new Response(JSON.stringify(body), { status });
const permissions = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  metadata: 'read',
};
const input = (instance) => ({ secrets, ssm, repo: repoFor(instance) });
const mint = (instance) => ({
  secrets,
  appId: '123',
  installationId: '9',
  instance,
  repositories: [repoFor(instance)],
  permissions,
});
let revoked;
let missingPermission;

beforeEach(() => {
  clearAppAuthCaches();
  secretsMock.reset();
  ssmMock.reset();
  ddbMock.reset();
  revoked = false;
  missingPermission = false;
  vi.stubEnv('GITHUB_APP_CONFIG_PARAM', '/test/app-config');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY_SECRET_NAME', 'public-key');
  vi.stubEnv('GITHUB_INSTANCE_SECRETS', '{}');
  vi.stubEnv(
    'GITHUB_INSTANCE_APP_SECRETS',
    JSON.stringify({
      [hosts[1]]: 'enterprise-key',
      [hosts[2]]: 'other-key',
    }),
  );
  vi.stubEnv('GIT_PROVIDER_CONNECTIONS_TABLE', 'connections');
  secretsMock
    .on(GetSecretValueCommand, { SecretId: 'public-key' })
    .resolves({ SecretString: keys['github.com'].privateKey });
  for (const [host, secret] of [
    [hosts[1], 'enterprise-key'],
    [hosts[2], 'other-key'],
  ]) {
    secretsMock.on(GetSecretValueCommand, { SecretId: secret }).resolves({
      SecretString: JSON.stringify({ app_id: '123', private_key: keys[host].privateKey }),
    });
  }
  ssmMock
    .on(GetParameterCommand, { Name: '/test/app-config' })
    .resolves({ Parameter: { Value: '{"appId":"123"}' } });
  ssmMock
    .on(GetParameterCommand, { Name: '/test/dev/git-token/member/github' })
    .resolves({ Parameter: { Value: '{"accessToken":"public-oauth"}' } });
  ddbMock.on(GetCommand).resolves({
    Item: {
      userId: 'member',
      provider: 'github',
      scope: 'repo workflow read:user',
      parameterName: '/test/dev/git-token/member/github',
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, options) => {
      const parsed = new URL(url);
      const host = parsed.host === 'api.github.com' ? 'github.com' : parsed.host;
      const path = parsed.pathname.replace(/^\/api\/v3/, '');
      const authorization = options.headers.Authorization;
      if (path.startsWith('/app') || path.endsWith('/installation')) {
        const [header, payload, signature] = authorization.slice('Bearer '.length).split('.');
        expect(
          verify(
            'RSA-SHA256',
            Buffer.from(`${header}.${payload}`),
            keys[host].publicKey,
            Buffer.from(signature, 'base64url'),
          ),
        ).toBe(true);
        expect(JSON.parse(Buffer.from(payload, 'base64url')).iss).toBe('123');
      } else {
        expect(
          authorization === 'Bearer public-oauth' || authorization.startsWith(`Bearer ${host}|`),
        ).toBe(true);
      }
      if (host !== 'github.com') expect(options.redirect).toBe('manual');
      if (revoked) return result({ message: 'Installation removed' }, 404);
      if (path === '/app') return result({ id: 123, slug: 'collab', name: 'Collab' });
      if (path.endsWith('/installation')) return result({ id: 9, account: { login: 'acme' } });
      if (path === '/app/installations/9')
        return result({
          account: { login: 'acme' },
          permissions: missingPermission ? { ...permissions, contents: 'read' } : permissions,
        });
      if (path.endsWith('/access_tokens')) {
        const body = JSON.parse(options.body);
        if (body.repositories) expect(body.repositories).toEqual(['widgets']);
        return result({
          token: `${host}|${JSON.stringify(body)}`,
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        });
      }
      if (path === '/repos/acme/widgets')
        return result({
          id: 1,
          full_name: 'acme/widgets',
          private: true,
          permissions: { pull: true, push: authorization === 'Bearer public-oauth' },
        });
      if (path === '/user')
        return result({
          login: 'member',
          name: 'Member',
          email: 'member@example.org',
        });
      throw new Error(`Unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  clearAppAuthCaches();
});

describe('independent GitHub.com and GHES App credentials', () => {
  it.each(['raw PEM', 'JSON'])(
    'keeps minting public App tokens from an OpenSSL export stored as %s',
    async (format) => {
      const publicAppKey = keys['github.com'];
      const pem = createPrivateKey(publicAppKey.privateKey).export({
        type: 'pkcs8',
        format: 'pem',
      });
      const stored = `Bag Attributes\n    friendlyName: collab\nKey Attributes: <No Attributes>\n${pem}Bag Attributes\n    friendlyName: certificate\n`;
      // Establish that this stored representation works with the old signer.
      const input = 'existing-app-key';
      const signature = createSign('RSA-SHA256').update(input).sign(stored);
      expect(verify('RSA-SHA256', Buffer.from(input), publicAppKey.publicKey, signature)).toBe(
        true,
      );
      secretsMock.on(GetSecretValueCommand, { SecretId: 'public-key' }).resolves({
        SecretString: format === 'JSON' ? JSON.stringify({ private_key: stored }) : stored,
      });
      // The fetch stub verifies the JWTs against the original public key.
      expect(await getInstallationToken(mint())).toBe(
        `github.com|${JSON.stringify({ repositories: ['widgets'], permissions })}`,
      );
    },
  );

  it.each([
    ['original PEM', (pem) => pem],
    ['escaped newlines', (pem) => pem.replace(/\n/g, '\\n')],
    ['Windows newlines', (pem) => pem.replace(/\n/g, '\r\n')],
    ['spaces from a single-line paste', (pem) => pem.replace(/\n/g, ' ')],
    ['no line separators', (pem) => pem.replace(/\n/g, '')],
    ['OpenSSL export metadata', (pem) => `Bag Attributes\n    friendlyName: collab\n${pem}`],
    [
      'PKCS#8 with spaces',
      (pem) => createPrivateKey(pem).export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, ' '),
    ],
  ])('signs with the same public and private App keys after %s', async (_, format) => {
    for (const [instance, secret] of [
      [undefined, 'public-key'],
      [hosts[1], 'enterprise-key'],
    ]) {
      const privateKey = format(keys[instance ?? 'github.com'].privateKey);
      secretsMock.on(GetSecretValueCommand, { SecretId: secret }).resolves({
        SecretString: instance
          ? JSON.stringify({ app_id: '123', private_key: privateKey })
          : JSON.stringify({ privateKey }),
      });
      // The fetch stub verifies the real JWT against the original host's
      // public key; whitespace repair must preserve the signing identity.
      expect(await getInstallationReadToken(mint(instance))).toBe(
        `${instance ?? 'github.com'}|{"permissions":{"metadata":"read"}}`,
      );
    }
  });

  it.each([
    [
      'invalid base64 body',
      () => '-----BEGIN RSA PRIVATE KEY-----\ninvalid\n-----END RSA PRIVATE KEY-----',
    ],
    ['public key', () => keys['github.com'].publicKey],
    [
      'encrypted key',
      (pem) =>
        createPrivateKey(pem).export({
          type: 'pkcs8',
          format: 'pem',
          cipher: 'aes-256-cbc',
          passphrase: 'test-only',
        }),
    ],
    [
      'non-RSA private key',
      () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    ],
  ])('rejects %s before sending an App request', async (_, invalid) => {
    for (const [instance, secret] of [
      [undefined, 'public-key'],
      [hosts[1], 'enterprise-key'],
    ]) {
      const privateKey = invalid(keys[instance ?? 'github.com'].privateKey);
      secretsMock.on(GetSecretValueCommand, { SecretId: secret }).resolves({
        SecretString: instance
          ? JSON.stringify({ app_id: '123', private_key: privateKey })
          : privateKey,
      });
      await expect(getInstallationReadToken(mint(instance))).rejects.toMatchObject({
        code: 'APP_PRIVATE_KEY_INVALID',
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves existing public OAuth and App bindings while using two GHES Apps with identical IDs', async () => {
    const publicApp = await verifyGitHubAppBinding(input());
    const publicOAuth = await verifyOAuthBinding({
      ...input(),
      ddb,
      provider: 'github',
      userId: 'member',
      confirmDelegation: true,
    });
    expect(publicApp.credentialRef).toBe('github-app#9');
    expect(publicOAuth.credentialRef).toBe('oauth#github#member');
    const bindings = [publicApp];
    for (const host of hosts.slice(1)) {
      const binding = await verifyGitHubAppBinding(input(host));
      expect(binding).toMatchObject({
        appId: '123',
        installationId: '9',
        credentialRef: `github-app#${host}#9`,
        capabilities: { repositoryWrite: true, workflows: 'none' },
      });
      const credentials = await resolveBindingCredential({
        secrets,
        ssm,
        ddb,
        binding: { ...binding, status: 'active', provider: 'github', repo: repoFor(host) },
      });
      expect(credentials.token.startsWith(`${host}|`)).toBe(true);
      expect(credentials.committer).toBeNull();
      bindings.push(binding);
    }
    expect(new Set(bindings.map(({ credentialRef }) => credentialRef)).size).toBe(3);
    // Removing the GHES registrations must not disturb pre-existing public bindings.
    vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', '{}');
    for (const binding of [publicApp, publicOAuth]) {
      const credentials = await resolveBindingCredential({
        secrets,
        ssm,
        ddb,
        binding: {
          status: 'active',
          provider: 'github',
          repo: repoFor(),
          authType: binding.authType,
          credentialRef: binding.credentialRef,
          connectionUserId: binding.connectionUserId,
          installationId: binding.installationId,
          capabilities: binding.capabilities,
          actorName: binding.actorName,
          actorEmail: binding.actorEmail,
          actorLogin: binding.actorLogin,
        },
      });
      expect(credentials.token).toMatch(
        binding === publicApp ? /^github\.com\|/ : /^public-oauth$/,
      );
    }
  });

  it('supports App-only GHES with no public App or OAuth configuration', async () => {
    vi.stubEnv('GITHUB_APP_CONFIG_PARAM', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY_SECRET_NAME', '');
    const binding = await verifyGitHubAppBinding(input(hosts[1]));
    expect(binding.authType).toBe('github-app');
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(
      secretsMock.commandCalls(GetSecretValueCommand).map((call) => call.args[0].input.SecretId),
    ).toEqual(['enterprise-key']);
  });

  it('isolates discovery and repository tokens by host and refreshes expired tokens', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const instance of [undefined, ...hosts.slice(1)]) {
      const token = await getInstallationToken(mint(instance));
      const read = await getInstallationReadToken({ ...mint(instance) });
      expect(token).not.toBe(read);
      expect(read).toBe(`${instance ?? 'github.com'}|{"permissions":{"metadata":"read"}}`);
      expect(await getInstallationToken(mint(instance))).toBe(token);
    }
    const count = fetch.mock.calls.filter(([url]) => url.endsWith('/access_tokens')).length;
    expect(count).toBe(6);
    vi.setSystemTime(Date.now() + 3600000);
    await getInstallationToken(mint(hosts[1]));
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/access_tokens'))).toHaveLength(7);
  });

  it('refuses a host mismatch, an unregistered host, and a removed host even with a cached token', async () => {
    await getInstallationToken(mint(hosts[1]));
    fetch.mockClear();
    await expect(
      getInstallationToken({ ...mint(hosts[1]), repositories: [repoFor()] }),
    ).rejects.toThrow('does not match');
    await expect(getInstallationToken(mint('unknown.example.org'))).rejects.toThrow('Unregistered');
    vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', '{}');
    await expect(getInstallationToken(mint(hosts[1]))).rejects.toThrow('Unregistered');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses missing write permissions and revoked installations', async () => {
    missingPermission = true;
    await expect(verifyGitHubAppBinding(input(hosts[1]))).rejects.toThrow('contents:write');
    clearAppAuthCaches();
    revoked = true;
    await expect(verifyGitHubAppBinding(input(hosts[1]))).rejects.toThrow('Installation removed');
  });

  it('requires rebind instead of retargeting a saved GHES binding to another App or host', async () => {
    const saved = await verifyGitHubAppBinding(input(hosts[1]));
    for (const change of [
      { appId: '456' },
      { credentialRef: appCredentialRef('9') },
      { repo: repoFor(hosts[2]) },
    ]) {
      await expect(
        resolveBindingCredential({
          secrets,
          ssm,
          ddb,
          binding: {
            ...saved,
            status: 'active',
            provider: 'github',
            repo: repoFor(hosts[1]),
            ...change,
          },
        }),
      ).rejects.toMatchObject({ code: 'BINDING_INVALID' });
    }
  });
});
