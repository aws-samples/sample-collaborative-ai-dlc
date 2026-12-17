import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountInfo, AuthenticationResult } from '@azure/msal-browser';

vi.mock('aws-amplify', () => {
  throw new Error('Azure must not initialize Amplify');
});
const clientFactory = vi.hoisted(() => vi.fn());
vi.mock('@azure/msal-browser', async (original) => {
  const actual = await original<typeof import('@azure/msal-browser')>();
  return {
    ...actual,
    PublicClientApplication: class {
      constructor() {
        clientFactory();
      }
    },
  };
});
const tenant = '11111111-2222-3333-4444-555555555555';
const config = {
  tenantId: tenant,
  clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  apiScope: 'api://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/access_as_user',
  apiUrl: 'https://api.example.invalid',
  origin: 'https://app.example.invalid',
};
const account: AccountInfo = {
  homeAccountId: 'home-user.tenant',
  localAccountId: 'guest-object',
  environment: 'login.microsoftonline.com',
  tenantId: tenant,
  username: 'guest@example.invalid',
};
const result: AuthenticationResult = {
  authority: `https://login.microsoftonline.com/${tenant}`,
  uniqueId: 'user',
  tenantId: tenant,
  scopes: [config.apiScope],
  account,
  idToken: 'not-an-api-token',
  idTokenClaims: {},
  accessToken: 'api-access-token',
  fromCache: true,
  expiresOn: new Date(Date.now() + 300_000),
  tokenType: 'Bearer',
  correlationId: 'test',
};
const client = () => ({
  initialize: vi.fn(async () => {}),
  handleRedirectPromise: vi.fn(async () => null),
  setActiveAccount: vi.fn(),
  getActiveAccount: vi.fn(() => account),
  acquireTokenSilent: vi.fn(async () => result),
  loginRedirect: vi.fn(async () => {}),
  logoutRedirect: vi.fn(async () => {}),
});
beforeEach(() => {
  vi.stubEnv('VITE_AUTH_PROVIDER', 'entra');
  vi.stubEnv('VITE_ENTRA_TENANT_ID', config.tenantId);
  vi.stubEnv('VITE_ENTRA_CLIENT_ID', config.clientId);
  vi.stubEnv('VITE_ENTRA_API_SCOPE', config.apiScope);
  vi.stubEnv('VITE_API_BASE_URL', config.apiUrl);
  vi.stubEnv('VITE_APP_ORIGIN', config.origin);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('loads the Entra facade without Cognito and validates explicit workforce configuration', async () => {
  const auth = await import('./auth');
  expect(auth.authConfiguration).toMatchObject({
    mode: 'sso-only',
    providers: [{ name: 'entra' }],
  });
  const { validateEntraConfiguration } = await import('./auth-entra');
  expect(() => validateEntraConfiguration({ ...config, tenantId: 'common' })).toThrow(
    /explicit workforce/,
  );
  expect(() =>
    validateEntraConfiguration({ ...config, apiScope: 'https://graph.microsoft.com/User.Read' }),
  ).toThrow();
});

it('uses the API access token and the backend application identity, including guests', async () => {
  const { createEntraAuth } = await import('./auth-entra');
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        userId: 'stable-application-id',
        username: 'server-subject',
        displayName: 'Invited colleague',
        groups: [],
      }),
      { headers: { 'Content-Type': 'application/json' } },
    ),
  );
  const msal = client();
  const auth = createEntraAuth(config, msal);
  expect(await auth.getCurrentUser()).toMatchObject({
    userId: 'stable-application-id',
    identitySource: 'sso',
    identityProvider: 'Microsoft Entra ID',
  });
  expect(fetcher).toHaveBeenCalledWith(
    'https://api.example.invalid/auth/me',
    expect.objectContaining({
      headers: { Authorization: 'Bearer api-access-token' },
    }),
  );
  expect(msal.acquireTokenSilent).toHaveBeenCalledWith({
    account,
    scopes: [config.apiScope],
    forceRefresh: false,
  });
  expect(await auth.resolveSession()).toMatchObject({ session: { apiToken: 'api-access-token' } });
});

it('rejects an arbitrary tenant without token acquisition and distinguishes transient expiry', async () => {
  const { createEntraAuth } = await import('./auth-entra');
  const { InteractionRequiredAuthError } = await import('@azure/msal-browser');
  const msal = client();
  const auth = createEntraAuth(config, msal);
  msal.getActiveAccount.mockReturnValueOnce({ ...account, tenantId: 'another-tenant' });
  expect(await auth.resolveSession()).toEqual({ session: null, expired: true });
  expect(msal.acquireTokenSilent).not.toHaveBeenCalled();
  msal.acquireTokenSilent.mockRejectedValueOnce(
    new InteractionRequiredAuthError('interaction_required', 'Sign-in is required'),
  );
  expect(await auth.resolveSession()).toEqual({ session: null, expired: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  msal.acquireTokenSilent.mockRejectedValueOnce(new Error('network unavailable'));
  expect(await auth.resolveSession()).toEqual({ session: null, expired: false });
});

it('keeps organization-managed operations explicit and does not redirect to untrusted return URLs', async () => {
  const { createEntraAuth } = await import('./auth-entra');
  const auth = createEntraAuth(config, client());
  await expect(auth.changePassword('old', 'new')).rejects.toThrow(/organization manages/);
  await expect(auth.login('user', 'password')).rejects.toThrow(/organization manages/);
  sessionStorage.setItem('aidlc-auth-return-to', '//untrusted.invalid');
  expect(auth.consumeReturnTo()).toBe('/dashboard');
});
