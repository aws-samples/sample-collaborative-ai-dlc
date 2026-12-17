import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { copilotAuthorizationService } from '@/services/copilotAuthorization';

export default function CopilotAuthCallback({
  service = copilotAuthorizationService,
}: {
  service?: typeof copilotAuthorizationService;
}) {
  const navigate = useNavigate();
  const [parameters] = useState(() => new URLSearchParams(window.location.search));
  const request = useRef<Promise<unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const code = parameters.get('code');
    const state = parameters.get('state');
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (parameters.has('error') || !code || !state) {
      setError('GitHub authorization was declined or did not return the required callback.');
      return;
    }
    // StrictMode can attach twice; the authorization code is single-use.
    request.current ??= service.complete(code, state);
    void request.current.then(
      () => {
        if (active) navigate('/account/settings', { replace: true });
      },
      () => {
        if (active)
          setError(
            'Authorization could not be completed. Check its status in account settings before starting a new authorization.',
          );
      },
    );
    return () => {
      active = false;
    };
  }, [parameters, navigate, service]);
  return (
    <main className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="max-w-md space-y-4 rounded-lg border p-6">
        <h1 className="text-lg font-semibold">Copilot authorization</h1>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : (
          <p role="status" className="text-sm">
            Completing your personal GitHub authorization...
          </p>
        )}
        <p className="text-sm text-muted-foreground">
          Return to{' '}
          <Link
            to="/account/settings"
            className="underline underline-offset-2 hover:text-foreground"
          >
            account settings
          </Link>
          .
        </p>
      </div>
    </main>
  );
}
