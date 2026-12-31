// Where Microsoft sends a person back after the sign-in that connects their
// Microsoft account (Account settings → Microsoft Teams). The page hands the
// code and the state to the server once, and shows no text from Microsoft.
import { uiI18n } from '@/lib/i18n';
import { SignInCallback } from '@/components/SignInCallback';
import { teamsAccountService } from '@/services/notificationSettings';

// Microsoft answers with these when the organization must approve the app
// first (user consent restricted, or assignment required): only an
// administrator of the Microsoft organization can change that.
const NEEDS_APPROVAL = ['consent_required', 'interaction_required'];

// Microsoft also answers access_denied when the person cancels the sign-in,
// so the message covers both.
const providerErrorMessage = (error: string) => {
  if (NEEDS_APPROVAL.includes(error))
    return uiI18n.t('teamsAccountCallback.organizationMustApprove');
  if (error === 'access_denied')
    return uiI18n.t('teamsAccountCallback.signInCancelledOrNotAllowed');
  return uiI18n.t('teamsAccountCallback.signInNotCompleted');
};

const exchange = (params: URLSearchParams) => {
  const code = params.get('code');
  const state = params.get('state');
  const error = params.get('error');
  if (error !== null) return Promise.reject(new Error(providerErrorMessage(error)));
  if (!code || !state) {
    return Promise.reject(
      new Error(uiI18n.t('teamsAccountCallback.signInLinkIncomplete')),
    );
  }
  return teamsAccountService.callback(code, state).then(() => {});
};

export default function TeamsAccountCallback() {
  return (
    <SignInCallback
      providerLabel="Microsoft Teams"
      callbackPath="/teams/account/callback"
      returnPath="/account/settings"
      returnLabel={uiI18n.t('navigation.accountSettings')}
      exchange={exchange}
    />
  );
}
