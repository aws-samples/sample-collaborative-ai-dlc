// The Microsoft side of Teams: it asks Microsoft Entra ID for a token of the
// Bot Framework with the credentials of the bot, and posts a message to a
// Teams channel or to a person through the Bot Framework Connector. A token proves that the
// tenant, the app (client) ID and the client secret belong together. It does
// not prove that the bot is registered for Teams or installed anywhere: only
// a message does.
//
// It also verifies the Microsoft account of a person who connects Microsoft
// Teams in Account settings: it redeems the authorization code of that
// sign-in and checks the ID token against the signing keys of the tenant.
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from 'jose';
import { GUID } from './ids.js';

// Microsoft answers and fetch errors can contain trace data and request
// values. Only fixed messages and allowlisted codes leave this adapter.
export class TeamsSettingsError extends Error {
  constructor(status, code, message, { permanent = false, retryAfterMs } = {}) {
    super(message);
    this.name = 'TeamsSettingsError';
    this.status = status;
    this.code = code;
    this.permanent = permanent;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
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

// The global address Microsoft gives for a message a bot sends on its own,
// when no incoming activity names the address to answer on. The bot of the
// platform never receives an activity, so it always uses this one. It is the
// address of the commercial cloud, like the Entra ID endpoint below: GCC,
// GCC High and DoD have their own and are not supported.
// https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages
const BOT_CONNECTOR_URL = 'https://smba.trafficmanager.net/teams/';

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
// wrong.
// https://learn.microsoft.com/entra/identity-platform/reference-error-codes#handling-error-codes-in-your-application
const CREDENTIAL_ERRORS = ['invalid_client', 'unauthorized_client'];
// The OAuth errors with which Entra ID refuses the request rather than the
// credentials: a Conditional Access policy of the tenant, or a request the
// platform should not send. They are named, with the error, so that an admin
// can tell them from an outage, but they may pass, so they keep the
// connection as it is. Any other refusal (`temporarily_unavailable`, or an
// error not named here) is reported as Entra ID being unavailable.
const REQUEST_ERRORS = [
  'invalid_request',
  'invalid_scope',
  'invalid_grant',
  'unsupported_grant_type',
  'access_denied',
  'invalid_resource',
  'interaction_required',
];

const rejected = (message) =>
  new TeamsSettingsError(400, 'TEAMS_CREDENTIALS_REJECTED', message, { permanent: true });

// `error` is one of REQUEST_ERRORS, never a text of Microsoft.
const tokenRefused = (error) => {
  const failure = new TeamsSettingsError(
    502,
    'TEAMS_TOKEN_REFUSED',
    `Microsoft Entra ID refused the token request (${error}).`,
  );
  failure.providerCode = error;
  return failure;
};

const unavailable = () =>
  new TeamsSettingsError(
    503,
    'TEAMS_UNAVAILABLE',
    'Microsoft Entra ID could not be reached. Try again later.',
  );

// What the Bot Connector answered to a message, as a fixed code. A 401 is
// about the bot itself, so it is permanent for the whole connection; a 403 or
// a 404 is about one channel, and a 403 to a person is about that person.
// Microsoft asks to retry 412 and 429 after the time it names (Retry-After,
// in seconds or as an HTTP date). Any other server error or a lost answer may
// come after the message was posted.
// https://learn.microsoft.com/microsoftteams/platform/bots/how-to/rate-limit
const botRefused = () =>
  new TeamsSettingsError(
    401,
    'TEAMS_BOT_UNAUTHORIZED',
    'Microsoft Teams refused the bot. Check that an Azure Bot uses this app and has the Microsoft Teams channel.',
    { permanent: true },
  );
const CHANNEL_REFUSALS = {
  401: botRefused,
  403: () =>
    new TeamsSettingsError(
      403,
      'TEAMS_APP_NOT_IN_TEAM',
      'Microsoft Teams refused the post to this channel. Check that the Teams app of the bot is added to the team of the channel.',
    ),
  404: () =>
    new TeamsSettingsError(404, 'TEAMS_CHANNEL_NOT_FOUND', 'Microsoft Teams has no such channel.'),
};
// Teams answers 403 (ForbiddenOperationException) to a message for a person
// who does not have the Teams app of the bot.
// https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages
const PERSON_REFUSALS = {
  401: botRefused,
  403: () =>
    new TeamsSettingsError(
      403,
      'TEAMS_APP_NOT_INSTALLED_FOR_PERSON',
      'Microsoft Teams refused the message to this person. Check that the Teams app of the bot is installed for them.',
    ),
};

const DEFAULT_RETRY_AFTER_MS = 1000;

const retryAfterMsOf = (header, now) => {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? DEFAULT_RETRY_AFTER_MS : Math.max(0, date - now);
};

const notConfirmed = () =>
  new TeamsSettingsError(
    503,
    'TEAMS_UNAVAILABLE',
    'Microsoft Teams did not confirm the message. Try again later.',
  );

// The error codes of Microsoft's table for the Bot Connector that say why a
// message was refused (`error.code` of the answer). A 403 has several: the
// Teams app of the bot is missing where the message goes, or an administrator
// or the person blocked the bot. A 400 (`BadArgument`) or a 413
// (`MessageSizeTooBig`) refuses the message itself, and a 404
// (`ConversationNotFound`) says the conversation does not exist. Only these
// leave the adapter, as `providerCode`, so that the log tells them apart.
// https://learn.microsoft.com/microsoftteams/platform/bots/build-conversational-capability#status-codes-from-agent-conversational-apis
const PROVIDER_CODES = new Set([
  'BadArgument',
  'BotDisabledByAdmin',
  'BotNotInConversationRoster',
  'ConversationBlockedByUser',
  'ConversationNotFound',
  'ForbiddenOperationException',
  'InvalidBotApiHost',
  'MessageSizeTooBig',
  'NotEnoughPermissions',
]);
const providerCodeOf = (data) => {
  const code = data?.error?.code;
  return PROVIDER_CODES.has(code) ? code : undefined;
};

// Microsoft answers `InvalidBotApiHost` when the tenant is in a government
// cloud, whose Teams has another address. That holds for every message of
// the bot, so it is permanent for the connection.
const unsupportedCloud = () =>
  new TeamsSettingsError(
    403,
    'TEAMS_CLOUD_NOT_SUPPORTED',
    'The tenant of the bot is in a Microsoft government cloud, which the platform does not support.',
    { permanent: true },
  );

const failureOf = (response, now, refusals) => {
  const { status } = response;
  if (status === 412 || status === 429) {
    return new TeamsSettingsError(503, 'TEAMS_RATE_LIMITED', 'Microsoft Teams is busy.', {
      retryAfterMs: retryAfterMsOf(response.headers.get('retry-after'), now),
    });
  }
  if (refusals[status]) return refusals[status]();
  if (status >= 500) return notConfirmed();
  return new TeamsSettingsError(
    400,
    'TEAMS_MESSAGE_REFUSED',
    'Microsoft Teams refused the message.',
  );
};

const sendFailureOf = (response, data, now, refusals) => {
  const providerCode = providerCodeOf(data);
  if (providerCode === 'InvalidBotApiHost') return unsupportedCloud();
  const failure = failureOf(response, now, refusals);
  if (providerCode) failure.providerCode = providerCode;
  return failure;
};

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
// both end well inside the 25 s of the settings Lambda. A message to a
// channel makes two as well, the token and the post; a message to a person
// makes three: the token, the chat and the post. `identityKeys` gives the
// signing keys of a tenant.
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

  // Posts to the Bot Connector and answers with the JSON it returned, if any.
  // The answer is always read, so that the connection is released. A body
  // that cannot be read changes nothing: the status already decided.
  const postToConnector = async (accessToken, path, body, refusals) => {
    let response;
    try {
      response = await fetchImpl(`${BOT_CONNECTOR_URL}${path}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(body),
      });
    } catch {
      throw notConfirmed();
    }
    const data = await response.json().catch(() => undefined);
    if (!response.ok) throw sendFailureOf(response, data, clock(), refusals);
    return data;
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
    if (REQUEST_ERRORS.includes(data?.error)) throw tokenRefused(data.error);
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
    issueToken,
    // Starts a new conversation in the channel with the activity as its first
    // message, in one request: the one botbuilder's
    // TeamsInfo.sendMessageToTeamsChannel makes, with the tenant of the bot.
    // https://learn.microsoft.com/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference#create-conversation
    async sendToChannel(accessToken, { tenantId, channelId, activity }) {
      const body = {
        isGroup: true,
        channelData: { channel: { id: channelId }, tenant: { id: tenantId } },
        activity,
      };
      await postToConnector(accessToken, 'v3/conversations', body, CHANNEL_REFUSALS);
    },

    // Sends the activity to a person, in the one-on-one chat of the bot with
    // them: the first request opens that chat, the second posts to it. The
    // platform opens the chat before each message and does not store its ID:
    // in the settings table, the delivery function may update only the item
    // of the platform. Microsoft advises creating the chat once and storing
    // its ID.
    // https://learn.microsoft.com/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages#create-the-conversation
    // A person is named by their Microsoft Entra object ID, which Microsoft
    // accepts as the member ID.
    // https://learn.microsoft.com/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference#create-conversation
    // https://learn.microsoft.com/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference#send-to-conversation
    async sendToPerson(accessToken, { tenantId, objectId, activity }) {
      const chat = await postToConnector(
        accessToken,
        'v3/conversations',
        { isGroup: false, members: [{ id: objectId }], channelData: { tenant: { id: tenantId } } },
        PERSON_REFUSALS,
      );
      if (typeof chat?.id !== 'string' || chat.id === '') throw notConfirmed();
      const path = `v3/conversations/${encodeURIComponent(chat.id)}/activities`;
      await postToConnector(accessToken, path, activity, PERSON_REFUSALS);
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
