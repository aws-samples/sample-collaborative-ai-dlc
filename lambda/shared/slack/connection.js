import { randomUUID } from 'node:crypto';
import { SlackSettingsError, changed, invalid, reconnect } from './client.js';

const withoutRefresh = (state) => {
  const { refresh: _refresh, ...rest } = state;
  return rest;
};
const issueOf = (error) => ({ code: error.code, message: error.message });
const storedTokens = ({ accessToken, refreshToken, expiresIn }, now) => ({
  accessToken,
  ...(refreshToken ? { refreshToken, expiresAt: now + expiresIn * 1000 } : {}),
});

export const createSlackConnection = ({ store, client, clock = Date.now }) => {
  const credentials = (state) => {
    if (!state.app) throw invalid('Save the Slack app credentials first.');
    return store.readSecret('app', state.app.secretVersion);
  };
  // Rotating refresh tokens are single-use. The pending secret version makes
  // a completed secret write recoverable even if the DynamoDB publish failed.
  const recoverRefresh = async (initial, actorId) => {
    if (initial.refresh) {
      if (initial.refresh.until > clock())
        throw new SlackSettingsError(
          409,
          'SLACK_REFRESH_IN_PROGRESS',
          'Slack is refreshing its connection. Try again shortly.',
        );
      let recovered;
      try {
        recovered = await store.readSecret('token', initial.refresh.secretVersion);
      } catch (error) {
        if (error?.name !== 'ResourceNotFoundException') throw error;
      }
      if (!recovered?.accessToken) {
        return store.save(
          initial,
          { ...withoutRefresh(initial), state: 'error', issue: issueOf(reconnect()) },
          actorId,
          { bumpRevision: false },
        );
      }
      return store.save(
        initial,
        {
          ...withoutRefresh(initial),
          state: 'configured',
          issue: null,
          connection: { ...initial.connection, secretVersion: initial.refresh.secretVersion },
        },
        actorId,
        { bumpRevision: false },
      );
    }
    return initial;
  };
  const resolveToken = async (initial, actorId) => {
    if (!initial.connection) throw invalid('Connect a Slack workspace first.');
    if (initial.refresh) return resolveToken(await recoverRefresh(initial, actorId), actorId);
    if (initial.issue?.code === 'SLACK_RECONNECT_REQUIRED') throw reconnect();
    const tokens = await store.readSecret('token', initial.connection.secretVersion);
    if (!tokens?.accessToken) throw reconnect();
    if (!tokens.expiresAt || tokens.expiresAt > clock() + 60_000)
      return { state: initial, token: tokens.accessToken };
    if (!tokens.refreshToken) throw reconnect();
    const app = await credentials(initial);
    const claimed = await store.save(
      initial,
      {
        ...initial,
        refresh: { owner: randomUUID(), secretVersion: randomUUID(), until: clock() + 60_000 },
      },
      actorId,
      { bumpRevision: false },
    );
    let replacement;
    try {
      replacement = storedTokens(await client.refresh(app, tokens.refreshToken), clock());
    } catch (error) {
      // A transport failure may have consumed the refresh token. Reconnection
      // is safer than letting another invocation replay an uncertain refresh.
      const failure = error instanceof SlackSettingsError && !error.uncertain ? error : reconnect();
      await store.save(
        claimed,
        {
          ...withoutRefresh(claimed),
          state: failure.permanent ? 'error' : claimed.state,
          issue: issueOf(failure),
        },
        actorId,
        { bumpRevision: false },
      );
      throw failure;
    }
    let secretVersion;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        secretVersion = await store.writeSecret(
          'token',
          replacement,
          claimed.refresh.secretVersion,
        );
        break;
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
    const latest = await store.read();
    if (
      latest.revision !== claimed.revision ||
      latest.refresh?.owner !== claimed.refresh.owner ||
      latest.refresh.until <= clock()
    )
      throw changed();
    const state = await store.save(
      claimed,
      {
        ...withoutRefresh(claimed),
        connection: { ...claimed.connection, secretVersion },
        state: 'configured',
        issue: null,
      },
      actorId,
      { bumpRevision: false },
    );
    return { state, token: replacement.accessToken };
  };
  return { credentials, recoverRefresh, resolveToken };
};
