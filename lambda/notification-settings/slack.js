import { createSlackConnection } from '../shared/slack/connection.js';
import { randomBytes } from 'node:crypto';
import { SlackSettingsError, changed, invalid } from '../shared/slack/client.js';

const revisionOf = (input) => {
  if (!Number.isSafeInteger(input?.revision) || input.revision < 0)
    throw invalid('A Slack settings revision is required.');
  return input.revision;
};
const fields = (input, allowed) => {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !allowed.includes(key))
  )
    throw invalid();
};
const text = (value, max) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid();
  return value.trim();
};
const issueOf = (error) => ({ code: error.code, message: error.message });
const storedTokens = ({ accessToken, refreshToken, expiresIn }, now) => ({
  accessToken,
  ...(refreshToken ? { refreshToken, expiresAt: now + expiresIn * 1000 } : {}),
});
const assertIdentity = (identity, connection) => {
  if (
    identity.workspaceId !== connection.workspace.id ||
    identity.botUserId !== connection.botUserId
  ) {
    throw new SlackSettingsError(
      400,
      'SLACK_IDENTITY_CHANGED',
      'The Slack app or workspace changed. Reconnect Slack.',
      { permanent: true },
    );
  }
};

export const createSlackSettings = ({ store, client, redirectUri, clock = Date.now }) => {
  const callbackUrl = () => {
    try {
      const url = new URL(redirectUri);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/slack/callback'
      )
        throw new Error();
      return url.href;
    } catch {
      throw new SlackSettingsError(
        503,
        'SLACK_CALLBACK_NOT_CONFIGURED',
        'Configure the platform HTTPS callback URL before connecting Slack.',
      );
    }
  };
  const view = (state) => ({
    revision: state.revision,
    state: state.state,
    appConfigured: Boolean(state.app),
    clientId: state.app?.clientId ?? null,
    repliesEnabled: Boolean(state.app?.hasSigningSecret),
    typedReplies: Boolean(state.connection?.canReadMessages),
    workspace: state.connection?.workspace ?? null,
    checkedAt: state.checkedAt ?? null,
    issue: state.issue ?? null,
    redirectUri: callbackUrl(),
  });
  const current = async (input) => {
    const revision = revisionOf(input);
    const state = await store.read();
    if (state.revision !== revision) throw changed();
    return state;
  };
  const { credentials, recoverRefresh, resolveToken } = createSlackConnection({
    store,
    client,
    clock,
  });
  return {
    get: async () => view(await store.read()),
    async saveApp(input, actorId) {
      fields(input, ['revision', 'clientId', 'clientSecret', 'signingSecret']);
      const clientId = text(input.clientId, 128);
      const clientSecret = text(input.clientSecret, 1024);
      if (!/^\d+\.\d+$/.test(clientId)) throw invalid('Enter the Client ID from the Slack app.');
      const previous = await recoverRefresh(await current(input), actorId);
      if (previous.connection && previous.app.clientId !== clientId) {
        throw invalid('Disconnect the current workspace before changing the Slack app.');
      }
      // Slack signs the clicks and replies it sends with this secret. A save
      // without one keeps the secret of the same app.
      const isSameApp = previous.app?.clientId === clientId;
      const signingSecret = input.signingSecret
        ? text(input.signingSecret, 256)
        : isSameApp && previous.app.hasSigningSecret
          ? (await credentials(previous)).signingSecret
          : undefined;
      const secretVersion = await store.writeSecret('app', {
        clientId,
        clientSecret,
        ...(signingSecret ? { signingSecret } : {}),
      });
      const app = { clientId, secretVersion, ...(signingSecret ? { hasSigningSecret: true } : {}) };
      return view(await store.save(previous, { ...previous, app }, actorId));
    },
    // `typedReplies` asks for the permission to read what people write to the app.
    async authorize(input, actorId) {
      fields(input, ['revision', 'typedReplies']);
      const previous = await recoverRefresh(await current(input), actorId);
      if (!previous.app) throw invalid('Save the Slack app credentials first.');
      const redirect = callbackUrl();
      const state = randomBytes(32).toString('hex');
      await store.createAttempt(state, {
        actorId,
        revision: previous.revision,
        redirectUri: redirect,
        expiresAt: Math.floor(clock() / 1000) + 600,
      });
      const url = new URL('https://slack.com/oauth/v2/authorize');
      url.search = new URLSearchParams({
        client_id: previous.app.clientId,
        scope: input.typedReplies === true ? 'chat:write,im:history' : 'chat:write',
        state,
        redirect_uri: redirect,
        ...(previous.connection ? { team: previous.connection.workspace.id } : {}),
      }).toString();
      return { url: url.href };
    },
    async callback(input, actorId) {
      fields(input, ['code', 'state']);
      const code = text(input.code, 2048);
      const state = text(input.state, 128);
      if (!/^[a-f0-9]{64}$/.test(state))
        throw invalid('Invalid Slack authorization. Try Add to Slack again.');
      const attempt = await store.claimAttempt(state, actorId);
      const previous = await recoverRefresh(await current(attempt), actorId);
      if (attempt.redirectUri !== callbackUrl()) throw changed();
      const installed = await client.exchange(
        await credentials(previous),
        code,
        attempt.redirectUri,
      );
      if (
        previous.connection &&
        (installed.workspace.id !== previous.connection.workspace.id ||
          installed.appId !== previous.connection.appId)
      ) {
        throw invalid(
          'Disconnect the current workspace before connecting another workspace or app.',
        );
      }
      assertIdentity(await client.check(installed.accessToken), installed);
      const secretVersion = await store.writeSecret('token', storedTokens(installed, clock()));
      const connection = {
        secretVersion,
        appId: installed.appId,
        botUserId: installed.botUserId,
        workspace: installed.workspace,
        ...(installed.canReadMessages ? { canReadMessages: true } : {}),
      };
      return view(
        await store.save(
          previous,
          {
            ...previous,
            connection,
            state: 'configured',
            issue: null,
            checkedAt: clock(),
          },
          actorId,
        ),
      );
    },
    async check(input, actorId) {
      fields(input, ['revision']);
      const initial = await current(input);
      let resolved;
      try {
        resolved = await resolveToken(initial, actorId);
      } catch (error) {
        if (!(error instanceof SlackSettingsError) || error.status === 409) throw error;
        // Refresh failures can persist a connection issue. Return that check
        // result so the admin card refreshes its badge as well as its message.
        const latest = await store.read();
        if (latest.revision !== initial.revision) throw changed();
        if (latest.issue?.code !== error.code) throw error;
        return view(latest);
      }
      const { state, token } = resolved;
      try {
        assertIdentity(await client.check(token), state.connection);
      } catch (error) {
        if (!(error instanceof SlackSettingsError)) throw error;
        return view(
          await store.save(
            state,
            {
              ...state,
              state: error.permanent ? 'error' : state.state,
              issue: issueOf(error),
              checkedAt: clock(),
            },
            actorId,
            { bumpRevision: false },
          ),
        );
      }
      return view(
        await store.save(
          state,
          { ...state, state: 'configured', issue: null, checkedAt: clock() },
          actorId,
          { bumpRevision: false },
        ),
      );
    },
    async disconnect(input, actorId) {
      fields(input, ['revision']);
      const previous = await current(input);
      return view(
        await store.save(
          previous,
          {
            ...(previous.app ? { app: previous.app } : {}),
            state: 'not_configured',
            issue: null,
          },
          actorId,
          { interruptRefresh: true },
        ),
      );
    },
  };
};
