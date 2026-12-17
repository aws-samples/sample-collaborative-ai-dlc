import { SignInCallback } from '@/components/SignInCallback';
import {
  slackNotificationSettingsService,
  slackAccountService,
} from '@/services/notificationSettings';

export const SLACK_ADMIN_PATH = '/admin?tab=notifications';

type SlackService = { callback: (code: string, state: string) => Promise<unknown> };

const slackExchange =
  (service: SlackService, settingsLabel: string) => (params: URLSearchParams) => {
    const code = params.get('code');
    const state = params.get('state');
    if (params.has('error')) {
      return Promise.reject(
        new Error(`Slack authorization was not approved. Try again from ${settingsLabel}.`),
      );
    }
    if (!code || !state) {
      return Promise.reject(
        new Error(`The authorization link is incomplete. Try again from ${settingsLabel}.`),
      );
    }
    return service.callback(code, state).then(() => {});
  };

// Built once, so the exchange of a page stays the same between renders.
const ADMIN = {
  callbackPath: '/slack/callback',
  returnPath: SLACK_ADMIN_PATH,
  returnLabel: 'Platform Admin',
  exchange: slackExchange(slackNotificationSettingsService, 'Platform Admin'),
};
const PERSONAL = {
  callbackPath: '/slack/account/callback',
  returnPath: '/account/settings',
  returnLabel: 'Account settings',
  exchange: slackExchange(slackAccountService, 'Account settings'),
};

export default function SlackCallback({ personal = false }: { personal?: boolean }) {
  return <SignInCallback providerLabel="Slack" {...(personal ? PERSONAL : ADMIN)} />;
}
