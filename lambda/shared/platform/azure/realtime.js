import { WebPubSubServiceClient } from '@azure/web-pubsub';
import { createHash } from 'node:crypto';
import { PlatformError, requireIdentifier } from '../contracts.js';
import { mapWithConcurrency } from '../../concurrency.js';

const groupKey = (prefix, values) =>
  `${prefix}-${createHash('sha256').update(JSON.stringify(values)).digest('hex')}`;
const memberGroup = ({ projectId }, { userId, generation }) =>
  groupKey('membership', [
    requireIdentifier(projectId, 'projectId'),
    requireIdentifier(userId, 'userId'),
    requireIdentifier(generation, 'membership generation'),
  ]);
const eventGroup = (scope, member) =>
  groupKey('intent-member', [
    requireIdentifier(scope.intentId, 'intentId'),
    memberGroup(scope, member),
  ]);

export function createAzureRealtimePublisher({ endpoint, hub, credential, client, audience }) {
  if (typeof audience !== 'function')
    throw new PlatformError(
      'REALTIME_AUTHORIZATION_REQUIRED',
      'A current membership audience resolver is required',
    );
  if (!client) {
    const url = new URL(endpoint);
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.webpubsub.azure.com') ||
      url.username ||
      url.password ||
      url.search ||
      !credential
    )
      throw new PlatformError(
        'REALTIME_CONFIGURATION_REQUIRED',
        'An explicit HTTPS Web PubSub endpoint and identity are required',
      );
  }
  requireIdentifier(hub, 'hub');
  const service = client ?? new WebPubSubServiceClient(endpoint, credential, hub);
  const recipients = async (scope, userId = null) => {
    const members = await audience(scope, userId);
    if (!Array.isArray(members) || members.length > 5000)
      throw new PlatformError('REALTIME_AUDIENCE_INVALID', 'Realtime audience is unavailable', 503);
    const seen = new Set();
    for (const member of members) {
      memberGroup(scope, member);
      if (seen.has(member.userId) || (userId !== null && member.userId !== userId))
        throw new PlatformError(
          'REALTIME_AUDIENCE_INVALID',
          'Realtime audience is inconsistent',
          503,
        );
      seen.add(member.userId);
    }
    return members;
  };
  return Object.freeze({
    async connect({ identity, scope }) {
      if (!identity?.userId)
        throw new PlatformError('REALTIME_FORBIDDEN', 'Intent membership is required', 403);
      const [member] = await recipients(scope, identity.userId);
      if (!member)
        throw new PlatformError('REALTIME_FORBIDDEN', 'Intent membership is required', 403);
      const result = await service.getClientAccessToken({
        userId: identity.userId,
        groups: [eventGroup(scope, member), memberGroup(scope, member)],
        roles: [],
        expirationTimeInMinutes: 10,
      });
      return { url: result.url, expiresInSeconds: 600 };
    },
    async publish(scope, payload) {
      if (
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        Buffer.byteLength(JSON.stringify(payload)) > 100_000
      )
        throw new PlatformError(
          'INVALID_REALTIME_EVENT',
          'Application event must be a bounded object',
        );
      // Old tokens can reconnect only to an old admission's group. Delivery
      // resolves current memberships, so removal is not dependent on closing a socket.
      const message = structuredClone(payload);
      await mapWithConcurrency(await recipients(scope), 8, (member) =>
        service.group(eventGroup(scope, member)).sendToAll(message),
      );
    },
    async disconnectMembership({ projectId, userId, generation }) {
      await service.group(memberGroup({ projectId }, { userId, generation })).closeAllConnections({
        reason: 'space access changed',
      });
    },
    async disconnectUser(userId) {
      await service.closeUserConnections(requireIdentifier(userId, 'userId'));
    },
  });
}
