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

// Hosted Cognito tokens must not carry self-service administrative write scope.
export const cognitoOauthScopes = ['openid', 'email', 'profile'] as const;
