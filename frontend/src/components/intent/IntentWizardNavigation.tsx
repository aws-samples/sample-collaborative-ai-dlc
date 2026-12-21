import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Loader2 } from 'lucide-react';
import type { AgentCli } from '@/services/projects';

interface Props {
  wizardStep: number;
  readOnly: boolean;
  advancing: boolean;
  changingSource: boolean;
  starting: boolean;
  uploadBusy: boolean;
  trackerImportBusy: boolean;
  removingAttachment: boolean;
  draftReady: boolean;
  draftSynced: boolean;
  hasTitle: boolean;
  hasDescription: boolean;
  configurationPending: boolean;
  editingVersion: boolean;
  selectedCli: AgentCli | null;
  native: boolean;
  scope: string | null;
  previewErrors: string[];
  validationStartBlocked: boolean;
  languageRejected: boolean;
  gitDirty: boolean;
  savingGit: boolean;
  onCancel: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onStart: () => void;
}

export function IntentWizardNavigation({
  wizardStep,
  readOnly,
  advancing,
  changingSource,
  starting,
  uploadBusy,
  trackerImportBusy,
  removingAttachment,
  draftReady,
  draftSynced,
  hasTitle,
  hasDescription,
  configurationPending,
  editingVersion,
  selectedCli,
  native,
  scope,
  previewErrors,
  validationStartBlocked,
  languageRejected,
  gitDirty,
  savingGit,
  onCancel,
  onPrevious,
  onNext,
  onStart,
}: Props) {
  const { t } = useTranslation();
  const hints = navigationHints({
    wizardStep,
    starting,
    hasTitle,
    hasDescription,
    configurationPending,
    native,
    scope,
    selectedCli,
    draftReady,
    draftSynced,
    editingVersion,
    languageRejected,
    gitDirty,
  });
  return (
    <div className="flex items-center justify-between gap-3 pt-2">
      {wizardStep === 1 && (
        <Button
          variant="outline"
          disabled={
            advancing ||
            changingSource ||
            starting ||
            uploadBusy ||
            trackerImportBusy ||
            removingAttachment
          }
          onClick={onCancel}
        >
          {t('common.cancel')}
        </Button>
      )}
      {wizardStep > 1 && (
        <Button
          variant="outline"
          disabled={starting || advancing || savingGit}
          onClick={onPrevious}
        >
          {t('common.previous')}
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex gap-2" tabIndex={hints.length > 0 ? 0 : undefined}>
            {wizardStep < 3 ? (
              <Button
                variant={wizardStep === 2 ? 'outline' : 'default'}
                disabled={
                  readOnly ||
                  starting ||
                  advancing ||
                  savingGit ||
                  !draftReady ||
                  uploadBusy ||
                  trackerImportBusy ||
                  !hasTitle ||
                  !hasDescription ||
                  (wizardStep === 2 &&
                    (configurationPending ||
                      editingVersion ||
                      languageRejected ||
                      !selectedCli ||
                      (!native && !scope) ||
                      previewErrors.length > 0))
                }
                onClick={onNext}
              >
                {t('common.next')}
              </Button>
            ) : null}
            <div hidden={wizardStep < 2}>
              <Button
                type="button"
                onClick={onStart}
                disabled={
                  readOnly ||
                  starting ||
                  advancing ||
                  savingGit ||
                  gitDirty ||
                  validationStartBlocked ||
                  configurationPending ||
                  editingVersion ||
                  !draftReady ||
                  uploadBusy ||
                  trackerImportBusy ||
                  !hasTitle ||
                  !hasDescription ||
                  (!native && !scope) ||
                  !selectedCli ||
                  previewErrors.length > 0 ||
                  languageRejected
                }
                data-testid="start-intent"
              >
                {starting && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
                {starting ? t('intent.starting') : t('intent.start')}
              </Button>
            </div>
          </span>
        </TooltipTrigger>
        {hints.length > 0 && (
          <TooltipContent side="top" align="end" className="max-w-xs">
            {hints.map((hint) => (
              <p key={hint}>{hint}</p>
            ))}
          </TooltipContent>
        )}
      </Tooltip>
    </div>
  );
}

function navigationHints({
  wizardStep,
  starting,
  hasTitle,
  hasDescription,
  configurationPending,
  native,
  scope,
  selectedCli,
  draftReady,
  draftSynced,
  editingVersion,
  languageRejected,
  gitDirty,
}: Pick<
  Props,
  | 'wizardStep'
  | 'starting'
  | 'hasTitle'
  | 'hasDescription'
  | 'configurationPending'
  | 'native'
  | 'scope'
  | 'selectedCli'
  | 'draftReady'
  | 'draftSynced'
  | 'editingVersion'
  | 'languageRejected'
  | 'gitDirty'
>): string[] {
  const hints: string[] = [];
  if (wizardStep === 2 && editingVersion) {
    hints.push(uiI18n.t('intentWizardNavigation.saveOrCancelTheVersionChangeTo'));
  }
  if (wizardStep >= 2 && languageRejected) {
    hints.push(uiI18n.t('intentWizardNavigation.chooseTheOutputLanguageAgainInAI'));
  }
  if (wizardStep >= 2 && gitDirty) {
    hints.push(uiI18n.t('intentWizardNavigation.saveYourRepositorySettingsBeforeStarting'));
  }
  if (!starting && !hasDescription) {
    hints.push(uiI18n.t('intentWizardNavigation.writeADescriptionToContinue'));
  }
  if (!starting && !hasTitle) {
    hints.push(uiI18n.t('intentWizardNavigation.writeATitleToContinue'));
  }
  if (
    wizardStep === 2 &&
    !configurationPending &&
    !starting &&
    hasDescription &&
    !native &&
    !scope
  ) {
    hints.push(uiI18n.t('intentWizardNavigation.pickAScopeToContinue'));
  }
  if (wizardStep === 2 && !starting && hasDescription && !native && !selectedCli) {
    hints.push(uiI18n.t('intentWizardNavigation.selectAnAgentCLIToContinue'));
  }
  if (!draftReady) {
    hints.push(
      draftSynced
        ? uiI18n.t('intentWizardNavigation.loadingSharedDraft')
        : uiI18n.t('intentWizardNavigation.connectingLiveSession'),
    );
  }
  return hints;
}
