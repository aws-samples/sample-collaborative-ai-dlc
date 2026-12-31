import { uiI18n } from '@/lib/i18n';
// Mirrors the user pool's password_policy in terraform/modules/auth/main.tf,
// including Cognito's own definition of a symbol; keep them in sync. Cognito
// stays authoritative: this only catches a bad password before the round trip.
// Cognito counts only these as special characters, plus a space that is
// neither leading nor trailing.
const COGNITO_SYMBOL = /[\^$*.[\]{}()?"!@#%&/\\,><':;|_~`=+\- ]/;

export function passwordPolicyError(
  password: string,
  t: import('i18next').TFunction = uiI18n.t,
): string | null {
  if (password.length < 12) return t('login.tooShort');
  if (password !== password.trim()) return t('login.spaces');
  if (!/[a-z]/.test(password)) return t('login.lower');
  if (!/[A-Z]/.test(password)) return t('login.upper');
  if (!/[0-9]/.test(password)) return t('login.digit');
  if (!COGNITO_SYMBOL.test(password)) {
    return t('login.symbol');
  }
  return null;
}
