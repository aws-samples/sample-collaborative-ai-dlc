import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { OAuthCallbackShell } from '@/components/OAuthCallbackShell';
import { Button } from '@/components/ui/button';
import { slackNotificationSettingsService } from '@/services/notificationSettings';

export const SLACK_ADMIN_PATH = '/admin?tab=notifications';

export default function SlackCallback() {
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useState(() => new URLSearchParams(location.search));
  const [result, setResult] = useState<{ error?: string; success?: boolean } | null>(null);
  const request = useRef<Promise<void> | null>(null);
  useEffect(() => {
    // Capture once, then remove the one-use authorization code from history.
    navigate('/slack/callback', { replace: true });
    if (!request.current) {
      const code = params.get('code');
      const state = params.get('state');
      request.current =
        params.has('error') || !code || !state
          ? Promise.reject(
              new Error(
                params.has('error')
                  ? 'Slack authorization was not approved. Try again from Platform Admin.'
                  : 'The authorization link is incomplete. Try again from Platform Admin.',
              ),
            )
          : slackNotificationSettingsService.callback(code, state).then(() => {});
    }
    let active = true;
    request.current.then(
      () => {
        if (active) setResult({ success: true });
      },
      (error) => {
        if (active)
          setResult({ error: error instanceof Error ? error.message : 'Could not connect Slack.' });
      },
    );
    return () => {
      active = false;
    };
  }, [params, navigate]);
  useEffect(() => {
    if (!result?.success) return;
    const timer = setTimeout(() => navigate(SLACK_ADMIN_PATH, { replace: true }), 1200);
    return () => clearTimeout(timer);
  }, [result, navigate]);
  if (!result) return <OAuthCallbackShell status="loading" providerLabel="Slack" />;
  if (result.success) return <OAuthCallbackShell status="success" providerLabel="Slack" />;
  return (
    <OAuthCallbackShell status="custom" providerLabel="Slack">
      <h1 className="font-semibold">Slack connection incomplete</h1>
      <p role="alert" className="text-sm text-muted-foreground">
        {result.error}
      </p>
      <Button asChild variant="outline">
        <Link to={SLACK_ADMIN_PATH} replace>
          Back to Platform Admin
        </Link>
      </Button>
    </OAuthCallbackShell>
  );
}
