import { workflowStatusLabel } from '@/lib/displayNames';
import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  workflowsService,
  type WorkflowSummary,
  type CreateWorkflowInput,
} from '@/services/workflows';
import {
  aidlcReleasesService,
  releaseDisplayLabel,
  type ReleaseWorkflow,
} from '@/services/aidlcReleases';
import { ReleaseContentsDialog } from '@/components/releases/ReleaseContentsDialog';
import { DEFAULT_PHASE_NODES } from './composer/defaultPhases';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import { Plus, Trash2, Workflow as WorkflowIcon, Lock, Package } from 'lucide-react';

// kebab-case, matching the backend id rule.
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export default function WorkflowList() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const selectedLibraryRelease = searchParams.get('libraryRelease') || null;
  const libraryReleaseQuery = selectedLibraryRelease
    ? `?libraryRelease=${encodeURIComponent(selectedLibraryRelease)}`
    : '';
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<WorkflowSummary | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  // The stable release's workflow, when release pinning is on (issue #607):
  // what a new intent on the release's workflow runs, read-only.
  const [stableRelease, setStableRelease] = useState<{
    releaseId: string;
    label: string;
    workflow: ReleaseWorkflow;
  } | null>(null);
  const [contentsReleaseId, setContentsReleaseId] = useState<string | null>(null);
  const [selectedReleaseLabel, setSelectedReleaseLabel] = useState<string | null>(null);
  const [selectedReleaseError, setSelectedReleaseError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await workflowsService.list();
      setWorkflows(data.workflows);
    } catch (error) {
      console.error('Failed to load workflows:', error);
      setWorkflows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (selectedLibraryRelease) {
      let cancelled = false;
      setSelectedReleaseError(null);
      setSelectedReleaseLabel(null);
      void aidlcReleasesService
        .catalog(selectedLibraryRelease, ['stage'])
        .then((selected) => {
          if (!cancelled) setSelectedReleaseLabel(releaseDisplayLabel(selected.release));
        })
        .catch((error) => {
          if (!cancelled) {
            setSelectedReleaseError(
              error instanceof Error ? error.message : uiI18n.t('composer.versionError'),
            );
          }
        });
      return () => {
        cancelled = true;
      };
    }
    setSelectedReleaseError(null);
    setSelectedReleaseLabel(null);
    let cancelled = false;
    void aidlcReleasesService.stableCatalog(['stage']).then((stable) => {
      if (cancelled) return;
      setStableRelease(
        stable?.contents.workflow
          ? {
              releaseId: stable.releaseId,
              label: releaseDisplayLabel(stable.release),
              workflow: stable.contents.workflow,
            }
          : null,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [selectedLibraryRelease]);

  // A workflow created under a selected version is authored against it, so
  // every way to create one waits until that version has been read.
  const releaseReady = !selectedLibraryRelease || Boolean(selectedReleaseLabel);
  const openCreate = () => {
    if (releaseReady) setShowCreate(true);
  };

  const handleDeleteConfirm = async () => {
    if (!confirmDelete) return;
    setDeleting(confirmDelete.id);
    try {
      await workflowsService.delete(confirmDelete.id);
      setWorkflows(workflows.filter((w) => w.id !== confirmDelete.id));
    } catch (error) {
      console.error('Failed to delete workflow:', error);
    } finally {
      setDeleting(null);
      setConfirmDelete(null);
    }
  };

  return (
    <div className="h-full">
      <div>
        <div className="flex items-end justify-between mb-8">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
              <WorkflowIcon className="h-7 w-7 text-primary" />
            </div>
            <div>
              <h1 className="text-3xl font-bold tracking-tight">{t('navigation.workflows')}</h1>
              <p className="text-sm text-muted-foreground mt-0.5">{t('composer.description')}</p>
            </div>
          </div>
          <Button onClick={openCreate} className="gap-2" disabled={!releaseReady}>
            <Plus className="h-4 w-4" />
            {t('composer.new')}
          </Button>
        </div>

        {selectedReleaseError && (
          <p role="alert" className="mb-4 text-sm text-destructive">
            {t('composer.loadVersionError')} {selectedReleaseError}
          </p>
        )}
        {selectedLibraryRelease && selectedReleaseLabel && (
          <p role="status" className="mb-4 rounded-md border bg-muted px-3 py-2 text-sm">
            {t('composer.release', { release: selectedReleaseLabel })}
          </p>
        )}

        {loading ? (
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3].map((i) => (
              <Card key={i}>
                <CardContent className="p-5">
                  <Skeleton className="h-5 w-2/3 mb-3" />
                  <Skeleton className="h-4 w-1/3" />
                </CardContent>
              </Card>
            ))}
          </div>
        ) : workflows.length === 0 ? (
          <Card className="border-dashed">
            <CardContent className="flex flex-col items-center justify-center py-16">
              <div className="h-14 w-14 rounded-full bg-muted flex items-center justify-center mb-4">
                <WorkflowIcon className="h-7 w-7 text-muted-foreground" />
              </div>
              <h3 className="text-lg font-semibold mb-1">{t('composer.empty')}</h3>
              <p className="text-sm text-muted-foreground mb-6 text-center max-w-sm">
                {t('composer.emptyHint')}
              </p>
              <Button onClick={openCreate} className="gap-2" disabled={!releaseReady}>
                <Plus className="h-4 w-4" />
                {t('composer.new')}
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {workflows.map((wf) => (
              <Card
                key={wf.id}
                className="group cursor-pointer transition-all hover:shadow-md hover:border-foreground/20"
                onClick={() => navigate(`/workflows/${wf.id}${libraryReleaseQuery}`)}
              >
                <CardContent className="p-5">
                  <div className="flex items-start justify-between mb-2">
                    <div className="min-w-0">
                      <h3 className="font-semibold text-sm truncate">{wf.name}</h3>
                      <p className="text-[11px] text-muted-foreground/70 font-mono truncate">
                        {wf.id}
                      </p>
                    </div>
                    {wf.readOnly ? (
                      <Badge variant="outline" className="h-5 gap-1 text-[9px] shrink-0">
                        <Lock className="h-2.5 w-2.5" />
                        {t('blockLibrary.system')}
                      </Badge>
                    ) : (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 opacity-0 group-hover:opacity-100 shrink-0"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDelete(wf);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    )}
                  </div>
                  {wf.objective && (
                    <p className="text-xs text-muted-foreground line-clamp-2 mb-2">
                      {wf.objective}
                    </p>
                  )}
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground/60">
                    <span>{workflowStatusLabel(wf.status)}</span>
                    {wf.basedOn && (
                      <span>
                        {t('composer.basedOn')} {wf.basedOn}
                      </span>
                    )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {stableRelease && (
          <section className="mt-10" data-testid="release-workflow-section">
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <Package className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-base font-semibold">
                {t('composer.stableWorkflow', { release: stableRelease.label })}
              </h2>
              <span className="font-mono text-[11px] text-muted-foreground break-all">
                {stableRelease.releaseId}
              </span>
            </div>
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              <Card
                className="cursor-pointer transition-all hover:shadow-md hover:border-foreground/20"
                onClick={() => setContentsReleaseId(stableRelease.releaseId)}
              >
                <CardContent className="p-5">
                  <div className="flex items-start justify-between mb-2">
                    <div className="min-w-0">
                      <h3 className="font-semibold text-sm truncate">
                        {stableRelease.workflow.name}
                      </h3>
                      <p className="text-[11px] text-muted-foreground/70 font-mono truncate">
                        {stableRelease.workflow.id}
                      </p>
                    </div>
                    <Badge variant="outline" className="h-5 gap-1 text-[9px] shrink-0">
                      <Package className="h-2.5 w-2.5" />
                      {t('blockLibraryReleaseSection.release')}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground mb-2">
                    {t('composer.pinned', { id: stableRelease.workflow.id })}
                  </p>
                  <div className="text-[11px] text-muted-foreground/60">
                    {t('composer.counts', {
                      stages: stableRelease.workflow.placements.length,
                      scopes: stableRelease.workflow.scopeRefs.length,
                    })}
                  </div>
                </CardContent>
              </Card>
            </div>
          </section>
        )}
      </div>

      {contentsReleaseId && (
        <ReleaseContentsDialog
          releaseId={contentsReleaseId}
          initialType="stage"
          onClose={() => setContentsReleaseId(null)}
        />
      )}

      {showCreate && (
        <CreateWorkflowDialog
          workflows={workflows}
          onClose={() => setShowCreate(false)}
          onCreated={(id) => {
            setShowCreate(false);
            navigate(`/workflows/${id}${libraryReleaseQuery}`);
          }}
        />
      )}

      <AlertDialog open={!!confirmDelete} onOpenChange={() => setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('composer.deleteTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('composer.deleteBefore')} <strong>{confirmDelete?.name}</strong>
              {t('composer.deleteAfter')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!deleting}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConfirm}
              disabled={!!deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? t('composer.deleting') : t('composer.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface CreateProps {
  workflows: WorkflowSummary[];
  onClose: () => void;
  onCreated: (id: string) => void;
}

// Create blank, or fork an existing workflow (incl. the SYSTEM default).
function CreateWorkflowDialog({ workflows, onClose, onCreated }: CreateProps) {
  const { t } = useTranslation();
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [objective, setObjective] = useState('');
  const [basedOn, setBasedOn] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    setError(null);
    if (!ID_RE.test(id)) return setError(t('composer.idError'));
    if (!name.trim()) return setError(t('composer.nameError'));
    setSaving(true);
    try {
      const input: CreateWorkflowInput = { id, name, objective };
      if (basedOn) input.basedOn = basedOn;
      const created = await workflowsService.create(input);
      await workflowsService.putPhases(created.id, DEFAULT_PHASE_NODES);
      onCreated(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('composer.createError'));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('composer.new')}</DialogTitle>
          <DialogDescription>{t('composer.newHint')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-2">
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="grid gap-2">
            <Label>Id</Label>
            <Input value={id} onChange={(e) => setId(e.target.value)} placeholder="my-flow" />
          </div>
          <div className="grid gap-2">
            <Label>{t('composer.name')}</Label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('workflowList.myFlow')}
            />
          </div>
          <div className="grid gap-2">
            <Label>{t('composer.objective')}</Label>
            <Input
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder={t('composer.outcome')}
            />
          </div>
          <div className="grid gap-2">
            <Label>{t('composer.fork')}</Label>
            <select
              value={basedOn}
              onChange={(e) => setBasedOn(e.target.value)}
              className="h-9 rounded-md border bg-background px-3 text-sm"
            >
              <option value="">{t('composer.blank')}</option>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                  {w.readOnly ? uiI18n.t('workflowList.systemSuffix') : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button onClick={submit} disabled={saving}>
            {saving ? t('composer.creating') : t('composer.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
