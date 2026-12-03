import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useLocation, useSearchParams } from 'react-router';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { intentsService, type CreateIntentInput, type Intent } from '@/services/intents';
import {
  aidlcReleasesService,
  releaseVersionLabel as releaseLabel,
  isReleaseSelectable,
  type AidlcRelease,
} from '@/services/aidlcReleases';
import { agentsService } from '@/services/agents';
import { ApiError } from '@/services/api';
import { trackersService, type TrackerIssue } from '@/services/trackers';
import type { Project, TrackerBinding } from '@/services/projects';
import { sourceControlService } from '@/services/sourceControl';
import { buildSprintDescription } from '@/lib/buildSprintDescription';
import { enterCreatedDraft } from '@/lib/intentEntry';
import { VIEW_ONLY_REASON } from '@/lib/intentActions';
import { preloadHref } from '@/lib/routePrefetch';
import { formatTrackerSourceLabel } from '@/lib/trackerSourceLabel';
import { IntentSourcePicker } from '@/components/IntentSourcePicker';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { Loader2, Ticket, X } from 'lucide-react';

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
const DESKTOP_QUERY = '(min-width: 1024px)';

// Desktop shows the picker open, so the issues are on screen without a click
// (the route warms their first page when the link is hovered or touched); a
// narrow screen keeps it collapsed until it is opened. Picking an issue folds
// the panel so the seeded title and prompt are what the user sees.
function IssueSource({
  project,
  source,
  onSelect,
}: {
  project: Project;
  source: { binding: TrackerBinding; issue: TrackerIssue } | null;
  onSelect: (issue: TrackerIssue, binding: TrackerBinding) => void;
}) {
  const desktop = useMediaQuery(DESKTOP_QUERY);
  const [open, setOpen] = useState(desktop);
  return (
    <Disclosure
      variant="card"
      icon={<Ticket aria-hidden="true" />}
      title="Start from an issue"
      summary={
        source
          ? formatTrackerSourceLabel({
              provider: source.binding.provider,
              resourceId: source.issue.resourceId,
              entityType: source.issue.entityType,
            })
          : undefined
      }
      description="The issue title and description seed this intent. You can edit both afterwards."
      headingLevel={2}
      open={open}
      onOpenChange={setOpen}
      contentClassName="flex max-h-[min(50vh,28rem)] min-h-0 flex-col"
    >
      <IntentSourcePicker
        project={project}
        selected={
          source ? { bindingId: source.binding.id, resourceId: source.issue.resourceId } : null
        }
        onSelect={(issue, binding) => {
          setOpen(false);
          onSelect(issue, binding);
        }}
      />
    </Disclosure>
  );
}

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
  // branch. It is create-time only (the branch is derived at create), so it
  // lives here and not on the compose page. Each repository is a read-only row
  // until the user asks to change it; branches are fetched for that row only.
  const [editingRepo, setEditingRepo] = useState<string | null>(null);
  const [sparseSelections, setSparseSelections] = useState<Record<string, string>>({});
  const [baseBranchSelections, setBaseBranchSelections] = useState<Record<string, string>>({});
  const [branchOptions, setBranchOptions] = useState<Record<string, string[]>>({});
  const [branchDefaults, setBranchDefaults] = useState<Record<string, string>>({});
  const [branchLoading, setBranchLoading] = useState<Record<string, boolean>>({});
  const [branchLoadError, setBranchLoadError] = useState<Record<string, string>>({});

  const hasTrackers = (project?.trackers.length ?? 0) > 0;
  const repos = project?.repos ?? [];
  const repositorySummary =
    repos.length > 0
      ? repos.toSorted((a, b) => Number(b.role === 'primary') - Number(a.role === 'primary'))
      : project?.gitRepo.trim()
        ? [{ url: project.gitRepo, role: 'primary' as const }]
        : [];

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
    if (!editingRepo || !project) return;
    const repo = repos.find((r) => r.url === editingRepo);
    if (!repo || branchOptions[repo.url] || branchLoading[repo.url]) return;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- branchOptions/branchLoading read for dedupe only
  }, [editingRepo, project, repos]);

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
    preloadComposePage();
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
      // The compose page opens on this draft: its detail is the create response,
      // and the agent CLIs it offers are read now rather than after it mounts.
      enterCreatedDraft(projectId, intent);
      void agentsService.getProjectCapabilities(projectId, true).catch(() => undefined);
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

  const selectedRelease = releases.find((r) => r.releaseId === selectedReleaseId) ?? null;
  const selectedIsStable = Boolean(selectedReleaseId && selectedReleaseId === stableReleaseId);
  const customBranchCount = repos.filter((repo) => baseBranchSelections[repo.url]).length;
  const branchSummary = (() => {
    if (customBranchCount > 0)
      return `${customBranchCount} custom ${customBranchCount === 1 ? 'branch' : 'branches'}`;
    const defaults = new Set<string | undefined>(repos.map((repo) => branchDefaults[repo.url]));
    const [only] = defaults;
    return defaults.size === 1 && only ? only : 'default branches';
  })();
  const runSettingsSummary = [
    repositorySummary.length === 0
      ? 'No repository'
      : `${repositorySummary.length} ${repositorySummary.length === 1 ? 'repository' : 'repositories'}`,
    repositorySummary.length > 0 ? branchSummary : null,
    !native && showReleaseSelector && selectedRelease
      ? `AI-DLC ${releaseLabel(selectedRelease)}${selectedIsStable ? ' (stable)' : ''}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const directoriesOf = (repoUrl: string) =>
    (sparseSelections[repoUrl] ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

  // Code only: the draft does not exist yet, so there is no data to warm. The
  // compose page is open to every member, so no admin check is involved.
  const preloadComposePage = () =>
    preloadHref(`/space/${projectId}/intent/_/compose`, { isPlatformAdmin: false });

  const continueHint = readOnly
    ? VIEW_ONLY_REASON
    : creating
      ? null
      : !title.trim() && !prompt.trim()
        ? 'Add a title or a prompt to continue.'
        : nativeRepositoryMissing
          ? 'Add a repository to this space to continue.'
          : importing
            ? 'Wait for the issue text to finish importing.'
            : !native && !releasesSettled
              ? 'Checking the method version…'
              : !native && requestedReleaseBlocked
                ? 'Pick an available method version to continue.'
                : null;

  const sourceLabel = source
    ? formatTrackerSourceLabel({
        provider: source.binding.provider,
        resourceId: source.issue.resourceId,
        entityType: source.issue.entityType,
      })
    : null;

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
    <div className="h-full overflow-x-hidden overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        <PageHeader
          title="New intent"
          subtitle="Describe what you want. You refine it with your team on the next screen."
        />

        {testReleaseMode && (
          <Alert tone="info" title="Version validation">
            This draft uses the selected release without publishing it to other users. Platform
            administrator access is required.
          </Alert>
        )}
        {releaseRequestError && (
          <Alert tone="danger" live title="This version can't be used">
            {releaseRequestError}
          </Alert>
        )}
        {error && (
          <Alert
            tone="danger"
            live
            title="The intent was not created"
            action={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Dismiss"
                onClick={() => setError(null)}
              >
                <X aria-hidden="true" />
              </Button>
            }
          >
            {error}
          </Alert>
        )}
        {releaseSelectionDisabled && (
          <Alert tone="warning">
            AI-DLC version selection was disabled while this page was open. This intent will use the
            platform default.
          </Alert>
        )}
        {sourceIntent && (
          <Alert tone="neutral" title={`Started from “${sourceIntent.title || sourceIntent.id}”`}>
            {sourceIntent.methodologyRelease?.upstreamVersion
              ? `It runs on AI-DLC ${sourceIntent.methodologyRelease.upstreamVersion}. `
              : ''}
            The original intent is unchanged and stays on its version; this new intent recomputes
            its plan on the version you choose below.
          </Alert>
        )}
        {sourceIntentFailed && (
          <Alert tone="neutral">
            Could not load the source intent — starting from a blank intent instead.
          </Alert>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col gap-5">
          {hasTrackers && (
            <IssueSource
              project={project}
              source={source}
              onSelect={(issue, binding) => void handleSelectIssue(issue, binding)}
            />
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

          <div className="space-y-1.5">
            <Label htmlFor="intent-title">Title</Label>
            <Input
              id="intent-title"
              disabled={readOnly}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Add user authentication"
              autoFocus
            />
            {source && sourceLabel && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>From</span>
                <Badge variant="secondary" className="gap-1.5 pr-1">
                  {source.issue.resourceUrl ? (
                    <a
                      href={source.issue.resourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:underline"
                    >
                      {sourceLabel}
                    </a>
                  ) : (
                    sourceLabel
                  )}
                  <button
                    type="button"
                    onClick={clearSource}
                    className="flex h-6 w-6 items-center justify-center rounded-sm hover:bg-muted"
                    aria-label="Clear source"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </Badge>
                {importing && (
                  <span role="status" className="flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    Importing the issue text…
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="intent-prompt">Prompt</Label>
            <Textarea
              id="intent-prompt"
              disabled={readOnly}
              readOnly={importing}
              aria-busy={importing}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={10}
              placeholder="Describe the intent — you can refine it together on the next step…"
              className="bg-background"
            />
          </div>

          <Disclosure
            variant="card"
            title="Run settings"
            summary={<span className="hidden sm:inline">{runSettingsSummary}</span>}
            description={<span className="sm:hidden">{runSettingsSummary}</span>}
            headingLevel={2}
            defaultOpen={Boolean(requestedReleaseId || fromIntentId)}
            contentClassName="space-y-6"
          >
            {!native && showReleaseSelector && (
              <section className="space-y-1.5">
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
                  <SelectTrigger id="intent-methodology-release">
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
                <p className="text-xs text-muted-foreground">
                  Stays on this version for the whole run.
                </p>
              </section>
            )}

            {!native && showAutonomyOptIn && (
              <section className="space-y-1.5">
                <label className="inline-flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={autonomousConstruction}
                    onChange={(event) => setAutonomousConstruction(event.target.checked)}
                  />
                  Autonomous construction
                </label>
                <p className="text-xs text-muted-foreground">
                  Build the remaining construction stages without stopping for approval. The first
                  construction stage, plan approvals, and anything that fails still stop and ask.
                  The grant holds for the rest of the intent, rewinds included, until the intent is
                  cancelled. An intent can be cancelled once its run stops at a gate, a question or
                  a failure.
                </p>
              </section>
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

            <section className="space-y-2">
              <h3 className="text-sm font-medium">Repositories</h3>
              {repositorySummary.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No repository is linked to this space. Link one in the space settings to let the
                  agent work on code.
                </p>
              ) : (
                <ul aria-label="Repositories" className="divide-y rounded-md border text-xs">
                  {repositorySummary.map((repo) => {
                    const canConfigure = !readOnly && repos.some((r) => r.url === repo.url);
                    const editing = editingRepo === repo.url;
                    const options = branchOptions[repo.url];
                    const defaultBranch = branchDefaults[repo.url];
                    const defaultLabel = `Default${defaultBranch ? ` (${defaultBranch})` : ''}`;
                    const directories = directoriesOf(repo.url);
                    const directoriesLabel =
                      directories.length === 0
                        ? 'Whole repository'
                        : directories.length <= 2
                          ? directories.join(', ')
                          : `${directories.length} directories`;
                    return (
                      <li key={repo.url} className={cn('px-3 py-2', editing && 'bg-accent/40')}>
                        <div className="flex items-center gap-2">
                          <div className="min-w-0 flex-1">
                            <span className="break-all font-mono">{repo.url}</span>
                            {repositorySummary.length > 1 && repo.role === 'primary' && (
                              <Badge variant="outline" size="sm" className="ml-2">
                                Primary
                              </Badge>
                            )}
                            <span
                              className="mt-0.5 block text-muted-foreground"
                              data-testid={`repo-settings-${repo.url}`}
                            >
                              {baseBranchSelections[repo.url] || defaultLabel} · {directoriesLabel}
                            </span>
                          </div>
                          {canConfigure && (
                            <Button
                              type="button"
                              variant={editing ? 'secondary' : 'ghost'}
                              size="xs"
                              aria-label={`${editing ? 'Done with' : 'Change'} ${repo.url}`}
                              aria-expanded={editing}
                              onClick={() => setEditingRepo(editing ? null : repo.url)}
                            >
                              {editing ? 'Done' : 'Change'}
                            </Button>
                          )}
                        </div>
                        {editing && (
                          <div className="mt-2 grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                              <Label htmlFor={`base-branch-${repo.url}`} className="text-xs">
                                Base branch
                              </Label>
                              {branchLoadError[repo.url] ? (
                                <p className="text-xs text-destructive">
                                  Couldn't load branches ({branchLoadError[repo.url]}) — this run
                                  will use the repo's default branch.
                                </p>
                              ) : (
                                <Select
                                  value={baseBranchSelections[repo.url] ?? ''}
                                  onValueChange={(v) =>
                                    setBaseBranchSelections((prev) => ({ ...prev, [repo.url]: v }))
                                  }
                                  disabled={branchLoading[repo.url] || !options}
                                >
                                  <SelectTrigger
                                    id={`base-branch-${repo.url}`}
                                    aria-label={`Base branch for ${repo.url}`}
                                    className="bg-background"
                                  >
                                    <SelectValue
                                      placeholder={
                                        branchLoading[repo.url] ? 'Loading branches…' : defaultLabel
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
                            {!native && (
                              <div className="space-y-1.5">
                                <Label htmlFor={`sparse-${repo.url}`} className="text-xs">
                                  Directories
                                </Label>
                                <Textarea
                                  id={`sparse-${repo.url}`}
                                  aria-label={`Directories for ${repo.url}`}
                                  rows={2}
                                  placeholder="Whole repository"
                                  value={sparseSelections[repo.url] ?? ''}
                                  onChange={(e) =>
                                    setSparseSelections((previous) => ({
                                      ...previous,
                                      [repo.url]: e.target.value,
                                    }))
                                  }
                                  className="min-h-9 bg-background text-xs"
                                />
                                <p className="text-xs text-muted-foreground">
                                  One per line, for example <code>services/api</code>. Root files
                                  and the parents of a listed directory are always included; the
                                  checkout and its Git history must still fit the workspace limit.
                                </p>
                              </div>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {!native && (
              <p className="text-xs text-muted-foreground">
                Stage scope is chosen together on the next screen; the draft keeps the workflow's
                current default until then.
              </p>
            )}
          </Disclosure>

          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
            {continueHint && (
              <p id="continue-hint" className="text-xs text-muted-foreground">
                {continueHint}
              </p>
            )}
            <Button
              type="submit"
              loading={creating}
              disabled={
                readOnly ||
                creating ||
                importing ||
                (!title.trim() && !prompt.trim()) ||
                submitBlocked
              }
              aria-describedby={continueHint ? 'continue-hint' : undefined}
              onPointerEnter={preloadComposePage}
              onFocus={preloadComposePage}
              onPointerDown={preloadComposePage}
            >
              {native ? 'Create draft' : 'Continue'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
