import { issueTypeLabel } from '@/lib/trackerSourceLabel';
import { useTranslation } from 'react-i18next';
import { uiI18n } from '@/lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusPill } from '@/components/ui/status-pill';
import { RelativeTime } from '@/components/ui/relative-time';
import { intentRowTitle } from '@/components/space/IntentRow';
import { orderIntents } from '@/components/space/intentGrouping';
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
import { AlertCircle, CheckCircle2, CircleDot, Loader2, Search } from 'lucide-react';
import {
  trackersService,
  type IssuePageResult,
  type IssueStateFilter,
  type TrackerIssue,
  type TrackerIssueType,
} from '@/services/trackers';
import { ApiError } from '@/services/api';
import { intentsService, type IntentSourceMatch } from '@/services/intents';
import type { Project, TrackerBinding } from '@/services/projects';
import { getTrackerProvider } from '@/lib/trackerProviders';
import { intentEntryPath } from '@/lib/intentEntry';
import { cn } from '@/lib/utils';
import { TrackerIssueTree } from '@/components/TrackerIssueTree';

interface Props {
  project: Project;
  // The currently picked issue (so the row can render a selected state). The
  // binding is tracked alongside because resourceIds aren't unique across
  // bindings (PROJ-1 vs OTHER-1).
  selected: { bindingId: string; resourceId: string } | null;
  disabled?: boolean;
  currentIntentId?: string;
  onSelect: (issue: TrackerIssue, binding: TrackerBinding) => void;
}

const PER_PAGE = 30;
const AZURE_BOARDS_TYPES = [
  { label: 'Epic', names: ['Epic'] },
  { label: 'Feature', names: ['Feature'] },
  { label: 'Story', names: ['Story', 'User Story'] },
  { label: 'Product Backlog Item', names: ['Product Backlog Item'] },
  { label: 'Requirement', names: ['Requirement'] },
  { label: 'Task', names: ['Task'] },
  { label: 'Issue', names: ['Issue'] },
  { label: 'Bug', names: ['Bug'] },
];
const AZURE_BOARDS_ALL_TYPES = AZURE_BOARDS_TYPES.flatMap(({ names }) => names).join(',');

// Jira projects define their own issue types (Spike, Defect, Initiative,
// Idea, ...), so the type filter lists what the bound project has,
// loaded with the first page. Hierarchy levels: 2+ Initiative and above,
// 1 Epic, 0 Story/Task/Bug/Idea, -1 Sub-task.
const levelLabel = (t: TrackerIssueType) =>
  t.subtask || t.hierarchyLevel < 0
    ? 'Sub-task level'
    : t.hierarchyLevel >= 1
      ? 'Parent level'
      : 'Standard';

const STATE_LABEL: Record<IssueStateFilter, string> = {
  get open() {
    return uiI18n.t('intentSourcePicker.openState');
  },
  get closed() {
    return uiI18n.t('intentSourcePicker.closedState');
  },
  all: '',
};

const formatError = (err: unknown): string => {
  if (err instanceof ApiError) {
    if (err.status === 429) return uiI18n.t('intentSourcePicker.rateLimitReachedTryAgainSoon');
    if (typeof err.body?.error === 'string') return err.body.error;
  }
  return err instanceof Error ? err.message : uiI18n.t('intentSourcePicker.failedToLoadIssues');
};

// Embeddable tracker-issue picker for seeding a v2 intent. Mirrors
// TrackerIssueListPanel's binding-tabs + search + infinite-scroll pattern but
// returns the chosen issue via onSelect instead of starting a sprint.
export function IntentSourcePicker({
  project,
  selected,
  disabled = false,
  currentIntentId,
  onSelect,
}: Props) {
  const { t: translate } = useTranslation();
  const trackers = project.trackers;
  const [bindingId, setBindingId] = useState(trackers[0]?.id ?? '');
  const binding = useMemo(
    () => trackers.find((t) => t.id === bindingId) ?? trackers[0],
    [trackers, bindingId],
  );

  const [state, setState] = useState<IssueStateFilter>('open');
  const [issueType, setIssueType] = useState('');
  const chrome = binding ? getTrackerProvider(binding.provider) : null;
  const hierarchy = chrome?.hierarchy;
  const isAzureBoards = binding?.provider === 'azure-boards';
  // Issue types and project type of the current tracker project.
  const [projectInfo, setProjectInfo] = useState<{
    bindingId: string;
    issueTypes: TrackerIssueType[];
    projectTypeKey: string | null;
  } | null>(null);
  const issueTypes = useMemo(
    () => (projectInfo?.bindingId === binding?.id ? projectInfo.issueTypes : []),
    [projectInfo, binding?.id],
  );
  const isDiscovery =
    projectInfo?.bindingId === binding?.id && projectInfo.projectTypeKey === 'product_discovery';
  const effectiveState: IssueStateFilter = !hierarchy && state === 'all' ? 'open' : state;
  const effectiveType = isAzureBoards
    ? (AZURE_BOARDS_TYPES.find(({ label }) => label === issueType)?.names.join(',') ??
      AZURE_BOARDS_ALL_TYPES)
    : hierarchy && issueType
      ? issueType
      : undefined;
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [issues, setIssues] = useState<TrackerIssue[]>([]);
  const [hasNext, setHasNext] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<{
    issue: TrackerIssue;
    binding: TrackerBinding;
    intents: IntentSourceMatch[];
  } | null>(null);
  const selectionRequest = useRef<AbortController | null>(null);
  const selectionTrigger = useRef<HTMLButtonElement | null>(null);
  const onSelectRef = useRef(onSelect);

  useEffect(() => {
    // The form can change (for example, queued attachments) during the lookup.
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    setChecking(false);
    setPending(null);
    return () => {
      selectionRequest.current?.abort();
      selectionRequest.current = null;
    };
  }, [project.id, binding?.id, currentIntentId, disabled]);

  const selectIssue = async (
    issue: TrackerIssue,
    selectedBinding: TrackerBinding,
    trigger: HTMLButtonElement,
  ) => {
    if (disabled || selectionRequest.current || pending) return;
    selectionTrigger.current = trigger;
    const request = new AbortController();
    selectionRequest.current = request;
    setChecking(true);
    try {
      // Known matches survive partial failures in the API. A failed request
      // with no usable result must not block import.
      const intents = await intentsService
        .findBySource(
          project.id,
          { ...issue, bindingId: selectedBinding.id },
          { excludeIntentId: currentIntentId, signal: request.signal },
        )
        .catch(() => []);
      if (request.signal.aborted) return;
      if (intents.length)
        setPending({ issue, binding: selectedBinding, intents: orderIntents(intents) });
      else onSelectRef.current(issue, selectedBinding);
    } finally {
      if (selectionRequest.current === request) {
        selectionRequest.current = null;
        setChecking(false);
      }
    }
  };

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // The current request and the binding it is for. A response from any other
  // iterator is superseded and dropped.
  const requestRef = useRef<{
    iter: AsyncGenerator<IssuePageResult>;
    bindingId: string;
  } | null>(null);

  // A new binding starts at the top level with its default types.
  useEffect(() => {
    setIssueType('');
  }, [binding?.id]);

  const typeByName = useMemo(() => new Map(issueTypes.map((t) => [t.name, t])), [issueTypes]);
  // Software projects nest through the parent field, so anything above
  // sub-task level can have children. Discovery items are joined by links.
  const canExpand = (issue: TrackerIssue) => {
    if (!hierarchy) return false;
    if (!isDiscovery && typeof issue.hasChildren === 'boolean') return issue.hasChildren;
    if (hierarchy === 'parent') return true;
    // Foreign linked issues can be selected, but their own links are outside
    // the space's delegation. Project IDs survive Jira key renames.
    if (isDiscovery) {
      const inProject = binding?.externalProjectId
        ? issue.externalProjectId === binding.externalProjectId
        : !!binding?.externalProjectKey &&
          issue.resourceId.startsWith(`${binding.externalProjectKey}-`);
      return inProject && issue.hasLinkedItems !== false;
    }
    const t = issue.entityType ? typeByName.get(issue.entityType) : undefined;
    return !t || (!t.subtask && t.hierarchyLevel >= 0);
  };
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => setDebouncedQuery(searchInput.trim()), 300);
    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, [searchInput]);

  const pullNextPage = useCallback(
    async (
      request: { iter: AsyncGenerator<IssuePageResult>; bindingId: string },
      append: boolean,
    ) => {
      const current = () => requestRef.current === request;
      if (append) setLoadingMore(true);
      else {
        setLoading(true);
        setError(null);
      }
      try {
        const { value, done } = await request.iter.next();
        if (!current()) return;
        if (done || !value) {
          setHasNext(false);
          return;
        }
        setIssues((prev) => (append ? [...prev, ...value.items] : value.items));
        setHasNext(!value.done);
        if (value.issueTypes) {
          setProjectInfo({
            bindingId: request.bindingId,
            issueTypes: value.issueTypes,
            projectTypeKey: value.projectTypeKey ?? null,
          });
        }
      } catch (err) {
        if (!current()) return;
        setError(formatError(err));
        if (!append) setIssues([]);
        setHasNext(false);
      } finally {
        if (current()) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!project.id || !binding) return;
    const abortController = new AbortController();
    const iter = trackersService.listIssuePages(
      project.id,
      binding.id,
      effectiveState,
      debouncedQuery || undefined,
      PER_PAGE,
      abortController.signal,
      hierarchy
        ? {
            type: effectiveType,
            withTypes: true,
            ...(binding.provider === 'jira-cloud' && { withChildren: true }),
          }
        : {},
    );
    const request = { iter, bindingId: binding.id };
    requestRef.current = request;
    setIssues([]);
    setHasNext(false);
    pullNextPage(request, false);
    return () => {
      abortController.abort();
      if (requestRef.current === request) requestRef.current = null;
    };
  }, [project.id, binding, hierarchy, effectiveState, effectiveType, debouncedQuery, pullNextPage]);

  const loadMore = useCallback(() => {
    if (loading || loadingMore || !hasNext || !requestRef.current) return;
    pullNextPage(requestRef.current, true);
  }, [loading, loadingMore, hasNext, pullNextPage]);

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !hasNext) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) loadMore();
      },
      { rootMargin: '120px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasNext, loadMore]);

  if (!binding || !chrome) {
    return (
      <p className="text-xs text-muted-foreground">
        {translate('intentSourcePicker.noTrackerConnectedForThisSpace')}
      </p>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col space-y-2">
      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            // The dialog opens after a lookup, without an AlertDialogTrigger.
            if (selectionTrigger.current?.isConnected && !selectionTrigger.current.disabled) {
              event.preventDefault();
              selectionTrigger.current.focus();
            }
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.intents.length === 1
                ? translate('intentSourcePicker.existingIntentFound')
                : translate('intentSourcePicker.existingIntentsFound')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {translate('intentSourcePicker.thisIssueAlreadyHas')} {pending?.intents.length}{' '}
              {translate('quantities.intentLabel', { count: pending?.intents.length ?? 0 })}{' '}
              {translate('intentSourcePicker.inThisSpaceStartANewIntent')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="max-h-60 space-y-2 overflow-y-auto text-sm">
            {pending?.intents.map((intent) => (
              <li key={intent.id}>
                <a
                  className="flex flex-col gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={intentEntryPath(project.id, intent)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="text-primary underline">{intentRowTitle(intent)}</span>{' '}
                  <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <StatusPill kind="intent" status={intent.status} />{' '}
                    <RelativeTime
                      value={intent.updatedAt ?? intent.createdAt}
                      prefix={
                        intent.updatedAt ? translate('work.updated') : translate('space.created')
                      }
                      focusable={false}
                    />
                  </span>{' '}
                  <span className="sr-only"> {translate('intentSourcePicker.opensInANewTab')}</span>
                </a>
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>{translate('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={disabled}
              onClick={() => {
                if (pending && !disabled) onSelect(pending.issue, pending.binding);
              }}
            >
              {translate('intentSourcePicker.startAnyway')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {checking && (
        <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          {translate('intentSourcePicker.checkingForExistingIntents')}
        </p>
      )}
      {/* Binding tabs — only when the project has more than one tracker. */}
      {trackers.length > 1 && (
        <div className="flex items-center gap-1 border-b">
          {trackers.map((b) => {
            const meta = getTrackerProvider(b.provider);
            const label = b.displayName || b.externalProjectKey || meta.tabLabel;
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => setBindingId(b.id)}
                className={cn(
                  'px-3 py-1.5 text-xs border-b-2 -mb-px transition-colors',
                  b.id === binding.id
                    ? 'border-primary text-foreground font-medium'
                    : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                <span className="text-muted-foreground mr-1.5">{meta.tabLabel}</span>
                {label}
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-2">
        <div className="flex items-center border rounded-md text-xs">
          <Button
            type="button"
            variant={state === 'open' ? 'secondary' : 'ghost'}
            size="sm"
            className="h-7 rounded-r-none gap-1"
            onClick={() => setState('open')}
          >
            <CircleDot className="h-3 w-3" /> {translate('common.open')}
          </Button>
          <Button
            type="button"
            variant={state === 'closed' ? 'secondary' : 'ghost'}
            size="sm"
            className={cn('h-7 gap-1', hierarchy ? 'rounded-none' : 'rounded-l-none')}
            onClick={() => setState('closed')}
          >
            <CheckCircle2 className="h-3 w-3" /> {translate('intentSourcePicker.closed')}
          </Button>
          {hierarchy && (
            <Button
              type="button"
              variant={state === 'all' ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 rounded-l-none"
              onClick={() => setState('all')}
            >
              {translate('intent.all')}
            </Button>
          )}
        </div>
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={
              hierarchy
                ? translate('intentSourcePicker.searchResourceLabelSOrTypeAKey', {
                    resourceLabel: chrome.resourceLabel,
                  })
                : translate('intentSourcePicker.searchResourceLabelS', {
                    resourceLabel: chrome.resourceLabel,
                  })
            }
            aria-label={translate('intentSourcePicker.searchResourceLabelS2', {
              resourceLabel: chrome.resourceLabel,
            })}
            className="pl-8 h-7 text-xs"
          />
        </div>
      </div>

      {hierarchy && (
        <div className="flex items-center gap-2 flex-wrap">
          <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {translate('intentSourcePicker.type')}
            <select
              value={issueType}
              onChange={(e) => setIssueType(e.target.value)}
              className="h-7 rounded-md border bg-background px-2 text-xs text-foreground"
              aria-label={translate('intentSourcePicker.issueType')}
            >
              <option value="">{translate('intentSourcePicker.allTypes')}</option>
              {isAzureBoards
                ? AZURE_BOARDS_TYPES.filter(({ names }) =>
                    names.some((name) => typeByName.has(name)),
                  ).map(({ label }) => (
                    <option key={label} value={label}>
                      {issueTypeLabel(label)}
                    </option>
                  ))
                : (['Parent level', 'Standard', 'Sub-task level'] as const).map((group) => {
                    const inGroup = issueTypes.filter((t) => levelLabel(t) === group);
                    return inGroup.length === 0 ? null : (
                      <optgroup
                        key={group}
                        label={
                          group === 'Standard'
                            ? translate('wizard.standard')
                            : group === 'Parent level'
                              ? translate('intentSourcePicker.parentLevel')
                              : translate('intentSourcePicker.childLevel')
                        }
                      >
                        {inGroup.map((t) => (
                          <option key={t.name} value={t.name}>
                            {t.name}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
            </select>
          </label>
        </div>
      )}

      <div className="min-h-0 flex-auto space-y-1.5 overflow-y-auto pr-0.5">
        {error ? (
          <div className="flex items-start gap-2 text-xs text-destructive bg-destructive/5 border border-destructive/20 rounded-md p-2.5">
            <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <p>{error}</p>
          </div>
        ) : loading ? (
          <div className="space-y-1.5">
            {[1, 2, 3].map((i) => (
              <div key={i} className="border rounded-md p-2.5">
                <Skeleton className="h-3.5 w-2/3 mb-1.5" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            ))}
          </div>
        ) : issues.length === 0 ? (
          <p className="text-xs text-muted-foreground py-4 text-center">
            {(() => {
              const noun = [
                STATE_LABEL[effectiveState],
                isAzureBoards && issueType ? issueTypeLabel(issueType) : effectiveType,
                hierarchy === 'parent'
                  ? translate('intentSourcePicker.workItems')
                  : translate('intentSourcePicker.issuePlural'),
              ]
                .filter(Boolean)
                .join(' ');
              return debouncedQuery
                ? translate('intentSourcePicker.noNounMatchDebouncedQuery', {
                    noun,
                    debouncedQuery,
                  })
                : translate('intentSourcePicker.noNoun', { noun });
            })()}
          </p>
        ) : (
          <>
            <TrackerIssueTree
              key={JSON.stringify([
                project.id,
                binding.id,
                effectiveState,
                effectiveType,
                debouncedQuery,
              ])}
              projectId={project.id}
              binding={binding}
              issues={issues}
              state={effectiveState}
              hierarchy={!!hierarchy}
              linkedItems={isDiscovery}
              canExpand={canExpand}
              selected={selected}
              disabled={disabled || checking}
              onSelect={selectIssue}
              formatError={formatError}
            />
            {hasNext && (
              <div ref={sentinelRef} className="pt-1 flex justify-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="gap-1.5 h-7"
                  onClick={loadMore}
                  disabled={loadingMore}
                >
                  {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {loadingMore
                    ? translate('wizard.loadingOption')
                    : translate('intentSourcePicker.loadMore')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
