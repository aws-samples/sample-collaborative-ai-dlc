// Opens the thread of a mention or reply entry once its intent is shown. The
// entry navigates to the intent with the thread in the router state; this
// component, mounted with the app header, hands it to the discussion provider.

import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useDiscussions } from '@/components/discussion/DiscussionProvider';
import type { NotificationThreadTarget } from '@/lib/notificationKinds';
import type { DiscussionScope } from '@/services/discussions';

// Router state survives a reload and can be anything a page put there.
const threadOf = (state: unknown): NotificationThreadTarget | null => {
  const thread = (state as { notificationThread?: Partial<NotificationThreadTarget> } | null)
    ?.notificationThread;
  return typeof thread?.projectId === 'string' &&
    typeof thread.intentId === 'string' &&
    typeof thread.discussionId === 'string'
    ? (thread as NotificationThreadTarget)
    : null;
};

export function NotificationThreadOpener() {
  const location = useLocation();
  const discussions = useDiscussions();
  const scope = discussions?.scope ?? null;
  const openDiscussionById = discussions?.openDiscussionById;
  const thread = threadOf(location.state);
  // The provider closes its thread in an effect when the intent changes, and
  // that effect runs after the effects of this component. Taking the scope
  // into state first opens the thread one render after that reset.
  const [settledScope, setSettledScope] = useState<DiscussionScope | null>(null);
  const opened = useRef<string | null>(null);

  useEffect(() => setSettledScope(scope), [scope]);

  useEffect(() => {
    if (!thread || !openDiscussionById || !scope || settledScope !== scope) return;
    if (
      scope.kind !== 'intent' ||
      scope.projectId !== thread.projectId ||
      scope.intentId !== thread.intentId
    )
      return;
    if (opened.current === location.key) return;
    opened.current = location.key;
    openDiscussionById(thread.discussionId);
  }, [thread, openDiscussionById, scope, settledScope, location.key]);

  return null;
}
