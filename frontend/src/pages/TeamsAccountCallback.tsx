// Where Microsoft sends a person back after the sign-in that connects their
// Microsoft account (Account settings → Microsoft Teams). The page hands the
// code and the state to the server once, and shows no text from Microsoft.
import { SignInCallback } from '@/components/SignInCallback';
import { teamsAccountService } from '@/services/notificationSettings';

// Microsoft answers with these when the organization must approve the app
// first (user consent restricted, or assignment required): only an
// administrator can change that, so trying again would not help.
const NEEDS_APPROVAL = ['consent_required', 'interaction_required', 'access_denied'];

const providerErrorMessage = (error: string) =>
  NEEDS_APPROVAL.includes(error)
    ? 'Your organization has to approve this app before you can connect Microsoft Teams. Ask a platform administrator.'
    : 'The Microsoft sign-in was not completed. Try again from Account settings.';

const exchange = (params: URLSearchParams) => {
  const code = params.get('code');
  const state = params.get('state');
  const error = params.get('error');
  if (error !== null) return Promise.reject(new Error(providerErrorMessage(error)));
  if (!code || !state) {
    return Promise.reject(
      new Error('The sign-in link is incomplete. Try again from Account settings.'),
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
      returnLabel="Account settings"
      exchange={exchange}
    />
  );
}
