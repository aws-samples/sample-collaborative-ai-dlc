import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { Logger } from '@aws-lambda-powertools/logger';
import { createNotificationSettings } from '../shared/notification-settings.js';
import { membershipStore } from '../shared/space-membership.js';
import { createUserDeletionService, requireScheduledTime } from '../shared/user-deletion.js';
import { deletionDdb, openUserDeletionGraph } from '../shared/user-deletion-clients.js';

const cognito = new CognitoIdentityProviderClient({});
const logger = new Logger({ persistentKeys: { component: 'user-access-cleanup' } });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  // Reject a malformed event before opening a Neptune connection.
  requireScheduledTime(event?.scheduledTime);
  const graph = await openUserDeletionGraph();
  try {
    const result = await createUserDeletionService({
      store: membershipStore,
      cognito,
      userPoolId: process.env.COGNITO_USER_POOL_ID,
      g: graph.g,
      ddb: deletionDdb,
      notificationSettings: createNotificationSettings({ ddb: deletionDdb }),
      logger,
    }).cleanup({ scheduledTime: event?.scheduledTime });
    logger.info('User access cleanup finished', result);
    if (result.failures) throw new Error(`${result.failures} user access cleanups failed`);
    return result;
  } catch (error) {
    logger.error('User access cleanup failed', error);
    throw error;
  } finally {
    await graph.close();
  }
};
