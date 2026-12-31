import { useTranslation } from 'react-i18next';
import { UiLanguagePicker } from '@/components/layout/UiLanguagePicker';
import React, { useState, useEffect } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { authConfiguration } from '@/services/auth';
import { PasswordResetRequiredError } from '@/services/authErrors';
import { PasswordResetForm } from '@/components/auth/PasswordResetForm';
import { passwordPolicyError } from '@/lib/passwordPolicy';
import { Card, CardContent, CardHeader, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Building2, FolderGit2, Loader2, LogIn } from 'lucide-react';
import { BrandMark } from '@/components/layout/BrandMark';
import { getBranding } from '@/lib/branding';

export default function Login() {
  const { t } = useTranslation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState('');
  const [passwordReset, setPasswordReset] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Forgot-password flow; `notice` is set when sign-in itself demanded a reset.
  const [reset, setReset] = useState<{ notice?: string } | null>(null);

  const {
    login,
    loginWithSso,
    completeNewPassword,
    setDisplayName: saveDisplayName,
    isAuthenticated,
    needsNewPassword,
    needsDisplayName,
  } = useAuth();
  const location = useLocation();
  const origin = (location.state as { from?: { pathname: string; search?: string; hash?: string } })
    ?.from;
  const from =
    origin?.pathname?.startsWith('/') && !origin.pathname.startsWith('//')
      ? `${origin.pathname}${origin.search ?? ''}${origin.hash ?? ''}`
      : '/dashboard';
  const localEnabled = authConfiguration.mode !== 'sso-only';
  const ssoEnabled = authConfiguration.mode !== 'local';

  useEffect(() => {
    if (isAuthenticated && !needsDisplayName) setError('');
  }, [isAuthenticated, needsDisplayName]);

  useEffect(() => {
    const previous = document.title;
    document.title = `${t('login.signIn')} · ${getBranding().name}`;
    return () => {
      document.title = previous;
    };
  }, [t]);

  // Paint the form immediately while the session check runs; the Navigate
  // below still redirects as soon as an existing session resolves.
  if (isAuthenticated && !needsDisplayName) return <Navigate to={from} replace />;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setPasswordReset(false);
    setIsSubmitting(true);
    try {
      await login(username, password);
    } catch (err: unknown) {
      if (err instanceof PasswordResetRequiredError) {
        setPassword('');
        setReset({ notice: t('login.resetNotice', { reason: t('login.resetRequired') }) });
      } else {
        setError(err instanceof Error ? err.message : t('login.failed'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSsoLogin = async (providerName: string) => {
    setError('');
    setIsSubmitting(true);
    try {
      await loginWithSso(providerName, from);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('login.enterpriseFailed'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleNewPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPassword !== confirmPassword) {
      setError(t('login.mismatch'));
      return;
    }
    const policyError = passwordPolicyError(newPassword, t);
    if (policyError) {
      setError(policyError);
      return;
    }
    setIsSubmitting(true);
    try {
      await completeNewPassword(newPassword);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('login.changeFailed'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDisplayName = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!displayName.trim() || displayName.trim().length < 2) {
      setError(t('login.shortName'));
      return;
    }
    setIsSubmitting(true);
    try {
      await saveDisplayName(displayName.trim());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('login.nameFailed'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const errorBanner = error ? (
    <div role="alert" className="rounded-md bg-destructive/10 border border-destructive/20 p-3">
      <p className="text-sm text-destructive">{error}</p>
    </div>
  ) : null;

  if (reset && localEnabled) {
    return (
      <main className="min-h-dvh flex items-center justify-center bg-background p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <h1 className="font-semibold leading-none tracking-tight">
              {t('login.resetPassword')}
            </h1>
            <CardDescription>{t('login.verificationCodeHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <PasswordResetForm
              initialUsername={username}
              notice={reset.notice}
              onCancel={() => setReset(null)}
              onDone={(resetUsername) => {
                setUsername(resetUsername);
                setPassword('');
                setError('');
                setPasswordReset(true);
                setReset(null);
              }}
            />
            {ssoEnabled && (
              <p className="mt-4 text-xs text-muted-foreground">{t('login.cognitoOnly')}</p>
            )}
          </CardContent>
        </Card>
      </main>
    );
  }

  if (needsDisplayName) {
    return (
      <main className="min-h-dvh flex items-center justify-center bg-background p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <div className="flex justify-center mb-2">
              <div className="h-10 w-10 rounded-lg bg-primary flex items-center justify-center">
                <FolderGit2 className="h-5 w-5 text-primary-foreground" />
              </div>
            </div>
            <h1 className="font-semibold leading-none tracking-tight">
              {t('login.setDisplayName')}
            </h1>
            <CardDescription>{t('login.displayNameHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleDisplayName} className="space-y-4">
              {errorBanner}
              <div>
                <Label htmlFor="displayName">{t('login.displayName')}</Label>
                <Input
                  id="displayName"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t('login.displayNamePlaceholder')}
                  disabled={isSubmitting}
                  autoFocus
                  className="mt-1"
                />
              </div>
              <Button type="submit" className="w-full" disabled={isSubmitting}>
                {isSubmitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('common.saving')}
                  </>
                ) : (
                  t('common.continue')
                )}
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    );
  }

  if (needsNewPassword) {
    return (
      <main className="min-h-dvh flex items-center justify-center bg-background p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <div className="flex justify-center mb-2">
              <div className="h-10 w-10 rounded-lg bg-primary flex items-center justify-center">
                <FolderGit2 className="h-5 w-5 text-primary-foreground" />
              </div>
            </div>
            <h1 className="font-semibold leading-none tracking-tight">
              {t('login.setNewPassword')}
            </h1>
            <CardDescription>{t('login.temporaryPasswordHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleNewPassword} className="space-y-4">
              {errorBanner}
              <div>
                <Label htmlFor="newPw">{t('login.newPassword')}</Label>
                <Input
                  id="newPw"
                  type="password"
                  autoComplete="new-password"
                  aria-describedby="newPwPolicyHint"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  disabled={isSubmitting}
                  autoFocus
                  className="mt-1"
                />
                <p id="newPwPolicyHint" className="mt-1 text-xs text-muted-foreground">
                  {t('login.policy')}
                </p>
              </div>
              <div>
                <Label htmlFor="confirmPw">{t('login.confirmNewPassword')}</Label>
                <Input
                  id="confirmPw"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={isSubmitting}
                  className="mt-1"
                />
              </div>
              <Button type="submit" className="w-full" disabled={isSubmitting}>
                {isSubmitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('common.saving')}
                  </>
                ) : (
                  t('login.setPassword')
                )}
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <main className="min-h-dvh flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <div className="flex justify-center mb-2">
            <BrandMark
              wordmarkClassName="h-9"
              fallback={
                <div className="h-10 w-10 rounded-lg bg-primary flex items-center justify-center">
                  <FolderGit2 className="h-5 w-5 text-primary-foreground" />
                </div>
              }
            />
          </div>
          <h1 className="font-semibold leading-none tracking-tight">{t('login.heading')}</h1>
          <CardDescription>{t('login.tagline')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex justify-end">
            <UiLanguagePicker />
          </div>
          {errorBanner}
          {passwordReset && (
            <div
              role="status"
              className="rounded-md border border-emerald-500/20 bg-emerald-500/10 p-3"
            >
              <p className="text-sm text-emerald-700">{t('login.resetSuccess')}</p>
            </div>
          )}
          {ssoEnabled && (
            <section aria-labelledby="enterprise-sso-heading" className="space-y-3">
              <div className="flex items-center gap-2">
                <Building2 className="h-4 w-4 text-muted-foreground" />
                <h2 id="enterprise-sso-heading" className="text-sm font-medium">
                  {t('login.enterpriseSso')}
                </h2>
              </div>
              <div className="space-y-2">
                {authConfiguration.providers.map((provider) => (
                  <Button
                    key={provider.name}
                    type="button"
                    variant="outline"
                    className="h-auto min-h-9 w-full justify-start whitespace-normal text-left"
                    disabled={isSubmitting}
                    onClick={() => handleSsoLogin(provider.name)}
                  >
                    {isSubmitting ? (
                      <Loader2 className="mr-2 h-4 w-4 shrink-0 animate-spin" />
                    ) : (
                      <LogIn className="mr-2 h-4 w-4 shrink-0" />
                    )}
                    <span className="min-w-0 break-words">
                      {t('login.continueWith', { provider: provider.displayName })}
                    </span>
                  </Button>
                ))}
              </div>
            </section>
          )}
          {ssoEnabled && localEnabled && (
            <div className="flex items-center gap-3" aria-hidden="true">
              <div className="h-px flex-1 bg-border" />
              <span className="text-xs text-muted-foreground">{t('common.or')}</span>
              <div className="h-px flex-1 bg-border" />
            </div>
          )}
          {localEnabled && (
            <section aria-labelledby="cognito-account-heading" className="space-y-3">
              <h2
                id="cognito-account-heading"
                className={ssoEnabled ? 'text-sm font-medium' : 'sr-only'}
              >
                {t('login.cognitoAccount')}
              </h2>
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <Label htmlFor="username">{t('login.username')}</Label>
                  <Input
                    id="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={t('login.usernamePlaceholder')}
                    disabled={isSubmitting}
                    autoFocus={!ssoEnabled}
                    className="mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="password">{t('login.password')}</Label>
                  <Input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t('login.password')}
                    disabled={isSubmitting}
                    className="mt-1"
                  />
                </div>
                <Button type="submit" className="w-full" disabled={isSubmitting}>
                  {isSubmitting ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('login.signingIn')}
                    </>
                  ) : (
                    t('login.signIn')
                  )}
                </Button>
                <Button
                  type="button"
                  variant="link"
                  className="h-auto w-full p-0 text-xs"
                  disabled={isSubmitting}
                  onClick={() => {
                    setError('');
                    setPasswordReset(false);
                    setReset({});
                  }}
                >
                  {t('login.forgotPassword')}
                </Button>
              </form>
            </section>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
