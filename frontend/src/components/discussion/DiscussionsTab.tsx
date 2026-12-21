import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { MessageSquare, CheckCircle2, Search, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getTimeAgo } from '@/lib/timeAgo';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { discussionsService } from '@/services/discussions';
import type { Discussion, SearchResult } from '@/services/discussions';
import { useDiscussions } from './DiscussionProvider';

// ActivityPanel "Discussions" tab: all threads of the sprint with
// anchor badge, unread/total counts, resolved state + summary tooltip, and a
// filter bar (text → search endpoint, open/resolved). Clicking a row swaps
// the tab to the shared non-modal DiscussionPanel.

const ENTITY_LABELS: Record<string, string> = {
  get sprint() {
    return uiI18n.t('discussionPanel.sprint');
  },
  get inception() {
    return uiI18n.t('navigation.inception');
  },
  get question() {
    return uiI18n.t('discussionPanel.question');
  },
  get requirement() {
    return uiI18n.t('discussionsTab.req');
  },
  userstory: 'Story',
  task: 'Task',
  get review() {
    return uiI18n.t('navigation.review');
  },
  get generalinfo() {
    return uiI18n.t('discussionsTab.info');
  },
  // v2 intent-scoped anchors.
  get intent() {
    return uiI18n.t('intent.singular');
  },
  get artifact() {
    return uiI18n.t('toolsRegistry.artifact');
  },
  get item() {
    return uiI18n.t('discussionPanel.item');
  },
};

const EMPTY_DISCUSSIONS: Discussion[] = [];

type StatusFilter = 'all' | 'open' | 'resolved';

export function DiscussionsTab() {
  const { t } = useTranslation();
  const ctx = useDiscussions();
  const scope = ctx?.scope ?? null;
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchResults, setSearchResults] = useState<SearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);

  // Text search (≥3 chars, debounced) goes to the bounded search endpoint;
  // shorter queries fall back to the local list.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3 || !scope) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      discussionsService
        .search(scope, {
          q,
          status: statusFilter === 'all' ? undefined : statusFilter,
        })
        .then((r) => setSearchResults(r.results))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 350);
    return () => clearTimeout(timer);
  }, [query, statusFilter, scope]);

  const discussions = ctx?.discussions ?? EMPTY_DISCUSSIONS;
  const filtered = useMemo(
    () => discussions.filter((d) => statusFilter === 'all' || d.status === statusFilter),
    [discussions, statusFilter],
  );

  if (!ctx) return null;

  return (
    <div className="flex flex-col h-full">
      {/* Filter bar */}
      <div className="p-2 space-y-1.5 border-b">
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('discussionsTab.searchMessagesMin3Chars')}
            className="h-7 pl-7 text-xs"
          />
          {searching && (
            <Loader2 className="absolute right-2 top-1/2 -translate-y-1/2 h-3 w-3 animate-spin text-muted-foreground" />
          )}
        </div>
        <div className="flex gap-1">
          {(['all', 'open', 'resolved'] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setStatusFilter(s)}
              className={cn(
                'px-2 py-0.5 rounded text-2xs capitalize border',
                statusFilter === s
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'text-muted-foreground hover:bg-muted',
              )}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {/* Search results */}
      {searchResults !== null ? (
        <div className="p-2 space-y-1">
          {searchResults.length === 0 && !searching && (
            <p className="text-center text-xs text-muted-foreground py-6">
              {t('discussionsTab.noMatches')}
            </p>
          )}
          {searchResults.map((r, i) => (
            <button
              key={`${r.discussion.id}-${r.message?.id ?? i}`}
              type="button"
              className="w-full text-left rounded-md border p-2 hover:bg-muted/50"
              onClick={() => ctx.openDiscussionById(r.discussion.id)}
            >
              <div className="flex items-center gap-1.5">
                <Badge variant="outline" className="text-2xs h-4 px-1 shrink-0">
                  {ENTITY_LABELS[r.discussion.entityType] || r.discussion.entityType}
                </Badge>
                <span className="text-xs font-medium truncate">
                  {r.discussion.entityTitle || t('discussionPanel.discussion')}
                </span>
              </div>
              {r.message && (
                <p className="text-[11px] text-muted-foreground line-clamp-2 mt-1">
                  <span className="font-medium">{r.message.authorName}: </span>
                  {r.message.content}
                </p>
              )}
            </button>
          ))}
        </div>
      ) : (
        /* Thread list */
        <div className="p-2 space-y-1">
          {filtered.length === 0 && (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <MessageSquare className="h-5 w-5 text-muted-foreground mb-2" />
              <p className="text-xs text-muted-foreground">
                {t('discussionsTab.noDiscussionsYet')}
              </p>
              <p className="text-2xs text-muted-foreground/60 mt-0.5">
                {scope?.kind === 'sprint'
                  ? uiI18n.t('discussionsTab.v1DiscussionsAreReadOnly')
                  : t('discussionsTab.openOneFromAnyQuestionArtifactOr')}
              </p>
            </div>
          )}
          {filtered.map((d) => (
            <DiscussionRow key={d.id} d={d} onOpen={() => ctx.openDiscussionById(d.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

function DiscussionRow({ d, onOpen }: { d: Discussion; onOpen: () => void }) {
  const { t } = useTranslation();
  const unread = d.unreadCount ?? 0;
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        'w-full text-left rounded-md border p-2 hover:bg-muted/50',
        unread > 0 && 'border-primary/40',
      )}
    >
      <div className="flex items-center gap-1.5">
        <Badge variant="outline" className="text-2xs h-4 px-1 shrink-0">
          {ENTITY_LABELS[d.entityType] || d.entityType}
        </Badge>
        <span className={cn('text-xs truncate flex-1', unread > 0 && 'font-semibold')}>
          {d.entityTitle || t('discussionPanel.discussion')}
        </span>
        {d.status === 'resolved' ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <CheckCircle2 className="h-3 w-3 text-agent-success shrink-0" />
            </TooltipTrigger>
            <TooltipContent className="max-w-60">
              {d.resolutionSummary ||
                t('discussionsTab.resolvedByValue', {
                  value: d.resolvedByName || uiI18n.t('common.aMember'),
                })}
            </TooltipContent>
          </Tooltip>
        ) : null}
        {unread > 0 && (
          <span className="min-w-[16px] h-4 px-1 rounded-full bg-primary text-primary-foreground text-2xs font-semibold flex items-center justify-center shrink-0">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 mt-1 text-2xs text-muted-foreground">
        <span>
          {d.messageCount ?? 0}{' '}
          {uiI18n.t('quantities.messageLabel', { count: d.messageCount ?? 0 })}
        </span>
        <span>·</span>
        <span>{getTimeAgo(d.lastMessageAt)}</span>
      </div>
    </button>
  );
}
