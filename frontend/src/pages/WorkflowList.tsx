import { useEffect, useState, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  workflowsService,
  type WorkflowSummary,
  type CreateWorkflowInput,
} from '@/services/workflows';
import { queryClient } from '@/lib/queryClient';
import { workflowsListQuery } from '@/lib/authoringQueries';
import { useQuery } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import {
  aidlcReleasesService,
  releaseDisplayLabel,
  type ReleaseWorkflow,
} from '@/services/aidlcReleases';
import { ReleaseContentsDialog } from '@/components/releases/ReleaseContentsDialog';
import { RowActions } from '@/components/RowActions';
import { DEFAULT_PHASE_NODES } from './composer/defaultPhases';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Disclosure } from '@/components/ui/disclosure';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { RelativeTime } from '@/components/ui/relative-time';
import { TechnicalDetails } from '@/components/ui/technical-details';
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
import {
  Copy,
  ExternalLink,
  GitFork,
  Lock,
  Package,
  Plus,
  Trash2,
  Workflow as WorkflowIcon,
} from 'lucide-react';

// kebab-case, matching the backend id rule.
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// The seeded baseline is named "… (default)"; the suffix becomes the one
// Default marker instead of being repeated in every copy of the name.
const DEFAULT_SUFFIX_RE = /\s*\((default)\)\s*$/i;
const isDefaultWorkflow = (name: string) => DEFAULT_SUFFIX_RE.test(name);
const displayWorkflowName = (name: string) => name.replace(DEFAULT_SUFFIX_RE, '').trim() || name;

const normalize = (text: string) => text.trim().toLowerCase();
const meaningfulDescription = (workflow: { id: string; name: string; objective?: string }) => {
  const objective = workflow.objective?.trim() ?? '';
  if (!objective) return null;
  const normalized = normalize(objective);
  if (normalized === normalize(workflow.name) || normalized === normalize(workflow.id)) return null;
  return objective;
};

const compareWorkflows = (a: WorkflowSummary, b: WorkflowSummary) =>
  Number(a.readOnly) - Number(b.readOnly) ||
  Number(isDefaultWorkflow(b.name)) - Number(isDefaultWorkflow(a.name)) ||
  a.name.localeCompare(b.name);

export default function WorkflowList() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedLibraryRelease = searchParams.get('libraryRelease') || null;
  const libraryReleaseQuery = selectedLibraryRelease
    ? `?libraryRelease=${encodeURIComponent(selectedLibraryRelease)}`
    : '';
  // Cache-first: Back within the freshness window renders the rows at once
  // with no request; a later visit shows them while it revalidates.
  const listQuery = useMemo(() => workflowsListQuery(), []);
  const {
    data: loadedWorkflows,
    status: listStatus,
    error: listError,
    isFetching: listFetching,
    refetch: reloadList,
  } = useQuery(listQuery);
  const workflows = useMemo(() => loadedWorkflows ?? [], [loadedWorkflows]);
  const loading = listStatus === 'pending';
  const loadError =
    loadedWorkflows === undefined && listError
      ? listError instanceof Error
        ? listError.message
        : 'Could not load workflows.'
      : null;
  const [createFrom, setCreateFrom] = useState<{ basedOn: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<WorkflowSummary | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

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
  const [stableReleaseError, setStableReleaseError] = useState<string | null>(null);
  const [releaseRetryToken, setReleaseRetryToken] = useState(0);

  useEffect(() => {
    if (selectedLibraryRelease) {
      let cancelled = false;
      setStableRelease(null);
      setStableReleaseError(null);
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
              error instanceof Error
                ? error.message
                : 'The selected AI-DLC version could not be loaded.',
            );
          }
        });
      return () => {
        cancelled = true;
      };
    }
    setSelectedReleaseError(null);
    setSelectedReleaseLabel(null);
    setStableReleaseError(null);
    let cancelled = false;
    void aidlcReleasesService
      .stableCatalog(['stage'])
      .then((stable) => {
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
      })
      .catch((error) => {
        if (!cancelled) {
          setStableRelease(null);
          setStableReleaseError(
            error instanceof Error
              ? error.message
              : 'The stable AI-DLC version could not be loaded.',
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedLibraryRelease, releaseRetryToken]);

  // A workflow created under a selected version is authored against it, so
  // every way to create one waits until that version has been read.
  const releaseReady = !selectedLibraryRelease || Boolean(selectedReleaseLabel);
  const openCreate = (basedOn = '') => {
    if (releaseReady) setCreateFrom({ basedOn });
  };
  // The composer's "Fork workflow" lands here with ?fork=<id>: the same dialog,
  // the source preselected, once the list and the selected version are read.
  const forkRequest = searchParams.get('fork');
  useEffect(() => {
    if (!forkRequest || !releaseReady || loading) return;
    setCreateFrom({ basedOn: forkRequest });
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('fork');
        return next;
      },
      { replace: true },
    );
  }, [forkRequest, releaseReady, loading, setSearchParams]);

  const handleDeleteConfirm = async () => {
    if (!confirmDelete) return;
    setDeleting(confirmDelete.id);
    setDeleteError(null);
    try {
      await workflowsService.delete(confirmDelete.id);
      queryClient.setQueryData<WorkflowSummary[]>(qk.workflows(), (previous) =>
        (previous ?? []).filter((w) => w.id !== confirmDelete.id),
      );
      setConfirmDelete(null);
    } catch (error) {
      console.error('Failed to delete workflow:', error);
      setDeleteError(error instanceof Error ? error.message : 'Could not delete this workflow.');
    } finally {
      setDeleting(null);
    }
  };

  const sorted = useMemo(() => workflows.toSorted(compareWorkflows), [workflows]);
  const nameById = useMemo(
    () => new Map(workflows.map((w) => [w.id, displayWorkflowName(w.name)])),
    [workflows],
  );
  const workflowHref = (wf: WorkflowSummary) => `/workflows/${wf.id}${libraryReleaseQuery}`;

  const columns = useMemo<DataTableColumn<WorkflowSummary>[]>(
    () => [
      {
        id: 'name',
        header: 'Workflow',
        cell: (wf) => {
          const description = meaningfulDescription(wf);
          const forkedFrom = wf.basedOn ? (nameById.get(wf.basedOn) ?? wf.basedOn) : null;
          return (
            <span className="block min-w-0 py-0.5">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="break-words">{displayWorkflowName(wf.name)}</span>
                {isDefaultWorkflow(wf.name) ? (
                  <Badge variant="secondary" size="sm">
                    Default
                  </Badge>
                ) : null}
                {wf.readOnly ? (
                  <Badge variant="outline" size="sm" className="text-muted-foreground">
                    <Lock aria-hidden="true" />
                    System
                  </Badge>
                ) : null}
              </span>
              {description ? (
                <span className="mt-0.5 line-clamp-2 text-xs font-normal leading-snug text-muted-foreground">
                  {description}
                </span>
              ) : null}
              {forkedFrom ? (
                <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                  Forked from {forkedFrom}
                </span>
              ) : null}
              <span className="mt-1 block text-xs font-normal text-muted-foreground @[34rem]:hidden">
                <RelativeTime value={wf.updatedAt} prefix="Updated" absoluteAfterDays={0} />
              </span>
            </span>
          );
        },
      },
      {
        id: 'updated',
        header: 'Updated',
        width: '8rem',
        hideBelow: 'sm',
        cell: (wf) => (
          <RelativeTime
            value={wf.updatedAt}
            absoluteAfterDays={0}
            className="text-xs text-muted-foreground"
          />
        ),
      },
    ],
    [nameById],
  );

  const renderRowActions = (wf: WorkflowSummary) => {
    const name = displayWorkflowName(wf.name);
    return (
      <RowActions label={`Actions for workflow ${name}`} disabled={deleting === wf.id}>
        <DropdownMenuItem onSelect={() => navigate(workflowHref(wf))}>
          <ExternalLink aria-hidden="true" className="h-4 w-4" />
          Open
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!releaseReady} onSelect={() => openCreate(wf.id)}>
          <GitFork aria-hidden="true" className="h-4 w-4" />
          Fork
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void navigator.clipboard?.writeText(wf.id)}>
          <Copy aria-hidden="true" className="h-4 w-4" />
          Copy id
        </DropdownMenuItem>
        {!wf.readOnly && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onSelect={() => {
                setDeleteError(null);
                setConfirmDelete(wf);
              }}
            >
              <Trash2 aria-hidden="true" className="h-4 w-4" />
              Delete workflow
            </DropdownMenuItem>
          </>
        )}
      </RowActions>
    );
  };

  const showEmptyState = !loading && !loadError && workflows.length === 0;
  const newWorkflowButton = (
    <Button onClick={() => openCreate()} disabled={!releaseReady}>
      <Plus aria-hidden="true" />
      New workflow
    </Button>
  );
  const retryReleaseButton = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => setReleaseRetryToken((token) => token + 1)}
    >
      Retry version load
    </Button>
  );

  return (
    <div className="h-full w-full min-w-0">
      <div className="w-full min-w-0">
        <PageHeader
          title="Workflows"
          subtitle="Compose reusable stages into runnable workflows"
          primaryAction={showEmptyState ? undefined : newWorkflowButton}
          className="mb-5"
        />

        {selectedReleaseError && (
          <Alert
            tone="danger"
            live
            title="The selected AI-DLC version could not be loaded"
            action={retryReleaseButton}
            className="mb-4"
          >
            Choose another version before creating or editing workflows. {selectedReleaseError}
          </Alert>
        )}
        {selectedLibraryRelease && selectedReleaseLabel && (
          <Alert tone="info" className="mb-4">
            New and edited workflows use {selectedReleaseLabel} for versioned stage references.
          </Alert>
        )}

        {loadError ? (
          <ErrorState
            title="Workflows could not be loaded"
            description={loadError}
            onRetry={() => void reloadList()}
            retrying={listFetching}
            size="section"
          />
        ) : loading ? (
          <LoadingState label="Loading workflows" lines={4} />
        ) : showEmptyState ? (
          <EmptyState
            icon={WorkflowIcon}
            title="No workflows yet"
            description="Create a workflow to arrange library blocks into your own phases and flow."
            action={newWorkflowButton}
            size="section"
          />
        ) : (
          <DataTable
            aria-label="Workflows"
            columns={columns}
            rows={sorted}
            getRowId={(wf) => wf.id}
            rowHref={workflowHref}
            rowClassName={(wf) => (deleting === wf.id ? 'opacity-50' : undefined)}
            rowActions={renderRowActions}
          />
        )}

        {stableRelease && (
          <ReleaseWorkflowSection
            releaseId={stableRelease.releaseId}
            label={stableRelease.label}
            workflow={stableRelease.workflow}
            onViewContents={() => setContentsReleaseId(stableRelease.releaseId)}
          />
        )}
        {stableReleaseError && (
          <Alert
            tone="neutral"
            title="Stable release workflow unavailable"
            action={retryReleaseButton}
            className="mt-6"
          >
            {stableReleaseError}
          </Alert>
        )}
      </div>

      {contentsReleaseId && (
        <ReleaseContentsDialog
          releaseId={contentsReleaseId}
          initialType="stage"
          onClose={() => setContentsReleaseId(null)}
        />
      )}

      {createFrom && (
        <CreateWorkflowDialog
          workflows={sorted}
          initialBasedOn={createFrom.basedOn}
          onClose={() => setCreateFrom(null)}
          onCreated={(id) => {
            setCreateFrom(null);
            navigate(`/workflows/${id}${libraryReleaseQuery}`);
          }}
        />
      )}

      <AlertDialog
        open={!!confirmDelete}
        onOpenChange={(open) => {
          if (!open && !deleting) setConfirmDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete workflow?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes{' '}
              <strong>{confirmDelete && displayWorkflowName(confirmDelete.name)}</strong>, its phase
              tree and its stage placements. The library blocks it references are not affected. This
              cannot be undone.
            </AlertDialogDescription>
            {deleteError && (
              <p role="alert" className="text-sm text-destructive">
                Workflow was not deleted. {deleteError}
              </p>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                // Stay open until the request settles, so a failure can be shown.
                event.preventDefault();
                void handleDeleteConfirm();
              }}
              disabled={!!deleting}
            >
              {deleting ? 'Deleting…' : 'Delete workflow'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface ReleaseWorkflowSectionProps {
  releaseId: string;
  label: string;
  workflow: ReleaseWorkflow;
  onViewContents: () => void;
}

function ReleaseWorkflowSection({
  releaseId,
  label,
  workflow,
  onViewContents,
}: ReleaseWorkflowSectionProps) {
  const name = displayWorkflowName(workflow.name);
  const description = meaningfulDescription(workflow);
  return (
    <section
      className="mt-6 w-full min-w-0"
      aria-label={`Workflow in ${label}`}
      data-testid="release-workflow-section"
    >
      <Disclosure
        variant="card"
        headingLevel={2}
        icon={<Package />}
        title={`Workflow in ${label}`}
        description={name}
        status={
          <Badge variant="secondary" size="sm">
            Stable
          </Badge>
        }
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
            <p className="text-xs text-muted-foreground">
              Intents pinned to this release run this copy in place of the system workflow with the
              same id.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={onViewContents}
            aria-label={`View stable release workflow ${name}`}
          >
            View stages
          </Button>
        </div>
        <TechnicalDetails
          className="mt-4"
          items={[
            { label: 'Release id', value: releaseId, copy: true },
            { label: 'Workflow id', value: workflow.id, copy: true },
          ]}
        />
      </Disclosure>
    </section>
  );
}

interface CreateProps {
  workflows: WorkflowSummary[];
  initialBasedOn?: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}

// Create blank, or fork an existing workflow (incl. the SYSTEM default).
function CreateWorkflowDialog({ workflows, initialBasedOn = '', onClose, onCreated }: CreateProps) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [objective, setObjective] = useState('');
  const [basedOn, setBasedOn] = useState(initialBasedOn);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (createdId) {
      setSaving(true);
      try {
        await workflowsService.putPhases(createdId, DEFAULT_PHASE_NODES);
        onCreated(createdId);
      } catch (e) {
        setError(
          `Workflow “${createdId}” exists, but its default phases could not be initialized. Retry setup or open the workflow to continue. ${
            e instanceof Error ? e.message : ''
          }`,
        );
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!ID_RE.test(id)) return setError('Id must be kebab-case.');
    if (!name.trim()) return setError('Name is required.');
    setSaving(true);
    try {
      const input: CreateWorkflowInput = { id, name, objective };
      if (basedOn) input.basedOn = basedOn;
      const created = await workflowsService.create(input);
      // A fork keeps its source's phase tree, which the backend copies; only a
      // blank workflow is given the default phases.
      if (basedOn) return onCreated(created.id);
      setCreatedId(created.id);
      try {
        await workflowsService.putPhases(created.id, DEFAULT_PHASE_NODES);
        onCreated(created.id);
      } catch (e) {
        setError(
          `Workflow “${created.id}” was created, but its default phases could not be initialized. Retry setup or open the workflow to continue. ${
            e instanceof Error ? e.message : ''
          }`,
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create workflow');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New workflow</DialogTitle>
          <DialogDescription>
            Start blank, or fork an existing workflow to reuse its phase tree and placements.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-2">
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="grid gap-2">
            <Label htmlFor="workflow-id">Id</Label>
            <Input
              id="workflow-id"
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="my-flow"
              disabled={Boolean(createdId)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="workflow-name">Name</Label>
            <Input
              id="workflow-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Flow"
              disabled={Boolean(createdId)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="workflow-objective">Objective</Label>
            <Input
              id="workflow-objective"
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder="The end-to-end outcome this workflow delivers"
              disabled={Boolean(createdId)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="workflow-based-on">Fork from (optional)</Label>
            <select
              id="workflow-based-on"
              value={basedOn}
              onChange={(e) => setBasedOn(e.target.value)}
              className="h-9 rounded-md border bg-background px-3 text-sm"
              disabled={Boolean(createdId)}
            >
              <option value="">— Blank —</option>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {displayWorkflowName(w.name)}
                  {w.readOnly ? ' (System)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {createdId ? 'Close' : 'Cancel'}
          </Button>
          {createdId && (
            <Button variant="outline" onClick={() => onCreated(createdId)} disabled={saving}>
              Open workflow
            </Button>
          )}
          <Button onClick={submit} disabled={saving || Boolean(createdId && !error)}>
            {saving
              ? createdId
                ? 'Retrying setup…'
                : 'Creating…'
              : createdId
                ? 'Retry setup'
                : 'Create'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
