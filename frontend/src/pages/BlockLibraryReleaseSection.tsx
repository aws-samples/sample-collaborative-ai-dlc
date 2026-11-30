import { useNavigate } from 'react-router';
import { Package } from 'lucide-react';
import type { Block, BlockType } from '@/services/blocks';
import type { BlockLibraryRelease } from '@/hooks/useBlockLibraryRelease';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Disclosure } from '@/components/ui/disclosure';
import { TechnicalDetails } from '@/components/ui/technical-details';
import {
  displayAgent,
  displayBlockLabel,
  displayBlockName,
  displayPhase,
  displayStageName,
  humanizeSlug,
  type BlockLabel,
} from '@/lib/displayNames';
import { formatCount } from '@/lib/format';
import { BLOCK_TYPE_LABELS } from '@/services/blocks';

export const blockLabel = (block: Pick<Block, 'id' | 'name'>): BlockLabel =>
  displayBlockLabel(block.id, block.name);

export const blockFullName = (block: Pick<Block, 'id' | 'name'>) =>
  displayBlockName(block.id, block.name);

export function BlockName({ block }: { block: Pick<Block, 'id' | 'name'> }) {
  const label = blockLabel(block);
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="break-words">{label.name}</span>
      {label.variant ? (
        <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
          {label.variant}
        </Badge>
      ) : null}
    </span>
  );
}

const PHASE_BADGE_VARIANTS: ReadonlySet<NonNullable<BadgeProps['variant']>> = new Set([
  'initialization',
  'ideation',
  'inception',
  'construction',
  'review',
  'operation',
]);

const phaseVariant = (phase: string): BadgeProps['variant'] => {
  const normalized = phase.replace(/^\d+[-_.]/, '').toLowerCase();
  return PHASE_BADGE_VARIANTS.has(normalized as NonNullable<BadgeProps['variant']>)
    ? (normalized as BadgeProps['variant'])
    : 'outline';
};

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const stringField = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const EmptyCell = () => <span className="text-muted-foreground">—</span>;

const MutedCell = ({ children }: { children: string }) => (
  <span className="line-clamp-2 break-words text-xs text-muted-foreground">{children}</span>
);

export function countBlocks(count: number, type: BlockType): string {
  const labels = BLOCK_TYPE_LABELS[type];
  // "Knowledge" has no plural of its own: "59 knowledge" is not a count.
  const noun =
    type === 'knowledge'
      ? count === 1
        ? 'knowledge item'
        : 'knowledge items'
      : (count === 1 ? labels.singular : labels.plural).toLowerCase();
  return `${formatCount(count)} ${noun}`;
}

const normalizeWords = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

const TYPE_NOUNS = Object.values(BLOCK_TYPE_LABELS).flatMap((labels) =>
  [labels.singular, labels.plural].map(normalizeWords),
);

/**
 * The description, unless it only repeats the block's name ("Echo." under
 * "Echo", the backend's generated "Org rules." under "Org").
 */
export function blockDescription(block: Pick<Block, 'id' | 'name' | 'description'>): string | null {
  const description = stringField(block.description);
  if (!description) return null;
  const normalized = normalizeWords(description);
  const names = [block.name, blockLabel(block).name].map(normalizeWords).filter(Boolean);
  const repeatsName = names.some(
    (name) => normalized === name || TYPE_NOUNS.some((noun) => normalized === `${name}${noun}`),
  );
  return repeatsName ? null : description;
}

const KNOWLEDGE_AGENT_IN_DESCRIPTION = /\(([a-z0-9-]+)\)\.?$/i;

/** The agent a knowledge document is read by: from agentRef, else the backend description. */
function knowledgeReader(block: Record<string, unknown>): string {
  const ref =
    stringField(block.agentRef) ??
    KNOWLEDGE_AGENT_IN_DESCRIPTION.exec(stringField(block.description) ?? '')?.[1] ??
    '';
  return displayAgent(ref);
}

/** 'Org layer', 'Construction phase', or null when the rule carries no layer. */
function ruleAppliesTo(block: Record<string, unknown>): string | null {
  const layer = stringField(block.layer);
  if (!layer) return null;
  const phase = stringField(block.phase);
  return layer === 'phase' && phase
    ? `${displayPhase(phase)} phase`
    : `${humanizeSlug(layer)} layer`;
}

/**
 * The column that distinguishes blocks of one type at a glance: stages by
 * phase, artifacts by the stages that produce them, knowledge by the agent
 * that reads it, rules by the layer they apply to, every other type by its
 * description. Shared by the library table and the release table.
 */
export function blockDetailColumn(type: BlockType): DataTableColumn<Block> {
  if (type === 'stage') {
    return {
      id: 'phase',
      header: 'Phase',
      width: '9rem',
      hideBelow: 'sm',
      cell: (block) =>
        typeof block.phase === 'string' && block.phase ? (
          <Badge variant={phaseVariant(block.phase)} size="sm" className="font-medium">
            {displayPhase(block.phase)}
          </Badge>
        ) : (
          <EmptyCell />
        ),
    };
  }
  if (type === 'artifact') {
    return {
      id: 'producedBy',
      header: 'Produced by',
      width: '40%',
      hideBelow: 'sm',
      cell: (block) => {
        const producers = stringList(block.producedBy);
        return producers.length > 0 ? (
          <MutedCell>{producers.map((stage) => displayStageName(stage)).join(', ')}</MutedCell>
        ) : (
          <EmptyCell />
        );
      },
    };
  }
  if (type === 'knowledge') {
    return {
      id: 'readBy',
      header: 'Read by',
      width: '12rem',
      hideBelow: 'sm',
      cell: (block) => {
        const reader = knowledgeReader(block);
        return reader ? <span className="text-xs">{reader}</span> : <EmptyCell />;
      },
    };
  }
  if (type === 'rule') {
    return {
      id: 'appliesTo',
      header: 'Applies to',
      width: '12rem',
      hideBelow: 'sm',
      cell: (block) => {
        const text = ruleAppliesTo(block);
        return text ? <span className="text-xs">{text}</span> : <EmptyCell />;
      },
    };
  }
  return {
    id: 'description',
    header: 'Description',
    width: '45%',
    hideBelow: 'sm',
    cell: (block) => {
      const description = blockDescription(block);
      return description ? <MutedCell>{description}</MutedCell> : <EmptyCell />;
    },
  };
}

function releaseColumns(activeType: BlockType, libraryIds: Set<string>): DataTableColumn<Block>[] {
  return [
    {
      id: 'name',
      header: 'Name',
      width: '45%',
      cell: (block) => (
        <span className="block min-w-0">
          <BlockName block={block} />
          {libraryIds.has(block.id) ? (
            <span className="block text-xs font-normal text-warning-fg">
              Replaced by the library block with this id
            </span>
          ) : null}
        </span>
      ),
    },
    { ...blockDetailColumn(activeType), width: undefined },
  ];
}

interface BlockLibraryReleaseSectionProps {
  activeType: BlockType;
  pluralLabel: string;
  searchQuery: string;
  libraryBlocks: Block[];
  release: BlockLibraryRelease | null;
  error: string | null;
  requestedRelease: string | null;
}

export function BlockLibraryReleaseSection({
  activeType,
  pluralLabel,
  searchQuery,
  libraryBlocks,
  release,
  error,
  requestedRelease,
}: BlockLibraryReleaseSectionProps) {
  const navigate = useNavigate();
  const query = searchQuery.toLowerCase();
  const visibleBlocks = (release?.blocks ?? []).filter(
    (block) =>
      block.name.toLowerCase().includes(query) ||
      block.id.toLowerCase().includes(query) ||
      blockFullName(block).toLowerCase().includes(query),
  );
  const libraryIds = new Set(
    libraryBlocks.filter((block) => !block.readOnly).map((block) => block.id),
  );
  const releaseQuery = release ? `?release=${encodeURIComponent(release.releaseId)}` : '';
  const typeLabel = pluralLabel.toLowerCase();
  const singularLabel = BLOCK_TYPE_LABELS[activeType].singular.toLowerCase();

  if (error) {
    return (
      <Alert tone="danger" live title="Release could not be loaded" className="mt-6">
        {error}
      </Alert>
    );
  }
  if (!release) return null;

  const description = release.selectedForAuthoring
    ? `Used when you create a new ${singularLabel}`
    : undefined;

  const columns = releaseColumns(activeType, libraryIds);

  return (
    <section
      className="mt-6 w-full min-w-0"
      aria-label={`${pluralLabel} in ${release.label}`}
      data-testid="release-blocks"
    >
      <Disclosure
        variant="card"
        headingLevel={2}
        icon={<Package />}
        title={`${pluralLabel} in ${release.label}`}
        description={description}
        status={
          release.stable ? (
            <Badge variant="secondary" size="sm">
              Stable
            </Badge>
          ) : null
        }
        actions={
          requestedRelease ? (
            <Button variant="ghost" size="xs" onClick={() => navigate(`/blocks/${activeType}`)}>
              Back to stable
            </Button>
          ) : null
        }
        defaultOpen={Boolean(requestedRelease)}
      >
        <p className="mb-4 max-w-3xl text-xs text-muted-foreground">
          {release.stable
            ? `New intents pin this release and run these ${typeLabel} in place of the system baseline. A shared-library block with the same id takes precedence. Release blocks are read-only.`
            : `Intents pinned to this release run these ${typeLabel} in place of the system baseline. Release blocks are read-only.`}
        </p>
        <DataTable
          aria-label={`${pluralLabel} in ${release.label}`}
          columns={columns}
          rows={visibleBlocks}
          getRowId={(block) => block.id}
          rowHref={(block) =>
            `/blocks/${activeType}/${encodeURIComponent(block.id)}${releaseQuery}`
          }
          empty={
            <p className="p-4 text-sm text-muted-foreground">
              {release.blocks.length === 0
                ? `This release has no ${typeLabel}.`
                : `No ${typeLabel} in this release match "${searchQuery}".`}
            </p>
          }
        />
        <TechnicalDetails
          className="mt-4"
          items={[
            { label: 'Release id', value: release.releaseId, copy: true },
            {
              label: 'Role',
              value: `${release.stable ? 'Stable release' : 'Selected release'}${
                release.selectedForAuthoring ? ' · selected for authoring' : ''
              }`,
            },
          ]}
        />
      </Disclosure>
    </section>
  );
}
