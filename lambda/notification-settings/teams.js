// The set-up of the Microsoft Teams bot of the platform. A platform
// administrator saves the tenant ID, the app (client) ID and the client
// secret of a single-tenant bot. They are stored only after Microsoft Entra ID
// accepted them (lambda/shared/teams/client.js), so a failed save stores nothing. A check
// asks Entra ID again and records the result; a disconnect keeps the
// credentials, and the next check connects again.
import { TeamsSettingsError, changed, invalid } from '../shared/teams/client.js';
import { GUID } from '../shared/teams/ids.js';
import { teamsAccountCallbackUrl } from './teams-account.js';

const onlyFields = (input, allowed) => {
  const isMap = input && typeof input === 'object' && !Array.isArray(input);
  if (!isMap || Object.keys(input).some((key) => !allowed.includes(key))) throw invalid();
};
const revisionOf = (input) => {
  if (!Number.isSafeInteger(input?.revision) || input.revision < 0)
    throw invalid('A Microsoft Teams settings revision is required.');
  return input.revision;
};
const guidOf = (value, message) => {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!GUID.test(text)) throw invalid(message);
  return text;
};
const secretOf = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 1024) throw invalid('Enter the client secret of the bot.');
  return text;
};
const issueOf = (error) => ({ code: error.code, message: error.message });

// What an administrator sees: no secret and no secret version. The account
// redirect URI is what they register in the app of the bot, so that people
// can connect their Microsoft account; it is null while it is not configured.
const view = (state, accountRedirectUri) => ({
  revision: state.revision,
  state: state.state,
  appConfigured: Boolean(state.app),
  tenantId: state.app?.tenantId ?? null,
  clientId: state.app?.clientId ?? null,
  checkedAt: state.checkedAt ?? null,
  issue: state.issue ?? null,
  accountRedirectUri,
});

export const createTeamsSettings = ({ store, client, accountRedirectUri, clock = Date.now }) => {
  const show = (state) => view(state, teamsAccountCallbackUrl(accountRedirectUri));
  const current = async (input) => {
    const revision = revisionOf(input);
    const state = await store.read();
    if (state.revision !== revision) throw changed();
    return state;
  };

  const credentialsOf = async (state) => {
    if (!state.app) throw invalid('Save the Microsoft Teams bot credentials first.');
    const { clientSecret } = await store.readSecret(state.app.secretVersion);
    return { tenantId: state.app.tenantId, clientId: state.app.clientId, clientSecret };
  };

  // What a failed check records: a permanent rejection marks the channel as
  // failing; an outage leaves the state as it was and only shows the issue.
  const failedCheck = (state, error) => ({
    ...state,
    state: error.permanent ? 'error' : state.state,
    issue: issueOf(error),
    checkedAt: clock(),
  });

  return {
    get: async () => show(await store.read()),

    async saveApp(input, actorId) {
      onlyFields(input, ['revision', 'tenantId', 'clientId', 'clientSecret']);
      const credentials = {
        tenantId: guidOf(input.tenantId, 'Enter the directory (tenant) ID of the bot.'),
        clientId: guidOf(input.clientId, 'Enter the app (client) ID of the bot.'),
        clientSecret: secretOf(input.clientSecret),
      };
      const previous = await current(input);
      await client.check(credentials);
      const secretVersion = await store.writeSecret({ clientSecret: credentials.clientSecret });
      const app = { tenantId: credentials.tenantId, clientId: credentials.clientId, secretVersion };
      const next = { app, state: 'configured', issue: null, checkedAt: clock() };
      return show(await store.save(previous, next, actorId));
    },

    async check(input, actorId) {
      onlyFields(input, ['revision']);
      const previous = await current(input);
      const credentials = await credentialsOf(previous);
      let next = { ...previous, state: 'configured', issue: null, checkedAt: clock() };
      try {
        await client.check(credentials);
      } catch (error) {
        if (!(error instanceof TeamsSettingsError)) throw error;
        next = failedCheck(previous, error);
      }
      return show(await store.save(previous, next, actorId, { bumpRevision: false }));
    },

    async disconnect(input, actorId) {
      onlyFields(input, ['revision']);
      const previous = await current(input);
      const kept = previous.app ? { app: previous.app } : {};
      const next = { ...kept, state: 'not_configured', issue: null };
      return show(await store.save(previous, next, actorId));
    },
  };
};
