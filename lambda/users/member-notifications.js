import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { createNotificationPublisher } from '../shared/notification-publisher.js';
import { SPACE_MEMBER_NOTIFICATION } from '../shared/notification-registry.js';
import { getVal } from '../shared/trackers.js';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ persistentKeys: { component: 'users' } });
let publisher;
const publish = (requests) => {
  publisher ??= createNotificationPublisher({
    eventBridge: new EventBridgeClient({
      maxAttempts: 2,
      requestHandler: { connectionTimeout: 1000 },
    }),
  });
  return publisher.publish(requests);
};

// Called only after a new membership was committed, for direct additions and
// approved access requests. A notification failure must not undo that change.
export const notifySpaceMemberAdded = async (
  { g, projectId, userId, revision },
  send = publish,
) => {
  if (!process.env.NOTIFICATION_REQUEST_BUS && send === publish) return;
  try {
    const person = await g
      .V()
      .has('User', 'id', userId)
      .valueMap('name', 'email')
      .next()
      .catch(() => ({ value: new Map() }));
    const name = getVal(person.value, 'name') || getVal(person.value, 'email') || 'Someone';
    await send([
      {
        audience: 'space',
        eventType: SPACE_MEMBER_NOTIFICATION,
        sourceEventId: `member:${projectId}:${userId}:${revision}`,
        projectId,
        display: { memberName: String(name).toWellFormed().slice(0, 160).toWellFormed() },
      },
    ]);
  } catch (error) {
    logger.warn('New space member notification was not requested', {
      event: 'SpaceMemberNotificationFailed',
      errorName: error?.name,
    });
  }
};
