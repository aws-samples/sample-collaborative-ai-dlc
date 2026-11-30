import { useEffect, useState, useMemo } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  blocksService,
  BLOCK_TYPES,
  BLOCK_TYPE_LABELS,
  type Block,
  type BlockType,
} from '@/services/blocks';
import { useBlockLibraryRelease } from '@/hooks/useBlockLibraryRelease';
import { useQuery } from '@tanstack/react-query';
import { prefetchQuery } from '@/lib/prefetch';
import { queryClient } from '@/lib/queryClient';
import { blocksQuery } from '@/lib/authoringQueries';
import { qk } from '@/lib/queryKeys';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PageHeader } from '@/components/ui/page-header';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Plus,
  Trash2,
  Blocks as BlocksIcon,
  Search,
  ChevronDown,
  Copy,
  ExternalLink,
} from 'lucide-react';
import {
  BlockLibraryReleaseSection,
  BlockName,
  blockDescription,
  blockDetailColumn,
  blockFullName,
  countBlocks,
} from './BlockLibraryReleaseSection';
import { RowActions } from '@/components/RowActions';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

const isBlockType = (v: string | undefined): v is BlockType =>
  !!v && (BLOCK_TYPES as readonly string[]).includes(v);
const PRIMARY_BLOCK_TYPES: readonly BlockType[] = ['stage', 'agent', 'scope'];

// One cached list per block type (blocksQuery, shared with the composer, the
// stage pickers and the route prefetch). Within its freshness window a return
// to the library renders from the cache with no request. A type tab warms its
// list on hover or focus.

const sourceLabel = (block: Block) => (block.readOnly ? 'System' : 'Shared library');

const compareBlocks = (a: Block, b: Block) =>
  Number(a.readOnly) - Number(b.readOnly) || blockFullName(a).localeCompare(blockFullName(b));

// Long lists (122 artifacts) start at one page; "Show more" reveals the rest.
const PAGE_SIZE = 50;

// Types whose detail column is not the description get it as a second line.
const DESCRIPTION_UNDER_NAME: ReadonlySet<BlockType> = new Set(['stage', 'artifact', 'rule']);

function libraryColumns(activeType: BlockType): DataTableColumn<Block>[] {
  return [
    {
      id: 'name',
      header: 'Name',
      cell: (block) => {
        const description = DESCRIPTION_UNDER_NAME.has(activeType) ? blockDescription(block) : null;
        return (
          <span className="block min-w-0">
            <BlockName block={block} />
            {description && (
              <span className="hidden line-clamp-1 text-xs font-normal text-muted-foreground @[34rem]:block">
                {description}
              </span>
            )}
            <span className="block text-xs font-normal text-muted-foreground @[34rem]:hidden">
              {sourceLabel(block)}
            </span>
          </span>
        );
      },
    },
    blockDetailColumn(activeType),
    {
      id: 'source',
      header: 'Source',
      width: '8.5rem',
      hideBelow: 'sm',
      cell: (block) => (
        <span className={cn('text-xs', block.readOnly && 'text-muted-foreground')}>
          {sourceLabel(block)}
        </span>
      ),
    },
    {
      id: 'updated',
      header: 'Updated',
      width: '7.5rem',
      hideBelow: 'md',
      cell: (block) => (
        <RelativeTime
          value={block.updatedAt}
          absoluteAfterDays={0}
          className="text-xs text-muted-foreground"
        />
      ),
    },
  ];
}

export default function BlockLibrary() {
  const navigate = useNavigate();
  const { type: typeParam } = useParams<{ type: string }>();
  const activeType: BlockType = isBlockType(typeParam) ? typeParam : 'stage';

  const listQuery = useMemo(() => blocksQuery(activeType), [activeType]);
  const { data: loadedBlocks, status, error: listError, isFetching, refetch } = useQuery(listQuery);
  const blocks = loadedBlocks ?? [];
  const loading = status === 'pending';
  const loadError =
    loadedBlocks === undefined && listError
      ? listError instanceof Error
        ? listError.message
        : `Could not load ${BLOCK_TYPE_LABELS[activeType].plural.toLowerCase()}.`
      : null;
  const [searchQuery, setSearchQuery] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Block | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  // The release shown beside the library (issue #607): the one named by
  // `?release=`, else the stable release when pinning is on. Its blocks are
  // what pinned intents resolve in place of the SYSTEM baseline.
  const [searchParams] = useSearchParams();
  const requestedRelease = searchParams.get('release') || null;
  const requestedLibraryRelease = searchParams.get('libraryRelease') || null;
  const { release, error: releaseError } = useBlockLibraryRelease(
    activeType,
    requestedRelease,
    requestedLibraryRelease,
  );

  useEffect(() => {
    setSearchQuery('');
  }, [activeType]);

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [activeType, searchQuery]);

  const handleDeleteConfirm = async () => {
    if (!confirmDelete) return;
    setDeleting(confirmDelete.id);
    setDeleteError(null);
    try {
      await blocksService.delete(activeType, confirmDelete.id);
      queryClient.setQueryData<Block[]>(qk.blocks(activeType), (previous) =>
        (previous ?? []).filter((b) => b.id !== confirmDelete.id),
      );
      setConfirmDelete(null);
    } catch (error) {
      console.error('Failed to delete block:', error);
      setDeleteError(error instanceof Error ? error.message : 'Could not delete this block.');
    } finally {
      setDeleting(null);
    }
  };

  const matchesSearch = (b: Block) =>
    b.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
    blockFullName(b).toLowerCase().includes(searchQuery.toLowerCase()) ||
    b.id.toLowerCase().includes(searchQuery.toLowerCase()) ||
    (typeof b.description === 'string' &&
      b.description.toLowerCase().includes(searchQuery.toLowerCase()));
  const filtered = blocks.filter(matchesSearch).toSorted(compareBlocks);
  const visibleRows = filtered.slice(0, visibleLimit);
  const hiddenCount = filtered.length - visibleRows.length;
  const authoringReleaseId =
    requestedLibraryRelease ?? requestedRelease ?? (release?.stable ? release.releaseId : null);
  const authoringQuery = authoringReleaseId
    ? `?libraryRelease=${encodeURIComponent(authoringReleaseId)}`
    : '';
  const tabQuery = [
    requestedRelease ? `release=${encodeURIComponent(requestedRelease)}` : '',
    requestedLibraryRelease ? `libraryRelease=${encodeURIComponent(requestedLibraryRelease)}` : '',
  ]
    .filter(Boolean)
    .join('&');
  const typePath = (type: BlockType) => `/blocks/${type}${tabQuery ? `?${tabQuery}` : ''}`;

  const labels = BLOCK_TYPE_LABELS[activeType];
  const singular = labels.singular.toLowerCase();
  const plural = labels.plural.toLowerCase();
  const advancedTypes = BLOCK_TYPES.filter((type) => !PRIMARY_BLOCK_TYPES.includes(type));
  const newBlockDisabled = Boolean((requestedLibraryRelease || requestedRelease) && releaseError);

  const columns = useMemo(() => libraryColumns(activeType), [activeType]);

  const blockHref = (block: Block) => `/blocks/${activeType}/${block.id}${authoringQuery}`;

  const renderRowActions = (block: Block) => (
    <RowActions label={`Actions for ${singular} ${blockFullName(block)}`}>
      <DropdownMenuItem onSelect={() => navigate(blockHref(block))}>
        <ExternalLink aria-hidden="true" className="h-4 w-4" />
        Open
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void navigator.clipboard?.writeText(block.id)}>
        <Copy aria-hidden="true" className="h-4 w-4" />
        Copy id
      </DropdownMenuItem>
      {!block.readOnly && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() => {
              setDeleteError(null);
              setConfirmDelete(block);
            }}
          >
            <Trash2 aria-hidden="true" className="h-4 w-4" />
            Delete {singular}
          </DropdownMenuItem>
        </>
      )}
    </RowActions>
  );

  const showEmptyState = !loading && !loadError && blocks.length === 0;
  const newBlockButton = (
    <Button
      onClick={() => navigate(`/blocks/${activeType}/new${authoringQuery}`)}
      disabled={newBlockDisabled}
    >
      <Plus aria-hidden="true" />
      New {singular}
    </Button>
  );

  return (
    <div className="h-full w-full min-w-0">
      <Tabs
        value={activeType}
        onValueChange={(type) => {
          if (isBlockType(type)) navigate(typePath(type));
        }}
        className="w-full min-w-0"
      >
        <PageHeader
          title="Block Library"
          subtitle="Reusable building blocks for AI-DLC workflows"
          primaryAction={showEmptyState ? undefined : newBlockButton}
          className="mb-5"
        />

        <div className="mb-4 flex flex-wrap items-center gap-2">
          <TabsList aria-label="Block types" className="h-9">
            {BLOCK_TYPES.map((type) => (
              <TabsTrigger
                key={type}
                value={type}
                className={cn(!PRIMARY_BLOCK_TYPES.includes(type) && 'hidden xl:inline-flex')}
                onPointerEnter={() => prefetchQuery(blocksQuery(type), { priority: 'intent' })}
                onFocus={() => prefetchQuery(blocksQuery(type), { priority: 'intent' })}
              >
                {BLOCK_TYPE_LABELS[type].plural}
              </TabsTrigger>
            ))}
          </TabsList>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant={advancedTypes.includes(activeType) ? 'secondary' : 'outline'}
                size="sm"
                aria-label={
                  advancedTypes.includes(activeType)
                    ? `${labels.plural} — more block types`
                    : undefined
                }
                className="gap-1.5 xl:hidden"
              >
                {advancedTypes.includes(activeType) ? labels.plural : 'More block types'}
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {advancedTypes.map((type) => (
                <DropdownMenuItem key={type} onSelect={() => navigate(typePath(type))}>
                  {BLOCK_TYPE_LABELS[type].plural}
                  {activeType === type && (
                    <span className="ml-auto text-xs text-muted-foreground">Current</span>
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="relative w-full sm:ml-auto sm:w-64">
            <Search
              aria-hidden="true"
              className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              aria-label={`Search ${plural}`}
              placeholder={`Search ${plural}…`}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-9 pl-9"
            />
          </div>
        </div>

        <TabsContent
          value={activeType}
          className="mt-0 focus-visible:ring-inset focus-visible:ring-offset-0"
        >
          {loadError ? (
            <ErrorState
              title={`${labels.plural} could not be loaded`}
              description={loadError}
              onRetry={() => void refetch()}
              retrying={isFetching}
              size="section"
            />
          ) : loading ? (
            <LoadingState label={`Loading ${plural}`} lines={4} />
          ) : showEmptyState ? (
            <EmptyState
              icon={BlocksIcon}
              title={`No ${plural} yet`}
              description={`Create a ${singular} to add it to the shared library.`}
              action={newBlockButton}
              size="section"
            />
          ) : (
            <>
              {searchQuery && (
                <p className="mb-2 text-xs text-muted-foreground" aria-live="polite">
                  {`${filtered.length} of ${countBlocks(blocks.length, activeType)} match “${searchQuery}”`}
                </p>
              )}
              <DataTable
                aria-label={labels.plural}
                columns={columns}
                rows={visibleRows}
                getRowId={(block) => block.id}
                rowHref={blockHref}
                rowClassName={(block) => (deleting === block.id ? 'opacity-50' : undefined)}
                rowActions={renderRowActions}
                empty={
                  <p className="p-4 text-sm text-muted-foreground">
                    No {plural} match “{searchQuery}”.
                  </p>
                }
              />
              {hiddenCount > 0 && (
                <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
                  <p className="text-xs text-muted-foreground">
                    {visibleRows.length} of {countBlocks(filtered.length, activeType)} shown
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setVisibleLimit((limit) => limit + PAGE_SIZE)}
                  >
                    Show {Math.min(hiddenCount, PAGE_SIZE)} more
                  </Button>
                </div>
              )}
            </>
          )}

          <BlockLibraryReleaseSection
            activeType={activeType}
            pluralLabel={labels.plural}
            searchQuery={searchQuery}
            libraryBlocks={blocks}
            release={release}
            error={releaseError}
            requestedRelease={requestedRelease}
          />
        </TabsContent>
      </Tabs>

      {/* Delete confirmation */}
      <AlertDialog
        open={!!confirmDelete}
        onOpenChange={(open) => {
          if (!open && !deleting) setConfirmDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {singular}</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete{' '}
              <strong>{confirmDelete ? blockFullName(confirmDelete) : ''}</strong>? This removes
              every version and cannot be undone.
            </AlertDialogDescription>
            {deleteError && (
              <p role="alert" className="text-sm text-destructive">
                {labels.singular} was not deleted. {deleteError}
              </p>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                // Stay open until the request settles, so a failure can be shown.
                event.preventDefault();
                void handleDeleteConfirm();
              }}
              disabled={!!deleting}
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
