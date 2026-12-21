import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { environmentsService, type ManagedEnvironment } from '@/services/environments';
import { workflowsService, type WorkflowSummary } from '@/services/workflows';

export function SpaceWorkflowSettings({
  workflowId,
  onWorkflowChange,
  environmentId,
  onEnvironmentChange,
  disabled,
}: {
  workflowId: string;
  onWorkflowChange: (value: string) => void;
  environmentId: string;
  onEnvironmentChange: (value: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [environments, setEnvironments] = useState<ManagedEnvironment[]>([]);
  const [defaultId, setDefaultId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [workflowError, setWorkflowError] = useState(false);
  const [environmentError, setEnvironmentError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setWorkflowError(false);
    setEnvironmentError(false);
    Promise.allSettled([
      workflowsService.list(),
      environmentsService.list(true),
      environmentsService.getDefault(),
    ]).then(([workflowResult, environmentResult, defaultResult]) => {
      if (cancelled) return;
      if (workflowResult.status === 'fulfilled') {
        setWorkflows(workflowResult.value.workflows);
      } else {
        setWorkflowError(true);
      }
      if (environmentResult.status === 'fulfilled') {
        setEnvironments(environmentResult.value);
      } else {
        setEnvironmentError(true);
      }
      if (defaultResult.status === 'fulfilled') setDefaultId(defaultResult.value.environmentId);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  useEffect(() => {
    if (workflowId) return;
    const preferred =
      workflows.find((workflow) => workflow.workflowId === 'aidlc-v2') ?? workflows[0];
    if (preferred) onWorkflowChange(preferred.workflowId);
  }, [workflows, workflowId, onWorkflowChange]);

  const defaultEnvironment = environments.find(
    (environment) => environment.environmentId === defaultId,
  );
  const defaultName =
    defaultEnvironment?.name ?? (defaultId === 'standard' ? t('wizard.standard') : undefined);
  const selectedEnvironment = environments.find(
    (environment) => environment.environmentId === environmentId,
  );

  return (
    <section
      aria-labelledby="workflow-settings-heading"
      className="space-y-4 rounded-md border bg-card p-4"
    >
      <h3 id="workflow-settings-heading" className="text-sm font-medium">
        {t('wizard.settings')}
      </h3>
      <div className="space-y-1.5">
        <Label htmlFor="space-workflow">{t('space.workflow')}</Label>
        <p className="text-xs text-muted-foreground">{t('wizard.workflowHint')}</p>
        <Select value={workflowId} onValueChange={onWorkflowChange} disabled={disabled || loading}>
          <SelectTrigger id="space-workflow" aria-required="true">
            <SelectValue
              placeholder={loading ? t('wizard.loadingOption') : t('wizard.selectWorkflow')}
            />
          </SelectTrigger>
          <SelectContent>
            {workflows.map((workflow) => (
              <SelectItem key={workflow.workflowId} value={workflow.workflowId}>
                {workflow.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {!loading && !workflowError && workflows.length === 0 && (
          <p className="text-xs text-muted-foreground">{t('wizard.noWorkflows')}</p>
        )}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="space-environment">{t('wizard.environment')}</Label>
        <p className="text-xs text-muted-foreground">{t('wizard.environmentHint')}</p>
        <Select
          value={!environmentId || environmentId === defaultId ? '_default' : environmentId}
          onValueChange={(value) => onEnvironmentChange(value === '_default' ? '' : value)}
          disabled={disabled || loading}
        >
          <SelectTrigger id="space-environment">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="_default">
              {defaultName ? t('wizard.defaultName', { defaultName }) : t('wizard.default')}
            </SelectItem>
            {environments
              .filter((environment) => environment.environmentId !== defaultId)
              .map((environment) => (
                <SelectItem key={environment.environmentId} value={environment.environmentId}>
                  {environment.name}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
        {selectedEnvironment?.description && (
          <p className="text-xs text-muted-foreground">{selectedEnvironment.description}</p>
        )}
      </div>
      {(workflowError || environmentError) && (
        <Alert
          live
          tone={workflowError ? 'danger' : 'warning'}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || loading}
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          }
        >
          {workflowError && t('wizard.workflowsError')}{' '}
          {environmentError && t('wizard.environmentError')}
        </Alert>
      )}
    </section>
  );
}
