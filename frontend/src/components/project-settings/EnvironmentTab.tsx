import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Boxes, Check, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { ComputeBadge } from '@/components/admin/tabs/environment-builder/ComputeSelector';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { SettingsCard } from '@/components/settings/SettingsCard';
import {
  environmentsService,
  type EnvironmentDetail,
  type ManagedEnvironment,
  type ProjectEnvironmentAssignment,
} from '@/services/environments';
import { projectsService, type Project } from '@/services/projects';

interface Props {
  project: Project;
  canEdit: boolean;
  onProjectUpdated: (updates: Partial<Project>) => void;
}

const includedTools = (detail: EnvironmentDetail | null) => {
  const recipe = detail?.publishedRevision?.flattenedRecipe;
  if (!recipe) return [];
  if (recipe.schemaVersion === 2) {
    return [
      { name: 'node', version: 'protected' },
      { name: 'python', version: 'protected' },
      ...(recipe.resolvedTools ?? recipe.tools).map((tool) => ({
        name: tool.toolId,
        version: tool.version,
      })),
    ];
  }
  return [...Object.entries(recipe.tools), ...Object.entries(recipe.buildTools)].map(
    ([name, spec]) => ({ name, version: spec.version }),
  );
};

const compatibilityWarnings = (project: Project, detail: EnvironmentDetail | null) => {
  const recipe = detail?.publishedRevision?.flattenedRecipe;
  if (!recipe) return [];
  const available =
    recipe.schemaVersion === 2
      ? new Set([
          'node',
          'python',
          ...(recipe.resolvedTools ?? recipe.tools).map((tool) => tool.toolId),
        ])
      : new Set([...Object.keys(recipe.tools), ...Object.keys(recipe.buildTools)]);
  const stacks = (project.repos ?? [])
    .map((repo) => repo.detectedStack ?? '')
    .join(' ')
    .toLowerCase();
  const requirements: [RegExp, string, string][] = [
    [/\b(node|javascript|typescript|react|vue|angular)\b/, 'node', 'Node.js'],
    [/\bpython\b/, 'python', 'Python'],
    [/\b(java|kotlin|spring)\b/, 'java', 'Java'],
    [/\bmaven\b/, 'maven', 'Maven'],
    [/\bgradle\b/, 'gradle', 'Gradle'],
    [/\bgolang\b|\bgo\b/, 'go', 'Go'],
    [/\brust\b|\bcargo\b/, 'rust', 'Rust'],
    [/(?:\.net\b|\bdotnet\b|\bcsharp\b|\basp\.net\b)/, 'dotnet-sdk', '.NET'],
  ];
  return requirements
    .filter(([pattern, tool]) => pattern.test(stacks) && !available.has(tool))
    .map(([, , label]) => uiI18n.t('environmentTab.labelIsDetectedInARepositoryBut', { label }));
};

export function EnvironmentTab({ project, canEdit, onProjectUpdated }: Props) {
  const { t } = useTranslation();
  const [environments, setEnvironments] = useState<ManagedEnvironment[]>([]);
  const [assignment, setAssignment] = useState<ProjectEnvironmentAssignment | null>(null);
  const [selectedId, setSelectedId] = useState(project.environmentId ?? 'standard');
  const [detail, setDetail] = useState<EnvironmentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      environmentsService.list(true),
      // A failed assignment read (a backend from before the unavailable
      // marker answers 409 for a retired assignment) must not take the
      // published list down with it — the user needs it to recover.
      projectsService.getEnvironment(project.id).catch(() => null),
    ])
      .then(([available, current]) => {
        if (!active) return;
        setEnvironments(available);
        const resolved = current ?? {
          environmentId: project.environmentId ?? 'standard',
          environment: null,
          revision: null,
        };
        setAssignment(resolved);
        // A retired assignment is absent from the published list; leave the
        // selection empty so replacing it is a deliberate choice.
        setSelectedId(resolved.environment ? resolved.environmentId || 'standard' : '');
      })
      .catch((err) => {
        if (active)
          setError(
            err instanceof Error
              ? err.message
              : uiI18n.t('environmentRegistry.failedToLoadEnvironments'),
          );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [project.id, project.environmentId]);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    setDetailLoading(true);
    environmentsService
      .get(selectedId)
      .then((value) => {
        if (active) setDetail(value);
      })
      .catch((err) => {
        if (active)
          setError(
            err instanceof Error
              ? err.message
              : uiI18n.t('environmentRegistry.failedToLoadEnvironment'),
          );
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedId]);

  const tools = useMemo(() => includedTools(detail), [detail]);
  const warnings = useMemo(() => compatibilityWarnings(project, detail), [project, detail]);
  const assignmentUnavailable = !loading && assignment !== null && !assignment.environment;
  const changed = selectedId !== (assignment?.environmentId ?? project.environmentId ?? 'standard');

  const save = async () => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const next = await projectsService.assignEnvironment(project.id, selectedId);
      setAssignment(next);
      onProjectUpdated({ environmentId: next.environmentId });
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('environmentTab.failedToAssignEnvironment'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCard
      icon={<Boxes />}
      title={t('wizard.environment')}
      badge={
        assignment?.revision ? (
          <Badge variant="outline" className="font-mono text-[10px]">
            {assignment.revision.revisionId}
          </Badge>
        ) : null
      }
      description={t('environmentTab.publishedToolchainUsedByNewlyCreatedIntents')}
    >
      {loading ? (
        <div className="space-y-3">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : (
        <div className="space-y-4">
          {assignmentUnavailable && (
            <p className="flex items-start gap-1.5 border-l-2 border-amber-500/60 pl-3 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {t('environmentTab.theAssignedEnvironmentIsNoLongerAvailable')}
            </p>
          )}
          <Select value={selectedId} onValueChange={setSelectedId} disabled={!canEdit || saving}>
            <SelectTrigger aria-label={t('wizard.environment')} className="h-9">
              <SelectValue placeholder={t('environmentTab.selectAnEnvironment')} />
            </SelectTrigger>
            <SelectContent>
              {environments.map((environment) => (
                <SelectItem key={environment.environmentId} value={environment.environmentId}>
                  <span className="flex items-center gap-2">
                    <span>{environment.name}</span>
                    <ComputeBadge compute={environment.compute} />
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {detailLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : detail?.publishedRevision ? (
            <div className="space-y-3 border-t pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium">{detail.environment.name}</span>
                <ComputeBadge compute={detail.environment.compute} />
                <Badge variant="secondary" className="text-[10px]">
                  {t('environmentTab.compatibility')}{' '}
                  {detail.publishedRevision.runtimeCompatibilityVersion}
                </Badge>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {tools.map((tool) => (
                  <Badge key={tool.name} variant="outline" className="font-mono text-[10px]">
                    {tool.name} {tool.version}
                  </Badge>
                ))}
              </div>
              <dl className="grid gap-2 text-[11px] sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">
                    {t('environmentRevisionWorkspace.revision')}
                  </dt>
                  <dd className="break-all font-mono">{detail.publishedRevision.revisionId}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('environmentTab.imageDigest')}</dt>
                  <dd
                    className="truncate font-mono"
                    title={detail.publishedRevision.imageDigest ?? ''}
                  >
                    {detail.publishedRevision.imageDigest ?? t('aidlcReleasesTab.unavailable')}
                  </dd>
                </div>
              </dl>
            </div>
          ) : null}

          {warnings.length > 0 && (
            <div className="space-y-1.5 border-l-2 border-amber-500/60 pl-3">
              {warnings.map((warning) => (
                <p
                  key={warning}
                  className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  {warning}
                </p>
              ))}
            </div>
          )}

          {error && <p className="text-xs text-destructive">{error}</p>}

          {canEdit && (
            <Button
              size="sm"
              onClick={save}
              disabled={!changed || !selectedId || saving}
              className="gap-1.5"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : saved ? (
                <Check className="h-3.5 w-3.5" />
              ) : null}
              {saving
                ? t('environmentTab.saving')
                : saved
                  ? t('keys.saved')
                  : t('environmentTab.assignEnvironment')}
            </Button>
          )}
        </div>
      )}
    </SettingsCard>
  );
}
