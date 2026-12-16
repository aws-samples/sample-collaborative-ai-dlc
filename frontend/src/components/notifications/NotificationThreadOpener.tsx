// Opens the thread of a mention or reply entry once its intent is shown. The
// link of such an entry is the page of the intent with the thread in the
// `discussion` parameter (lambda/shared/notification-registry.js); this
// component, mounted with the app header, hands it to the discussion provider.

import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useDiscussions } from '@/components/discussion/DiscussionProvider';
import type { DiscussionScope } from '@/services/discussions';

export function NotificationThreadOpener() {
  const location = useLocation();
  const discussions = useDiscussions();
  const scope = discussions?.scope ?? null;
  const openDiscussionById = discussions?.openDiscussionById;
  const discussionId = new URLSearchParams(location.search).get('discussion');
  // The provider closes its thread in an effect when the intent changes, and
  // that effect runs after the effects of this component. Taking the scope
  // into state first opens the thread one render after that reset.
  const [settledScope, setSettledScope] = useState<DiscussionScope | null>(null);
  const opened = useRef<string | null>(null);

  useEffect(() => setSettledScope(scope), [scope]);

  // The parameter stays in the address, so the thread is opened once per
  // navigation: closing it keeps it closed.
  useEffect(() => {
    if (!discussionId || !openDiscussionById || !scope || settledScope !== scope) return;
    if (scope.kind !== 'intent') return;
    if (opened.current === location.key) return;
    opened.current = location.key;
    openDiscussionById(discussionId);
  }, [discussionId, openDiscussionById, scope, settledScope, location.key]);

  return null;
}
