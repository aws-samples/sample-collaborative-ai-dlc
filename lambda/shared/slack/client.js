import { createRemoteJWKSet, jwtVerify } from 'jose';

const slackKeys = createRemoteJWKSet(new URL('https://slack.com/openid/connect/keys'), {
  timeoutDuration: 5000,
});

// Slack responses and fetch errors can contain credentials. Only fixed messages
// and allowlisted codes leave this adapter.
export class SlackSettingsError extends Error {
  constructor(status, code, message, { permanent = false, uncertain = false, retryAfterMs } = {}) {
    super(message);
    this.name = 'SlackSettingsError';
    this.status = status;
    this.code = code;
    this.permanent = permanent;
    this.uncertain = uncertain;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export const changed = () =>
  new SlackSettingsError(
    409,
    'SLACK_SETTINGS_CHANGED',
    'Slack settings changed. Reload and try again.',
  );
export const invalid = (message = 'Invalid Slack settings.') =>
  new SlackSettingsError(400, 'SLACK_SETTINGS_INVALID', message);
export const reconnect = () =>
  new SlackSettingsError(400, 'SLACK_RECONNECT_REQUIRED', 'Reconnect Slack to continue.', {
    permanent: true,
  });

const ERRORS = {
  invalid_client_id: 'Check the Slack app Client ID.',
  bad_client_secret: 'Check the Slack app Client Secret.',
  invalid_code: 'Slack authorization expired or was already used. Start again from settings.',
  invalid_grant: 'Slack authorization expired or was already used. Start again from settings.',
  bad_redirect_uri: 'The callback URL must match the URL registered in the Slack app.',
  access_denied: 'Slack authorization was not approved.',
  missing_scope: 'The Slack app needs the chat:write bot permission. Reconnect after adding it.',
  invalid_auth: 'The Slack connection is no longer valid. Reconnect Slack.',
  token_revoked: 'The Slack token was revoked. Reconnect Slack.',
  token_expired: 'The Slack token expired. Reconnect Slack.',
  account_inactive: 'The Slack app or workspace is inactive. Reconnect Slack.',
  invalid_refresh_token: 'The Slack connection could not be refreshed. Reconnect Slack.',
  channel_not_found: 'The Slack conversation could not be found. Check the destination.',
  not_in_channel: 'Invite the Slack app to this channel, then try again.',
  is_archived: 'This Slack channel is archived. Choose another channel.',
  user_not_found: 'The linked Slack account could not be found. Link your account again.',
  cannot_dm_user: 'Slack does not allow this app to message the linked account.',
};
const PERMANENT = new Set([
  'invalid_auth',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'invalid_refresh_token',
  'missing_scope',
]);

export const createSlackClient = ({
  fetchImpl = fetch,
  identityKeys = slackKeys,
  clock = Date.now,
} = {}) => {
  const request = async (method, { token, credentials, fields = {} }) => {
    let response;
    let data;
    try {
      response = await fetchImpl(`https://slack.com/api/${method}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: credentials
            ? `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`
            : `Bearer ${token}`,
        },
        body: new URLSearchParams(fields).toString(),
      });
      if (response.status === 429) {
        const seconds = Number(response.headers.get('retry-after'));
        throw new SlackSettingsError(503, 'SLACK_RATE_LIMITED', 'Slack is busy. Try again later.', {
          retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 1000,
        });
      }
      if (!response.ok) throw new Error('Slack HTTP failure');
      data = await response.json();
    } catch (error) {
      if (error instanceof SlackSettingsError) throw error;
      throw new SlackSettingsError(
        503,
        'SLACK_UNAVAILABLE',
        'Slack could not be reached. Try again later.',
        { uncertain: true },
      );
    }
    if (data?.ok !== true) {
      const code = data?.error;
      if (Object.hasOwn(ERRORS, code)) {
        throw new SlackSettingsError(400, code, ERRORS[code], { permanent: PERMANENT.has(code) });
      }
      throw new SlackSettingsError(
        503,
        'SLACK_UNAVAILABLE',
        'Slack could not complete the request. Try again later.',
        { uncertain: true },
      );
    }
    return { data, scopes: response.headers.get('x-oauth-scopes') };
  };
  const tokensOf = (data) => {
    if (data.token_type !== 'bot' || typeof data.access_token !== 'string' || !data.access_token) {
      throw invalid('Slack did not return a bot token.');
    }
    const rotating = data.refresh_token !== undefined || data.expires_in !== undefined;
    if (
      rotating &&
      (typeof data.refresh_token !== 'string' ||
        !data.refresh_token ||
        !Number.isSafeInteger(data.expires_in) ||
        data.expires_in <= 0)
    ) {
      throw invalid('Slack returned incomplete token refresh information.');
    }
    if (
      !String(data.scope ?? '')
        .split(',')
        .includes('chat:write')
    ) {
      throw new SlackSettingsError(400, 'missing_scope', ERRORS.missing_scope, { permanent: true });
    }
    return {
      accessToken: data.access_token,
      ...(rotating ? { refreshToken: data.refresh_token, expiresIn: data.expires_in } : {}),
    };
  };
  return {
    async postMessage(token, { channel, text, blocks, threadTs }) {
      if (!/^[CGDUW][A-Z0-9]{1,127}$/.test(channel) || typeof text !== 'string' || !text)
        throw invalid('A Slack destination and message are required.');
      const { data } = await request('chat.postMessage', {
        token,
        fields: {
          channel,
          text,
          blocks: JSON.stringify(blocks),
          mrkdwn: 'false',
          parse: 'none',
          link_names: 'false',
          unfurl_links: 'false',
          unfurl_media: 'false',
          ...(threadTs ? { thread_ts: threadTs } : {}),
        },
      });
      // An incomplete success cannot safely be retried: Slack may have posted it.
      if (typeof data.channel !== 'string' || typeof data.ts !== 'string')
        throw new SlackSettingsError(
          503,
          'SLACK_UNAVAILABLE',
          'Slack did not confirm the message.',
          { uncertain: true },
        );
      return {
        channelId: data.channel,
        messageTs: data.ts,
        // Slack posts a reply to a message that is gone as a new message.
        ...(data.message?.thread_ts ? { threadTs: data.message.thread_ts } : {}),
      };
    },
    async updateMessage(token, { channel, ts, text, blocks }) {
      await request('chat.update', {
        token,
        fields: {
          channel,
          ts,
          text,
          blocks: JSON.stringify(blocks),
          parse: 'none',
          link_names: 'false',
        },
      });
    },
    async openView(token, { triggerId, view }) {
      const { data } = await request('views.open', {
        token,
        fields: { trigger_id: triggerId, view: JSON.stringify(view) },
      });
      return { viewId: data.view?.id };
    },
    async updateView(token, { viewId, view }) {
      await request('views.update', {
        token,
        fields: { view_id: viewId, view: JSON.stringify(view) },
      });
    },
    async identity(credentials, code, attempt) {
      const { data } = await request('openid.connect.token', {
        credentials,
        fields: {
          grant_type: 'authorization_code',
          code,
          redirect_uri: attempt.redirectUri,
          code_verifier: attempt.codeVerifier,
        },
      });
      try {
        const { payload } = await jwtVerify(data.id_token, identityKeys, {
          issuer: 'https://slack.com',
          audience: credentials.clientId,
          algorithms: ['RS256'],
          requiredClaims: [
            'sub',
            'iat',
            'exp',
            'nonce',
            'https://slack.com/team_id',
            'https://slack.com/user_id',
          ],
          maxTokenAge: '10m',
          clockTolerance: 5,
          currentDate: new Date(clock()),
        });
        const userId = payload['https://slack.com/user_id'];
        const workspaceId = payload['https://slack.com/team_id'];
        if (
          payload.nonce !== attempt.nonce ||
          payload.aud !== credentials.clientId ||
          typeof payload.sub !== 'string' ||
          !payload.sub ||
          typeof userId !== 'string' ||
          !/^[UW][A-Z0-9]{1,127}$/.test(userId) ||
          typeof workspaceId !== 'string' ||
          !/^T[A-Z0-9]{1,127}$/.test(workspaceId)
        )
          throw new Error('Invalid identity');
        return {
          userId,
          workspaceId,
          displayName:
            typeof payload.name === 'string' && payload.name.trim()
              ? payload.name.trim().slice(0, 200)
              : userId,
        };
      } catch {
        // Neither tokens nor provider responses belong in errors or logs.
        throw new SlackSettingsError(
          400,
          'SLACK_IDENTITY_INVALID',
          'Your Slack account could not be verified. Sign in with Slack again.',
        );
      }
    },
    async exchange(credentials, code, redirectUri) {
      const { data } = await request('oauth.v2.access', {
        credentials,
        fields: { code, redirect_uri: redirectUri },
      });
      if (data.is_enterprise_install || !data.team?.id) {
        throw invalid(
          'Choose a Slack workspace. Organization-wide installations are not supported.',
        );
      }
      if (typeof data.app_id !== 'string' || typeof data.bot_user_id !== 'string') {
        throw invalid('Slack returned incomplete installation information.');
      }
      return {
        ...tokensOf(data),
        canReadMessages: data.scope.split(',').includes('im:history'),
        appId: data.app_id,
        botUserId: data.bot_user_id,
        workspace: {
          id: data.team.id,
          name: typeof data.team.name === 'string' ? data.team.name : data.team.id,
        },
      };
    },
    async refresh(credentials, refreshToken) {
      const { data } = await request('oauth.v2.access', {
        credentials,
        fields: { grant_type: 'refresh_token', refresh_token: refreshToken },
      });
      try {
        const tokens = tokensOf(data);
        if (!tokens.refreshToken) throw reconnect();
        return tokens;
      } catch {
        // Slack accepted the refresh, so the old refresh token is consumed
        // even if the replacement is incomplete or has lost its permission.
        throw reconnect();
      }
    },
    async check(token) {
      const { data, scopes } = await request('auth.test', { token });
      if (!data.bot_id || !data.user_id || !data.team_id)
        throw invalid('Slack requires an installed bot app.');
      if (
        !String(scopes ?? '')
          .split(',')
          .map((scope) => scope.trim())
          .includes('chat:write')
      ) {
        throw new SlackSettingsError(400, 'missing_scope', ERRORS.missing_scope, {
          permanent: true,
        });
      }
      return { workspaceId: data.team_id, botUserId: data.user_id };
    },
  };
};
