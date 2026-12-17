import { compareBy } from '../discussion-contract.js';
import { EngineGraphError, EngineGraphScopeError } from './graph-contract.js';

export const DISCUSSION_MAX_MESSAGE_CONTENT = 2000;
export const DISCUSSION_MAX_RECENT_MESSAGES = 40;
export const DISCUSSION_MAX_SELECTED_MESSAGES = 100;
export const DISCUSSION_MAX_ANCHOR_CONTENT = 12 * 1024;

const boundedMessage = (message) => ({
  ...message,
  content: String(message.content ?? '').slice(0, DISCUSSION_MAX_MESSAGE_CONTENT),
});

/** Assemble the existing assist DTO from authorized, provider-owned reads. */
export async function readDiscussionContext({
  discussion,
  thread,
  messageId,
  selectedMessageIds = [],
  readArtifact,
  readAnchor,
  readIntentMap,
}) {
  if (!discussion) throw new EngineGraphError('Discussion not found', 'not_found');
  const ids = new Set(thread.map((message) => message.id));
  if (!ids.has(messageId) || selectedMessageIds.some((id) => !ids.has(id)))
    throw new EngineGraphScopeError('message_not_in_thread');
  const messages = thread
    .filter((message) => message.id !== messageId)
    .toSorted(compareBy('createdAt'));
  const selectedIds = new Set(selectedMessageIds);
  const selected = messages.filter((message) => selectedIds.has(message.id));
  const recent = messages
    .filter((message) => !selectedIds.has(message.id))
    .slice(-DISCUSSION_MAX_RECENT_MESSAGES);
  const references = new Map();
  // Explicit selections precede recent messages; redacted attachments never return.
  for (const message of [...selected, ...recent.toReversed()].filter((entry) => !entry.redacted)) {
    for (const reference of message.attachments) {
      if (reference.kind !== 'artifact') continue;
      const key = JSON.stringify([
        reference.artifactId,
        reference.logicalKey ?? null,
        reference.versionId,
      ]);
      const existing = references.get(key);
      if (existing) {
        if (!existing.messageIds.includes(message.id)) existing.messageIds.push(message.id);
      } else references.set(key, { ...reference, messageIds: [message.id] });
    }
  }
  const sharedArtifacts = [];
  for (const reference of [...references.values()].slice(0, 20)) {
    const artifact = await readArtifact(reference);
    sharedArtifacts.push({
      ...reference,
      ...artifact,
      content: artifact.content?.slice(0, DISCUSSION_MAX_ANCHOR_CONTENT),
      truncated: (artifact.content?.length ?? 0) > DISCUSSION_MAX_ANCHOR_CONTENT,
    });
  }
  let anchor = await readAnchor();
  if (anchor?.content) {
    anchor = {
      ...anchor,
      content: String(anchor.content).slice(0, DISCUSSION_MAX_ANCHOR_CONTENT),
    };
  }
  return {
    discussion,
    selected: selected.map(boundedMessage),
    recent: recent.map(boundedMessage),
    anchor: anchor ?? null,
    intentMap: await readIntentMap(),
    sharedArtifacts,
  };
}
