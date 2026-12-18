// The Microsoft side of the Teams set-up: it asks Microsoft Entra ID for a
// token of the Bot Framework with the credentials of the bot. A token proves
// that the tenant, the app (client) ID and the client secret belong together.
// It does not prove that the bot is registered for Teams or installed
// anywhere: only a message does.
//
// It also verifies the Microsoft account of a person who connects Microsoft
// Teams in Account settings: it redeems the authorization code of that
// sign-in and checks the ID token against the signing keys of the tenant.
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from 'jose';
import { GUID } from './ids.js';

// Microsoft answers and fetch errors can contain trace data and request
// values. Only fixed messages and allowlisted codes leave this adapter.
export class TeamsSettingsError extends Error {
  constructor(status, code, message, { permanent = false } = {}) {
    super(message);
    this.name = 'TeamsSettingsError';
    this.status = status;
    this.code = code;
    this.permanent = permanent;
  }
}

export const changed = () =>
  new TeamsSettingsError(
    409,
    'TEAMS_SETTINGS_CHANGED',
    'Microsoft Teams settings changed. Reload and try again.',
  );
export const invalid = (message = 'Invalid Microsoft Teams settings.') =>
  new TeamsSettingsError(400, 'TEAMS_SETTINGS_INVALID', message);

const LOGIN_HOST = 'https://login.microsoftonline.com';

// The scope of a token for the Bot Framework Connector, which sends to Teams.
const BOT_FRAMEWORK_SCOPE = 'https://api.botframework.com/.default';

// Entra ID error codes (AADSTS…) that name what is wrong with the credentials.
// Each one is permanent: the same credentials fail again until they change.
const REJECTIONS = [
  { codes: [90002], message: 'Check the tenant ID.' },
  { codes: [700016], message: 'Check the app (client) ID: no such app in this tenant.' },
  { codes: [7000215], message: 'Check the client secret.' },
  { codes: [7000222], message: 'The client secret expired. Create a new one and save it.' },
];

const rejectionOf = (errorCodes) =>
  REJECTIONS.find(({ codes }) => codes.some((code) => errorCodes.includes(code)));

// The OAuth errors with which Entra ID says that the app or its secret is
// wrong. Any other refusal (`temporarily_unavailable`, or a code not named
// here) may pass, so it is reported as Entra ID being unavailable and keeps
// the connection as it is.
// https://learn.microsoft.com/entra/identity-platform/reference-error-codes#handling-error-codes-in-your-application
const CREDENTIAL_ERRORS = ['invalid_client', 'unauthorized_client'];

const rejected = (message) =>
  new TeamsSettingsError(400, 'TEAMS_CREDENTIALS_REJECTED', message, { permanent: true });

const unavailable = () =>
  new TeamsSettingsError(
    503,
    'TEAMS_UNAVAILABLE',
    'Microsoft Entra ID could not be reached. Try again later.',
  );

const errorCodesOf = (data) =>
  Array.isArray(data?.error_codes) ? data.error_codes.filter(Number.isInteger) : [];

// Why the sign-in of a person could not be completed. The text of Microsoft
// stays out, as it does for the credentials of the bot. A sign-in that is no
// longer valid answers the same whether the platform or Microsoft noticed.
export const signInNoLongerValid = () =>
  new TeamsSettingsError(
    409,
    'TEAMS_ACCOUNT_AUTHORIZATION_INVALID',
    'This Microsoft sign-in is no longer valid. Connect Microsoft Teams again from Account settings.',
  );
const refusedSignIn = () =>
  new TeamsSettingsError(
    400,
    'TEAMS_IDENTITY_REJECTED',
    'Microsoft Entra ID refused this sign-in. Ask a platform administrator to check the Microsoft Teams set-up.',
  );
const unverifiedIdentity = () =>
  new TeamsSettingsError(
    400,
    'TEAMS_IDENTITY_INVALID',
    'Your Microsoft account could not be verified. Connect Microsoft Teams again.',
  );

// The signing keys of each tenant, kept for the life of the client: jose
// caches the keys and fetches them again only for an unknown key ID.
const tenantKeys = ({ fetchImpl, timeoutMs }) => {
  const sets = new Map();
  return (tenantId) => {
    if (!sets.has(tenantId)) {
      const url = new URL(`${LOGIN_HOST}/${tenantId}/discovery/v2.0/keys`);
      const options = { timeoutDuration: timeoutMs, [customFetch]: fetchImpl };
      sets.set(tenantId, createRemoteJWKSet(url, options));
    }
    return sets.get(tenantId);
  };
};

// Getting a key fails either because of the token (it names no key, or an
// ambiguous one) or because the keys of Microsoft could not be read. Only
// the first is a sign-in to refuse; the second is an outage.
const TOKEN_KEY_ERRORS = [errors.JWKSNoMatchingKey, errors.JWKSMultipleMatchingKeys];
class KeysUnavailable extends Error {}
const keyOfToken = (keys) => async (header, token) => {
  try {
    return await keys(header, token);
  } catch (error) {
    if (TOKEN_KEY_ERRORS.some((type) => error instanceof type)) throw error;
    throw new KeysUnavailable();
  }
};

const displayNameOf = (name) =>
  typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : 'Microsoft account';

// `timeoutMs` bounds one request to Microsoft, reading the answer included.
// A sign-in makes at most two, the code exchange and the signing keys, so
// both end well inside the 25 s of the settings Lambda. `identityKeys` gives
// the signing keys of a tenant.
export const createTeamsClient = ({
  fetchImpl = fetch,
  timeoutMs = 8000,
  identityKeys = tenantKeys({ fetchImpl, timeoutMs }),
  clock = Date.now,
} = {}) => {
  const requestToken = async (tenantId, fields) => {
    if (!GUID.test(tenantId)) throw invalid();
    try {
      const response = await fetchImpl(`${LOGIN_HOST}/${tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
      return { status: response.status, data: await response.json() };
    } catch {
      throw unavailable();
    }
  };

  // The Bot Framework token Entra ID issues for the credentials, and how many
  // seconds it lasts as Entra ID states it.
  const issueToken = async ({ tenantId, clientId, clientSecret }) => {
    const { status, data } = await requestToken(tenantId, {
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: BOT_FRAMEWORK_SCOPE,
    });
    if (status === 200) {
      if (data?.token_type !== 'Bearer' || typeof data.access_token !== 'string') {
        throw unavailable();
      }
      return { accessToken: data.access_token, expiresIn: data.expires_in };
    }
    if (status === 429 || status >= 500) throw unavailable();
    const rejection = rejectionOf(errorCodesOf(data));
    if (rejection) throw rejected(rejection.message);
    if (CREDENTIAL_ERRORS.includes(data?.error)) {
      throw rejected('Microsoft Entra ID rejected the credentials.');
    }
    throw unavailable();
  };

  // The ID token proves who signed in only when Microsoft signed it for this
  // app, in this tenant, for this sign-in (the nonce).
  const verifyIdentity = async (idToken, { tenantId, clientId, nonce }) => {
    try {
      const { payload } = await jwtVerify(idToken, keyOfToken(identityKeys(tenantId)), {
        issuer: `${LOGIN_HOST}/${tenantId}/v2.0`,
        audience: clientId,
        algorithms: ['RS256'],
        requiredClaims: ['iat', 'exp', 'nonce', 'tid', 'oid'],
        maxTokenAge: '10m',
        clockTolerance: 5,
        currentDate: new Date(clock()),
      });
      const objectId = typeof payload.oid === 'string' ? payload.oid.toLowerCase() : '';
      const isExpected =
        payload.nonce === nonce &&
        payload.aud === clientId &&
        payload.tid === tenantId &&
        GUID.test(objectId);
      if (!isExpected) throw new Error('Unexpected identity');
      return {
        objectId,
        tenantId,
        displayName: displayNameOf(payload.name),
      };
    } catch (error) {
      throw error instanceof KeysUnavailable ? unavailable() : unverifiedIdentity();
    }
  };

  return {
    // Resolves when Entra ID issues a Bot Framework token for the credentials.
    async check(credentials) {
      await issueToken(credentials);
    },

    // Redeems the authorization code of a person's sign-in and answers with
    // their verified identity: { objectId, tenantId, displayName }. The tokens
    // Microsoft returns are dropped here.
    async identity({ tenantId, clientId, clientSecret }, code, attempt) {
      const { status, data } = await requestToken(tenantId, {
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.codeVerifier,
        scope: 'openid profile',
      });
      if (status === 429 || status >= 500) throw unavailable();
      if (status !== 200)
        throw data?.error === 'invalid_grant' ? signInNoLongerValid() : refusedSignIn();
      return verifyIdentity(data?.id_token, { tenantId, clientId, nonce: attempt.nonce });
    },
  };
};
