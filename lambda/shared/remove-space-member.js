import { invalidateTrackerBindingsByDelegator } from './tracker-binding-delegation.js';
import { invalidateProjectBindingsByDelegator } from './source-control-bindings.js';

// Invalidate delegated access before removing membership. If an invalidation
// fails, membership remains discoverable so the whole operation can be retried.
export const removeSpaceMember = async ({
  g,
  ddb,
  store,
  spaceId,
  userId,
  actorId,
  before,
  remainingOwner,
  userDeletion = false,
}) => {
  await invalidateTrackerBindingsByDelegator(g, userId, 'delegator_removed', spaceId);
  await invalidateProjectBindingsByDelegator(ddb, spaceId, userId, 'delegator_removed', {
    actor: actorId,
  });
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
};
