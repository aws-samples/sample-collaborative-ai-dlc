import { invalidateTrackerBindingsByDelegator } from './tracker-binding-delegation.js';
import { invalidateProjectBindingsByDelegator } from './source-control-bindings.js';
import { personalRecipientKey } from './notification-store-record.js';

// Invalidate delegated access before removing membership. If an invalidation
// fails, membership remains discoverable so the whole operation can be retried.
//
// With `notifications` (the notification store), the notification records the
// member has of the space are deleted as well: a removed member keeps no
// notification of the space, and so no excerpt of its messages. They are
// deleted before the membership is removed, for the same reason as above, and
// once more after it, which takes the records that were written for the member
// in between. Account deletion passes no store: the records of a deleted user
// are left to expire.
export const removeSpaceMember = async ({
  g,
  ddb,
  store,
  notifications,
  spaceId,
  userId,
  actorId,
  before,
  remainingOwner,
  userDeletion = false,
}) => {
  const deleteNotifications = async () => {
    await notifications?.deleteProjectNotifications({
      recipientKey: personalRecipientKey(userId),
      projectId: spaceId,
    });
  };
  await invalidateTrackerBindingsByDelegator(g, userId, 'delegator_removed', spaceId);
  await invalidateProjectBindingsByDelegator(ddb, spaceId, userId, 'delegator_removed', {
    actor: actorId,
  });
  await deleteNotifications();
  if (userDeletion) {
    await store.removeUserMembership({ spaceId, userId, actorId, before, remainingOwner });
  } else {
    await store.change({
      spaceId,
      userId,
      actorId,
      role: null,
      before,
      remainingOwner,
      action: 'member-removed',
    });
  }
  await deleteNotifications();
};
