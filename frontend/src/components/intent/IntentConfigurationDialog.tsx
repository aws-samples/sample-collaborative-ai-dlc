import { statusLabel } from '@/lib/statusModel';
import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import {
  Boxes,
  Check,
  CirclePause,
  ExternalLink,
  GitBranch,
  LoaderCircle,
  Paperclip,
  Workflow,
  XCircle,
} from 'lucide-react';
import { useIntent } from '@/contexts/IntentContext';
import { isNativeIntent } from '@/lib/nativeIntent';
import { releaseVersionLabel } from '@/services/aidlcReleases';
import { AGENT_CLI_METADATA, AGENT_CREDENTIAL_SOURCE_LABELS } from '@/lib/agentCli';
import { formatBytes } from '@/lib/format';
import { getIntentStageSelection } from '@/lib/intentStageSelection';
import { getTrackerProvider } from '@/lib/trackerProviders';
import { formatTrackerSourceLabel } from '@/lib/trackerSourceLabel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/key-value-list';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

// What a workflow adds to the configuration of an intent: its scope, and how
// many of its stages are selected. A native intent has neither.
function WorkflowSelection({
  scope,
  selection,
  onReshape,
}: {
  scope: string | null;
  selection: { selected: unknown[]; available: unknown[] } | null;
  onReshape?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Definition
        label={t('intentConfigurationDialog.scope')}
        value={scope ?? t('intentConfigurationDialog.default')}
      />
      <div className="min-w-0 space-y-1">
        <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
          {t('intentConfigurationDialog.selectedStages')}
        </dt>
        <dd className="flex items-center gap-2">
          <span className="text-sm font-medium">
            {selection
              ? uiI18n.t('intentConfigurationDialog.lengthOfLengthNext', {
                  length: selection.selected.length,
                  lengthNext: selection.available.length,
                })
              : t('aidlcReleasesTab.unavailable')}
          </span>
          {onReshape && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              onClick={onReshape}
            >
              <GitBranch className="h-3.5 w-3.5" />
              {t('intentConfigurationDialog.reshape')}
            </Button>
          )}
        </dd>
      </div>
    </>
  );
}

interface IntentConfigurationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenReshape?: () => void;
}

function trackerProviderId(provider: string) {
  if (provider === 'github') return 'github-issues';
  if (provider === 'gitlab') return 'gitlab-issues';
  if (provider === 'bitbucket') return 'bitbucket-issues';
  return provider;
}

function Definition({
  label,
  value,
  code = false,
  wide = false,
  secondaryValue,
}: {
  label: string;
  value: string;
  code?: boolean;
  wide?: boolean;
  secondaryValue?: string;
}) {
  return (
    <div className={cn('min-w-0 space-y-1', wide && 'sm:col-span-2')}>
      <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className={cn('break-words text-sm font-medium', code && 'break-all font-mono text-xs')}>
        <span className="block">{value}</span>
        {secondaryValue && (
          <span className="mt-1 block break-all font-mono text-xs font-normal text-muted-foreground">
            {secondaryValue}
          </span>
        )}
      </dd>
    </div>
  );
}

export function IntentConfigurationDialog({
  open,
  onOpenChange,
  onOpenReshape,
}: IntentConfigurationDialogProps) {
  const { t } = useTranslation();
  const { detail, compiled, initializationPhasePaths } = useIntent();
  if (!detail) return null;

  const intent = detail.intent;
  const release = intent.methodologyRelease;
  // A native intent has no workflow, scope or stage selection to report.
  const native = isNativeIntent(intent);
  const workflowLabel = native ? t('work.native') : intent.workflowId;
  const executionLabel = release
    ? `AI-DLC ${releaseVersionLabel({ ...release, upstreamVersion: release.upstreamVersion ?? null })}`
    : workflowLabel;
  const environment = intent.environment;
  const selection = compiled
    ? getIntentStageSelection(intent, compiled, initializationPhasePaths)
    : null;
  const verification =
    typeof environment?.verification?.status === 'string'
      ? environment.verification.status
      : 'UNKNOWN';
  const intentModel =
    intent.agentCli && intent.cliModels ? intent.cliModels[intent.agentCli] : undefined;
  const sourceProvider = intent.source
    ? getTrackerProvider(trackerProviderId(intent.source.provider))
    : null;
  const sourceLabel = intent.source
    ? formatTrackerSourceLabel({
        provider: intent.source.provider,
        resourceId: intent.source.resourceId,
        entityType: intent.source.resourceType,
      })
    : null;
  const waiting = intent.status === 'WAITING';
  const running = intent.status === 'RUNNING' || intent.status === 'CREATED';
  const succeeded = intent.status === 'SUCCEEDED';
  const failed = intent.status === 'FAILED';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] gap-0 overflow-y-auto p-0 sm:max-w-4xl">
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>{t('intent.configuration')}</DialogTitle>
          <DialogDescription>
            {t('intentConfigurationDialog.configurationCapturedWhenThisIntentStarted')}
          </DialogDescription>
        </DialogHeader>

        <div className="divide-y">
          {intent.source && (
            <section className="px-6 py-4" aria-label={t('toolsRegistry.source')}>
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-semibold">
                    {sourceProvider?.icon({ className: 'h-4 w-4 shrink-0' })}
                    <span>
                      {t('intentConfigurationDialog.source')} {sourceLabel}
                    </span>
                  </p>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {intent.title || sourceProvider?.displayName || intent.source.provider}
                  </p>
                </div>
                {intent.source.resourceUrl && (
                  <Button variant="outline" size="sm" className="shrink-0 gap-1.5" asChild>
                    <a href={intent.source.resourceUrl} target="_blank" rel="noopener noreferrer">
                      {t('common.open')}
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </Button>
                )}
              </div>
            </section>
          )}

          <section className="px-6 py-5" aria-label={t('intentConfigurationDialog.initialPrompt')}>
            <div className="relative">
              <h3 className="pr-24 text-xs text-muted-foreground">
                {t('intentConfigurationDialog.initialPrompt')}
              </h3>
              {intent.prompt?.trim() ? (
                <>
                  <CopyButton
                    label={t('intentConfigurationDialog.initialPrompt')}
                    text={intent.prompt}
                    className="absolute right-0 top-0 m-0 bg-background"
                  />
                  <div className="mt-3 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-sm select-text">
                    {intent.prompt}
                  </div>
                </>
              ) : (
                <p className="mt-3 text-sm text-muted-foreground">
                  {t('intentConfigurationDialog.noInitialPromptRecorded')}
                </p>
              )}
            </div>
            {!!intent.attachments?.length && (
              <div className="mt-5">
                <h3 className="text-xs text-muted-foreground">
                  {t('intentConfigurationDialog.attachments')}
                </h3>
                <ul
                  className="mt-2 space-y-2"
                  aria-label={t('intentConfigurationDialog.attachments')}
                >
                  {intent.attachments.map((attachment) => (
                    <li key={attachment.attachmentId} className="flex items-start gap-2 text-sm">
                      <Paperclip
                        className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 break-all">
                        {attachment.filename}{' '}
                        <span className="whitespace-nowrap text-xs text-muted-foreground">
                          ({formatBytes(attachment.size)})
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="space-y-4 px-6 py-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                  <Workflow className="h-4 w-4" />
                  {t('navigation.execution')}{' '}
                  {executionLabel && (
                    <span className="font-normal text-muted-foreground">({executionLabel})</span>
                  )}
                </h3>
              </div>
              <Badge
                variant="outline"
                className={cn(
                  'shrink-0 gap-1.5 text-[10px]',
                  waiting && 'border-agent-waiting/30 bg-agent-waiting/10 text-agent-waiting',
                  running && 'border-agent-running/30 bg-agent-running/10 text-agent-running',
                  succeeded && 'border-agent-success/30 bg-agent-success/10 text-agent-success',
                  failed && 'border-destructive/30 bg-destructive/10 text-destructive',
                )}
              >
                {waiting && <CirclePause className="h-3 w-3" />}
                {running && <LoaderCircle className="h-3 w-3 animate-spin" />}
                {succeeded && <Check className="h-3 w-3" />}
                {failed && <XCircle className="h-3 w-3" />}
                {uiI18n.resolvedLanguage === 'ja'
                  ? statusLabel('intent', intent.status)
                  : intent.status}
              </Badge>
            </div>
            <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
              {native ? (
                <Definition
                  label={t('wizard.primaryRepo')}
                  value={intent.primaryRepo ?? t('intentConfigurationDialog.notRecorded')}
                />
              ) : (
                <WorkflowSelection
                  scope={intent.scope}
                  selection={selection}
                  onReshape={
                    onOpenReshape &&
                    (() => {
                      onOpenChange(false);
                      onOpenReshape();
                    })
                  }
                />
              )}
              <Definition
                label={t('settings.agent')}
                value={
                  intent.agentCli
                    ? AGENT_CLI_METADATA[intent.agentCli].label
                    : t('intentConfigurationDialog.default')
                }
                secondaryValue={intentModel ?? t('intentConfigurationDialog.cliDefault')}
              />
              <Definition
                label={t('intentConfigurationDialog.credentials')}
                value={
                  intent.credentialConnection
                    ? `${intent.credentialConnection.backend} · ${AGENT_CREDENTIAL_SOURCE_LABELS[intent.credentialConnection.source]} · ${intent.credentialConnection.mechanism}`
                    : intent.credentialSource
                      ? uiI18n.t('intentConfigurationDialog.valueKey', {
                          value: AGENT_CREDENTIAL_SOURCE_LABELS[intent.credentialSource],
                        })
                      : t('intentConfigurationDialog.selectedAtNextStart')
                }
                secondaryValue={
                  intent.credentialConnection
                    ? uiI18n.t(
                        'intentConfigurationDialog.pinnedForThisIntentValuePlatformChanges',
                        {
                          value:
                            intent.credentialConnection.policyRevision !== null
                              ? uiI18n.t('intentConfigurationDialog.atPolicyRevisionValue', {
                                  value: intent.credentialConnection.policyRevision,
                                })
                              : uiI18n.t('intentConfigurationDialog.usingTheLegacyKeyReference'),
                        },
                      )
                    : undefined
                }
              />
            </dl>
          </section>

          <section className="space-y-4 px-6 py-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="flex items-center gap-1.5 text-sm font-semibold">
                  <Boxes className="h-4 w-4" />
                  {t('wizard.environment')}
                </h3>
              </div>
              {environment && (
                <Badge
                  variant="outline"
                  className={cn(
                    'shrink-0 gap-1.5 font-mono text-[10px]',
                    verification === 'PASSED' &&
                      'border-agent-success/30 bg-agent-success/10 text-agent-success',
                  )}
                >
                  {verification === 'PASSED' && <Check className="h-3 w-3" />}
                  {verification}
                </Badge>
              )}
            </div>

            {environment ? (
              <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                <Definition label={t('composer.name')} value={environment.name} />
                <Definition
                  label={t('environmentRevisionWorkspace.revision')}
                  value={environment.revisionId}
                  code
                />
                <Definition
                  label={t('environmentRevisionWorkspace.image')}
                  value={environment.imageDigest ?? t('aidlcReleasesTab.unavailable')}
                  code
                  wide
                />
                <Definition
                  label={t('intentConfigurationDialog.endpoint')}
                  value={environment.runtimeEndpoint ?? t('intentConfigurationDialog.default')}
                  code
                />
                <Definition
                  label={t('settings.runtime')}
                  value={environment.runtimeVersion ?? t('space.legacy')}
                  code
                />
                <Definition
                  label={t('intentConfigurationDialog.compatibility')}
                  value={environment.compatibilityVersion}
                  code
                />
              </dl>
            ) : (
              <p className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">
                {t('intentConfigurationDialog.noEnvironmentSnapshotWasCapturedForThis')}
              </p>
            )}
          </section>
        </div>

        <DialogFooter className="border-t px-6 py-4">
          <DialogClose asChild>
            <Button variant="outline">{t('common.close')}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
