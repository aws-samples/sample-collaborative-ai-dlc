import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { artifactReference } from '@/contexts/artifactContent';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { artifactAccent } from '@/components/intent/artifactAccent';
import { IntentGraphPopover } from '@/components/intent/IntentGraphPopover';
import { DerivedItemCountChip } from '@/components/intent/DerivedItemCountChip';
import { ArtifactEditControls, ArtifactStaleBadge } from '@/components/intent/ArtifactEditControls';
import { ArtifactContentEditor } from '@/components/intent/ArtifactContentEditor';
import { ArtifactHistoryDrawer } from '@/components/intent/ArtifactHistoryDrawer';
import { ArtifactContent } from '@/components/intent/ArtifactContent';
import { ArtifactBodyStatus } from '@/components/intent/ArtifactBodyStatus';
import { rendersAsHtml } from '@/components/intent/ArtifactHtmlFrame';
import type { GraphNeighbor } from '@/hooks/useIntentGraph';
import type { IntentArtifact } from '@/services/intents';
import { ChevronDown } from 'lucide-react';
import { sentenceCaseSlug } from '@/lib/timelineEvents';

// V2 artifact card, modeled on v1's ArtifactCard visual language
// (type-colored left border) but fed by the intent detail DTO. Artifacts are
// primary run output, so they stay in the main pane. `id` anchors the
// stage-detail "produced artifact" jump links and the graph popover's in-page
// navigation. `graphNeighbors`/`derivedItemCount` are supplied by the panel
// (one shared graph fetch) — both optional so the card renders standalone.
//
// Post-hoc editing: the card hosts the drift badge + edit affordances
// (ArtifactEditControls) and swaps the rendered markdown for the inline
// collaborative editor while editing.

// Bodies beyond this many characters start collapsed behind a "Show more".
const COLLAPSE_CHARS = 1200;

export function ArtifactViewer({
  artifact,
  graphNeighbors = [],
  derivedItemCount = 0,
  onRetryContent,
}: {
  artifact: IntentArtifact;
  graphNeighbors?: GraphNeighbor[];
  derivedItemCount?: number;
  /** Retries a body that failed to load. */
  onRetryContent?: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);

  const content = artifact.content ?? '';
  const html = rendersAsHtml(artifact.artifactType, content);
  const collapsible = !html && content.length > COLLAPSE_CHARS;
  const shown = collapsible && !expanded ? `${content.slice(0, COLLAPSE_CHARS)}…` : content;

  // Rewind lineage (docs/v2-steering.md): a superseded artifact came from a
  // rewound stage attempt; it is kept (dimmed) until the re-run rehabilitates
  // or replaces it.
  const superseded = Boolean(artifact.supersededAt);

  return (
    <Card
      id={`artifact-${artifactReference(artifact)}`}
      className={cn(
        'border-l-[3px] scroll-mt-4',
        artifactAccent(artifact.artifactType).borderL,
        superseded && 'opacity-60',
      )}
    >
      <CardContent className="p-3">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {artifact.artifactType && (
                <span className="text-2xs font-medium text-muted-foreground">
                  {sentenceCaseSlug(artifact.artifactType)}
                </span>
              )}
              {superseded && (
                <Badge
                  variant="outline"
                  className="bg-muted px-1.5 py-0 text-2xs text-muted-foreground"
                  title={t('artifactViewer.supersededByARewindTheReRun')}
                >
                  {t('artifactViewer.superseded')}
                </Badge>
              )}
              <ArtifactStaleBadge artifact={artifact} />
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {artifact.createdAt && new Date(artifact.createdAt).toLocaleString()}
              {artifact.editedAt && (
                <>
                  {' '}
                  {t('artifactViewer.editedBy')}{' '}
                  {artifact.editOrigin === 'quorum'
                    ? 'Quorum'
                    : artifact.editedByName || uiI18n.t('common.aMember')}{' '}
                  {new Date(artifact.editedAt).toLocaleString()}
                </>
              )}
            </p>
          </div>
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
        </div>

        {editing ? (
          <ArtifactContentEditor artifact={artifact} onDone={() => setEditing(false)} />
        ) : (
          <>
            <ArtifactBodyStatus artifact={artifact} onRetry={onRetryContent} className="mt-2" />
            {content && (
              <div className="prose prose-sm dark:prose-invert mt-2 max-w-none">
                <ArtifactContent
                  artifactType={artifact.artifactType}
                  content={shown}
                  title={artifact.title}
                />
              </div>
            )}
            {collapsible && (
              <Button
                size="sm"
                variant="ghost"
                className="mt-1 h-6 gap-1 px-2 text-[11px] text-muted-foreground"
                onClick={() => setExpanded((v) => !v)}
              >
                <ChevronDown
                  className={cn('h-3 w-3 transition-transform', expanded && 'rotate-180')}
                />
                {expanded ? t('work.less') : t('artifactViewer.showMore')}
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
