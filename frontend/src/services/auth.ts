import { Amplify } from 'aws-amplify';
import 'aws-amplify/auth/enable-oauth-listener';
import { Hub } from 'aws-amplify/utils';
import {
  signIn,
  signOut,
  getCurrentUser,
  fetchAuthSession,
  fetchUserAttributes,
  confirmSignIn,
  signInWithRedirect,
  updateUserAttributes,
  updatePassword,
  resetPassword,
  confirmResetPassword,
} from 'aws-amplify/auth';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { clearPersistedCache } from '@/lib/persistentCache';
import {
  normalizeSsoLoginError,
  PasswordResetRequiredError,
  SsoLoginTimeoutError,
} from './authErrors';

export type AuthMode = 'local' | 'hybrid' | 'sso-only';

export interface SsoProvider {
  name: string;
  displayName: string;
  type: 'oidc' | 'saml';
}

export const parseSsoProviders = (raw: string): SsoProvider[] => {
  try {
    const serialized = raw.startsWith('uri:') ? decodeURIComponent(raw.slice(4)) : raw;
    const parsed = JSON.parse(serialized || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    console.error('Invalid VITE_SSO_PROVIDERS configuration');
    return [];
  }
};

export const authConfiguration = {
  mode: (import.meta.env.VITE_AUTH_MODE || 'local') as AuthMode,
  providers: parseSsoProviders(import.meta.env.VITE_SSO_PROVIDERS || '[]'),
};

export const cognitoOauthScopes = [
  'openid',
  'email',
  'profile',
  // Do not add aws.cognito.signin.user.admin. Cognito requires IdP-mapped
  // attributes to be app-client writable, so hosted tokens must not receive
  // the scope that authorizes user-pool self-service writes.
] as const;

const hostedUiOrigin = import.meta.env.VITE_COGNITO_HOSTED_UI_DOMAIN || '';
const callbackUrl =
  import.meta.env.VITE_AUTH_CALLBACK_URL ||
  `${import.meta.env.VITE_APP_ORIGIN || window.location.origin}/auth/callback`;
const logoutUrl = `${import.meta.env.VITE_APP_ORIGIN || window.location.origin}/login`;
let completedReturnTo: string | null = null;
let ssoRedirectFailure: unknown;
const SSO_LOGIN_ATTEMPTS = 40;
const SSO_LOGIN_POLL_INTERVAL_MS = 250;

const clearStoredBrokerSession = () =>
  cognitoUserPoolsTokenProvider.tokenOrchestrator.clearTokens();

// Amplify completes the OAuth code exchange during configure(), before React
// mounts the callback page. Preserve the result so the page does not lose the
// broker's real failure and replace it with a later unauthenticated error.
Hub.listen('auth', ({ payload }) => {
  if (payload.event === 'signInWithRedirect_failure') {
    ssoRedirectFailure =
      payload.data?.error || new Error('Enterprise sign-in redirect failed without an error');
  } else if (payload.event === 'signInWithRedirect') {
    ssoRedirectFailure = undefined;
  }
});

const cognitoConfig: Record<string, unknown> = {
  userPoolId: import.meta.env.VITE_AWS_USER_POOL_ID,
  userPoolClientId: import.meta.env.VITE_AWS_USER_POOL_CLIENT_ID,
};
if (authConfiguration.mode !== 'local' && hostedUiOrigin) {
  cognitoConfig.loginWith = {
    oauth: {
      domain: hostedUiOrigin.replace(/^https?:\/\//, '').replace(/\/$/, ''),
      scopes: [...cognitoOauthScopes],
      redirectSignIn: [callbackUrl],
      redirectSignOut: [logoutUrl],
      responseType: 'code',
    },
  };
}

Amplify.configure({
  Auth: {
    Cognito: cognitoConfig as any,
  },
});

export interface User {
  /** Stable Cognito subject used by backend authorization and application data. */
  userId: string;
  /** Cognito username used for credential login and user-pool administration. */
  username: string;
  email?: string;
  displayName?: string;
  avatarUrl?: string;
  /** Cognito groups from the ID token (e.g. 'platform-admin'). */
  groups: string[];
  identitySource: 'cognito' | 'sso';
  identityProvider?: string;
}

export interface AuthSession {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  /** Cognito subject of the signed-in account. */
  userId?: string;
}

export interface SessionResolution {
  session: AuthSession | null;
  /** True only when Cognito reports the session is definitively gone (no
   *  tokens, or a refusal such as `NotAuthorizedException`). Transient
   *  failures — offline, service errors — resolve to false so callers do not
   *  sign the user out while the refresh token is still valid. */
  expired: boolean;
}

/** Cognito errors meaning the refresh token itself is no longer usable, as
 *  opposed to a transient transport failure. Mirrors Amplify's own
 *  `TokenOrchestrator.isAuthenticationError` list, which is what decides
 *  whether it discards the stored tokens. */
const SESSION_REFUSED_ERRORS = [
  'NotAuthorizedException',
  'TokenRevokedException',
  'UserNotFoundException',
  'PasswordResetRequiredException',
  'UserNotConfirmedException',
  'RefreshTokenReuseException',
];

function isSessionRefusedError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  return SESSION_REFUSED_ERRORS.some((refusal) => name.startsWith(refusal));
}

export interface AuthResult {
  user?: User;
  nextStep?: 'NEW_PASSWORD_REQUIRED' | 'MFA_REQUIRED';
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : '');
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : '');

// NotAuthorizedException and InvalidParameterException each cover several
// causes (disabled users, revoked or under-scoped tokens, malformed input), so
// a specific wording is only given when Cognito's message names the cause.
const isCognitoError = (error: unknown, name: string, pattern: RegExp) =>
  errorName(error) === name && pattern.test(errorMessage(error));

// Errors every Cognito password call can raise, with user-facing wording.
// Anything unmapped keeps Cognito's own message, which for
// InvalidPasswordException already names the unmet policy rule.
const passwordError = (error: unknown, specific: Record<string, string> = {}): Error => {
  const messages: Record<string, string> = {
    TooManyRequestsException: 'Too many attempts. Wait a few minutes and try again.',
    ...specific,
  };
  // LimitExceededException also reports the account's daily email quota
  // ("Exceeded daily email limit…"), which waiting minutes does not fix.
  if (isCognitoError(error, 'LimitExceededException', /attempt limit exceeded/i)) {
    messages.LimitExceededException = 'Too many attempts. Wait a few minutes and try again.';
  }
  const message = messages[errorName(error)];
  if (!message) return error instanceof Error ? error : new Error('Password request failed');
  return new Error(message, { cause: error });
};

export const authService = {
  async login(username: string, password: string): Promise<AuthResult> {
    try {
      // In hybrid mode signOut redirects through the hosted UI. Clear only the
      // local token store so credential login can replace a partial SSO session.
      if (authConfiguration.mode === 'local') {
        try {
          await signOut();
        } catch {
          // There may be no active session.
        }
      } else {
        await clearStoredBrokerSession();
      }

      const result = await signIn({ username, password });

      if (result.isSignedIn) {
        return { user: await this.getCurrentUser() };
      }

      if (result.nextStep?.signInStep === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') {
        return { nextStep: 'NEW_PASSWORD_REQUIRED' };
      }

      if (
        result.nextStep?.signInStep === 'CONFIRM_SIGN_IN_WITH_SMS_CODE' ||
        result.nextStep?.signInStep === 'CONFIRM_SIGN_IN_WITH_TOTP_CODE'
      ) {
        return { nextStep: 'MFA_REQUIRED' };
      }

      if (result.nextStep?.signInStep === 'RESET_PASSWORD') {
        throw new PasswordResetRequiredError();
      }

      throw new Error('Sign in failed');
    } catch (error: any) {
      if (error instanceof PasswordResetRequiredError) throw error;
      console.error('Login error:', error);
      if (error.name === 'NotAuthorizedException') {
        throw new Error('Incorrect username or password', { cause: error });
      }
      if (error.name === 'UserNotFoundException') {
        throw new Error('User does not exist', { cause: error });
      }
      if (error.name === 'UserNotConfirmedException') {
        throw new Error('User is not confirmed', { cause: error });
      }
      throw error;
    }
  },

  async loginWithSso(providerName: string, returnTo: string): Promise<void> {
    if (!authConfiguration.providers.some((provider) => provider.name === providerName)) {
      throw new Error('Unknown enterprise identity provider');
    }
    sessionStorage.setItem('aidlc-auth-return-to', returnTo);
    completedReturnTo = null;
    ssoRedirectFailure = undefined;
    clearPersistedCache();
    await signInWithRedirect({ provider: { custom: providerName } });
  },

  async completeSsoLogin(): Promise<User> {
    // Amplify's OAuth listener completes the code exchange asynchronously when
    // the auth module loads. Wait briefly for the token store to become ready.
    let lastError: unknown;
    for (let attempt = 0; attempt < SSO_LOGIN_ATTEMPTS; attempt++) {
      if (ssoRedirectFailure !== undefined) {
        lastError = ssoRedirectFailure;
        break;
      }
      try {
        return await this.getCurrentUser();
      } catch (error) {
        lastError = ssoRedirectFailure === undefined ? error : ssoRedirectFailure;
        if (ssoRedirectFailure !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, SSO_LOGIN_POLL_INTERVAL_MS));
      }
    }
    try {
      await clearStoredBrokerSession();
    } catch (error) {
      console.error('Failed to clear incomplete enterprise session:', error);
    }
    if (ssoRedirectFailure !== undefined) {
      throw normalizeSsoLoginError(ssoRedirectFailure);
    }
    throw new SsoLoginTimeoutError(lastError);
  },

  consumeReturnTo(): string {
    if (completedReturnTo) return completedReturnTo;
    const path = sessionStorage.getItem('aidlc-auth-return-to') || '/dashboard';
    sessionStorage.removeItem('aidlc-auth-return-to');
    completedReturnTo = path.startsWith('/') && !path.startsWith('//') ? path : '/dashboard';
    return completedReturnTo;
  },

  async completeNewPassword(newPassword: string): Promise<User> {
    try {
      const result = await confirmSignIn({ challengeResponse: newPassword });
      if (result.isSignedIn) {
        return await this.getCurrentUser();
      }
      throw new Error('Password change failed');
    } catch (error: any) {
      console.error('Complete new password error:', error);
      if (error.name === 'InvalidPasswordException') {
        throw new Error('Password does not meet requirements', { cause: error });
      }
      throw error;
    }
  },

  // Signed-in local users only: ChangePassword needs an access token carrying
  // aws.cognito.signin.user.admin, which hosted SSO tokens deliberately lack.
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    try {
      await updatePassword({ oldPassword, newPassword });
    } catch (error) {
      if (isCognitoError(error, 'NotAuthorizedException', /incorrect username or password/i)) {
        throw new Error('Current password is incorrect', { cause: error });
      }
      throw passwordError(error);
    }
  },

  // The app client masks unknown accounts (prevent_user_existence_errors), so a
  // resolved call does not mean the account exists; callers word it that way.
  async requestPasswordReset(username: string): Promise<void> {
    try {
      await resetPassword({ username });
    } catch (error) {
      // Unlike an unknown address, an account without a verified email gets
      // this error rather than a simulated delivery.
      if (isCognitoError(error, 'InvalidParameterException', /verified email/i)) {
        throw new Error(
          'This account has no verified email address. Ask an administrator to reset your password.',
          { cause: error },
        );
      }
      throw passwordError(error);
    }
  },

  async confirmPasswordReset(
    username: string,
    confirmationCode: string,
    newPassword: string,
  ): Promise<void> {
    try {
      await confirmResetPassword({ username, confirmationCode, newPassword });
    } catch (error) {
      throw passwordError(error, {
        CodeMismatchException: 'The verification code is incorrect',
        ExpiredCodeException: 'The verification code has expired. Request a new one.',
      });
    }
  },

  async logout(): Promise<void> {
    try {
      clearPersistedCache();
      await signOut();
    } catch (error) {
      console.error('Logout error:', error);
      throw error;
    }
  },

  async getCurrentUser(): Promise<User> {
    try {
      const [user, sessionResult] = await Promise.all([
        getCurrentUser(),
        fetchAuthSession().catch(() => null),
      ]);
      let groups: string[] = [];
      const payload = sessionResult?.tokens?.idToken?.payload;
      const raw = payload?.['cognito:groups'];
      if (Array.isArray(raw)) groups = raw.map(String);
      const identityProvider =
        typeof payload?.['custom:identity_provider'] === 'string'
          ? payload['custom:identity_provider']
          : undefined;
      // Hosted SSO tokens intentionally cannot call Cognito's GetUser API.
      // Their requested OIDC scopes put the readable profile claims in the ID
      // token. Local API-authenticated users retain GetUser profile updates.
      const attributes = identityProvider
        ? {
            email: typeof payload?.email === 'string' ? payload.email : undefined,
            name: typeof payload?.name === 'string' ? payload.name : undefined,
            'custom:display_name':
              typeof payload?.['custom:display_name'] === 'string'
                ? payload['custom:display_name']
                : undefined,
            'custom:avatar_url':
              typeof payload?.['custom:avatar_url'] === 'string'
                ? payload['custom:avatar_url']
                : undefined,
          }
        : await fetchUserAttributes();
      return {
        userId: user.userId,
        username: user.username,
        email: attributes.email,
        displayName:
          attributes['custom:display_name'] ||
          attributes.name ||
          attributes.email?.split('@')[0] ||
          user.username,
        avatarUrl: attributes['custom:avatar_url'],
        groups,
        identitySource: identityProvider ? 'sso' : 'cognito',
        identityProvider,
      };
    } catch (error) {
      console.error('Get current user error:', error);
      throw error;
    }
  },

  async updateProfile(displayName?: string, avatarUrl?: string): Promise<void> {
    const attrs: Record<string, string> = {};
    if (displayName !== undefined) attrs['custom:display_name'] = displayName;
    if (avatarUrl !== undefined) attrs['custom:avatar_url'] = avatarUrl;
    await updateUserAttributes({ userAttributes: attrs });
  },

  async resolveSession(options: { forceRefresh?: boolean } = {}): Promise<SessionResolution> {
    try {
      const session = await fetchAuthSession(options);
      if (session.tokens) {
        return {
          session: {
            accessToken: session.tokens.accessToken.toString(),
            idToken: session.tokens.idToken?.toString() || '',
            refreshToken: (session.tokens as any).refreshToken?.toString() || '',
            userId: session.userSub,
          },
          expired: false,
        };
      }
      // No tokens means either "never signed in" or a refresh Cognito refused:
      // `TokenOrchestrator.refreshTokens` swallows only `NotAuthorizedException`
      // and rethrows every transient failure, so this is always definitive.
      return { session: null, expired: true };
    } catch (error) {
      console.error('Get session error:', error);
      return { session: null, expired: isSessionRefusedError(error) };
    }
  },

  async getSession(): Promise<AuthSession | null> {
    const { session } = await authService.resolveSession();
    return session;
  },

  async isAuthenticated(): Promise<boolean> {
    try {
      await getCurrentUser();
      return true;
    } catch {
      return false;
    }
  },
};
