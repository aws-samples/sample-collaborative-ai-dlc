import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { CheckCircle2, Copy, Download, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { AgentAuthSetupProps } from '../contract';
import {
  generateBedrockIamSetup,
  getBedrockIamDefaults,
  parseBedrockIamConfig,
  verifyBedrockIam,
  type BedrockIamSetup,
} from './api';

const download = (name: string, content: string) => {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
};

// The shell previews the submitted configuration as a reviewed draft. A refused
// draft rejects onSubmit, so the error shows here and the wizard stays open.
export function BedrockIamWizard({
  projectId,
  initial: served,
  onClose,
  onSubmit,
}: AgentAuthSetupProps) {
  const { t } = useTranslation();
  const initial = parseBedrockIamConfig(served);
  const [step, setStep] = useState(0);
  const [brokerRoleArn, setBrokerRoleArn] = useState('');
  const [accountId, setAccountId] = useState(initial?.roleArn.split(':')[4] ?? '');
  const [roleName, setRoleName] = useState(
    initial?.roleArn.split(':role/')[1] ??
      `CollaborativeBedrock-${projectId ? projectId.slice(0, 12) : uiI18n.t('toolsRegistry.platform')}`,
  );
  const [region, setRegion] = useState(initial?.region ?? '');
  const [externalId, setExternalId] = useState(initial?.externalId ?? '');
  const [existingRole, setExistingRole] = useState(Boolean(initial));
  const [setup, setSetup] = useState<BedrockIamSetup | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(false);
  const [modelCount, setModelCount] = useState(0);
  const [copied, setCopied] = useState('');
  const [showPermissionHelp, setShowPermissionHelp] = useState(false);

  useEffect(() => {
    let active = true;
    getBedrockIamDefaults(projectId)
      .then((defaults) => {
        if (!active) return;
        if (!defaults.brokerRoleArn)
          throw new Error(uiI18n.t('bedrockIamWizard.theDeploymentNeedsTheIAMSetupUpdate'));
        setBrokerRoleArn(defaults.brokerRoleArn);
        setAccountId((current) => current || defaults.brokerRoleArn.split(':')[4]);
        setRegion((current) => current || defaults.region);
      })
      .catch((reason) => {
        if (active)
          setError(
            reason instanceof Error
              ? reason.message
              : uiI18n.t('bedrockIamWizard.couldNotLoadSetupDetails'),
          );
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t('bedrockIamWizard.setupFailedTryAgain'),
      );
    } finally {
      setBusy(false);
    }
  };

  const prepareConnection = () =>
    run(async () => {
      const config = {
        roleArn: `arn:${brokerRoleArn.split(':')[1]}:iam::${accountId.trim()}:role/${roleName.trim()}`,
        region: region.trim(),
        ...(externalId.trim() ? { externalId: externalId.trim() } : {}),
      };
      const result = await generateBedrockIamSetup(config, projectId);
      setSetup(result);
      setVerified(false);
      setShowPermissionHelp(false);
      setStep(existingRole ? 2 : 1);
    });

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
    } catch {
      setError(t('bedrockIamWizard.copyFailedYouCanDownloadTheFile'));
    }
  };

  const codePanel = (title: string, filename: string, content: string) => (
    <section className="min-w-0 space-y-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">{title}</p>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="outline"
            aria-label={`${copied === filename ? t('codeCommitSourceControlCard.copied') : t('agentSandboxingCard.copy')} ${title}`}
            onClick={() => copy(filename, content)}
          >
            <Copy className="mr-1 h-3 w-3" />
            {copied === filename
              ? t('codeCommitSourceControlCard.copied')
              : t('agentSandboxingCard.copy')}
            <span className="sr-only"> {title}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            aria-label={t('bedrockIamWizard.downloadTitle', { title })}
            onClick={() => download(filename, content)}
          >
            <Download className="mr-1 h-3 w-3" />
            {t('discussionAttachmentCards.download')}
            <span className="sr-only"> {title}</span>
          </Button>
        </div>
      </div>
      <pre className="max-h-44 overflow-auto rounded bg-muted p-3 text-xs">{content}</pre>
    </section>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {projectId
              ? t('bedrockIamWizard.setUpSpaceIAM')
              : t('bedrockIamWizard.setUpBedrockIAM')}
          </DialogTitle>
          <DialogDescription>
            {t('bedrockIamWizard.connectAnAWSRoleForClaudeCode')}
          </DialogDescription>
        </DialogHeader>
        <ol
          className="flex flex-wrap gap-3 text-xs"
          aria-label={t('bedrockIamWizard.setupProgress')}
        >
          {[
            { id: 0, label: t('aidlcSourceCard.connection') },
            ...(!existingRole ? [{ id: 1, label: t('bedrockIamWizard.awsSetup') }] : []),
            { id: 2, label: t('bedrockIamWizard.testAndReview') },
          ].map(({ id, label }, index) => (
            <li
              key={id}
              aria-current={step === id ? 'step' : undefined}
              className={step === id ? 'font-semibold text-foreground' : 'text-muted-foreground'}
            >
              {index + 1}. {label}
            </li>
          ))}
        </ol>
        {step === 0 && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {t('bedrockIamWizard.useThisApplicationSAWSAccountOr')}
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1 text-sm">
                {t('bedrockIamWizard.inferenceAWSAccount')}
                <Input
                  value={accountId}
                  onChange={(event) => setAccountId(event.target.value)}
                  placeholder="123456789012"
                  inputMode="numeric"
                  disabled={busy}
                />
              </label>
              <label className="space-y-1 text-sm">
                {t('bedrockIamWizard.bedrockRegion')}
                <Input
                  value={region}
                  onChange={(event) => setRegion(event.target.value)}
                  placeholder="eu-west-1"
                  disabled={busy}
                />
              </label>
            </div>
            <label className="block space-y-1 text-sm">
              {t('bedrockIamWizard.inferenceRoleNameOrPath')}
              <Input
                value={roleName}
                onChange={(event) => setRoleName(event.target.value)}
                disabled={busy}
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={existingRole}
                onChange={(event) => setExistingRole(event.target.checked)}
                disabled={busy}
              />
              {t('bedrockIamWizard.iAlreadyHaveAnInferenceRole')}
            </label>
            {existingRole && (
              <p className="text-sm text-muted-foreground">
                {t('bedrockIamWizard.nextTestTheRoleSExistingAccess')}
              </p>
            )}
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">
                {t('bedrockIamWizard.externalIDOptional')}
              </summary>
              <label className="mt-3 block space-y-1">
                {t('bedrockIamWizard.externalIDRequiredByYourAWSAdministrator')}
                <Input
                  value={externalId}
                  onChange={(event) => setExternalId(event.target.value)}
                  disabled={busy}
                />
              </label>
            </details>
          </div>
        )}
        {step === 1 && setup && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {t('bedrockIamWizard.openAWSCloudShellInTheIndicatedAccount')}
            </p>
            {codePanel(
              uiI18n.t('bedrockIamWizard.text1InferenceAccountInferenceAccountId', {
                inferenceAccountId: setup.inferenceAccountId,
              }),
              'bedrock-inference-setup.sh',
              setup.inferenceCommands,
            )}
            {codePanel(
              uiI18n.t('bedrockIamWizard.text2ApplicationAccountApplicationAccountId', {
                applicationAccountId: setup.applicationAccountId,
              }),
              'bedrock-application-setup.sh',
              setup.applicationCommands,
            )}
            <details>
              <summary className="cursor-pointer text-sm font-medium">
                {t('bedrockIamWizard.roleAndTrustPolicies')}
              </summary>
              <div className="mt-3 space-y-3">
                {codePanel(
                  t('bedrockIamWizard.inferenceRoleTrustPolicy'),
                  'bedrock-trust-policy.json',
                  JSON.stringify(setup.trustPolicy, null, 2),
                )}
                {codePanel(
                  t('bedrockIamWizard.inferencePermissions'),
                  'bedrock-inference-policy.json',
                  JSON.stringify(setup.inferencePolicy, null, 2),
                )}
                {codePanel(
                  t('bedrockIamWizard.credentialBrokerPermission'),
                  'bedrock-assume-role-policy.json',
                  JSON.stringify(setup.assumeRolePolicy, null, 2),
                )}
              </div>
            </details>
          </div>
        )}
        {step === 2 && setup && (
          <div className="space-y-4">
            {existingRole && (
              <p className="text-sm text-muted-foreground">
                {t('bedrockIamWizard.testYourExistingRoleFirstIfIt')}
              </p>
            )}
            <div className="rounded-md border p-4 text-sm">
              <p className="break-all font-medium">{setup.config.roleArn}</p>
              <p className="mt-1 text-muted-foreground">
                {t('bedrockIamWizard.bedrockRegion2')} {setup.config.region}
              </p>
            </div>
            <p className="text-sm text-muted-foreground">
              {t('bedrockIamWizard.testThatTheCredentialBrokerCanAssume')}
            </p>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setVerified(false);
                  const result = await verifyBedrockIam(setup.config, projectId);
                  if (!result.verified) {
                    setShowPermissionHelp(true);
                    throw new Error(
                      result.error || t('bedrockIamWizard.theConnectionCouldNotBeVerified'),
                    );
                  }
                  setModelCount(result.models?.length ?? 0);
                  setShowPermissionHelp(false);
                  setVerified(true);
                })
              }
            >
              {t('bedrockIamWizard.testConnection')}
            </Button>
            {error && (
              <p role="alert" className="break-words text-sm text-destructive">
                {error}
              </p>
            )}
            {verified && (
              <p role="status" className="flex items-start gap-2 text-sm text-emerald-600">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                {t('bedrockIamWizard.roleConnected')} {modelCount}{' '}
                {t('bedrockIamWizard.claudeInferenceProfilesFoundModelInvocationPermissions')}
              </p>
            )}
            {existingRole && (
              <div className="space-y-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={showPermissionHelp}
                  aria-controls="existing-role-permission-help"
                  onClick={() => setShowPermissionHelp((current) => !current)}
                >
                  {showPermissionHelp
                    ? t('bedrockIamWizard.hideRoleReuseSetup')
                    : t('bedrockIamWizard.connectThisDeploymentToTheRole')}
                </Button>
                {showPermissionHelp && (
                  <section
                    id="existing-role-permission-help"
                    aria-label={t('bedrockIamWizard.existingRolePermissionHelp')}
                    className="space-y-3 rounded-md border p-4"
                  >
                    {setup.reuseCommands ? (
                      <>
                        <p className="text-sm text-muted-foreground">
                          {t('bedrockIamWizard.runThisInAWSCloudShellToAdd')} {setup.config.region}
                          {t('bedrockIamWizard.andCanBeRunAgain')}
                        </p>
                        <p className="break-all text-sm">
                          {t('bedrockIamWizard.thisDeploymentSCredentialBroker')}{' '}
                          {setup.brokerRoleArn}
                        </p>
                        {codePanel(
                          setup.applicationAccountId === setup.inferenceAccountId
                            ? t(
                                'bedrockIamWizard.connectThisDeploymentAWSAccountInferenceAccountId',
                                { inferenceAccountId: setup.inferenceAccountId },
                              )
                            : uiI18n.t(
                                'bedrockIamWizard.text1AddDeploymentAccessInferenceAccountInferenceAccountId',
                                { inferenceAccountId: setup.inferenceAccountId },
                              ),
                          'bedrock-reuse-role.sh',
                          setup.reuseCommands,
                        )}
                        {setup.applicationAccountId !== setup.inferenceAccountId &&
                          codePanel(
                            uiI18n.t(
                              'bedrockIamWizard.text2AllowRoleAccessApplicationAccountApplicationAccountId',
                              { applicationAccountId: setup.applicationAccountId },
                            ),
                            'bedrock-application-setup.sh',
                            setup.applicationCommands,
                          )}
                        <p className="text-sm">
                          {setup.applicationAccountId === setup.inferenceAccountId
                            ? t('bedrockIamWizard.thisCommandIncludesBothTheRoleTrust')
                            : t('bedrockIamWizard.runEachCommandInItsIndicatedAWS')}{' '}
                          {t('bedrockIamWizard.thenChooseTestConnectionAgain')}
                        </p>
                      </>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {t('bedrockIamWizard.deployTheBackendUpdateToGenerateRole')}
                      </p>
                    )}
                    <details>
                      <summary className="cursor-pointer text-sm font-medium">
                        {t('bedrockIamWizard.requiredPermissionsForThisDeployment')}
                      </summary>
                      <p className="my-3 text-sm text-muted-foreground">
                        {t('bedrockIamWizard.theseDescribeThisDeploymentSAccessAdd')}
                      </p>
                      <div className="space-y-3">
                        {codePanel(
                          t('bedrockIamWizard.requiredInferenceRoleTrust'),
                          'bedrock-trust-policy.json',
                          JSON.stringify(setup.trustPolicy, null, 2),
                        )}
                        {codePanel(
                          t('bedrockIamWizard.requiredInferencePermissions'),
                          'bedrock-inference-policy.json',
                          JSON.stringify(setup.inferencePolicy, null, 2),
                        )}
                        {codePanel(
                          t('bedrockIamWizard.requiredCredentialBrokerPermission'),
                          'bedrock-assume-role-policy.json',
                          JSON.stringify(setup.assumeRolePolicy, null, 2),
                        )}
                      </div>
                    </details>
                  </section>
                )}
              </div>
            )}
            <p className="rounded-md bg-muted p-3 text-sm">
              {projectId
                ? t('bedrockIamWizard.newRunsInThisSpaceWillUse')
                : t('bedrockIamWizard.newBedrockRunsWillUseIAMPersonal')}{' '}
              {t('bedrockIamWizard.chooseModelsAvailableInThisRegionIn')}
            </p>
          </div>
        )}
        {error && step !== 2 && (
          <p role="alert" className="break-words text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className="gap-2">
          {step > 0 && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setStep(existingRole ? 0 : step - 1)}
            >
              {t('common.back')}
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          {step === 0 && (
            <Button
              disabled={busy || !brokerRoleArn || !accountId || !region || !roleName}
              onClick={prepareConnection}
            >
              {existingRole
                ? t('bedrockIamWizard.continueToConnectionTest')
                : t('bedrockIamWizard.generateAWSSetup')}
            </Button>
          )}
          {step === 1 && (
            <Button disabled={busy} onClick={() => setStep(2)}>
              {t('bedrockIamWizard.continueToTest')}
            </Button>
          )}
          {step === 2 && setup && (
            <Button
              disabled={busy || !verified}
              onClick={() =>
                run(async () => {
                  await onSubmit(setup.config);
                  onClose();
                })
              }
            >
              {t('bedrockIamWizard.reviewConnectionChange')}
            </Button>
          )}
          {busy && (
            <Loader2
              className="h-4 w-4 animate-spin self-center"
              aria-label={t('intentOutcomeCallout.working')}
            />
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
