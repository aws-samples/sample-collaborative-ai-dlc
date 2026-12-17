import { artifactReference } from '@/contexts/artifactContent';
import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { artifactAccent } from '@/components/intent/artifactAccent';
import { ArtifactContent } from '@/components/intent/ArtifactContent';
import { ArtifactBodyStatus } from '@/components/intent/ArtifactBodyStatus';
import { rendersAsHtml } from '@/components/intent/ArtifactHtmlFrame';
import type { IntentArtifact } from '@/services/intents';
import { ChevronDown } from 'lucide-react';
import { sentenceCaseSlug } from '@/lib/timelineEvents';

// Bodies beyond this many characters start collapsed behind a "Show more".
const COLLAPSE_CHARS = 1200;

export type ArtifactCardData = Pick<IntentArtifact, 'id' | 'title' | 'content'> &
  Partial<
    Pick<
      IntentArtifact,
      | 'contentKey'
      | 'artifactType'
      | 'createdAt'
      | 'editedAt'
      | 'editOrigin'
      | 'editedByName'
      | 'supersededAt'
      | 'contentUnavailable'
    >
  >;

export function ArtifactCard({
  artifact,
  onRetryContent,
  heading,
  badges,
  controls,
  editor,
}: {
  artifact: ArtifactCardData;
  heading?: ReactNode;
  badges?: ReactNode;
  controls?: ReactNode;
  editor?: ReactNode;
  /** Retries a body that failed to load. */
  onRetryContent?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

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
            {heading}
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
                  title="Superseded by a rewind — the re-run will update or replace it"
                >
                  superseded
                </Badge>
              )}
              {badges}
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {artifact.createdAt && new Date(artifact.createdAt).toLocaleString()}
              {artifact.editedAt && (
                <>
                  {' '}
                  · edited by{' '}
                  {artifact.editOrigin === 'quorum'
                    ? 'Quorum'
                    : artifact.editedByName || 'a member'}{' '}
                  {new Date(artifact.editedAt).toLocaleString()}
                </>
              )}
            </p>
          </div>
          {controls}
        </div>

        {editor ?? (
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
                {expanded ? 'Show less' : 'Show more'}
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
