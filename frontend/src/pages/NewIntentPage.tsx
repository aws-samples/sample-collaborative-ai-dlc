import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useLocation, useSearchParams } from 'react-router';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { useProjectCapabilities } from '@/hooks/useProjectCapabilities';
import { intentsService, type CreateIntentInput, type Intent } from '@/services/intents';
import {
  aidlcReleasesService,
  releaseVersionLabel as releaseLabel,
  isReleaseSelectable,
  type AidlcRelease,
} from '@/services/aidlcReleases';
import { ApiError } from '@/services/api';
import { trackersService, type TrackerIssue } from '@/services/trackers';
import type { TrackerBinding } from '@/services/projects';
import { sourceControlService } from '@/services/sourceControl';
import { buildSprintDescription } from '@/lib/buildSprintDescription';
import { formatTrackerSourceLabel } from '@/lib/trackerSourceLabel';
import { IntentSourcePicker } from '@/components/IntentSourcePicker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AlertCircle, ArrowLeft, ChevronDown, ChevronRight, Info, Loader2, X } from 'lucide-react';

// Non-admins receive the reduced release projection (no sourceSha), so the
// label falls back to the raw release id rather than crashing.

// The engines an intent can run on. 'native' is offered only while the platform
// reports native execution as enabled (docs/development/native-execution-plan.md).
const ENGINE_OPTIONS = [
  {
    value: 'platform',
    label: 'Platform workflow',
    description: 'The platform runs the workflow of this space, stage by stage.',
  },
  {
    value: 'native',
    label: 'Native AI-DLC',
    description: 'AI-DLC runs in the repository and decides the stages itself.',
  },
] as const;
type Engine = (typeof ENGINE_OPTIONS)[number]['value'];

// Step one of intent creation: capture the seed (title/prompt/tracker import/
// base branch) and create the intent as a DRAFT immediately. Everything else —
// the shared prompt refinement, the scope / composed-grid selection, stage
// deselection and Start — happens on the COLLABORATIVE compose page the user
// lands on next (IntentComposePage), so teammates can join the draft live.
export default function NewIntentPage() {
  const navigate = useNavigate();
  const { readOnly, role, nativeExecution } = useSpacePermissions();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const requestedReleaseId = searchParams.get('release');
  const testReleaseMode = searchParams.get('testRelease') === '1';
  const [releaseRequestError, setReleaseRequestError] = useState<string | null>(null);
  const { projectId } = useParams<{ projectId: string }>();
  const { project, loading: projectLoading } = useProjectCache(projectId ?? null);
  // Nothing here shows it: the compose page this form leads to needs the CLI
  // list at once, and a cold backend takes seconds to answer. Starting the
  // read here lets that wait pass while the form is filled in.
  useProjectCapabilities(projectId);

  // Opt-in migration (issue #482): "?fromIntent=<id>" (or route state) seeds
  // this page from an existing intent. Nothing is migrated — the source intent
  // is untouched and the new one recomputes its plan on the chosen version.
  const fromIntentId =
    searchParams.get('fromIntent') ??
    (location.state as { fromIntentId?: string } | null)?.fromIntentId ??
    null;
  const [sourceIntent, setSourceIntent] = useState<Intent | null>(null);
  const [sourceIntentFailed, setSourceIntentFailed] = useState(false);
  const [prefilled, setPrefilled] = useState(false);

  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [source, setSource] = useState<{
    binding: TrackerBinding;
    issue: TrackerIssue;
  } | null>(null);
  const [importing, setImporting] = useState(false);
  const importRequest = useRef(0);
  useEffect(
    () => () => {
      importRequest.current += 1;
    },
    [projectId],
  );
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Base branch (per repo): optional, defaults to each repo's own default
  // branch. Collapsed by default — most intents just want the default. It is
  // create-time only (the branch is derived at create), so it lives here and
  // not on the compose page.
  const [showBaseBranch, setShowBaseBranch] = useState(false);
  const [sparseSelections, setSparseSelections] = useState<Record<string, string>>({});
  const [baseBranchSelections, setBaseBranchSelections] = useState<Record<string, string>>({});
  const [branchOptions, setBranchOptions] = useState<Record<string, string[]>>({});
  const [branchDefaults, setBranchDefaults] = useState<Record<string, string>>({});
  const [branchLoading, setBranchLoading] = useState<Record<string, boolean>>({});
  const [branchLoadError, setBranchLoadError] = useState<Record<string, string>>({});

  const hasTrackers = (project?.trackers.length ?? 0) > 0;
  const repos = project?.repos ?? [];

  // The engine is chosen only on a plain New Intent page. A page that asks for
  // a release, tests one, or starts from another intent is about a platform
  // release, which a native intent does not have.
  //
  // The flag decides whether the choice is OFFERED. It never changes a choice
  // the member has made: the flag the browser sees can read `disabled` for a
  // minute after a failed read, and a form that quietly went back to the
  // platform engine would then create the wrong kind of intent. A chosen
  // native form stays, and the server, which reads the flag itself, refuses
  // the create by name when native execution really is off.
  const [engine, setEngine] = useState<Engine>('platform');
  const plainPage = !requestedReleaseId && !testReleaseMode && !fromIntentId;
  const native = plainPage && engine === 'native';
  const engineChoiceOffered = plainPage && (nativeExecution || native);
  // The primary repository of a native intent holds AI-DLC's files and records.
  // It starts as the repository the space marks as primary, and the member can
  // change it. A space with one repository has nothing to pick.
  const [pickedPrimaryRepo, setPickedPrimaryRepo] = useState<string | null>(null);
  const primaryRepo =
    repos.find((repo) => repo.url === pickedPrimaryRepo)?.url ??
    repos.find((repo) => repo.role === 'primary')?.url ??
    repos[0]?.url ??
    null;
  const nativeRepositoryMissing = native && repos.length === 0;

  // AI-DLC version: offerable releases + the stable
  // channel's default. Hidden entirely (and the field omitted) when the
  // registry is empty, unreachable, or selection is disabled — creation then
  // keeps the legacy platform-baseline behaviour.
  const [releases, setReleases] = useState<AidlcRelease[]>([]);
  const [stableReleaseId, setStableReleaseId] = useState<string | null>(null);
  const [selectedReleaseId, setSelectedReleaseId] = useState<string | null>(null);
  const [pinningEnabled, setPinningEnabled] = useState(false);
  const [releaseSelectionDisabled, setReleaseSelectionDisabled] = useState(false);
  const [releasesSettled, setReleasesSettled] = useState(false);

  // Construction autonomy, off by default: the opt-in is the human's grant, so
  // it is never pre-checked and never remembered across intents.
  const [autonomousConstruction, setAutonomousConstruction] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // The release state belongs to the URL it was read for. A new lookup
    // starts from nothing, so a version the page no longer asks for is never
    // pinned while the current one is being read.
    setReleasesSettled(false);
    setReleaseRequestError(null);
    setReleases([]);
    setStableReleaseId(null);
    setSelectedReleaseId(null);
    aidlcReleasesService
      .sharedChannels()
      .then((channels) => {
        if (cancelled) return;
        const enabled = channels.pinningEnabled === true;
        setPinningEnabled(enabled);
        if (!enabled) {
          if (requestedReleaseId)
            setReleaseRequestError(
              'This version cannot be used because release selection is disabled. Ask a platform administrator to enable it.',
            );
          setReleases([]);
          setStableReleaseId(null);
          setSelectedReleaseId(null);
          return null;
        }
        return aidlcReleasesService.list().then(({ releases: records }) => {
          if (cancelled) return;
          const list = records.filter((release) =>
            isReleaseSelectable(testReleaseMode ? { ...release, visible: true } : release),
          );
          setReleases(list);
          const stable = channels.stable?.releaseId ?? null;
          const stableOffered = stable && list.some((r) => r.releaseId === stable) ? stable : null;
          setStableReleaseId(stableOffered);
          const requested =
            requestedReleaseId && list.some((release) => release.releaseId === requestedReleaseId);
          setSelectedReleaseId(requested ? requestedReleaseId : stableOffered);
          if (requestedReleaseId && !requested)
            setReleaseRequestError(
              'The requested version is no longer available. Select an available version or ask a platform administrator to make it available.',
            );
        });
      })
      .catch(() => {
        if (!cancelled && requestedReleaseId)
          setReleaseRequestError(
            'Could not verify the requested version. Reload to retry; no intent will be created on another version.',
          );
      })
      .finally(() => {
        if (!cancelled) setReleasesSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [requestedReleaseId, testReleaseMode]);

  useEffect(() => {
    if (!projectId || !fromIntentId) return;
    let cancelled = false;
    intentsService
      .get(projectId, fromIntentId)
      .then((detail) => {
        if (!cancelled) setSourceIntent(detail.intent);
      })
      .catch(() => {
        if (!cancelled) setSourceIntentFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, fromIntentId]);

  // Prefill once, after BOTH the source intent and the registry fetch settle,
  // so the title suffix can name the preselected (stable) version when there
  // is one. The user keeps full control afterwards — this never re-applies.
  useEffect(() => {
    if (!sourceIntent || !releasesSettled || prefilled) return;
    const selected = releases.find((r) => r.releaseId === selectedReleaseId) ?? null;
    const suffix = selected ? ` (AI-DLC ${releaseLabel(selected)})` : '';
    setTitle(`${sourceIntent.title ?? ''}${suffix}`.trim());
    setPrompt(sourceIntent.prompt ?? '');
    setPrefilled(true);
  }, [sourceIntent, releasesSettled, prefilled, releases, selectedReleaseId]);

  const showReleaseSelector = pinningEnabled && releases.length > 0 && !releaseSelectionDisabled;
  // The opt-in is offered only for a selected release that authors the protocol;
  // anywhere else the server would refuse it at submit.
  const releaseOffersAutonomy = (releaseId: string | null) =>
    releases.find((r) => r.releaseId === releaseId)?.constructionAutonomy === true;
  const showAutonomyOptIn =
    role === 'owner' && showReleaseSelector && releaseOffersAutonomy(selectedReleaseId);

  // Lazily fetch each repo's branch list (+ its actual default branch) the
  // first time the base-branch picker is expanded — most intents never open
  // it, so there is no reason to hit the git provider on every page load.
  useEffect(() => {
    if (!showBaseBranch || !project || repos.length === 0) return;
    for (const repo of repos) {
      if (branchOptions[repo.url] || branchLoading[repo.url]) continue;
      setBranchLoading((prev) => ({ ...prev, [repo.url]: true }));
      sourceControlService
        .listBranches(project.id, repo.provider || project.gitProvider, repo.url)
        .then(({ branches, defaultBranch }) => {
          setBranchOptions((prev) => ({ ...prev, [repo.url]: branches }));
          if (defaultBranch) {
            setBranchDefaults((prev) => ({ ...prev, [repo.url]: defaultBranch }));
          }
        })
        .catch((e) => {
          setBranchLoadError((prev) => ({
            ...prev,
            [repo.url]: e instanceof Error ? e.message : 'Failed to load branches',
          }));
        })
        .finally(() => {
          setBranchLoading((prev) => ({ ...prev, [repo.url]: false }));
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- branchOptions/branchLoading read for dedupe only
  }, [showBaseBranch, project, repos]);

  const handleSelectIssue = useCallback(
    async (issue: TrackerIssue, binding: TrackerBinding) => {
      if (!projectId) return;
      const request = ++importRequest.current;
      const isAzureBoards = binding.provider === 'azure-boards';
      setSource({ binding, issue });
      setTitle(issue.title);
      setPrompt('');
      setImporting(true);
      setError(null);
      try {
        const [fullIssue, comments] = await Promise.all([
          // Azure lists omit the description. Jira details resolve media filenames.
          isAzureBoards || binding.provider === 'jira-cloud'
            ? trackersService.getIssue(projectId, binding.id, issue.resourceId).catch(() => {
                if (isAzureBoards && request === importRequest.current) {
                  setError('Could not import the work item description. Select it again to retry.');
                }
                return issue;
              })
            : Promise.resolve(issue),
          // Comments remain a best-effort enrichment.
          trackersService.listComments(projectId, binding.id, issue.resourceId).catch(() => []),
        ]);
        if (request === importRequest.current) {
          setPrompt(buildSprintDescription(fullIssue, comments));
        }
      } finally {
        if (request === importRequest.current) setImporting(false);
      }
    },
    [projectId],
  );

  const clearSource = () => {
    importRequest.current += 1;
    setImporting(false);
    setSource(null);
  };
  // Nothing is submitted until the lookup for the current URL settles; an
  // explicit version also blocks while it could not be confirmed.
  const requestedReleaseBlocked =
    !releasesSettled || Boolean(requestedReleaseId && releaseRequestError);

  // A native intent has no release, so it does not wait for the release lookup.
  const submitBlocked = native ? nativeRepositoryMissing : requestedReleaseBlocked;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!title.trim() && !prompt.trim()) || !projectId || submitBlocked || importing) return;
    setCreating(true);
    setError(null);
    let releaseSelectionFallback = false;
    try {
      const baseBranches = Object.fromEntries(
        Object.entries(baseBranchSelections).filter(([, branch]) => branch),
      );
      const sparseCheckout = Object.fromEntries(
        Object.entries(sparseSelections)
          .map(
            ([repo, text]) =>
              [
                repo,
                text
                  .split('\n')
                  .map((line) => line.trim())
                  .filter(Boolean),
              ] as const,
          )
          .filter(([, directories]) => directories.length),
      );
      const sourceInput = source
        ? {
            bindingId: source.binding.id,
            resourceType: source.issue.resourceType,
            resourceId: source.issue.resourceId,
            resourceUrl: source.issue.resourceUrl,
          }
        : undefined;
      // A native intent has no workflow, scope, release or stage plan, and the
      // server refuses those inputs for it. Sparse checkout is not offered
      // either. The primary repository is sent only where there is a choice.
      const nativeInput: CreateIntentInput = {
        engine: 'native',
        title: title.trim(),
        prompt: prompt.trim(),
        baseBranches: Object.keys(baseBranches).length ? baseBranches : undefined,
        primaryRepo: repos.length > 1 && primaryRepo ? primaryRepo : undefined,
        source: sourceInput,
      };
      // Scope is deliberately omitted — the server defaults it and the compose
      // page is where the projection is actually chosen (collaboratively).
      const platformInput: CreateIntentInput = {
        ...(testReleaseMode ? { methodologyReleaseTest: true } : {}),
        title: title.trim(),
        prompt: prompt.trim(),
        baseBranches: Object.keys(baseBranches).length ? baseBranches : undefined,
        // The stable release is the platform default, so it is left implicit:
        // only a create without an explicit release lets the server fall back
        // past an incompatible workflow override on the stable channel.
        methodologyReleaseId:
          showReleaseSelector &&
          selectedReleaseId &&
          (requestedReleaseId || selectedReleaseId !== stableReleaseId)
            ? selectedReleaseId
            : undefined,
        // Sent only as an explicit opt-in, and only for a selected release that
        // authors the protocol — the server refuses it anywhere else.
        constructionGateAutonomy:
          showAutonomyOptIn && autonomousConstruction ? 'autonomous' : undefined,
        sparseCheckout: Object.keys(sparseCheckout).length ? sparseCheckout : undefined,
        source: sourceInput,
      };
      const input = native ? nativeInput : platformInput;
      let intent;
      try {
        intent = await intentsService.create(projectId, input);
      } catch (err) {
        // The platform flag can flip between page load and submit: retry once
        // without the pin (nothing was created — the 400 precedes the write)
        // and hide the selector for the rest of the session.
        if (
          err instanceof ApiError &&
          err.body?.code === 'release_selection_disabled' &&
          input.methodologyReleaseId &&
          !requestedReleaseId
        ) {
          releaseSelectionFallback = true;
          setReleaseSelectionDisabled(true);
          setSelectedReleaseId(null);
          intent = await intentsService.create(projectId, {
            ...input,
            methodologyReleaseId: undefined,
          });
        } else {
          throw err;
        }
      }
      navigate(`/space/${projectId}/intent/${intent.id}/compose`, {
        state:
          source || releaseSelectionFallback
            ? {
                ...(source ? { importTrackerAttachments: true } : {}),
                ...(releaseSelectionFallback ? { releaseSelectionFallback: true } : {}),
              }
            : null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create intent');
    } finally {
      setCreating(false);
    }
  };

  if (projectLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-[400px] rounded-lg" />
      </div>
    );
  }

  if (!project) {
    return <div className="text-sm text-destructive">Space not found</div>;
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5"
            onClick={() => navigate(`/space/${projectId}`)}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </Button>
          <div className="h-5 w-px bg-border" />
          <h1 className="text-xl font-semibold tracking-tight">New Intent</h1>
        </div>

        {testReleaseMode && (
          <p role="status" className="rounded-md border bg-muted p-3 text-sm">
            Version validation: this draft uses the selected release without publishing it to other
            users. Platform administrator access is required.
          </p>
        )}
        {releaseRequestError && (
          <div
            role="alert"
            className="rounded-md border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
          >
            {releaseRequestError}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="bg-destructive/5 border border-destructive/20 text-destructive px-4 py-3 rounded-md flex items-start justify-between gap-3 text-sm"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-destructive hover:text-destructive"
              onClick={() => setError(null)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
        {releaseSelectionDisabled && (
          <div
            className="rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm"
            role="status"
          >
            AI-DLC version selection was disabled while this page was open. This intent will use the
            platform default.
          </div>
        )}

        {sourceIntent && (
          <div className="flex items-start gap-2 rounded-md border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Started from{' '}
              <span className="font-medium text-foreground">
                {sourceIntent.title || sourceIntent.id}
              </span>
              {sourceIntent.methodologyRelease?.upstreamVersion
                ? ` (AI-DLC ${sourceIntent.methodologyRelease.upstreamVersion})`
                : ''}
              . The original intent is unchanged and stays on its version; this new intent
              recomputes its plan on the version you choose below.
            </span>
          </div>
        )}
        {sourceIntentFailed && (
          <div className="flex items-start gap-2 rounded-md border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Could not load the source intent — starting from a blank intent instead.</span>
          </div>
        )}

        <div className={hasTrackers ? 'grid gap-6 lg:grid-cols-[1fr_1fr]' : 'flex justify-center'}>
          {hasTrackers && (
            <Card className="flex flex-col lg:max-h-[calc(100vh-12rem)] lg:overflow-y-auto">
              <CardContent className="flex min-h-0 flex-1 flex-col p-4 space-y-3">
                <Label className="text-sm font-medium">Import from tracker</Label>
                <IntentSourcePicker
                  project={project}
                  selected={
                    source
                      ? { bindingId: source.binding.id, resourceId: source.issue.resourceId }
                      : null
                  }
                  onSelect={handleSelectIssue}
                />
              </CardContent>
            </Card>
          )}

          <form
            onSubmit={handleSubmit}
            className={hasTrackers ? 'space-y-4' : 'w-full max-w-lg space-y-4'}
          >
            {source && (
              <Badge variant="secondary" className="gap-1.5 text-xs">
                {source.issue.resourceUrl ? (
                  <a
                    href={source.issue.resourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline"
                  >
                    {formatTrackerSourceLabel({
                      provider: source.binding.provider,
                      resourceId: source.issue.resourceId,
                      entityType: source.issue.entityType,
                    })}
                  </a>
                ) : (
                  formatTrackerSourceLabel({
                    provider: source.binding.provider,
                    resourceId: source.issue.resourceId,
                    entityType: source.issue.entityType,
                  })
                )}
                <button
                  type="button"
                  onClick={clearSource}
                  className="ml-0.5 rounded-sm hover:bg-muted p-0.5"
                  aria-label="Clear source"
                >
                  <X className="h-3 w-3" />
                </button>
              </Badge>
            )}

            {engineChoiceOffered && (
              <fieldset data-testid="engine-choice">
                <legend className="text-sm font-medium">Engine</legend>
                <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
                  {ENGINE_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2.5 text-sm ${
                        engine === option.value
                          ? 'border-primary bg-primary/[0.04] ring-1 ring-primary'
                          : 'hover:border-primary/40 hover:bg-muted/30'
                      }`}
                    >
                      <input
                        type="radio"
                        name="intent-engine"
                        className="mt-0.5"
                        value={option.value}
                        checked={engine === option.value}
                        disabled={readOnly || creating}
                        onChange={() => setEngine(option.value)}
                      />
                      <span>
                        <span className="font-medium">{option.label}</span>
                        <span className="block text-xs text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            <div>
              <Label htmlFor="intent-title">Title</Label>
              <Input
                id="intent-title"
                disabled={readOnly}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Add user authentication"
                className="mt-1.5"
                autoFocus
              />
            </div>

            <div>
              <div className="flex items-center gap-2">
                <Label htmlFor="intent-prompt">Prompt</Label>
                <span aria-live="polite" aria-atomic="true">
                  {importing && (
                    <>
                      <Loader2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 motion-safe:animate-spin text-muted-foreground"
                      />
                      <span className="sr-only">Importing issue…</span>
                    </>
                  )}
                </span>
              </div>
              <textarea
                id="intent-prompt"
                disabled={readOnly}
                readOnly={importing}
                aria-busy={importing}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={10}
                placeholder="Describe the intent — you can refine it together on the next step…"
                className="mt-1.5 w-full rounded-md border bg-background px-3 py-2 text-sm"
              />
            </div>

            {!native && showReleaseSelector && (
              <div>
                <Label htmlFor="intent-methodology-release">AI-DLC version</Label>
                <Select
                  value={selectedReleaseId ?? '__default__'}
                  onValueChange={(v) => {
                    const next = v === '__default__' ? null : v;
                    setSelectedReleaseId(next);
                    setReleaseRequestError(null);
                    if (!releaseOffersAutonomy(next)) setAutonomousConstruction(false);
                  }}
                >
                  <SelectTrigger id="intent-methodology-release" className="mt-1.5">
                    <SelectValue placeholder="Platform default" />
                  </SelectTrigger>
                  <SelectContent>
                    {!stableReleaseId && (
                      <SelectItem value="__default__">Platform default</SelectItem>
                    )}
                    {releases.map((release) => (
                      <SelectItem key={release.releaseId} value={release.releaseId}>
                        {releaseLabel(release)}
                        {release.releaseId === stableReleaseId ? ' (stable, default)' : ''}
                        {release.supportState === 'certified' &&
                        release.releaseId !== stableReleaseId
                          ? ' (certified)'
                          : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  This intent stays on this version; it is never migrated automatically.
                </p>
              </div>
            )}

            {!native && showAutonomyOptIn && (
              <div>
                <label className="inline-flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={autonomousConstruction}
                    onChange={(event) => setAutonomousConstruction(event.target.checked)}
                  />
                  Autonomous construction
                </label>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Build the remaining construction stages without stopping for approval. The first
                  construction stage, plan approvals, and anything that fails still stop and ask.
                  The grant holds for the rest of the intent, rewinds included, until the intent is
                  cancelled. An intent can be cancelled once its run stops at a gate, a question or
                  a failure.
                </p>
              </div>
            )}

            {nativeRepositoryMissing && (
              <p role="status" className="rounded-md border bg-muted p-3 text-sm">
                A native intent needs a repository. Add one to this space first.
              </p>
            )}

            {native && repos.length > 1 && primaryRepo && (
              <div>
                <Label htmlFor="intent-primary-repo">Primary repository</Label>
                <Select
                  value={primaryRepo}
                  onValueChange={setPickedPrimaryRepo}
                  disabled={readOnly || creating}
                >
                  <SelectTrigger id="intent-primary-repo" className="mt-1.5">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {repos.map((repo) => (
                      <SelectItem key={repo.url} value={repo.url}>
                        {repo.url}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  AI-DLC runs from this repository and keeps its files and records in it. It cannot
                  be changed after the intent is created.
                </p>
              </div>
            )}

            {repos.length > 0 && (
              <div className="border rounded-md">
                <button
                  type="button"
                  onClick={() => setShowBaseBranch((v) => !v)}
                  className="w-full flex items-center gap-1.5 px-3 py-2 text-sm font-medium"
                >
                  {showBaseBranch ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  Base branch
                  <span className="text-xs text-muted-foreground font-normal">
                    (optional — defaults to each repo's own default branch)
                  </span>
                </button>
                {showBaseBranch && (
                  <div className="px-3 pb-3 space-y-3">
                    {repos.map((repo) => {
                      const options = branchOptions[repo.url];
                      const defaultBranch = branchDefaults[repo.url];
                      return (
                        <div key={repo.url}>
                          <Label htmlFor={`base-branch-${repo.url}`} className="text-xs">
                            {repo.url}
                          </Label>
                          {branchLoadError[repo.url] ? (
                            <p className="mt-1.5 text-xs text-destructive">
                              Couldn't load branches: {branchLoadError[repo.url]} — will use the
                              repo's default branch.
                            </p>
                          ) : (
                            <Select
                              value={baseBranchSelections[repo.url] ?? ''}
                              onValueChange={(v) =>
                                setBaseBranchSelections((prev) => ({ ...prev, [repo.url]: v }))
                              }
                              disabled={readOnly || branchLoading[repo.url] || !options}
                            >
                              <SelectTrigger id={`base-branch-${repo.url}`} className="mt-1.5">
                                <SelectValue
                                  placeholder={
                                    branchLoading[repo.url]
                                      ? 'Loading branches…'
                                      : `Default${defaultBranch ? ` (${defaultBranch})` : ''}`
                                  }
                                />
                              </SelectTrigger>
                              <SelectContent>
                                {(options ?? []).map((b) => (
                                  <SelectItem key={b} value={b}>
                                    {b}
                                    {b === defaultBranch ? ' (default)' : ''}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {!native && repos.length > 0 && (
              <details className="border rounded-md px-3 py-2">
                <summary className="cursor-pointer text-sm font-medium">
                  Repository directories (optional)
                </summary>
                <p className="mt-2 text-xs text-muted-foreground">
                  Leave blank for the full repository. To reduce workspace size, enter one directory
                  per line, such as services/api or packages/shared. Include shared dependencies
                  needed for the work. Root files and files directly inside parent directories are
                  included. Selected files plus Git history must still fit within the workspace
                  limit.
                </p>
                {repos.map((repo) => (
                  <div key={repo.url} className="mt-3">
                    <Label htmlFor={`sparse-${repo.url}`}>Directories for {repo.url}</Label>
                    <textarea
                      id={`sparse-${repo.url}`}
                      className="mt-1.5 w-full rounded-md border bg-background px-3 py-2 text-sm"
                      rows={3}
                      placeholder="services/api"
                      value={sparseSelections[repo.url] ?? ''}
                      onChange={(e) =>
                        setSparseSelections((previous) => ({
                          ...previous,
                          [repo.url]: e.target.value,
                        }))
                      }
                    />
                  </div>
                ))}
              </details>
            )}

            <div className="flex items-center gap-3 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => navigate(`/space/${projectId}`)}
                disabled={creating}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  readOnly ||
                  creating ||
                  importing ||
                  (!title.trim() && !prompt.trim()) ||
                  submitBlocked
                }
              >
                {creating && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
                {creating ? 'Creating…' : native ? 'Create draft' : 'Continue to Compose'}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
