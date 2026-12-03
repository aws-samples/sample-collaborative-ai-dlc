import { flattenVertexMap } from './graph-rows.js';
import { discussionAttachmentKey } from './discussion-attachments.js';
import { validateAttachmentDescriptor } from './attachment-validation.js';

export const authorizedDiscussionFile = async ({
  g,
  store,
  intentId,
  discussionId,
  messageId,
  attachmentId,
}) => {
  const vertex = await g
    .V()
    .has('Discussion', 'id', discussionId)
    .has('intent_id', intentId)
    .out('HAS_MESSAGE')
    .has('DiscussionMessage', 'id', messageId)
    .valueMap()
    .next();
  if (vertex.done) return null;
  const message = flattenVertexMap(vertex.value);
  if (message.redacted === true || message.redacted === 'true') return null;
  const claim = await store.getMessage({ intentId, discussionId }, messageId);
  if (!claim || claim.state === 'removed') return null;
  const file = (await store.read(intentId, discussionId))?.files.find(
    (entry) => entry.attachmentId === attachmentId,
  );
  if (file?.status !== 'ready' || !file.references) return null;
  const descriptor = validateAttachmentDescriptor(file).value;
  if (
    !descriptor ||
    !file.s3VersionId ||
    file.s3Key !==
      discussionAttachmentKey(
        'committed',
        intentId,
        discussionId,
        attachmentId,
        descriptor.extension,
      )
  ) {
    return null;
  }
  let references;
  try {
    references = JSON.parse(message.attachments || '[]');
  } catch {
    return null;
  }
  return Array.isArray(references) &&
    references.some(
      (ref) => ref.attachmentId === attachmentId && ref.versionId === file.s3VersionId,
    )
    ? file
    : null;
};
