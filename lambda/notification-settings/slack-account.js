import { createHash, randomBytes } from 'node:crypto';
import { linkedSlackAccount } from '../shared/notification-settings.js';
import { SlackSettingsError, changed, invalid } from '../shared/slack/client.js';

const fields = (input, allowed) => {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !allowed.includes(key))
  )
    throw invalid();
};
const available = (platform) =>
  platform.state === 'configured' && Boolean(platform.app && platform.connection);

export const createSlackAccountSettings = ({
  store,
  platformStore,
  client,
  redirectUri,
  clock = Date.now,
}) => {
  const callbackUrl = () => {
    try {
      const url = new URL(redirectUri);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/slack/account/callback'
      )
        throw new Error();
      return url.href;
    } catch {
      throw new SlackSettingsError(
        503,
        'SLACK_CALLBACK_NOT_CONFIGURED',
        'Slack account linking is not configured on this platform.',
      );
    }
  };
  const configuredPlatform = async () => {
    const platform = await platformStore.read();
    if (!available(platform))
      throw new SlackSettingsError(
        400,
        'SLACK_NOT_CONFIGURED',
        'An administrator must connect Slack before you can link your account.',
      );
    return platform;
  };
  const get = async (_input, userId) => {
    const [platform, user] = await Promise.all([platformStore.read(), store.read(userId)]);
    return {
      available: available(platform),
      workspace: platform.connection?.workspace ?? null,
      connected: Boolean(linkedSlackAccount(user, platform)),
      account: user?.slackAccount
        ? {
            userId: user.slackAccount.userId,
            displayName: user.slackAccount.displayName,
            workspaceId: user.slackAccount.workspaceId,
          }
        : null,
    };
  };
  return {
    get,
    async authorize(input, userId) {
      fields(input, []);
      const platform = await configuredPlatform();
      const redirect = callbackUrl();
      const state = randomBytes(32).toString('hex');
      const nonce = randomBytes(32).toString('hex');
      const codeVerifier = randomBytes(32).toString('base64url');
      await store.begin(userId, state, {
        nonce,
        codeVerifier,
        clientId: platform.app.clientId,
        appId: platform.connection.appId,
        workspaceId: platform.connection.workspace.id,
        redirectUri: redirect,
        expiresAt: clock() + 600_000,
      });
      const url = new URL('https://slack.com/openid/connect/authorize');
      url.search = new URLSearchParams({
        response_type: 'code',
        scope: 'openid profile',
        client_id: platform.app.clientId,
        team: platform.connection.workspace.id,
        redirect_uri: redirect,
        state,
        nonce,
        code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
        code_challenge_method: 'S256',
      }).toString();
      return { url: url.href };
    },
    async callback(input, userId) {
      fields(input, ['code', 'state']);
      if (
        typeof input.state !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.state) ||
        typeof input.code !== 'string' ||
        !input.code ||
        input.code.length > 2048
      )
        throw invalid();
      const attempt = await store.claim(userId, input.state);
      const platform = await configuredPlatform();
      const matches = (current) =>
        current.app.clientId === attempt.clientId &&
        current.connection.appId === attempt.appId &&
        current.connection.workspace.id === attempt.workspaceId;
      if (!matches(platform) || callbackUrl() !== attempt.redirectUri) throw changed();
      const credentials = await platformStore.readSecret('app', platform.app.secretVersion);
      const identity = await client.identity(credentials, input.code, attempt);
      if (identity.workspaceId !== attempt.workspaceId)
        throw new SlackSettingsError(
          400,
          'SLACK_WORKSPACE_MISMATCH',
          'Sign in to the Slack workspace connected by your administrator.',
        );
      if (!matches(await configuredPlatform())) throw changed();
      await store.link(userId, attempt.version, {
        ...identity,
        appId: attempt.appId,
        linkedAt: clock(),
      });
      return get(undefined, userId);
    },
    async disconnect(input, userId) {
      fields(input, []);
      await store.unlink(userId);
      return get(undefined, userId);
    },
  };
};
