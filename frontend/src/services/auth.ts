export type { User, AuthSession, SessionResolution, AuthResult } from './auth-cognito';
export type { AuthMode, SsoProvider } from './auth-config';
export { parseSsoProviders, cognitoOauthScopes } from './auth-config';

const provider = import.meta.env.VITE_AUTH_PROVIDER || 'cognito';
if (provider !== 'cognito' && provider !== 'entra')
  throw new Error(`Unsupported authentication provider: ${provider}`);

// Do not configure Cognito or discover AWS credentials in an Entra deployment.
const implementation =
  provider === 'entra' ? await import('./auth-entra') : await import('./auth-cognito');

export const authService = implementation.authService;
export const authConfiguration = implementation.authConfiguration;
