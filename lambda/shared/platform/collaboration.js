import {
  signRealtimeToken,
  requiredScopeForYjsDoc,
  parseStageDocument,
} from '../realtime-token.js';
import { spacePermissions } from '../space-role-policy.js';
import { executionPlatform, PlatformError } from './contracts.js';
import { editBlockReason } from '../artifact-impact.js';

const denied = Object.freeze({ read: false, write: false, manage: false });
const decodeTarget = (encoded) => {
  try {
    const decoded = decodeURIComponent(encoded);
    return encodeURIComponent(decoded) === encoded ? decoded : null;
  } catch {
    return null;
  }
};

/** Application identities and current membership, not Entra display claims, authorize rooms. */
export function createCollaborationAccess(platform, { secret, clock = Date.now }) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32)
    throw new PlatformError(
      'COLLABORATION_SECRET_REQUIRED',
      'A configured 256-bit document-token secret is required',
      503,
    );
  const memberAccess = async (projectId, userId) => {
    if (await platform.membership.getUserDeletion(userId)) return denied;
    const member = await platform.membership.get(projectId, userId);
    const permissions = spacePermissions(member?.membershipRole);
    return permissions.read ? { ...permissions, spaceId: projectId } : denied;
  };
  return Object.freeze({
    async issueToken(user, { projectId, intentId }) {
      const access = await memberAccess(projectId, user.userId);
      if (!access.read)
        throw new PlatformError('SPACE_FORBIDDEN', 'Space membership required', 403);
      const scopes = [`project:${projectId}`];
      if (intentId) {
        const meta = await platform.execution.getExecution(intentId);
        if (!meta || meta.projectId !== projectId)
          throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
        scopes.unshift(`intent:${intentId}`);
      }
      const now = clock();
      const ttlSeconds = Math.min(600, user.expiresAt - Math.floor(now / 1000));
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1)
        throw new PlatformError(
          'INVALID_ACCESS_TOKEN',
          'A current API access token is required',
          401,
        );
      return signRealtimeToken({ sub: user.userId, scopes, ttlSeconds, now }, secret);
    },
    async lookup({ sub, scope, docName }) {
      if (!sub || requiredScopeForYjsDoc(docName) !== scope || !scope?.startsWith('intent:'))
        return denied;
      const intentId = scope.slice('intent:'.length);
      const meta = await platform.execution.getExecution(intentId);
      if (!meta) return denied;
      const access = await memberAccess(meta.projectId, sub);
      if (!access.read) return denied;
      const readOnly = { ...access, write: false };
      const actual = executionPlatform(meta);
      const owned =
        Object.keys(platform.binding).every((key) => actual[key] === platform.binding[key]) &&
        !meta.migration?.historical;
      if (docName === `intent-draft-${intentId}`)
        return {
          ...access,
          write:
            access.write && owned && meta.status === 'DRAFT' && meta.configurationPending === true,
        };
      if (docName === `intent-presence-${intentId}`)
        return { ...access, write: access.write && owned };
      const discussionPrefix = `intent-discussion-${intentId}-`;
      if (docName.startsWith(discussionPrefix)) {
        const id = decodeTarget(docName.slice(discussionPrefix.length));
        if (!id) return denied;
        try {
          await platform.discussions.get(
            { projectId: meta.projectId, intentId },
            { userId: sub },
            id,
          );
        } catch (error) {
          if (error instanceof PlatformError && [403, 404].includes(error.statusCode))
            return denied;
          throw error;
        }
        return { ...access, write: access.write && owned };
      }
      const stage = parseStageDocument(docName);
      const target = stage?.target && decodeTarget(stage.target);
      if (!target || stage.intentId !== intentId) return denied;
      if (stage.kind === 'artifact') {
        const parts = /^(.+)-epoch-(legacy|[\da-f-]{36})$/i.exec(target);
        if (!parts) return denied;
        let artifact;
        try {
          artifact = await platform.knowledge.getArtifactMetadata(
            { projectId: meta.projectId, intentId },
            { artifactId: parts[1] },
          );
        } catch (error) {
          if (error.code === 'ambiguous_artifact') return denied;
          throw error;
        }
        if (
          !artifact ||
          (artifact.collaborationKey ?? artifact.id) !== parts[1] ||
          (artifact.collaborationEpoch ?? 'legacy') !== parts[2]
        )
          return denied;
        if (
          !owned ||
          !access.write ||
          artifact.supersededAt ||
          editBlockReason({ meta, quorumEdits: await platform.execution.listQuorumEdits(intentId) })
        )
          return readOnly;
        const instance = artifact.provenance?.stageInstanceId;
        const stageRow = instance ? await platform.execution.getStage(intentId, instance) : null;
        return {
          ...access,
          write: await platform.authorization.stage({
            meta,
            userId: sub,
            stageIds: [stageRow?.stageId],
            action: 'decide',
          }),
        };
      } else if (!(await platform.execution.getHumanTask(intentId, target))) return denied;
      // Gate/answer documents still require the canonical answer and durable
      // signal path before their rooms may accept edits.
      return readOnly;
    },
  });
}
