import { StepProgress } from '@/components/ui/step-progress';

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
  return (
    <div className="flex justify-center">
      <StepProgress step={step} steps={STEPS} onStepClick={onStepClick} disabled={disabled} />
    </div>
  );
}
