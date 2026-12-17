import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Loader2 } from 'lucide-react';
import type { AgentCli } from '@/services/projects';

interface Props {
  wizardStep: number;
  readOnly: boolean;
  executionDisabledReason?: string;
  advancing: boolean;
  changingSource: boolean;
  starting: boolean;
  uploadBusy: boolean;
  trackerImportBusy: boolean;
  removingAttachment: boolean;
  draftReady: boolean;
  draftSynced: boolean;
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
  executionDisabledReason,
  advancing,
  changingSource,
  starting,
  uploadBusy,
  trackerImportBusy,
  removingAttachment,
  draftReady,
  draftSynced,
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
  const hints = [
    ...(executionDisabledReason ? [executionDisabledReason] : []),
    ...navigationHints({
      wizardStep,
      starting,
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
    }),
  ];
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
          Cancel
        </Button>
      )}
      {wizardStep > 1 && (
        <Button
          variant="outline"
          disabled={starting || advancing || savingGit}
          onClick={onPrevious}
        >
          Previous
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
                  (wizardStep >= 2 && Boolean(executionDisabledReason)) ||
                  starting ||
                  advancing ||
                  savingGit ||
                  !draftReady ||
                  uploadBusy ||
                  trackerImportBusy ||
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
                Next
              </Button>
            ) : null}
            <div hidden={wizardStep < 2}>
              <Button
                type="button"
                onClick={onStart}
                disabled={
                  readOnly ||
                  Boolean(executionDisabledReason) ||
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
                  !hasDescription ||
                  (!native && !scope) ||
                  !selectedCli ||
                  previewErrors.length > 0 ||
                  languageRejected
                }
                data-testid="start-intent"
              >
                {starting && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
                {starting ? 'Starting…' : 'Start Intent'}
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
    hints.push('Save or cancel the version change to continue');
  }
  if (wizardStep >= 2 && languageRejected) {
    hints.push('Choose the output language again in AI-DLC options to continue');
  }
  if (wizardStep >= 2 && gitDirty) {
    hints.push('Save your repository settings before starting');
  }
  if (!starting && !hasDescription) {
    hints.push('Write a description to continue');
  }
  if (
    wizardStep === 2 &&
    !configurationPending &&
    !starting &&
    hasDescription &&
    !native &&
    !scope
  ) {
    hints.push('Pick a scope to continue');
  }
  if (wizardStep === 2 && !starting && hasDescription && !native && !selectedCli) {
    hints.push('Select an agent CLI to continue');
  }
  if (!draftReady) {
    hints.push(draftSynced ? 'loading shared draft…' : 'connecting live session…');
  }
  return hints;
}
