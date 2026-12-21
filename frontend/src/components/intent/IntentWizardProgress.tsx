import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { StepProgress } from '@/components/ui/step-progress';
import { useEffect, useRef } from 'react';

export function IntentWizardProgress({
  step,
  focusOnMount = false,
  onStepClick,
  disabled,
}: {
  step: number;
  focusOnMount?: boolean;
  onStepClick?: (step: number) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const STEPS = [
    uiI18n.t('intentWizardProgress.intentDefinition'),
    uiI18n.t('intentWizardProgress.aiDLCConfiguration'),
    uiI18n.t('intentWizardProgress.gitOptional'),
  ] as const;
  const headingRef = useRef<HTMLHeadingElement>(null);
  // An explicit route handoff is a step transition even on the first render.
  const previousStep = useRef<number | null>(focusOnMount ? null : step);
  useEffect(() => {
    if (previousStep.current !== step) {
      headingRef.current?.focus();
      previousStep.current = step;
    }
  }, [step]);
  return (
    <div className="flex justify-center">
      <h2 ref={headingRef} tabIndex={-1} className="sr-only">
        {t('intentWizardProgress.step')} {step} {t('questionEditor.of')} {STEPS.length}:{' '}
        {STEPS[step - 1]}
      </h2>
      <StepProgress step={step} steps={STEPS} onStepClick={onStepClick} disabled={disabled} />
    </div>
  );
}
