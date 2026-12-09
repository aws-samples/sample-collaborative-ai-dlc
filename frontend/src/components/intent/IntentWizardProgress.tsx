import { StepProgress } from '@/components/ui/step-progress';
import { useEffect, useRef } from 'react';

const STEPS = ['Intent definition', 'AI-DLC configuration', 'Git (optional)'] as const;

export function IntentWizardProgress({
  step,
  onStepClick,
  disabled,
}: {
  step: number;
  onStepClick?: (step: number) => void;
  disabled?: boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    if (previousStep.current !== step) {
      headingRef.current?.focus();
      previousStep.current = step;
    }
  }, [step]);
  return (
    <div className="flex justify-center">
      <h2 ref={headingRef} tabIndex={-1} className="sr-only">
        Step {step} of {STEPS.length}: {STEPS[step - 1]}
      </h2>
      <StepProgress step={step} steps={STEPS} onStepClick={onStepClick} disabled={disabled} />
    </div>
  );
}
