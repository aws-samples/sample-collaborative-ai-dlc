import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Write-only secret input with a "Set / Not set" status chip and an optional
// Clear action. The backend never returns secret values to the browser, so the
// field is always empty; typing a value rotates the secret, Clear removes it.
// A typed value is unsaved work: it is reported to the nearest
// UnsavedChangesGuard so a tab switch asks before discarding it.

import type { ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { AlertCircle, Loader2, XCircle } from 'lucide-react';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { ConfigStatusBadge } from './ConfigStatusBadge';

interface Props {
  id: string;
  label: string;
  isSet: boolean;
  notSetLabel?: string;
  value: string;
  onChange: (value: string) => void;
  /** Placeholder when no secret is stored yet. */
  emptyPlaceholder: string;
  /** Placeholder when a secret is already stored (rotate hint). */
  rotatePlaceholder?: string;
  helpText?: ReactNode;
  /** Advisory message under the input, such as a format hint. It never blocks a save. */
  warningText?: ReactNode;
  /** When provided (and the secret is set), renders a Clear action. */
  onClear?: () => void;
  clearing?: boolean;
  disabled?: boolean;
  /** Focus the input on mount, for a field that opens in place of the button that asked for it. */
  autoFocus?: boolean;
}

const GUARDED_PARAMS = ['tab'] as const;

export function SecretField({
  id,
  label,
  isSet,
  notSetLabel = uiI18n.t('keys.unset'),
  value,
  onChange,
  emptyPlaceholder,
  rotatePlaceholder = uiI18n.t('secretField.enterNewValueToRotateOrLeave'),
  helpText,
  warningText,
  onClear,
  clearing = false,
  disabled = false,
  autoFocus = false,
}: Props) {
  const { t } = useTranslation();
  useUnsavedChangesGuard(value.length > 0, { guardSearchParams: GUARDED_PARAMS });
  const warningId = `${id}-warning`;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium text-foreground flex items-center gap-2">
          {label}
          <ConfigStatusBadge ok={isSet} okLabel={t('keys.set')} notOkLabel={notSetLabel} />
        </label>
        {isSet && onClear && (
          <button
            type="button"
            onClick={onClear}
            disabled={disabled || clearing}
            className="inline-flex min-h-6 items-center gap-1 text-2xs text-muted-foreground hover:text-destructive disabled:opacity-50"
          >
            {clearing ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <XCircle className="h-3 w-3" aria-hidden="true" />
            )}
            {t('keys.clear')}
          </button>
        )}
      </div>
      <Input
        id={id}
        type="password"
        placeholder={isSet ? rotatePlaceholder : emptyPlaceholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono text-sm h-9"
        autoComplete="off"
        disabled={disabled}
        autoFocus={autoFocus}
        aria-describedby={warningText ? warningId : undefined}
      />
      {helpText && <p className="text-2xs text-muted-foreground">{helpText}</p>}
      {warningText && (
        <p
          id={warningId}
          role="status"
          className="flex items-start gap-1.5 text-2xs text-warning-fg"
        >
          <AlertCircle className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{warningText}</span>
        </p>
      )}
    </div>
  );
}
