import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Loader2, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { isSsoAccessDeniedError, SsoLoginTimeoutError } from '@/services/authErrors';

interface CallbackFailure {
  title: string;
  message: string;
}

const accessDeniedFailure: CallbackFailure = {
  get title() {
    return uiI18n.t('login.denied');
  },
  get message() {
    return uiI18n.t('login.accessDenied');
  },
};
const timeoutFailure: CallbackFailure = {
  get title() {
    return uiI18n.t('login.timeout');
  },
  get message() {
    return uiI18n.t('login.timedOut');
  },
};

export default function AuthCallback() {
  const { t } = useTranslation();
  const { completeSsoLogin } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [failure, setFailure] = useState<CallbackFailure | null>(null);

  useEffect(() => {
    const providerError = searchParams.get('error');
    if (providerError) {
      const description = searchParams.get('error_description');
      const reason = { code: providerError, message: description };
      setFailure(
        isSsoAccessDeniedError(reason)
          ? accessDeniedFailure
          : {
              title: uiI18n.t('login.callbackFailed'),
              message: description || uiI18n.t('login.providerFailed'),
            },
      );
      return;
    }

    let cancelled = false;
    completeSsoLogin()
      .then((returnTo) => {
        if (!cancelled) navigate(returnTo, { replace: true });
      })
      .catch((reason) => {
        console.error('Enterprise sign-in callback failed:', reason);
        if (!cancelled) {
          setFailure(
            isSsoAccessDeniedError(reason)
              ? accessDeniedFailure
              : reason instanceof SsoLoginTimeoutError
                ? timeoutFailure
                : {
                    title: uiI18n.t('login.callbackFailed'),
                    message: uiI18n.t('login.expired'),
                  },
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [completeSsoLogin, navigate, searchParams]);

  if (failure) {
    return (
      <main className="min-h-dvh flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-sm border rounded-md p-6 text-center space-y-4">
          <h1 className="text-base font-semibold">{failure.title}</h1>
          <p className="break-words text-sm text-muted-foreground">{failure.message}</p>
          <Button
            type="button"
            variant="outline"
            onClick={() => navigate('/login', { replace: true })}
          >
            <RotateCcw className="h-4 w-4" />
            {t('notifications.tryAgain')}
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-dvh flex items-center justify-center bg-background">
      <div className="flex items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('login.completing')}
      </div>
    </main>
  );
}
