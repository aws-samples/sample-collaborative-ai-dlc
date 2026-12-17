import { useState } from 'react';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { IntentGraphPopover } from './IntentGraphPopover';
import { DerivedItemCountChip } from './DerivedItemCountChip';
import { ArtifactEditControls, ArtifactStaleBadge } from './ArtifactEditControls';
import { ArtifactContentEditor } from './ArtifactContentEditor';
import { ArtifactHistoryDrawer } from './ArtifactHistoryDrawer';
import { ArtifactCard } from './ArtifactCard';
import type { GraphNeighbor } from '@/hooks/useIntentGraph';
import type { IntentArtifact } from '@/services/intents';

export function ArtifactViewer({
  artifact,
  graphNeighbors = [],
  derivedItemCount = 0,
  onRetryContent,
}: {
  artifact: IntentArtifact;
  graphNeighbors?: GraphNeighbor[];
  derivedItemCount?: number;
  onRetryContent?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <ArtifactCard
      artifact={artifact}
      onRetryContent={onRetryContent}
      badges={<ArtifactStaleBadge artifact={artifact} />}
      controls={
        <>
          {!editing && (
            <ArtifactEditControls artifact={artifact} onStartEdit={() => setEditing(true)} />
          )}
          <ArtifactHistoryDrawer artifact={artifact} />
          <DerivedItemCountChip artifactId={artifact.id} count={derivedItemCount} />
          <IntentGraphPopover neighbors={graphNeighbors} className="shrink-0" />
          <DiscussButton
            entityType="artifact"
            entityId={artifact.id}
            entityTitle={artifact.title || artifact.id}
            className="shrink-0"
          />
        </>
      }
      editor={
        editing ? (
          <ArtifactContentEditor artifact={artifact} onDone={() => setEditing(false)} />
        ) : undefined
      }
    />
  );
}
