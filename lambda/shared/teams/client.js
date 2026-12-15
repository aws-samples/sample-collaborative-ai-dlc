// The Microsoft side of the Teams set-up: it asks Microsoft Entra ID for a
// token of the Bot Framework with the credentials of the bot. A token proves
// that the tenant, the app (client) ID and the client secret belong together.
// It does not prove that the bot is registered for Teams or installed
// anywhere: only a message does.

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

// `timeoutMs` bounds one token request, reading the answer included, well
// inside the 25 s of the settings Lambda.
export const createTeamsClient = ({ fetchImpl = fetch, timeoutMs = 8000 } = {}) => {
  const requestToken = async ({ tenantId, clientId, clientSecret }) => {
    try {
      const response = await fetchImpl(
        `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
            scope: BOT_FRAMEWORK_SCOPE,
          }).toString(),
        },
      );
      return { status: response.status, data: await response.json() };
    } catch {
      throw unavailable();
    }
  };

  return {
    // Resolves when Entra ID issues a Bot Framework token for the credentials.
    async check(credentials) {
      const { status, data } = await requestToken(credentials);
      if (status === 200) {
        if (data?.token_type !== 'Bearer' || typeof data.access_token !== 'string') {
          throw unavailable();
        }
        return;
      }
      if (status === 429 || status >= 500) throw unavailable();
      const rejection = rejectionOf(errorCodesOf(data));
      throw rejected(rejection?.message ?? 'Microsoft Entra ID rejected the credentials.');
    },
  };
};
