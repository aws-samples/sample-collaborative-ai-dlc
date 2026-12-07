import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/services/api';
import { trackersService, type ExternalProject } from '@/services/trackers';
import { getTrackerProvider } from '@/lib/trackerProviders';
import { cn } from '@/lib/utils';

export interface JiraProjectSelection {
  project: ExternalProject | null;
  confirmed: boolean;
}

interface CommonProps {
  open: boolean;
  autoAuthorize?: boolean;
  projectKey?: string;
  projectId?: string;
  // Omitted after returning from OAuth to prevent repeated redirects.
  onAuthorize?: (signal: AbortSignal) => Promise<void>;
}

type Props = CommonProps &
  (
    | {
        inline: true;
        selection: JiraProjectSelection;
        onSelectionChange: (selection: JiraProjectSelection) => void;
        onOpenChange?: never;
        onConfirm?: never;
      }
    | {
        inline?: false;
        selection?: never;
        onSelectionChange?: never;
        onOpenChange: (open: boolean) => void;
        onConfirm: (chosen: ExternalProject) => Promise<void>;
      }
  );

// Lists Jira projects accessible to the connected user and lets them pick
// one to bind to the current collaborative project. Self-contained so the
// fetch + radio-list state doesn't sprawl across ProjectSettings.
// Large sites list hundreds of projects, so the list is searchable by name and
// key, and each project shows its type (Product Discovery, Software, ...).
const PROJECT_TYPE_LABEL: Record<string, string> = {
  software: 'Software',
  business: 'Business',
  service_desk: 'Service management',
  product_discovery: 'Product Discovery',
};

const matchesFilter = (project: ExternalProject, filter: string) => {
  const f = filter.trim().toLowerCase();
  return !f || project.name.toLowerCase().includes(f) || project.key.toLowerCase().includes(f);
};

export function JiraProjectPickerDialog({
  open,
  inline,
  autoAuthorize = true,
  onOpenChange,
  onConfirm,
  selection,
  onSelectionChange,
  onAuthorize,
  projectKey,
  projectId,
}: Props) {
  const meta = getTrackerProvider('jira-cloud');
  const [projects, setProjects] = useState<ExternalProject[]>([]);
  const [loading, setLoading] = useState(false);
  const [dialogChosenKey, setDialogChosenKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dialogConfirmed, setDialogConfirmed] = useState(false);
  const chosenKey = inline ? (selection.project?.key ?? null) : dialogChosenKey;
  const confirmed = inline ? selection.confirmed : dialogConfirmed;
  const [error, setError] = useState<string | null>(null);
  const [authorizationRequired, setAuthorizationRequired] = useState(false);
  const [filter, setFilter] = useState('');

  const visible = useMemo(
    () => projects.filter((p) => matchesFilter(p, filter)),
    [projects, filter],
  );

  const chooseProject = (project: ExternalProject | null) => {
    if (inline) onSelectionChange({ project, confirmed: false });
    else setDialogChosenKey(project?.key ?? null);
  };

  // A selection the search hides is cleared, so we never submit a project
  // the user can no longer see.
  const changeFilter = (value: string) => {
    setFilter(value);
    const chosen = projects.find((p) => p.key === chosenKey);
    if (chosen && !matchesFilter(chosen, value)) chooseProject(null);
  };
  const [authorizing, setAuthorizing] = useState(false);
  const request = useRef<AbortController | null>(null);
  const onAuthorizeRef = useRef(onAuthorize);

  // Parent form edits update the OAuth draft without restarting the project list.
  useEffect(() => {
    onAuthorizeRef.current = onAuthorize;
  }, [onAuthorize]);

  const authorize = useCallback(async (signal: AbortSignal) => {
    const callback = onAuthorizeRef.current;
    if (signal.aborted || !callback) return;
    setAuthorizing(true);
    try {
      await callback(signal);
    } catch (authorizationError) {
      if (signal.aborted) return;
      setAuthorizing(false);
      setError(
        authorizationError instanceof Error
          ? authorizationError.message
          : 'Failed to authorize Jira',
      );
    }
  }, []);

  const handleError = useCallback(
    async (err: unknown, signal: AbortSignal) => {
      if (signal.aborted) return;
      onSelectionChange?.({ project: null, confirmed: false });
      const needsAuthorization = err instanceof ApiError && err.body?.reconnect === true;
      setAuthorizationRequired(needsAuthorization);
      if (needsAuthorization && onAuthorizeRef.current && autoAuthorize) {
        await authorize(signal);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load Jira projects');
    },
    [authorize, autoAuthorize, onSelectionChange],
  );

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setProjects([]);
    setDialogChosenKey(null);
    setDialogConfirmed(false);
    setFilter('');
    setError(null);
    setAuthorizationRequired(false);
    setAuthorizing(false);
    setSaving(false);
    setLoading(true);
    trackersService
      .listExternalProjects(meta.id, meta.instance)
      .then((list) => {
        if (signal.aborted) return;
        setProjects(projectId ? list.filter((p) => p.id === projectId) : list);
        // No preselection: with hundreds of projects the first one is never
        // the right one, and Add would silently bind it.
      })
      .catch((err: unknown) => {
        return handleError(err, signal);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [open, meta.id, meta.instance, handleError, projectId]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) request.current?.abort();
    onOpenChange?.(nextOpen);
  };

  const handleConfirm = async () => {
    if (inline) return;
    const chosen = projects.find((p) => p.key === chosenKey);
    const signal = request.current?.signal;
    if (!chosen || !confirmed || !signal || signal.aborted) return;
    setSaving(true);
    try {
      await onConfirm(chosen);
      if (!signal.aborted) onOpenChange(false);
    } catch (err) {
      if (!signal.aborted) {
        setError(err instanceof Error ? err.message : 'Failed to add Jira project');
      }
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  };

  const content = (
    <>
      {!inline && (
        <DialogHeader>
          <DialogTitle>{projectKey ? 'Reconnect Jira project' : 'Add Jira project'}</DialogTitle>
          <DialogDescription>
            Pick the Jira project to bind to this collaborative space. The "Start a sprint from a
            Jira issue" panel will list issues from this project.
          </DialogDescription>
        </DialogHeader>
      )}
      <JiraProjectList
        projects={projects}
        visible={visible}
        loading={loading}
        authorizing={authorizing}
        error={error}
        filter={filter}
        chosenKey={chosenKey}
        onFilterChange={changeFilter}
        onChooseProject={chooseProject}
      />
      {(!inline || chosenKey) && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => {
              if (inline) onSelectionChange({ ...selection, confirmed: event.target.checked });
              else setDialogConfirmed(event.target.checked);
            }}
          />
          Allow all space members and automated delivery to read issues and post comments through my
          Jira account for this project, including linked Product Discovery issues.
        </label>
      )}
      {(!inline || (onAuthorize && authorizationRequired)) && (
        <DialogFooter>
          {onAuthorize && (!inline || authorizationRequired) && (
            <Button
              type="button"
              variant="outline"
              disabled={saving || authorizing}
              onClick={() => {
                const signal = request.current?.signal;
                if (signal) void authorize(signal);
              }}
            >
              {inline ? 'Connect Jira' : 'Connect another Jira account'}
            </Button>
          )}
          {!inline && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleConfirm}
                disabled={saving || authorizing || !chosenKey || !confirmed}
              >
                {saving ? 'Saving…' : projectKey ? 'Reconnect' : 'Add'}
              </Button>
            </>
          )}
        </DialogFooter>
      )}
    </>
  );
  if (inline) return open ? <div className="space-y-3">{content}</div> : null;
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-2xl">{content}</DialogContent>
    </Dialog>
  );
}

interface JiraProjectListProps {
  projects: ExternalProject[];
  visible: ExternalProject[];
  loading: boolean;
  authorizing: boolean;
  error: string | null;
  filter: string;
  chosenKey: string | null;
  onFilterChange: (value: string) => void;
  onChooseProject: (project: ExternalProject) => void;
}

function JiraProjectList({
  projects,
  visible,
  loading,
  authorizing,
  error,
  filter,
  chosenKey,
  onFilterChange,
  onChooseProject,
}: JiraProjectListProps) {
  return (
    <>
      {!loading && !authorizing && !error && projects.length > 0 && (
        <Input
          value={filter}
          onChange={(e) => onFilterChange(e.target.value)}
          placeholder={`Search ${projects.length} projects by name or key…`}
          aria-label="Search Jira projects"
          autoFocus
        />
      )}
      <div className="space-y-2 py-2 max-h-80 overflow-y-auto">
        {authorizing ? (
          <p className="text-sm text-muted-foreground">Connecting to Jira…</p>
        ) : loading ? (
          <p className="text-sm text-muted-foreground">Loading projects…</p>
        ) : error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No Jira projects accessible. Check that your Atlassian user has read access.
          </p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">No projects match "{filter.trim()}".</p>
        ) : (
          visible.map((p) => (
            <label
              key={p.key}
              className={cn(
                'flex items-start gap-3 p-3 rounded-md border cursor-pointer hover:bg-accent/30',
                chosenKey === p.key && 'border-primary bg-primary/5',
              )}
            >
              <input
                type="radio"
                name="jiraProject"
                value={p.key}
                checked={chosenKey === p.key}
                onChange={() => onChooseProject(p)}
                className="mt-1 accent-primary"
              />
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm wrap-anywhere">{p.name}</p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{p.key}</span>
                  {p.projectTypeKey && (
                    <> · {PROJECT_TYPE_LABEL[p.projectTypeKey] ?? p.projectTypeKey}</>
                  )}
                </p>
              </div>
            </label>
          ))
        )}
      </div>
    </>
  );
}
