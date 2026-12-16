import { useEffect, useState } from 'react';
import { EnvironmentRegistriesLine } from '@/components/admin/package-registries/EnvironmentRegistriesLine';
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
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [environments, setEnvironments] = useState<ManagedEnvironment[]>([]);
  const [defaultId, setDefaultId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [workflowError, setWorkflowError] = useState<string>();
  const [environmentError, setEnvironmentError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setWorkflowError(undefined);
    setEnvironmentError(undefined);
    Promise.allSettled([
      workflowsService.list(),
      environmentsService.list(true),
      environmentsService.getDefault(),
    ]).then(([workflowResult, environmentResult, defaultResult]) => {
      if (cancelled) return;
      if (workflowResult.status === 'fulfilled') {
        setWorkflows(workflowResult.value.workflows);
      } else {
        setWorkflowError('Could not load workflows.');
      }
      if (environmentResult.status === 'fulfilled') {
        setEnvironments(environmentResult.value);
      } else {
        setEnvironmentError(
          'Could not load environments. You can retry or use the platform default.',
        );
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
    defaultEnvironment?.name ?? (defaultId === 'standard' ? 'Standard' : undefined);
  const selectedEnvironment = environments.find(
    (environment) => environment.environmentId === environmentId,
  );

  return (
    <section
      aria-labelledby="workflow-settings-heading"
      className="space-y-4 rounded-md border bg-card p-4"
    >
      <h3 id="workflow-settings-heading" className="text-sm font-medium">
        Workflow settings
      </h3>
      <div className="space-y-1.5">
        <Label htmlFor="space-workflow">Workflow</Label>
        <p className="text-xs text-muted-foreground">
          The method intents in this space follow. Choose the scope when creating an intent.
        </p>
        <Select value={workflowId} onValueChange={onWorkflowChange} disabled={disabled || loading}>
          <SelectTrigger id="space-workflow" aria-required="true">
            <SelectValue placeholder={loading ? 'Loading…' : 'Select a workflow'} />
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
          <p className="text-xs text-muted-foreground">
            No workflows are available. Ask a platform admin to publish one.
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="space-environment">Environment</Label>
        <p className="text-xs text-muted-foreground">
          The published toolchain used by new intents. You can change it later in space settings.
        </p>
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
              {defaultName ? `${defaultName} (default)` : 'Platform default'}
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
        <EnvironmentRegistriesLine environmentId={environmentId || defaultId} />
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
              Retry
            </Button>
          }
        >
          {workflowError} {environmentError}
        </Alert>
      )}
    </section>
  );
}
