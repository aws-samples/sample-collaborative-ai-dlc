import { useId } from 'react';
import { ChevronRight, Inbox } from 'lucide-react';
import { artifactReference } from '@/contexts/artifactContent';
import { useIntent } from '@/contexts/IntentContext';
import type { GraphNeighbor } from '@/hooks/useIntentGraph';
import type { IntentArtifact, IntentGraphNode } from '@/services/intents';
import { ArtifactStaleBadge } from '@/components/intent/ArtifactEditControls';
import { DerivedItemRow } from '@/components/intent/DerivedItemRow';
import { isQuestionsDocument } from '@/components/intent/stageReviewModel';
import { Badge } from '@/components/ui/badge';
import { Disclosure } from '@/components/ui/disclosure';
import { EmptyState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { sentenceCaseSlug } from '@/lib/timelineEvents';
import { cn } from '@/lib/utils';

// What the stage produced, as a reviewer can take it in: one entry per
// document with the agent's summary, and the items identified in them. The
// full text is one step away: a document or an item opens in the Preview tab
// of the activity panel, beside the decision, where it can also be edited,
// compared with earlier versions and discussed. The stage's questions file is
// listed last and folded: its answers came from people.

// Canonical types first, unknown ones alphabetically after; a StoryMapEntry is
// a slug-only view of a Story and stays out.
const ITEM_TYPE_ORDER = ['Requirement', 'Story', 'Persona', 'Component', 'Decision', 'Contract'];
const HIDDEN_ITEM_TYPES = new Set(['StoryMapEntry']);
const ITEM_GROUP_LABELS: Record<string, [singular: string, plural: string]> = {
  Requirement: ['requirement', 'requirements'],
  Story: ['story', 'stories'],
  Persona: ['persona', 'personas'],
  Component: ['component', 'components'],
  Decision: ['decision', 'decisions'],
  Contract: ['contract', 'contracts'],
};

/** The identified items a review lists (a StoryMapEntry is left out). */
export function reviewableItems(items: IntentGraphNode[]): IntentGraphNode[] {
  return items.filter((item) => !HIDDEN_ITEM_TYPES.has(item.type));
}

function groupItemsByType(items: IntentGraphNode[]): [string, IntentGraphNode[]][] {
  const byType = new Map<string, IntentGraphNode[]>();
  for (const item of items) {
    if (!byType.has(item.type)) byType.set(item.type, []);
    byType.get(item.type)!.push(item);
  }
  return [...byType.entries()].toSorted(([a], [b]) => {
    const ia = ITEM_TYPE_ORDER.indexOf(a);
    const ib = ITEM_TYPE_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

function itemGroupName(type: string, count: number): string {
  const names = ITEM_GROUP_LABELS[type];
  if (names) return names[count === 1 ? 0 : 1];
  return sentenceCaseSlug(type).toLowerCase();
}

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const counted = (count: number, singular: string, plural: string) =>
  `${count} ${count === 1 ? singular : plural}`;

// The type of a document is its output name ("component-methods"), which most
// titles repeat; it is shown only when it says something the title does not.
const plainWords = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');

function DocumentEntry({ artifact, className }: { artifact: IntentArtifact; className?: string }) {
  const { openArtifactPreview, previewArtifactId } = useIntent();
  const reference = artifactReference(artifact);
  const title = artifact.title || artifact.id;
  const claims = artifact.summaryClaims ?? [];
  const superseded = Boolean(artifact.supersededAt);
  const showing = previewArtifactId === reference;
  const type =
    artifact.artifactType && plainWords(artifact.artifactType) !== plainWords(title)
      ? sentenceCaseSlug(artifact.artifactType)
      : null;

  return (
    <li
      className={cn(className, superseded && 'opacity-60')}
      data-testid={`review-document-${reference}`}
    >
      {/* The header is the control; the summary below stays selectable text,
          so a sentence can be copied into the feedback. */}
      <div className="group/doc relative flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">
            <button
              type="button"
              aria-label={`Open ${title}`}
              aria-current={showing ? 'true' : undefined}
              className="rounded-sm text-left underline-offset-4 after:absolute after:inset-0 after:content-[''] group-hover/doc:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => openArtifactPreview(reference)}
            >
              {title}
            </button>
          </h3>
          {(type || artifact.editedAt) && (
            <p className="text-xs text-muted-foreground">
              {type}
              {type && artifact.editedAt && ' · '}
              {artifact.editedAt && (
                <>
                  {type ? 'edited by ' : 'Edited by '}
                  {artifact.editOrigin === 'quorum'
                    ? 'Quorum'
                    : artifact.editedByName || 'a member'}{' '}
                  <RelativeTime
                    value={artifact.editedAt}
                    focusable={false}
                    className="relative z-10"
                  />
                </>
              )}
            </p>
          )}
          {/* Under the title, so a narrow page never squeezes the title. */}
          <div className="relative z-10 mt-1 flex w-fit flex-wrap items-center gap-1.5 empty:hidden">
            {superseded && (
              <Badge
                variant="outline"
                size="sm"
                className="bg-muted font-normal text-muted-foreground"
                title="Superseded by a rewind: the re-run will update or replace it"
              >
                Superseded
              </Badge>
            )}
            <ArtifactStaleBadge artifact={artifact} />
          </div>
        </div>
        <span
          aria-hidden="true"
          className={cn(
            'flex shrink-0 items-center gap-0.5 text-xs group-hover/doc:text-foreground',
            showing ? 'font-medium text-foreground' : 'text-muted-foreground',
          )}
        >
          {showing ? 'Open in preview' : 'Open'}
          <ChevronRight className="size-3.5" />
        </span>
      </div>
      <div className="mt-1.5 space-y-1.5 text-sm">
        {artifact.summaryGist && <p>{artifact.summaryGist}</p>}
        {claims.length > 0 && (
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground marker:text-muted-foreground/60">
            {claims.slice(0, 5).map((claim, index) => (
              <li key={`${artifact.id}-claim-${index}`}>{claim}</li>
            ))}
          </ul>
        )}
        {!artifact.summaryGist && claims.length === 0 && (
          <p className="text-muted-foreground">
            No summary is available for this document. Open it to read it.
          </p>
        )}
      </div>
    </li>
  );
}

export interface StageReviewDocumentsProps {
  stageName: string;
  /** The documents this stage produced. */
  artifacts: IntentArtifact[];
  /** The items identified in them (see `reviewableItems`). */
  items: IntentGraphNode[];
  getNeighbors: (id: string) => GraphNeighbor[];
}

export function StageReviewDocuments({
  stageName,
  artifacts,
  items,
  getNeighbors,
}: StageReviewDocumentsProps) {
  const headingId = useId();
  const { openItemPreview } = useIntent();
  const groups = groupItemsByType(items);
  const nothingToReview = artifacts.length === 0 && items.length === 0;
  // The questions file holds what people answered, not what the agent decided:
  // it stays reachable, folded, below the work to review.
  const documents = artifacts.filter((artifact) => !isQuestionsDocument(artifact));
  const questions = artifacts.filter(isQuestionsDocument);
  const staleQuestions = questions.filter(
    (artifact) => artifact.staleSince && !artifact.supersededAt,
  ).length;

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={headingId} className="text-sm font-semibold">
          What the agent produced
        </h2>
        {(documents.length > 0 || items.length > 0) && (
          <p className="text-xs text-muted-foreground">
            {[
              documents.length > 0 ? counted(documents.length, 'document', 'documents') : null,
              items.length > 0
                ? counted(items.length, 'identified item', 'identified items')
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        )}
      </div>
      {nothingToReview ? (
        <EmptyState
          size="section"
          icon={Inbox}
          title="Nothing to review"
          description={`No documents or extracted items to review for ${stageName}.`}
        />
      ) : (
        <>
          {documents.length > 0 && (
            <ul className="divide-y rounded-lg border bg-card">
              {documents.map((artifact) => (
                <DocumentEntry
                  key={artifactReference(artifact)}
                  artifact={artifact}
                  className="px-4 py-3 sm:px-5"
                />
              ))}
            </ul>
          )}
          {items.length > 0 && (
            <Disclosure
              variant="card"
              headingLevel={3}
              title="Identified items"
              count={items.length}
              // On a phone the breakdown would squeeze the title; it is in the body.
              summary={
                <span className="max-sm:hidden">
                  {groups
                    .map(([type, group]) => `${group.length} ${itemGroupName(type, group.length)}`)
                    .join(' · ')}
                </span>
              }
              contentClassName="space-y-3"
            >
              {groups.map(([type, group]) => (
                <div key={type} className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {capitalize(itemGroupName(type, 2))}
                    <span className="ml-1.5 font-normal">({group.length})</span>
                  </div>
                  <div className="space-y-0.5">
                    {group.map((item) => (
                      <DerivedItemRow
                        key={item.id}
                        item={item}
                        getNeighbors={getNeighbors}
                        onPreview={() => openItemPreview(item.id)}
                        showGraph={false}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </Disclosure>
          )}
          {questions.length > 0 && (
            <Disclosure
              variant="card"
              headingLevel={3}
              title="Questions and answers"
              count={questions.length}
              // Always folded. A flagged one is named in the checks, so the
              // header says where it is.
              summary={
                staleQuestions > 0 ? (
                  `${staleQuestions} may be out of date`
                ) : (
                  <span className="max-sm:hidden">Asked by the agent, already answered</span>
                )
              }
              contentClassName="py-0 sm:py-0"
            >
              <ul className="divide-y" data-testid="review-questions">
                {questions.map((artifact) => (
                  <DocumentEntry
                    key={artifactReference(artifact)}
                    artifact={artifact}
                    className="py-3"
                  />
                ))}
              </ul>
            </Disclosure>
          )}
        </>
      )}
    </section>
  );
}
