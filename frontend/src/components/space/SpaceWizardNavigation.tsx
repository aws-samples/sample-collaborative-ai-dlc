import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface Props {
  step: number;
  stepCount: number;
  submitting: boolean;
  canProceed: boolean;
  canCreate: boolean;
  nextHint: string | null;
  onCancel: () => void;
  onBack: () => void;
  onNext: () => void;
}

interface StepNavigation {
  canProceed: boolean;
  hint: string | null;
}

interface RepositoryNavigationInput {
  integrationsReady: boolean;
  providerAvailable: boolean;
  boardsLoading: boolean;
  authorizationRequired: boolean;
  hasRepositories: boolean;
  requiresDelegation: boolean;
  delegationConfirmed: boolean;
}

export function repositoryStepNavigation({
  integrationsReady,
  providerAvailable,
  boardsLoading,
  authorizationRequired,
  hasRepositories,
  requiresDelegation,
  delegationConfirmed,
}: RepositoryNavigationInput): StepNavigation {
  const canProceed =
    integrationsReady &&
    providerAvailable &&
    !boardsLoading &&
    !authorizationRequired &&
    hasRepositories &&
    (!requiresDelegation || delegationConfirmed);

  if (authorizationRequired)
    return { canProceed, hint: 'Review your Git Provider connection to continue' };
  if (!hasRepositories) return { canProceed, hint: 'Select at least one repository' };
  if (boardsLoading) return { canProceed, hint: 'Checking tracker availability…' };
  return {
    canProceed,
    hint: canProceed ? null : 'Confirm repository access to continue',
  };
}

interface CurrentStepNavigationInput {
  step: number;
  integrationsReady: boolean;
  providerAvailable: boolean;
  providerNavigation: StepNavigation;
  repositoryNavigation: StepNavigation;
  canProceedTrackers: boolean;
  jiraProjectSelected: boolean;
}

export function currentStepNavigation({
  step,
  integrationsReady,
  providerAvailable,
  providerNavigation,
  repositoryNavigation,
  canProceedTrackers,
  jiraProjectSelected,
}: CurrentStepNavigationInput): StepNavigation {
  if (step === 1)
    return {
      canProceed: integrationsReady && providerAvailable && providerNavigation.canProceed,
      hint: providerNavigation.hint,
    };
  if (step === 2)
    return {
      canProceed: integrationsReady && repositoryNavigation.canProceed,
      hint: repositoryNavigation.hint,
    };
  if (canProceedTrackers) return { canProceed: integrationsReady, hint: null };
  return {
    canProceed: false,
    hint: jiraProjectSelected
      ? 'Confirm Jira account access to continue'
      : 'Select a Jira project to continue',
  };
}

export function SpaceWizardNavigation({
  step,
  stepCount,
  submitting,
  canProceed,
  canCreate,
  nextHint,
  onCancel,
  onBack,
  onNext,
}: Props) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-2">
      <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>
        {t('common.cancel')}
      </Button>
      <div className="flex gap-2">
        {step > 1 && (
          <Button type="button" variant="outline" onClick={onBack} disabled={submitting}>
            {t('common.back')}
          </Button>
        )}
        {step < stepCount ? (
          <Tooltip key="next">
            <TooltipTrigger asChild>
              <span
                className="inline-flex"
                tabIndex={nextHint ? 0 : undefined}
                aria-label={nextHint ? t('common.next') : undefined}
              >
                <Button type="button" onClick={onNext} disabled={!canProceed}>
                  {t('common.next')}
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
            {t('space.create')}
          </Button>
        )}
      </div>
    </div>
  );
}
