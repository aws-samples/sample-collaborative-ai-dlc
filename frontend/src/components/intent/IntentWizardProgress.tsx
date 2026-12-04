import { StepProgress } from '@/components/ui/step-progress';

const STEPS = ['Intent definition', 'AI-DLC configuration', 'Git (optional)'] as const;

export function IntentWizardProgress({ step }: { step: number }) {
  return (
    <div className="flex justify-center">
      <StepProgress step={step} steps={STEPS} />
    </div>
  );
}
