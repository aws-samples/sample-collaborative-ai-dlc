import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface Props {
  step: number;
  submitting: boolean;
  canProceed: boolean;
  canCreate: boolean;
  nextHint: string | null;
  onCancel: () => void;
  onBack: () => void;
  onNext: () => void;
}

export function SpaceWizardNavigation({
  step,
  submitting,
  canProceed,
  canCreate,
  nextHint,
  onCancel,
  onBack,
  onNext,
}: Props) {
  return (
    <div className="flex items-center justify-between gap-2">
      <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>
        Cancel
      </Button>
      <div className="flex gap-2">
        {step > 1 && (
          <Button type="button" variant="outline" onClick={onBack} disabled={submitting}>
            Back
          </Button>
        )}
        {step < 4 ? (
          <Tooltip key="next">
            <TooltipTrigger asChild>
              <span
                className="inline-flex"
                tabIndex={nextHint ? 0 : undefined}
                aria-label={nextHint ? 'Next' : undefined}
              >
                <Button type="button" onClick={onNext} disabled={!canProceed}>
                  Next
                </Button>
              </span>
            </TooltipTrigger>
            {nextHint && (
              <TooltipContent side="top" align="end" className="max-w-xs">
                {nextHint}
              </TooltipContent>
            )}
          </Tooltip>
        ) : (
          <Button
            key="create"
            type="submit"
            form="create-space-form"
            loading={submitting}
            disabled={!canCreate}
          >
            Create space
          </Button>
        )}
      </div>
    </div>
  );
}
