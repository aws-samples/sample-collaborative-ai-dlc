// Where Microsoft sends a person back after the sign-in that connects their
// Microsoft account (Account settings → Microsoft Teams). The page hands the
// code and the state to the server once, and shows no text from Microsoft.
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { OAuthCallbackShell } from '@/components/OAuthCallbackShell';
import { Button } from '@/components/ui/button';
import { teamsAccountService } from '@/services/notificationSettings';

const CALLBACK_PATH = '/teams/account/callback';
const RETURN_PATH = '/account/settings';
const PROVIDER = 'Microsoft Teams';

const exchange = (params: URLSearchParams) => {
  const code = params.get('code');
  const state = params.get('state');
  if (params.has('error')) {
    return Promise.reject(
      new Error('The Microsoft sign-in was not completed. Try again from Account settings.'),
    );
  }
  if (!code || !state) {
    return Promise.reject(
      new Error('The sign-in link is incomplete. Try again from Account settings.'),
    );
  }
  return teamsAccountService.callback(code, state).then(() => {});
};

export default function TeamsAccountCallback() {
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useState(() => new URLSearchParams(location.search));
  const [result, setResult] = useState<{ error?: string; success?: boolean } | null>(null);
  const request = useRef<Promise<void> | null>(null);
  useEffect(() => {
    // Capture once, then remove the one-use authorization code from history.
    navigate(CALLBACK_PATH, { replace: true });
    request.current ??= exchange(params);
    let active = true;
    request.current.then(
      () => {
        if (active) setResult({ success: true });
      },
      (error) => {
        if (active) {
          setResult({
            error: error instanceof Error ? error.message : 'Could not connect Microsoft Teams.',
          });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [params, navigate]);
  useEffect(() => {
    if (!result?.success) return;
    const timer = setTimeout(() => navigate(RETURN_PATH, { replace: true }), 1200);
    return () => clearTimeout(timer);
  }, [result, navigate]);
  if (!result) return <OAuthCallbackShell status="loading" providerLabel={PROVIDER} />;
  if (result.success) return <OAuthCallbackShell status="success" providerLabel={PROVIDER} />;
  return (
    <OAuthCallbackShell status="custom" providerLabel={PROVIDER}>
      <h1 className="font-semibold">Microsoft Teams connection incomplete</h1>
      <p role="alert" className="text-sm text-muted-foreground">
        {result.error}
      </p>
      <Button asChild variant="outline">
        <Link to={RETURN_PATH} replace>
          Back to Account settings
        </Link>
      </Button>
    </OAuthCallbackShell>
  );
}
