import type { IntentActivityEvent, IntentArtifact } from '@/services/intents';

// Older document events record only a title (or, for a write stamp, a type).
// Match those exact producer formats, never arbitrary words in agent prose.
function legacyDocumentName(event: IntentActivityEvent): string | undefined {
  const summary = event.summary ?? '';
  switch (event.type) {
    case 'v2.artifact.stamped':
      return /^Artifact (.+) written (?:under recorded authorization|with no recorded authorization)$/.exec(
        summary,
      )?.[1];
    case 'v2.artifact.verified':
      return /^.*? verified "(.+)" against the upstream edit$/.exec(summary)?.[1];
    case 'v2.artifact.edited':
      return /^.*? edited "(.+)"(?: — \d+ downstream artifact\(s\) marked possibly stale)?$/.exec(
        summary,
      )?.[1];
    case 'v2.artifact.created':
    case 'v2.artifact.updated':
    case 'v2.artifact.repaired':
      return /^Artifact \w+: (.+)$/.exec(summary)?.[1];
  }
}

function documentForEvent(
  event: IntentActivityEvent,
  artifacts: readonly IntentArtifact[],
): IntentArtifact | undefined {
  const id = event.detail?.artifactId;
  if (id) {
    // A recorded id wins over the prose, even when its document is unavailable.
    const matches = artifacts.filter((a) => a.id === id || a.aliases?.includes(id));
    return matches.length === 1 ? matches[0] : undefined;
  }
  const name = legacyDocumentName(event);
  if (!name) return undefined;
  // A type alone is not an identity: stamps need their producing stage.
  if (event.type === 'v2.artifact.stamped' && !event.stageInstanceId) return undefined;
  const matches = artifacts.filter((artifact) => {
    if (event.unitSlug && artifact.unitSlug !== event.unitSlug) return false;
    if (
      event.stageInstanceId &&
      ['v2.artifact.stamped', 'v2.artifact.created'].includes(event.type) &&
      artifact.createdByStageInstanceId !== event.stageInstanceId
    ) {
      return false;
    }
    return (
      artifact.title === name ||
      artifact.id === name ||
      (event.type === 'v2.artifact.stamped' && artifact.artifactType === name)
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Current documents behind an entry, including all documents in a folded entry. */
export function timelineDocuments(
  events: readonly IntentActivityEvent[],
  artifacts: readonly IntentArtifact[],
): IntentArtifact[] {
  const documents = new Map<string, IntentArtifact>();
  for (const event of events) {
    if (!event.type.startsWith('v2.artifact.')) continue;
    const artifact = documentForEvent(event, artifacts);
    // Preview selects by id. Reused ids across lanes cannot safely be opened.
    if (artifact && artifacts.filter((a) => a.id === artifact.id).length === 1) {
      documents.set(artifact.id, artifact);
    }
  }
  return [...documents.values()];
}
