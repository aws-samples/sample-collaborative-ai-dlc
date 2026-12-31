// The page a provider sends a person back to after a sign-in (Slack, and a
// Microsoft account for Teams). It reads the answer of the provider once,
// removes the one-use code from history, hands it to the server once and
// returns to the settings page after a short delay. `exchange` is what
// differs per provider: how it reads an error of the provider and which
// service redeems the code. It must not change between renders.
import { uiI18n } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { OAuthCallbackShell } from '@/components/OAuthCallbackShell';
import { Button } from '@/components/ui/button';

interface Props {
  providerLabel: string;
  callbackPath: string;
  returnPath: string;
  returnLabel: string;
  /** Rejects with an Error whose message is fixed text, never the provider's. */
  exchange: (params: URLSearchParams) => Promise<void>;
}

const RETURN_DELAY_MS = 1200;

export function SignInCallback({
  providerLabel,
  callbackPath,
  returnPath,
  returnLabel,
  exchange,
}: Props) {
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useState(() => new URLSearchParams(location.search));
  const [result, setResult] = useState<{ error?: string; success?: boolean } | null>(null);
  const request = useRef<Promise<void> | null>(null);
  useEffect(() => {
    // Capture once, then remove the one-use authorization code from history.
    navigate(callbackPath, { replace: true });
    request.current ??= exchange(params);
    let active = true;
    request.current.then(
      () => {
        if (active) setResult({ success: true });
      },
      (error) => {
        if (!active) return;
        const message =
          error instanceof Error
            ? error.message
            : uiI18n.t('signInCallback.couldNotConnect', { providerLabel });
        setResult({ error: message });
      },
    );
    return () => {
      active = false;
    };
  }, [params, navigate, callbackPath, exchange, providerLabel]);
  useEffect(() => {
    if (!result?.success) return;
    const timer = setTimeout(() => navigate(returnPath, { replace: true }), RETURN_DELAY_MS);
    return () => clearTimeout(timer);
  }, [result, navigate, returnPath]);
  if (!result) return <OAuthCallbackShell status="loading" providerLabel={providerLabel} />;
  if (result.success) return <OAuthCallbackShell status="success" providerLabel={providerLabel} />;
  return (
    <OAuthCallbackShell status="custom" providerLabel={providerLabel}>
      <h1 className="font-semibold">
        {uiI18n.t('signInCallback.connectionIncomplete', { providerLabel })}
      </h1>
      <p role="alert" className="text-sm text-muted-foreground">
        {result.error}
      </p>
      <Button asChild variant="outline">
        <Link to={returnPath} replace>
          {uiI18n.t('navigation.backToPage', { page: returnLabel })}
        </Link>
      </Button>
    </OAuthCallbackShell>
  );
}
