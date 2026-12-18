// The Microsoft account of a person, for Microsoft Teams notifications. Once a
// platform administrator connected the bot (./teams.js), a person signs in
// with Microsoft in the tenant of the bot, through the app of the bot, and
// the platform keeps who signed in: the object ID and tenant ID Entra ID
// signed for, and a display name. No email, code or token is kept. A link
// counts only while the bot is the same app in the same tenant
// (linkedTeamsAccount in lambda/shared/notification-settings.js).
import { createHash, randomBytes } from 'node:crypto';
import { linkedTeamsAccount } from '../shared/notification-settings.js';
import { TeamsSettingsError, changed, invalid } from '../shared/teams/client.js';

const CALLBACK_PATH = '/teams/account/callback';
const ATTEMPT_LIFETIME_MS = 600_000;
// Entra ID authorization codes are much longer than Slack's.
const MAX_CODE_LENGTH = 4096;

// The account redirect URI of the platform, or null when the value is not an
// HTTPS URL of the callback page.
export const teamsAccountCallbackUrl = (value) => {
  try {
    const url = new URL(value);
    const isCallback =
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === CALLBACK_PATH;
    return isCallback ? url.href : null;
  } catch {
    return null;
  }
};

const onlyFields = (input, allowed) => {
  const isMap = input && typeof input === 'object' && !Array.isArray(input);
  if (!isMap || Object.keys(input).some((key) => !allowed.includes(key))) throw invalid();
};
const isCallbackInput = ({ code, state }) =>
  typeof state === 'string' &&
  /^[a-f0-9]{64}$/.test(state) &&
  typeof code === 'string' &&
  code.length > 0 &&
  code.length <= MAX_CODE_LENGTH;

// The platform settings word their errors for an administrator (reload the
// settings, save the credentials again). A person can only connect again;
// the code stays, for the application.
const PLATFORM_CHANGED =
  'Microsoft Teams changed on this platform. Connect Microsoft Teams again from Account settings.';
const forPerson = (error) =>
  error instanceof TeamsSettingsError
    ? new TeamsSettingsError(error.status, error.code, PLATFORM_CHANGED)
    : error;
const withPlatformChangeForPerson =
  (operation) =>
  async (...args) => {
    try {
      return await operation(...args);
    } catch (error) {
      throw error?.code === 'TEAMS_SETTINGS_CHANGED' ? forPerson(error) : error;
    }
  };

const isAvailable = (platform) => platform.state === 'configured' && Boolean(platform.app);
// The sign-in was started against the bot that is connected now.
const isSameApp = (platform, attempt) =>
  platform.app.tenantId === attempt.tenantId &&
  platform.app.clientId === attempt.clientId &&
  platform.app.secretVersion === attempt.secretVersion;

const authorizeUrl = (app, redirectUri, { state, nonce, codeVerifier }) => {
  const url = new URL(`https://login.microsoftonline.com/${app.tenantId}/oauth2/v2.0/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    response_mode: 'query',
    // A browser signed in to another Microsoft account would otherwise link
    // that one without asking.
    prompt: 'select_account',
    scope: 'openid profile',
    client_id: app.clientId,
    redirect_uri: redirectUri,
    state,
    nonce,
    code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
};

export const createTeamsAccountSettings = ({
  store,
  platformStore,
  client,
  redirectUri,
  clock = Date.now,
}) => {
  const callbackUrl = () => {
    const url = teamsAccountCallbackUrl(redirectUri);
    if (url) return url;
    throw new TeamsSettingsError(
      503,
      'TEAMS_CALLBACK_NOT_CONFIGURED',
      'Microsoft Teams account linking is not configured on this platform.',
    );
  };
  const configuredPlatform = async () => {
    const platform = await platformStore.read();
    if (isAvailable(platform)) return platform;
    throw new TeamsSettingsError(
      400,
      'TEAMS_NOT_CONFIGURED',
      'A platform administrator must connect Microsoft Teams before you can connect your account.',
    );
  };

  const get = async (_input, userId) => {
    const [platform, user] = await Promise.all([platformStore.read(), store.read(userId)]);
    const account = user?.teamsAccount;
    return {
      available: isAvailable(platform),
      connected: Boolean(linkedTeamsAccount(user, platform)),
      account: account ? { displayName: account.displayName } : null,
    };
  };

  const authorize = async (input, userId) => {
    onlyFields(input, []);
    const { app } = await configuredPlatform();
    const redirect = callbackUrl();
    const secrets = {
      state: randomBytes(32).toString('hex'),
      nonce: randomBytes(32).toString('hex'),
      codeVerifier: randomBytes(32).toString('base64url'),
    };
    await store.begin(userId, secrets.state, {
      nonce: secrets.nonce,
      codeVerifier: secrets.codeVerifier,
      tenantId: app.tenantId,
      clientId: app.clientId,
      secretVersion: app.secretVersion,
      redirectUri: redirect,
      expiresAt: clock() + ATTEMPT_LIFETIME_MS,
    });
    return { url: authorizeUrl(app, redirect, secrets) };
  };

  // The platform is read again after Microsoft answered: an administrator
  // who replaced the bot meanwhile must not get a link to the old one.
  const callback = async (input, userId) => {
    onlyFields(input, ['code', 'state']);
    if (!isCallbackInput(input)) throw invalid();
    const attempt = await store.claim(userId, input.state);
    const platform = await configuredPlatform();
    if (!isSameApp(platform, attempt) || callbackUrl() !== attempt.redirectUri) throw changed();
    const { clientSecret } = await platformStore
      .readSecret(platform.app.secretVersion)
      .catch((error) => {
        throw forPerson(error);
      });
    const credentials = { tenantId: attempt.tenantId, clientId: attempt.clientId, clientSecret };
    const identity = await client.identity(credentials, input.code, attempt);
    if (!isSameApp(await configuredPlatform(), attempt)) throw changed();
    await store.link(userId, attempt.version, {
      ...identity,
      clientId: attempt.clientId,
      linkedAt: clock(),
    });
    return get(undefined, userId);
  };

  const disconnect = async (input, userId) => {
    onlyFields(input, []);
    await store.unlink(userId);
    return get(undefined, userId);
  };

  return {
    get,
    authorize: withPlatformChangeForPerson(authorize),
    callback: withPlatformChangeForPerson(callback),
    disconnect,
  };
};
