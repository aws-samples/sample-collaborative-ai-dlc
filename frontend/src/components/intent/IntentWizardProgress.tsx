import { StepProgress } from '@/components/ui/step-progress';
import { useEffect, useRef } from 'react';

const STEPS = ['Intent definition', 'AI-DLC configuration', 'Git (optional)'] as const;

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
        Step {step} of {STEPS.length}: {STEPS[step - 1]}
      </h2>
      <StepProgress step={step} steps={STEPS} onStepClick={onStepClick} disabled={disabled} />
    </div>
  );
}
