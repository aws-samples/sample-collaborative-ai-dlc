import { Button } from '@/components/ui/button';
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
  hasDescription: boolean;
  configurationPending: boolean;
  editingVersion: boolean;
  selectedCli: AgentCli | null;
  native: boolean;
  scope: string | null;
  previewErrors: string[];
  validationStartBlocked: boolean;
  languageRejected: boolean;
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
  hasDescription,
  configurationPending,
  editingVersion,
  selectedCli,
  native,
  scope,
  previewErrors,
  validationStartBlocked,
  languageRejected,
  onCancel,
  onPrevious,
  onNext,
  onStart,
}: Props) {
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
        <Button variant="outline" disabled={starting || advancing} onClick={onPrevious}>
          Previous
        </Button>
      )}
      {wizardStep < 3 ? (
        <Button
          disabled={
            readOnly ||
            !draftReady ||
            uploadBusy ||
            trackerImportBusy ||
            !hasDescription ||
            (wizardStep === 2 &&
              (configurationPending ||
                !selectedCli ||
                (!native && !scope) ||
                previewErrors.length > 0))
          }
          onClick={onNext}
        >
          Next
        </Button>
      ) : null}
      <div hidden={wizardStep !== 3}>
        <Button
          type="button"
          onClick={onStart}
          disabled={
            readOnly ||
            starting ||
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
      <NavigationHints
        wizardStep={wizardStep}
        starting={starting}
        hasDescription={hasDescription}
        configurationPending={configurationPending}
        native={native}
        scope={scope}
        selectedCli={selectedCli}
        draftReady={draftReady}
        draftSynced={draftSynced}
      />
    </div>
  );
}

function NavigationHints({
  wizardStep,
  starting,
  hasDescription,
  configurationPending,
  native,
  scope,
  selectedCli,
  draftReady,
  draftSynced,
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
>) {
  return (
    <>
      {!starting && !hasDescription && (
        <span className="text-xs text-muted-foreground">Write a description to continue</span>
      )}
      {wizardStep === 2 &&
        !configurationPending &&
        !starting &&
        hasDescription &&
        !native &&
        !scope && <span className="text-xs text-muted-foreground">Pick a scope to continue</span>}
      {wizardStep === 2 && !starting && hasDescription && !native && !selectedCli && (
        <span className="text-xs text-muted-foreground">Select an agent CLI to continue</span>
      )}
      {!draftReady && (
        <span className="text-xs text-muted-foreground">
          {draftSynced ? 'loading shared draft…' : 'connecting live session…'}
        </span>
      )}
    </>
  );
}
