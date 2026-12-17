import {
  PublicClientApplication,
  InteractionRequiredAuthError,
  type IPublicClientApplication,
} from '@azure/msal-browser';
import { clearPersistedCache } from '@/lib/persistentCache';
import type { AuthResult, AuthSession, SessionResolution, User } from './auth-cognito';
import type { AuthMode, SsoProvider } from './auth-config';

export interface EntraConfiguration {
  tenantId: string;
  clientId: string;
  apiScope: string;
  apiUrl: string;
  origin: string;
}

export const authConfiguration: { mode: AuthMode; providers: SsoProvider[] } = {
  mode: 'sso-only',
  providers: [{ name: 'entra', displayName: 'Microsoft Entra ID', type: 'oidc' }],
};

export function validateEntraConfiguration(config: EntraConfiguration) {
  const guid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if (
    !guid.test(config.tenantId) ||
    !guid.test(config.clientId) ||
    !config.apiScope ||
    config.apiScope.includes('graph.microsoft.com') ||
    !config.apiScope.includes('/') ||
    !config.apiUrl
  )
    throw new Error(
      'Entra requires an explicit workforce tenant, browser client and application API scope/URL.',
    );
  for (const value of [config.origin, config.apiUrl]) {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
    )
      throw new Error(
        'Entra redirect and API URLs require HTTPS (loopback development is allowed).',
      );
  }
  return config;
}

export function createEntraAuth(
  config: EntraConfiguration,
  client: Pick<
    IPublicClientApplication,
    | 'initialize'
    | 'handleRedirectPromise'
    | 'setActiveAccount'
    | 'getActiveAccount'
    | 'acquireTokenSilent'
    | 'loginRedirect'
    | 'logoutRedirect'
  >,
) {
  validateEntraConfiguration(config);
  let ready: Promise<void> | undefined;
  let completedReturnTo: string | null = null;
  const initialize = () =>
    (ready ??= (async () => {
      await client.initialize();
      const result = await client.handleRedirectPromise();
      if (result?.account) client.setActiveAccount(result.account);
    })());
  const managed = async (): Promise<never> => {
    throw new Error('Your organization manages this operation through Microsoft Entra ID.');
  };
  const resolveSession = async ({ forceRefresh = false } = {}): Promise<SessionResolution> => {
    await initialize();
    const account = client.getActiveAccount();
    if (!account || account.tenantId !== config.tenantId) return { session: null, expired: true };
    try {
      const result = await client.acquireTokenSilent({
        account,
        scopes: [config.apiScope],
        forceRefresh,
      });
      if (!result.accessToken || result.account?.homeAccountId !== account.homeAccountId)
        throw new Error('Entra returned a token for a different account.');
      return {
        session: {
          accessToken: result.accessToken,
          apiToken: result.accessToken,
          idToken: result.idToken,
          refreshToken: '',
        },
        expired: false,
      };
    } catch (error) {
      if (error instanceof InteractionRequiredAuthError) return { session: null, expired: true };
      console.error(
        'Entra session refresh failed:',
        error instanceof Error ? error.name : 'Unknown error',
      );
      return { session: null, expired: false };
    }
  };
  const getCurrentUser = async (): Promise<User> => {
    const { session } = await resolveSession();
    if (!session) throw new Error('Not authenticated');
    // Authentication bootstrap cannot use api.ts: it calls resolveSession
    // itself. The server owns stable application IDs and authorization groups.
    const response = await fetch(`${config.apiUrl.replace(/\/$/, '')}/auth/me`, {
      headers: { Authorization: `Bearer ${session.apiToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Application identity lookup failed (${response.status}).`);
    const user: unknown = await response.json();
    if (
      !user ||
      typeof user !== 'object' ||
      !('userId' in user) ||
      typeof user.userId !== 'string' ||
      !('username' in user) ||
      typeof user.username !== 'string' ||
      !('groups' in user) ||
      !Array.isArray(user.groups) ||
      !user.groups.every((group) => typeof group === 'string')
    )
      throw new Error('Application returned an invalid identity.');
    return {
      userId: user.userId,
      username: user.username,
      groups: user.groups,
      displayName:
        'displayName' in user && typeof user.displayName === 'string'
          ? user.displayName
          : user.username,
      identitySource: 'sso',
      identityProvider: 'Microsoft Entra ID',
    };
  };
  return {
    resolveSession,
    getCurrentUser,
    async login(_username: string, _password: string): Promise<AuthResult> {
      return managed();
    },
    async loginWithSso(providerName: string, returnTo: string): Promise<void> {
      if (providerName !== 'entra') throw new Error('Unknown enterprise identity provider');
      await initialize();
      clearPersistedCache();
      sessionStorage.setItem('aidlc-auth-return-to', returnTo);
      completedReturnTo = null;
      await client.loginRedirect({ scopes: [config.apiScope], prompt: 'select_account' });
    },
    async completeSsoLogin(): Promise<User> {
      return getCurrentUser();
    },
    consumeReturnTo() {
      if (completedReturnTo) return completedReturnTo;
      const candidate = sessionStorage.getItem('aidlc-auth-return-to') || '/dashboard';
      sessionStorage.removeItem('aidlc-auth-return-to');
      completedReturnTo =
        candidate.startsWith('/') && !candidate.startsWith('//') ? candidate : '/dashboard';
      return completedReturnTo;
    },
    async logout() {
      await initialize();
      clearPersistedCache();
      await client.logoutRedirect({
        account: client.getActiveAccount(),
        postLogoutRedirectUri: `${config.origin}/login`,
      });
    },
    async getSession(): Promise<AuthSession | null> {
      return (await resolveSession()).session;
    },
    async isAuthenticated() {
      return Boolean((await resolveSession()).session);
    },
    completeNewPassword: async (_password: string): Promise<User> => managed(),
    changePassword: async (_old: string, _next: string): Promise<void> => managed(),
    requestPasswordReset: async (_username: string): Promise<void> => managed(),
    confirmPasswordReset: async (
      _username: string,
      _code: string,
      _password: string,
    ): Promise<void> => managed(),
    updateProfile: async (_displayName?: string, _avatarUrl?: string): Promise<void> => managed(),
  };
}

const configuration = validateEntraConfiguration({
  tenantId: import.meta.env.VITE_ENTRA_TENANT_ID || '',
  clientId: import.meta.env.VITE_ENTRA_CLIENT_ID || '',
  apiScope: import.meta.env.VITE_ENTRA_API_SCOPE || '',
  apiUrl: import.meta.env.VITE_API_BASE_URL || '',
  origin: import.meta.env.VITE_APP_ORIGIN || window.location.origin,
});
export const authService = createEntraAuth(
  configuration,
  new PublicClientApplication({
    auth: {
      clientId: configuration.clientId,
      authority: `https://login.microsoftonline.com/${configuration.tenantId}`,
      redirectUri: `${configuration.origin}/auth/callback`,
    },
    cache: { cacheLocation: 'sessionStorage' },
  }),
);
