import { useTranslation } from 'react-i18next';
import { useId, useState } from 'react';
import type React from 'react';
import { CheckCircle2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/contexts/AuthContext';
import { passwordPolicyError } from '@/lib/passwordPolicy';

// Change the sign-in password of a local Cognito account. Federated users are
// not offered this: their credentials belong to the external identity provider.
// Collapsed by default: changing a password is rare, and an open form of empty
// secret fields is not the account page's first question.
export function ChangePasswordCard() {
  const { t } = useTranslation();
  const { changePassword } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [changed, setChanged] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const ids = { current: useId(), next: useId(), confirm: useId(), hint: useId() };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setChanged(false);
    if (!current) return setError(t('login.enterCurrent'));
    if (next !== confirm) return setError(t('login.newMismatch'));
    if (next === current) return setError(t('login.same'));
    const policyError = passwordPolicyError(next, t);
    if (policyError) return setError(policyError);
    setSubmitting(true);
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      setChanged(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('login.changeFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Disclosure
      variant="card"
      icon={<Lock />}
      title={t('login.signInPassword')}
      description={t('login.changeHint')}
      headingLevel={2}
    >
      <form onSubmit={handleSubmit} className="max-w-sm space-y-3">
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {changed && (
          <p role="status" className="flex items-center gap-1.5 text-sm text-agent-success-fg">
            <CheckCircle2 className="h-4 w-4" /> {t('login.changed')}
          </p>
        )}
        <div>
          <Label htmlFor={ids.current}>{t('login.current')}</Label>
          <Input
            id={ids.current}
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            disabled={submitting}
            className="mt-1"
          />
        </div>
        <div>
          <Label htmlFor={ids.next}>{t('login.newPassword')}</Label>
          <Input
            id={ids.next}
            type="password"
            autoComplete="new-password"
            aria-describedby={ids.hint}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            disabled={submitting}
            className="mt-1"
          />
          <p id={ids.hint} className="mt-1 text-xs text-muted-foreground">
            {t('login.policy')}
          </p>
        </div>
        <div>
          <Label htmlFor={ids.confirm}>{t('login.confirmNewPassword')}</Label>
          <Input
            id={ids.confirm}
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            disabled={submitting}
            className="mt-1"
          />
        </div>
        <Button type="submit" size="sm" loading={submitting}>
          {t('login.change')}
        </Button>
      </form>
    </Disclosure>
  );
}
