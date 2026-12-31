import { uiI18n } from '@/lib/i18n';
import { SignInCallback } from '@/components/SignInCallback';
import {
  slackNotificationSettingsService,
  slackAccountService,
} from '@/services/notificationSettings';

export const SLACK_ADMIN_PATH = '/admin?tab=notifications';

type SlackService = { callback: (code: string, state: string) => Promise<unknown> };

const slackExchange =
  (service: SlackService, settingsKey: 'navigation.platformAdmin' | 'navigation.accountSettings') =>
  (params: URLSearchParams) => {
    const settingsLabel = uiI18n.t(settingsKey);
    const code = params.get('code');
    const state = params.get('state');
    if (params.has('error')) {
      return Promise.reject(
        new Error(
          uiI18n.t('slackCallback.slackAuthorizationWasNotApprovedTryAgain', { settingsLabel }),
        ),
      );
    }
    if (!code || !state) {
      return Promise.reject(
        new Error(
          uiI18n.t('slackCallback.theAuthorizationLinkIsIncompleteTryAgain', { settingsLabel }),
        ),
      );
    }
    return service.callback(code, state).then(() => {});
  };

// Built once, so the exchange of a page stays the same between renders.
const ADMIN = {
  callbackPath: '/slack/callback',
  returnPath: SLACK_ADMIN_PATH,
  get returnLabel() {
    return uiI18n.t('navigation.platformAdmin');
  },
  exchange: slackExchange(slackNotificationSettingsService, 'navigation.platformAdmin'),
};
const PERSONAL = {
  callbackPath: '/slack/account/callback',
  returnPath: '/account/settings',
  get returnLabel() {
    return uiI18n.t('navigation.accountSettings');
  },
  exchange: slackExchange(slackAccountService, 'navigation.accountSettings'),
};

export default function SlackCallback({ personal = false }: { personal?: boolean }) {
  return <SignInCallback providerLabel="Slack" {...(personal ? PERSONAL : ADMIN)} />;
}
