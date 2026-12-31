import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export function StepProgress({
  step,
  steps,
  onStepClick,
  disabled = false,
}: {
  step: number;
  steps: readonly string[];
  onStepClick?: (step: number) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ol
      aria-label={t('wizard.steps')}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
    >
      {steps.map((label, index) => {
        const n = index + 1;
        const state = step === n ? 'current' : step > n ? 'done' : 'todo';
        const content = (
          <>
            <span
              aria-hidden="true"
              className={cn(
                'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-2xs font-semibold tabular-nums',
                state === 'current' && 'bg-primary text-primary-foreground',
                state === 'done' && 'bg-agent-success/15 text-agent-success-fg',
                state === 'todo' && 'bg-muted text-muted-foreground',
              )}
            >
              {state === 'done' ? <Check className="h-3.5 w-3.5" /> : n}
            </span>
            {state === 'done' && <span className="sr-only">{t('wizard.complete')} </span>}
            <span
              className={cn(
                state === 'current' ? 'font-medium text-foreground' : 'text-muted-foreground',
              )}
            >
              {label}
            </span>
          </>
        );
        return (
          <li
            key={label}
            aria-current={state === 'current' ? 'step' : undefined}
            className="flex items-center gap-2"
          >
            {state === 'done' && onStepClick ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() => onStepClick(n)}
                className="flex items-center gap-2 rounded-md text-left no-underline transition-colors enabled:cursor-pointer enabled:hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50"
              >
                {content}
              </button>
            ) : (
              <span className="flex items-center gap-2">{content}</span>
            )}
            {index < steps.length - 1 && (
              <span
                aria-hidden="true"
                className={cn(
                  'h-px w-4 sm:w-8',
                  state === 'done' ? 'bg-agent-success/40' : 'bg-border',
                )}
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}
