import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Check, Copy, TriangleAlert } from 'lucide-react';
import type { NativeWorkflowExport } from '@/services/intents';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

const workspaceDirectoryName = (value?: string | null) => {
  const name = String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\p{ASCII}]/gu, '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80)
    .replace(/[._-]+$/g, '');
  return name || 'aidlc-workspace';
};

const CommandBlock = ({ children, label }: { children: string; label: string }) => {
  const { t: translate } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(children);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="relative mt-2 min-w-0">
      <pre className="w-full min-w-0 max-w-full whitespace-pre-wrap break-all rounded-md bg-muted py-2 pl-3 pr-10 font-mono text-xs leading-relaxed">
        <code>{children}</code>
      </pre>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="absolute right-1.5 top-1.5 h-7 w-7"
        aria-label={copied ? translate('nativeExportSetupDialog.labelCopied', { label }) : label}
        title={copied ? translate('codeCommitSourceControlCard.copied') : label}
        onClick={() => void copy()}
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-green-600" />
        ) : (
          <Copy className="h-3.5 w-3.5 text-muted-foreground" />
        )}
      </Button>
    </div>
  );
};

interface NativeExportSetupDialogProps {
  exportResult: NativeWorkflowExport | null;
  projectName?: string | null;
  onClose: () => void;
}

export function NativeExportSetupDialog({
  exportResult,
  projectName,
  onClose,
}: NativeExportSetupDialogProps) {
  const { t } = useTranslation();
  const setup = exportResult?.setup ?? null;
  const showSetup = setup?.showWorkspaceSetup ?? false;
  const exportDirectory = workspaceDirectoryName(projectName);
  const downloadedZip = exportResult
    ? `"$HOME/Downloads/${exportResult.filename}"`
    : '"$HOME/Downloads/aidlc-workspace.zip"';
  const extractCommands = [
    `mkdir ${shellQuote(exportDirectory)}`,
    `cd ${shellQuote(exportDirectory)}`,
    `unzip ${downloadedZip} -d .`,
  ].join('\n');
  const legacyConstruction = setup?.construction?.perUnitIteration === false;
  const completedUnitSummary = setup?.construction?.completedUnits.join(', ');
  const constructionContinueCommand =
    legacyConstruction && setup?.construction?.nextUnit && setup.continueCommand
      ? [
          `${setup.continueCommand} Continue the construction phase.`,
          completedUnitSummary ? `Completed units: ${completedUnitSummary}.` : '',
          `Continue with unit: ${setup.construction.nextUnit}.`,
        ]
          .filter(Boolean)
          .join(' ')
      : setup?.continueCommand;
  const launchCommand = setup?.launchCommand ?? null;

  return (
    <AlertDialog
      open={exportResult !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent className="max-h-[85vh] w-[calc(100vw-2rem)] max-w-4xl min-w-0 overflow-x-hidden overflow-y-scroll [&>*]:min-w-0">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {showSetup
              ? t('nativeExportSetupDialog.setUpYourLocalWorkspace')
              : t('nativeExportSetupDialog.workspaceDownloadedWithWarnings')}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {showSetup
              ? t('nativeExportSetupDialog.theWorkspaceDownloadIsInProgressSource')
              : t('nativeExportSetupDialog.reviewTheseWarningsBeforeContinuingWithThe')}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {!!exportResult?.warnings.length && (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          >
            <div className="flex items-center gap-2 font-medium">
              <TriangleAlert className="h-4 w-4 shrink-0 text-amber-600" />
              {t('nativeExportSetupDialog.exportWarnings')}
            </div>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              {exportResult.warnings.map((warning, index) => (
                <li key={`${index}-${warning}`}>{warning}</li>
              ))}
            </ul>
          </div>
        )}

        {showSetup && setup?.mode === 'workspace-sync' && (
          <ol className="list-decimal space-y-4 pl-5 text-sm">
            <li>
              {t('nativeExportSetupDialog.createAnEmptyWorkspaceDirectoryAndExtract')}
              <CommandBlock label={t('nativeExportSetupDialog.copyExtractionCommands')}>
                {extractCommands}
              </CommandBlock>
            </li>
            <li>
              {t('nativeExportSetupDialog.cloneTheRepositoriesDeclaredByTheExport')}
              <CommandBlock label={t('nativeExportSetupDialog.copyWorkspaceSyncCommand')}>
                {setup.syncCommand ?? ''}
              </CommandBlock>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('nativeExportSetupDialog.thisReads')} <code>repos.json</code>{' '}
                {t('nativeExportSetupDialog.andClones')}{' '}
                {setup.repositories.length === 1
                  ? uiI18n.t('nativeExportSetupDialog.theRepository')
                  : uiI18n.t('nativeExportSetupDialog.allLengthRepositories', {
                      length: setup.repositories.length,
                    })}
                {uiI18n.t('nativeExportSetupDialog.onTheirDeclaredIntentBranches')}
              </p>
            </li>
            <li>
              {t('nativeExportSetupDialog.startTheSelectedHarness')}
              {launchCommand ? (
                <CommandBlock label={t('nativeExportSetupDialog.copyHarnessCommand')}>
                  {launchCommand}
                </CommandBlock>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('nativeExportSetupDialog.openThisDirectoryInKiroIDE')}
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                {t('nativeExportSetupDialog.openThisDirectoryInYourIDEVS')}{' '}
                <code>aidlc.code-workspace</code>.
              </p>
            </li>
            <li>
              {t('nativeExportSetupDialog.thenRunInsideTheAgentSession')}
              <CommandBlock label={t('nativeExportSetupDialog.copyAIDLCCommand')}>
                {constructionContinueCommand ?? ''}
              </CommandBlock>
            </li>
          </ol>
        )}

        {showSetup && setup?.mode === 'manual-workspace' && (
          <ol className="list-decimal space-y-4 pl-5 text-sm">
            <li>
              {t('nativeExportSetupDialog.createAnEmptyWorkspaceDirectoryAndExtract')}
              <CommandBlock label={t('nativeExportSetupDialog.copyExtractionCommands')}>
                {extractCommands}
              </CommandBlock>
            </li>
            <li>
              {t('nativeExportSetupDialog.cloneEachRepositoryIntoTheWorkspace')}
              {setup.repositories.map((repository) => (
                <div key={repository.id} className="mt-3 space-y-3">
                  <div>
                    <p className="text-xs font-medium">
                      {t('nativeExportSetupDialog.freshClone')} {repository.id}
                    </p>
                    <CommandBlock
                      label={t('nativeExportSetupDialog.copyFreshCloneCommandForId', {
                        id: repository.id,
                      })}
                    >
                      {`git clone --branch ${shellQuote(repository.branch)} -- ${shellQuote(repository.url)} ${shellQuote(`./${repository.directory}`)}`}
                    </CommandBlock>
                  </div>
                  <div>
                    <p className="text-xs font-medium">
                      {t('nativeExportSetupDialog.existingClone')} {repository.id}
                    </p>
                    <CommandBlock
                      label={t('nativeExportSetupDialog.copyExistingCloneCommandsForId', {
                        id: repository.id,
                      })}
                    >
                      {[
                        `git -C ${shellQuote(`./${repository.directory}`)} fetch origin`,
                        `git -C ${shellQuote(`./${repository.directory}`)} switch ${shellQuote(repository.branch)}`,
                        `git -C ${shellQuote(`./${repository.directory}`)} pull --ff-only`,
                      ].join('\n')}
                    </CommandBlock>
                  </div>
                </div>
              ))}
              <p className="mt-2 text-xs text-muted-foreground">
                {t('nativeExportSetupDialog.keepTheseRepositoriesAsImmediateChildrenOf')}{' '}
                <code>aidlc/</code> {t('nativeExportSetupDialog.andTheHarnessDirectory')}
              </p>
            </li>
            <li>
              {t('nativeExportSetupDialog.startTheSelectedHarness')}
              {launchCommand ? (
                <CommandBlock label={t('nativeExportSetupDialog.copyHarnessCommand')}>
                  {launchCommand}
                </CommandBlock>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('nativeExportSetupDialog.openThisDirectoryInKiroIDE')}
                </p>
              )}
            </li>
            <li>
              {t('nativeExportSetupDialog.thenRunInsideTheAgentSession')}
              <CommandBlock label={t('nativeExportSetupDialog.copyAIDLCCommand')}>
                {constructionContinueCommand ?? ''}
              </CommandBlock>
            </li>
          </ol>
        )}

        {showSetup && setup?.mode === 'manual-clone' && (
          <ol className="list-decimal space-y-4 pl-5 text-sm">
            <li>
              {t('nativeExportSetupDialog.retrieveTheSourceRepositoryAndItsIntent')}
              {setup.repositories.map((repository) => (
                <div key={repository.id} className="mt-3 space-y-3">
                  <div>
                    <p className="text-xs font-medium">
                      {t('nativeExportSetupDialog.freshClone2')}
                    </p>
                    <CommandBlock
                      label={t('nativeExportSetupDialog.copyFreshCloneCommandsForId', {
                        id: repository.id,
                      })}
                    >
                      {[
                        `git clone --branch ${shellQuote(repository.branch)} -- ${shellQuote(repository.url)} ${shellQuote(`./${repository.directory}`)}`,
                        `cd ${shellQuote(`./${repository.directory}`)}`,
                      ].join('\n')}
                    </CommandBlock>
                  </div>
                  <div>
                    <p className="text-xs font-medium">
                      {t('nativeExportSetupDialog.existingClone2')}
                    </p>
                    <CommandBlock
                      label={t('nativeExportSetupDialog.copyExistingCloneCommandsForId', {
                        id: repository.id,
                      })}
                    >
                      {[
                        `cd ${shellQuote(`/path/to/${repository.directory}`)}`,
                        'git fetch origin',
                        `git switch ${shellQuote(repository.branch)}`,
                        'git pull --ff-only',
                      ].join('\n')}
                    </CommandBlock>
                  </div>
                </div>
              ))}
            </li>
            <li>
              {t('nativeExportSetupDialog.fromTheRepositoryRootExtractTheDownloaded')}
              <CommandBlock label={t('nativeExportSetupDialog.copyExtractionCommand')}>
                {`unzip ${downloadedZip} -d .`}
              </CommandBlock>
            </li>
            <li>
              {t('nativeExportSetupDialog.startTheSelectedHarness')}
              {launchCommand ? (
                <CommandBlock label={t('nativeExportSetupDialog.copyHarnessCommand')}>
                  {launchCommand}
                </CommandBlock>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('nativeExportSetupDialog.openThisDirectoryInKiroIDE')}
                </p>
              )}
            </li>
            <li>
              {t('nativeExportSetupDialog.thenRunInsideTheAgentSession')}
              <CommandBlock label={t('nativeExportSetupDialog.copyAIDLCCommand')}>
                {constructionContinueCommand ?? ''}
              </CommandBlock>
            </li>
          </ol>
        )}

        {showSetup && setup?.mode === 'extract-only' && (
          <ol className="list-decimal space-y-4 pl-5 text-sm">
            <li>
              {t('nativeExportSetupDialog.createAProjectDirectoryAndExtractThe')}
              <CommandBlock label={t('nativeExportSetupDialog.copyExtractionCommands')}>
                {extractCommands}
              </CommandBlock>
            </li>
            <li>{t('nativeExportSetupDialog.openTheExtractedWorkspaceDirectoryInYour')}</li>
            <li>
              {t('nativeExportSetupDialog.startTheSelectedHarness')}
              {launchCommand ? (
                <CommandBlock label={t('nativeExportSetupDialog.copyHarnessCommand')}>
                  {launchCommand}
                </CommandBlock>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('nativeExportSetupDialog.openThisDirectoryInKiroIDE')}
                </p>
              )}
            </li>
            <li>
              {t('nativeExportSetupDialog.thenRunInsideTheAgentSession')}
              <CommandBlock label={t('nativeExportSetupDialog.copyAIDLCCommand')}>
                {constructionContinueCommand ?? ''}
              </CommandBlock>
            </li>
          </ol>
        )}

        <AlertDialogFooter>
          <AlertDialogAction onClick={onClose}>{t('artifactContentEditor.done')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
