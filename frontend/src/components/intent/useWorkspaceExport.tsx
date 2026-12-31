import { uiI18n } from '@/lib/i18n';
import { useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { NativeExportSetupDialog } from '@/components/intent/NativeExportSetupDialog';
import { nativeExportErrorMessage } from '@/components/intent/nativeExportError';
import { useReturnFocus } from '@/components/intent/useReturnFocus';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { viewOnlyReason } from '@/lib/intentActions';
import {
  intentsService,
  type Intent,
  type NativeExportHarness,
  type NativeWorkflowExport,
} from '@/services/intents';

const NON_EXPORTABLE_STATUSES: ReadonlySet<Intent['status']> = new Set(['DRAFT', 'CREATED']);
const exportUnavailableReason = () =>
  uiI18n.t('useWorkspaceExport.notAvailableBeforeTheWorkflowStarts');
const EXPORT_HARNESSES: Array<{ value: NativeExportHarness; label: string }> = [
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'kiro', label: 'Kiro CLI' },
  { value: 'kiro-ide', label: 'Kiro IDE' },
  { value: 'opencode', label: 'OpenCode' },
];

export interface UseWorkspaceExportOptions {
  projectId: string;
  intentId: string;
  intent: Pick<Intent, 'status' | 'agentCli'>;
  projectName?: string | null;
  onError: (message: string) => void;
}

/**
 * "Download workspace" for every intent page: the confirmation (with the agent
 * tool the workspace is prepared for), the download itself, and the follow-up
 * setup dialog. Render `dialogs` once in the page; wire `open` and
 * `disabledReason` to the actions menu.
 */
export function useWorkspaceExport({
  projectId,
  intentId,
  intent,
  projectName,
  onError,
}: UseWorkspaceExportOptions) {
  const [confirming, setConfirming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [harness, setHarness] = useState<NativeExportHarness | undefined>();
  const [result, setResult] = useState<NativeWorkflowExport | null>(null);
  const returnFocus = useReturnFocus(confirming);
  const activeHarness = harness ?? intent.agentCli ?? undefined;

  const { readOnly } = useSpacePermissions();
  const disabledReason = readOnly
    ? viewOnlyReason()
    : NON_EXPORTABLE_STATUSES.has(intent.status)
      ? exportUnavailableReason()
      : exporting
        ? uiI18n.t('useWorkspaceExport.preparingWorkspace')
        : undefined;

  const run = async () => {
    setConfirming(false);
    setExporting(true);
    try {
      const exported = await intentsService.exportWorkflow(projectId, intentId, activeHarness);
      const download = document.createElement('a');
      download.href = exported.downloadUrl;
      download.download = exported.filename;
      download.rel = 'noopener';
      document.body.append(download);
      download.click();
      download.remove();
      if (exported.setup.showWorkspaceSetup || exported.warnings.length > 0) setResult(exported);
    } catch (err) {
      onError(nativeExportErrorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const dialogs = (
    <>
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!exporting) setConfirming(open);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {uiI18n.t('useWorkspaceExport.continueOutsideCollaborativeAIDLC')}
            </AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {intent.status === 'RUNNING'
                ? uiI18n.t('useWorkspaceExport.thisDownloadUsesTheLatestCompletedWorkflow')
                : uiI18n.t('useWorkspaceExport.thisDownloadCreatesAPointInTime')}
              {uiI18n.t(
                'useWorkspaceExport.workCompletedLocallyIncludingDecisionsApprovalsArtifacts',
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="workspace-export-harness">
              {uiI18n.t('useWorkspaceExport.agentToolForTheWorkspace')}
            </Label>
            <Select
              value={activeHarness ?? ''}
              onValueChange={(value) => setHarness(value as NativeExportHarness)}
              disabled={exporting}
            >
              <SelectTrigger id="workspace-export-harness" className="w-full sm:w-64">
                <SelectValue placeholder={uiI18n.t('useWorkspaceExport.chooseAnAgentTool')} />
              </SelectTrigger>
              <SelectContent>
                {EXPORT_HARNESSES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={exporting}>{uiI18n.t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={exporting}
              onClick={(event) => {
                event.preventDefault();
                void run();
              }}
            >
              {exporting
                ? uiI18n.t('useWorkspaceExport.preparingWorkspace')
                : uiI18n.t('intent.download')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <NativeExportSetupDialog
        exportResult={result}
        projectName={projectName}
        onClose={() => setResult(null)}
      />
    </>
  );

  return { open: () => setConfirming(true), disabledReason, exporting, dialogs };
}
