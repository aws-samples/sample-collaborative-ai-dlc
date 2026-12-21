import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, CornerDownRight, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import type { TrackerBinding } from '@/services/projects';
import { trackersService, type IssueStateFilter, type TrackerIssue } from '@/services/trackers';
import { trackerIssueTree } from '@/lib/trackerIssueTree';
import { cn } from '@/lib/utils';

interface Props {
  projectId: string;
  binding: TrackerBinding;
  issues: TrackerIssue[];
  state: IssueStateFilter;
  hierarchy: boolean;
  linkedItems: boolean;
  canExpand: (issue: TrackerIssue) => boolean;
  selected: { bindingId: string; resourceId: string } | null;
  disabled: boolean;
  onSelect: (issue: TrackerIssue, binding: TrackerBinding, trigger: HTMLButtonElement) => void;
  formatError: (error: unknown) => string;
}

interface Branch {
  items: TrackerIssue[];
  nextPage: number;
  nextPageToken?: string | null;
  hasNext: boolean;
  loaded: boolean;
  error?: string;
}

// Empty branches lose their chevron; retry/paging controls also disappear while
// loading. Keep keyboard focus on the issue card when its focused control leaves.
function keepIssueFocus(control: HTMLButtonElement | null) {
  if (!control) return;
  return () => {
    if (document.activeElement === control) {
      control.closest('li')?.querySelector<HTMLButtonElement>('button[aria-pressed]')?.focus();
    }
  };
}

// Keyed by the picker's query: changing space, binding or filters discards
// expansion and paging state together. Each branch owns its cursor and errors.
export function TrackerIssueTree({
  projectId,
  binding,
  issues,
  state,
  hierarchy,
  linkedItems,
  canExpand,
  selected,
  disabled,
  onSelect,
  formatError,
}: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [branches, setBranches] = useState<Map<string, Branch>>(new Map());
  const pending = useRef(new Map<string, object>());
  const [loading, setLoading] = useState<Set<string>>(new Set());

  useEffect(() => {
    const requests = pending.current;
    return () => requests.clear();
  }, []);

  const loadChildren = async (parent: TrackerIssue) => {
    const id = parent.resourceId;
    if (pending.current.has(id)) return;
    const branch = branches.get(id);
    const request = {};
    pending.current.set(id, request);
    setLoading((previous) => new Set(previous).add(id));
    try {
      // Search/type find the parent, but would exclude its descendants.
      // Keep the state filter, and let the provider resolve its hierarchy.
      const page = await trackersService.listIssues(
        projectId,
        binding.id,
        state,
        undefined,
        branch?.nextPage ?? 1,
        30,
        branch?.nextPageToken,
        { parent: id, ...(binding.provider === 'jira-cloud' && { withChildren: true }) },
      );
      if (pending.current.get(id) !== request) return;
      const items = new Map((branch?.items ?? []).map((issue) => [issue.resourceId, issue]));
      for (const issue of page.items) items.set(issue.resourceId, issue);
      setBranches((previous) =>
        new Map(previous).set(id, {
          items: [...items.values()],
          nextPage: (branch?.nextPage ?? 1) + 1,
          nextPageToken: page.nextPageToken,
          hasNext: page.hasNext,
          loaded: true,
        }),
      );
    } catch (error) {
      if (pending.current.get(id) !== request) return;
      setBranches((previous) =>
        new Map(previous).set(id, {
          items: [],
          nextPage: 1,
          hasNext: true,
          loaded: false,
          ...branch,
          error: formatError(error),
        }),
      );
    } finally {
      if (pending.current.get(id) === request) {
        pending.current.delete(id);
        setLoading((previous) => {
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      }
    }
  };

  const tree = useMemo(() => {
    if (!hierarchy || linkedItems) return { roots: issues, children: new Map() };
    const all = [...issues];
    for (const [parentId, branch] of branches) {
      for (const issue of branch.items) {
        // The query establishes the parent even when provider metadata omits it.
        all.push({
          ...issue,
          parent: {
            ...issue.parent,
            resourceId: parentId,
            title: issue.parent?.title ?? '',
            entityType: issue.parent?.entityType ?? null,
          },
        });
      }
    }
    return trackerIssueTree(all);
  }, [issues, branches, hierarchy, linkedItems]);

  const renderIssue = (issue: TrackerIssue, ancestors: string[] = []) => {
    const id = issue.resourceId;
    // Discovery is a graph: expanding one occurrence must not expand every
    // copy of the same idea under other links. Fetched pages are still shared.
    const expansionKey = linkedItems ? JSON.stringify([...ancestors, id]) : id;
    const branch = branches.get(id);
    const children: TrackerIssue[] = linkedItems
      ? (branch?.items ?? []).filter(
          (child) => child.resourceId !== id && !ancestors.includes(child.resourceId),
        )
      : (tree.children.get(id) ?? []);
    const expandable =
      children.length > 0 ||
      ((!branch?.loaded || branch.hasNext || !!branch.error) && canExpand(issue));
    const open = expandable && expanded.has(expansionKey);
    const busy = loading.has(id);
    const isSelected = selected?.bindingId === binding.id && selected.resourceId === id;
    const noun = linkedItems
      ? uiI18n.t('trackerIssueTree.linkedItems')
      : uiI18n.t('trackerIssueTree.childIssues');
    const label = uiI18n.t('trackerIssueTree.nounOfId', { noun, id });
    return (
      <li key={id}>
        <Collapsible
          open={open}
          onOpenChange={(nextOpen) => {
            setExpanded((previous) => {
              const next = new Set(previous);
              if (nextOpen) next.add(expansionKey);
              else next.delete(expansionKey);
              return next;
            });
            if (nextOpen && !branch?.loaded) void loadChildren(issue);
          }}
        >
          <div
            className={cn(
              'flex items-stretch border rounded-md transition-colors',
              isSelected && 'border-primary bg-primary/[0.04] ring-1 ring-primary/30',
            )}
          >
            {expandable ? (
              <CollapsibleTrigger asChild>
                <button
                  ref={keepIssueFocus}
                  type="button"
                  className="shrink-0 px-2 text-muted-foreground hover:text-foreground hover:bg-accent/40 rounded-l-md focus-visible:outline-2 focus-visible:outline-ring"
                  aria-label={`${open ? t('trackerIssueTree.collapse') : t('trackerIssueTree.expand')} ${label}`}
                  title={`${open ? t('trackerIssueTree.collapse') : t('trackerIssueTree.expand')} ${label}`}
                >
                  {open ? (
                    <ChevronDown className="h-4 w-4" aria-hidden />
                  ) : (
                    <ChevronRight className="h-4 w-4" aria-hidden />
                  )}
                </button>
              </CollapsibleTrigger>
            ) : null}
            <button
              type="button"
              disabled={disabled}
              onClick={(event) => onSelect(issue, binding, event.currentTarget)}
              aria-pressed={isSelected}
              className="flex-1 min-w-0 text-left p-2.5 rounded-md enabled:hover:bg-accent/40 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <div className="flex items-center gap-2 flex-wrap">
                {issue.entityIconUrl && (
                  <img src={issue.entityIconUrl} alt="" className="h-3.5 w-3.5 shrink-0" />
                )}
                {issue.entityType && (
                  <Badge variant="secondary" size="sm">
                    {issue.entityType}
                  </Badge>
                )}
                <span className="text-sm font-medium truncate">
                  {/^\d+$/.test(id) ? `#${id}` : id} {issue.title}
                </span>
                {isSelected && <CheckCircle2 className="h-3.5 w-3.5 text-primary shrink-0" />}
              </div>
              {issue.parent && ancestors.at(-1) !== issue.parent.resourceId && (
                <p className="text-[11px] text-muted-foreground mt-0.5 flex items-center gap-1 min-w-0">
                  <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden />
                  <span className="truncate">
                    {issue.parent.entityType ? `${issue.parent.entityType} ` : ''}
                    {issue.parent.resourceId} {issue.parent.title}
                  </span>
                </p>
              )}
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {t('trackerIssueListPanel.openedBy')} {issue.author.handle} ·{' '}
                {new Date(issue.createdAt).toLocaleDateString()}
              </p>
            </button>
          </div>
          <CollapsibleContent className="ml-4 border-l pl-3 mt-1.5">
            <ul aria-label={label} className="space-y-1.5">
              {open && children.map((child) => renderIssue(child, [...ancestors, id]))}
            </ul>
            {busy ? (
              <p
                role="status"
                className="flex items-center gap-1.5 p-2 text-xs text-muted-foreground"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                {t('trackerIssueTree.loading')} {noun}…
              </p>
            ) : branch?.error ? (
              <div className="p-2 text-xs">
                <p role="alert" className="text-destructive">
                  {branch.error}
                </p>
                <Button
                  ref={keepIssueFocus}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-1 h-7"
                  onClick={() => void loadChildren(issue)}
                  aria-label={t('trackerIssueTree.retryLabel', { label })}
                >
                  {t('common.retry')}
                </Button>
              </div>
            ) : null}
            {!busy && !branch?.error && branch?.hasNext && (
              <Button
                ref={keepIssueFocus}
                type="button"
                variant="outline"
                size="sm"
                className="mt-1 h-7"
                onClick={() => void loadChildren(issue)}
              >
                {t('intentSourcePicker.loadMore')} {label}
              </Button>
            )}
          </CollapsibleContent>
        </Collapsible>
      </li>
    );
  };

  return (
    <ul aria-label={t('trackerIssueTree.trackerIssues')} className="space-y-1.5">
      {tree.roots.map((issue) => renderIssue(issue))}
    </ul>
  );
}
