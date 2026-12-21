import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MessageSquare } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useDiscussions } from './DiscussionProvider';
import type { OpenDiscussionArgs } from './DiscussionProvider';

// DiscussButton: the entry-point affordance with a discussion-aware
// badge — count pill when unreadCount > 0, subtle dot when a thread exists
// with messages but nothing unread. Renders nothing when no
// DiscussionProvider is mounted (outside a sprint).
//
// v1 sprint discussions are read-only: on a sprint scope the button only
// OPENS an existing thread for viewing — when no thread exists there is
// nothing to create, so it renders nothing.

interface Props extends OpenDiscussionArgs {
  className?: string;
}

export function DiscussButton({
  entityType,
  entityId,
  entityTitle,
  questionIndex,
  className,
}: Props) {
  const { t } = useTranslation();
  const discussions = useDiscussions();
  if (!discussions) return null;

  const thread = discussions.discussionFor(entityType, entityId, questionIndex);
  const unread = thread?.unreadCount ?? 0;
  const ongoing = (thread?.messageCount ?? 0) > 0;

  // Read-only sprint scope: no thread → no creation affordance.
  const readOnly = discussions.scope?.kind === 'sprint';
  if (readOnly && !thread) return null;

  const label =
    unread > 0
      ? t('discussButton.discussUnreadUnread', { unread })
      : ongoing
        ? t('discussButton.discussOngoing')
        : t('discussButton.discuss');

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn('h-6 w-6 relative', className)}
          onClick={(e) => {
            e.stopPropagation();
            if (thread) {
              discussions.openDiscussionById(thread.id);
            } else {
              discussions.openDiscussion({ entityType, entityId, entityTitle, questionIndex });
            }
          }}
          aria-label={
            questionIndex === undefined
              ? label
              : uiI18n.t('discussButton.labelQuestionValue', { label, value: questionIndex + 1 })
          }
        >
          <MessageSquare className={cn('h-3 w-3', (unread > 0 || ongoing) && 'text-primary')} />
          {unread > 0 ? (
            <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-0.5 rounded-full bg-primary text-primary-foreground text-2xs font-semibold flex items-center justify-center">
              {unread > 99 ? '99+' : unread}
            </span>
          ) : ongoing ? (
            <span className="absolute top-0 right-0 h-1.5 w-1.5 rounded-full bg-primary/60" />
          ) : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {unread > 0
          ? t('discussButton.discussUnreadUnread2', { unread })
          : ongoing
            ? t('discussButton.discussOngoing2')
            : t('discussButton.discuss')}
      </TooltipContent>
    </Tooltip>
  );
}
