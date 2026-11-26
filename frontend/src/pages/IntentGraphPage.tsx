import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useParams } from 'react-router';
import { useIntentOptional } from '@/contexts/IntentContext';
import { useDiscussions } from '@/components/discussion/DiscussionProvider';
import type { OpenDiscussionArgs } from '@/components/discussion/DiscussionProvider';
import { getCachedIntentSummary } from '@/hooks/useProjectsCache';
import { useIntentGraph } from '@/hooks/useIntentGraph';
import { GraphCanvas } from '@/components/graph/GraphCanvas';
import { GraphLegend } from '@/components/graph/GraphLegend';
import {
  GraphPageProvider,
  type GraphDocumentAction,
  type GraphNodeActions,
  type GraphPageChrome,
  type GraphViewToggle,
} from '@/components/graph/GraphPageContext';
import { getNodeCfg, SHARED_KNOWLEDGE_TYPES } from '@/components/graph/graphTypes';
import type { GraphEdge, GraphNode } from '@/services/sprintGraph';
import type { IntentArtifact } from '@/services/intents';
import { artifactReference } from '@/contexts/artifactContent';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState } from '@/components/ui/empty-state';
import { IntentNotFoundState } from '@/components/intent/IntentNotFoundState';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { displayStageName, humanizeSlug } from '@/lib/displayNames';
import { cn } from '@/lib/utils';
import { Search, X, ArrowLeft, Network } from 'lucide-react';

const INITIAL_FOCUS_LIMIT = 8;
const FOCUS_PAGE_SIZE = 12;
const MAX_SEARCH_RESULTS = 10;

type GraphLayer = 'artifacts' | 'all';
type GraphView = 'focus' | 'network';

function isSharedContext(node: GraphNode): boolean {
  return SHARED_KNOWLEDGE_TYPES.has(node.type);
}

function isDerivedItem(node: GraphNode): boolean {
  return node.graphLayer === 'derived' && node.type !== 'UnitOfWork';
}

function isSyntheticAvailabilityEdge(edge: GraphEdge): boolean {
  return edge.label.toUpperCase() === 'INFORMS';
}

function nodeSortKey(node: GraphNode): string {
  return `${node.type}\u0000${node.label}\u0000${node.id}`;
}

/**
 * Put intent-owned records first, walking recorded relationships from the
 * Intent node. Disconnected records remain available at the end of the
 * inventory order so progressive expansion can still reach the whole graph.
 */
function orderFocusedNodes(nodes: GraphNode[], edges: GraphEdge[]): GraphNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, new Set());
    if (!adjacency.has(edge.target)) adjacency.set(edge.target, new Set());
    adjacency.get(edge.source)!.add(edge.target);
    adjacency.get(edge.target)!.add(edge.source);
  }

  const roots = nodes
    .filter((node) => node.type === 'Intent')
    .toSorted((a, b) => nodeSortKey(a).localeCompare(nodeSortKey(b)));
  const ordered: GraphNode[] = [];
  const queue = [...roots];
  const visited = new Set(queue.map((node) => node.id));
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    ordered.push(node);
    const neighbors = [...(adjacency.get(node.id) ?? [])]
      .map((id) => byId.get(id))
      .filter((neighbor): neighbor is GraphNode => Boolean(neighbor))
      .toSorted((a, b) => nodeSortKey(a).localeCompare(nodeSortKey(b)));
    for (const neighbor of neighbors) {
      if (visited.has(neighbor.id)) continue;
      visited.add(neighbor.id);
      queue.push(neighbor);
    }
  }

  const disconnected = nodes
    .filter((node) => !visited.has(node.id))
    .toSorted((a, b) => nodeSortKey(a).localeCompare(nodeSortKey(b)));
  return [...ordered, ...disconnected];
}

function searchNodeText(node: GraphNode): string {
  return [
    node.id,
    node.type,
    getNodeCfg(node.type).label,
    node.label,
    node.title,
    node.slug,
    node.artifactType,
    node.contentPreview,
  ]
    .filter((value) => value != null)
    .map(String)
    .join(' ')
    .toLocaleLowerCase();
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** "Showing 8 of 30 records" — the legend chips below carry the per-type counts. */
export function summarizeInventory(total: number, shown: number): string {
  return shown === total
    ? `Showing all ${plural(total, 'record')}`
    : `Showing ${shown} of ${plural(total, 'record')}`;
}

function questionCount(node: GraphNode): number | null {
  try {
    const questions = typeof node.questions === 'string' ? JSON.parse(node.questions) : null;
    return Array.isArray(questions) ? questions.length : null;
  } catch {
    return null;
  }
}

/**
 * Unit lanes can author the same artifact id, so one card can stand for several
 * heads: each gets its own action, named by the stage and unit that produced it.
 */
function documentActions(
  artifacts: readonly IntentArtifact[],
  node: GraphNode,
  open: (artifactReference: string) => void,
  stageNameOf?: (stageInstanceId: string) => string,
): GraphDocumentAction[] {
  const heads = artifacts.filter((artifact) => artifact.id === node.id);
  return heads.map((head, index) => {
    const openHead = () => open(artifactReference(head));
    if (heads.length === 1) return { label: null, open: openHead };
    const instanceId = head.createdByStageInstanceId;
    const stageId = instanceId && stageNameOf ? stageNameOf(instanceId) : null;
    const label = [
      stageId && stageId !== instanceId ? displayStageName(stageId) : null,
      head.unitSlug ? humanizeSlug(head.unitSlug) : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return { label: label || `Document ${index + 1}`, open: openHead };
  });
}

export function buildGraphNodeActions({
  artifacts,
  openArtifactPreview,
  openItemPreview,
  openDiscussion,
  stageNameOf,
}: {
  artifacts?: readonly IntentArtifact[];
  openArtifactPreview?: (artifactReference: string) => void;
  openItemPreview?: (itemId: string) => void;
  openDiscussion?: (args: OpenDiscussionArgs) => void;
  stageNameOf?: (stageInstanceId: string) => string;
}): GraphNodeActions {
  return {
    openDocuments: (node) => {
      if (node.type === 'Artifact') {
        return openArtifactPreview && artifacts
          ? documentActions(artifacts, node, openArtifactPreview, stageNameOf)
          : [];
      }
      if (isDerivedItem(node) && openItemPreview) {
        return [{ label: null, open: () => openItemPreview(node.id) }];
      }
      return [];
    },
    discuss: (node) => {
      if (!openDiscussion) return null;
      const entityTitle = node.label;
      if (node.type === 'Artifact') {
        return () => openDiscussion({ entityType: 'artifact', entityId: node.id, entityTitle });
      }
      // Question threads are per question; a gate asking several has no single thread.
      if (node.type === 'Question' && questionCount(node) === 1) {
        return () =>
          openDiscussion({
            entityType: 'question',
            entityId: node.id,
            entityTitle,
            questionIndex: 0,
          });
      }
      return null;
    },
    producedBy: (node) => {
      if (node.type === 'Intent' || isSharedContext(node)) return null;
      const instanceId = node.createdByStageInstanceId ?? node.stage_instance_id;
      const stageId =
        typeof instanceId === 'string' && instanceId && stageNameOf
          ? stageNameOf(instanceId)
          : null;
      const at = typeof node.createdAt === 'string' ? node.createdAt : null;
      return { stage: stageId && stageId !== instanceId ? displayStageName(stageId) : null, at };
    },
  };
}

export default function IntentGraphPage() {
  const { projectId = '', intentId = '' } = useParams<{ projectId: string; intentId: string }>();
  const intentContext = useIntentOptional();
  const discussions = useDiscussions();
  const intentTitle =
    getCachedIntentSummary(projectId, intentId)?.title ?? intentContext?.detail?.intent.title;
  const { nodes, edges, loading, error, hasCodeTraceability, reload } = useIntentGraph(
    projectId,
    intentId,
  );
  const [layer, setLayer] = useState<GraphLayer>('artifacts');
  const [showAvailability, setShowAvailability] = useState(false);
  const [view, setView] = useState<GraphView>('focus');
  const [typeFilters, setTypeFilters] = useState<Set<string>>(new Set());
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_FOCUS_LIMIT);
  const inventoryRef = useRef<HTMLInputElement>(null);
  const [inventoryQuery, setInventoryQuery] = useState('');
  const [activeResult, setActiveResult] = useState(0);
  const [revealNodeId, setRevealNodeId] = useState<string | null>(null);
  const returnView = useRef<{ view: GraphView; layer: GraphLayer }>({
    view: 'focus',
    layer: 'artifacts',
  });
  const [focusRequestId, setFocusRequestId] = useState(0);
  const [retryingIntent, setRetryingIntent] = useState(false);

  useEffect(() => {
    setVisibleLimit(INITIAL_FOCUS_LIMIT);
    setShowAvailability(false);
    setView('focus');
    setLayer('artifacts');
    setTypeFilters(new Set());
    setRevealNodeId(null);
    setInventoryQuery('');
    setActiveResult(0);
  }, [intentId]);

  const layerNodes = useMemo(() => {
    const inLayer = layer === 'all' ? nodes : nodes.filter((node) => !node.graphLayer);
    return typeFilters.size > 0 ? inLayer.filter((node) => typeFilters.has(node.type)) : inLayer;
  }, [layer, nodes, typeFilters]);
  const eligibleFocusNodes = useMemo(
    () => layerNodes.filter((node) => !isSharedContext(node)),
    [layerNodes],
  );
  const recordedEdges = useMemo(
    () => edges.filter((edge) => !isSyntheticAvailabilityEdge(edge)),
    [edges],
  );
  const focusedOrder = useMemo(() => {
    const eligibleIds = new Set(eligibleFocusNodes.map((node) => node.id));
    return orderFocusedNodes(
      eligibleFocusNodes,
      recordedEdges.filter((edge) => eligibleIds.has(edge.source) && eligibleIds.has(edge.target)),
    );
  }, [eligibleFocusNodes, recordedEdges]);

  const displayedNodes = useMemo(() => {
    if (view === 'network') return layerNodes;

    const displayById = new Map(focusedOrder.slice(0, visibleLimit).map((node) => [node.id, node]));
    if (revealNodeId) {
      const byId = new Map(layerNodes.map((node) => [node.id, node]));
      const revealed = byId.get(revealNodeId);
      if (revealed) {
        displayById.set(revealed.id, revealed);

        // Keep the selected record's nearby recorded context visible, while a
        // high-degree hub can never expand the focused canvas into another map.
        const neighbors = recordedEdges
          .filter((edge) => edge.source === revealed.id || edge.target === revealed.id)
          .map((edge) => (edge.source === revealed.id ? edge.target : edge.source))
          .map((id) => byId.get(id))
          .filter((node): node is GraphNode => Boolean(node))
          .toSorted((a, b) => nodeSortKey(a).localeCompare(nodeSortKey(b)));
        if (revealed.artifactId) {
          const sourceArtifact = byId.get(revealed.artifactId);
          if (sourceArtifact) displayById.set(sourceArtifact.id, sourceArtifact);
        }
        for (const neighbor of neighbors.slice(0, 6)) displayById.set(neighbor.id, neighbor);
      }
    }
    return [...displayById.values()];
  }, [view, layerNodes, focusedOrder, visibleLimit, revealNodeId, recordedEdges]);

  const displayedIds = useMemo(
    () => new Set(displayedNodes.map((node) => node.id)),
    [displayedNodes],
  );
  const displayedEdges = useMemo(
    () =>
      edges.filter(
        (edge) =>
          displayedIds.has(edge.source) &&
          displayedIds.has(edge.target) &&
          (!isSyntheticAvailabilityEdge(edge) || (view === 'network' && showAvailability)),
      ),
    [edges, displayedIds, view, showAvailability],
  );

  const searchMatches = useMemo(() => {
    const query = inventoryQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    return nodes.filter((node) => searchNodeText(node).includes(query));
  }, [inventoryQuery, nodes]);
  const searchResults = useMemo(() => searchMatches.slice(0, MAX_SEARCH_RESULTS), [searchMatches]);
  const sharedContextCount = useMemo(() => nodes.filter(isSharedContext).length, [nodes]);
  const { presentTypes, typeCounts } = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const node of nodes) counts[node.type] = (counts[node.type] ?? 0) + 1;
    return { presentTypes: new Set(Object.keys(counts)), typeCounts: counts };
  }, [nodes]);

  // The intent context changes on every streamed output chunk; its callbacks do not.
  const artifacts = intentContext?.detail?.artifacts;
  const openArtifactPreview = intentContext?.openArtifactPreview;
  const openItemPreview = intentContext?.openItemPreview;
  const stageNameOf = intentContext?.stageNameOf;
  const openDiscussion = discussions?.openDiscussion;
  const nodeActions = useMemo(
    () =>
      buildGraphNodeActions({
        artifacts,
        openArtifactPreview,
        openItemPreview,
        openDiscussion,
        stageNameOf,
      }),
    [artifacts, openArtifactPreview, openItemPreview, openDiscussion, stageNameOf],
  );

  const chooseInventoryNode = (node: GraphNode) => {
    if (!revealNodeId) returnView.current = { view, layer };
    if (node.graphLayer) setLayer('all');
    if (typeFilters.size > 0 && !typeFilters.has(node.type)) setTypeFilters(new Set());
    setView('focus');
    setRevealNodeId(node.id);
    setFocusRequestId((current) => current + 1);
    setInventoryQuery('');
    setActiveResult(0);
  };

  const handleInventoryKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && searchResults.length > 0) {
      event.preventDefault();
      setActiveResult((current) => (current + 1) % searchResults.length);
    } else if (event.key === 'ArrowUp' && searchResults.length > 0) {
      event.preventDefault();
      setActiveResult((current) => (current - 1 + searchResults.length) % searchResults.length);
    } else if (event.key === 'Enter' && searchResults[activeResult]) {
      event.preventDefault();
      chooseInventoryNode(searchResults[activeResult]);
    } else if (event.key === 'Escape') {
      setInventoryQuery('');
      setActiveResult(0);
    }
  };

  const retryIntentLoad = async () => {
    setRetryingIntent(true);
    try {
      await intentContext?.reload();
    } finally {
      setRetryingIntent(false);
    }
  };

  const showEverything = () => {
    setLayer('all');
    setView('network');
    setTypeFilters(new Set());
    setRevealNodeId(null);
  };

  const spacePath = `/space/${projectId}`;
  if (intentContext?.notFound && !intentContext.detail) {
    return <IntentNotFoundState spacePath={spacePath} />;
  }

  if (intentContext?.error && !intentContext.detail) {
    return (
      <ErrorState
        headingLevel={1}
        className="mx-auto mt-8 w-full max-w-lg"
        title="Couldn't load this intent"
        description="The intent could not be retrieved. Check your connection and try again."
        onRetry={() => void retryIntentLoad()}
        retrying={retryingIntent}
        secondaryAction={
          <Button asChild variant="outline" size="sm">
            <Link to={spacePath}>Back to space</Link>
          </Button>
        }
      />
    );
  }

  if (error) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <ErrorState
          live
          headingLevel={1}
          className="w-full max-w-md"
          title="Couldn't load the knowledge graph"
          description="The graph service did not answer. The intent itself is not affected; retry when you are ready."
          onRetry={reload}
          retrying={loading}
        />
      </div>
    );
  }

  const backLabel = returnView.current.view === 'network' ? 'Back to everything' : 'Back to focus';
  const moreFocusNodes = Math.max(0, focusedOrder.length - visibleLimit);
  const hiddenCount = Math.max(0, nodes.length - displayedNodes.length);
  const nextPage = Math.min(FOCUS_PAGE_SIZE, moreFocusNodes);

  const viewToggles: GraphViewToggle[] = [
    {
      id: 'derived',
      label: hasCodeTraceability
        ? 'Show items, work units & code files'
        : 'Show items & work units',
      hint: 'Requirements, stories and other items derived from the documents',
      checked: layer === 'all',
      onCheckedChange: (checked) => {
        setLayer(checked ? 'all' : 'artifacts');
        setRevealNodeId(null);
      },
    },
    ...(view === 'network' && sharedContextCount > 0
      ? [
          {
            id: 'links',
            label: 'Show team knowledge links',
            hint: 'Dotted lines from shared knowledge available to this intent',
            checked: showAvailability,
            onCheckedChange: setShowAvailability,
          },
        ]
      : []),
  ];

  const chrome: GraphPageChrome = {
    ownsLegend: true,
    nodeActions,
    viewToggles,
    viewControls: (
      <ToggleGroup
        type="single"
        value={view}
        aria-label="Graph scope"
        className="shrink-0 gap-0 rounded-md border bg-muted/30 p-0.5"
        onValueChange={(next) => {
          if (next !== 'focus' && next !== 'network') return;
          setView(next);
          setRevealNodeId(null);
        }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <ToggleGroupItem
              value="focus"
              className="h-7 border-0 bg-transparent px-2.5 text-xs data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm"
            >
              Focus
            </ToggleGroupItem>
          </TooltipTrigger>
          <TooltipContent>This intent's records and their recorded relationships</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <ToggleGroupItem
              value="network"
              className="h-7 border-0 bg-transparent px-2.5 text-xs data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm"
            >
              Everything
            </ToggleGroupItem>
          </TooltipTrigger>
          <TooltipContent>
            Every record in the graph
            {sharedContextCount ? `, including ${sharedContextCount} shared team knowledge` : ''}
          </TooltipContent>
        </Tooltip>
      </ToggleGroup>
    ),
    summaryBar:
      !loading && nodes.length > 0 ? (
        <div className="min-w-0 space-y-1 border-t bg-muted/20 px-3 py-1.5 sm:px-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <p
              role="status"
              aria-label="Graph summary"
              className="text-xs text-muted-foreground tabular-nums"
            >
              {summarizeInventory(nodes.length, displayedNodes.length)}
            </p>
            {view === 'focus' && nextPage > 0 ? (
              <Button
                variant="link"
                size="xs"
                className="px-1.5 text-xs"
                onClick={() => setVisibleLimit((current) => current + FOCUS_PAGE_SIZE)}
              >
                Show {nextPage} more
              </Button>
            ) : hiddenCount > 0 ? (
              <Button variant="link" size="xs" className="px-1.5 text-xs" onClick={showEverything}>
                Show all records
              </Button>
            ) : null}
          </div>
          <GraphLegend
            variant="inline"
            presentTypes={presentTypes}
            typeCounts={typeCounts}
            typeFilters={typeFilters}
            onToggleTypeFilter={(type) => {
              setTypeFilters((current) => {
                const next = new Set(current);
                if (next.has(type)) next.delete(type);
                else next.add(type);
                return next;
              });
              setRevealNodeId(null);
            }}
            onClearAll={() => setTypeFilters(new Set())}
          />
        </div>
      ) : undefined,
  };

  return (
    <div className="h-full min-w-0 overflow-hidden">
      <h1 className="sr-only">
        {intentTitle ? `Knowledge graph · ${intentTitle}` : 'Knowledge graph'}
      </h1>
      <GraphPageProvider value={chrome}>
        <GraphCanvas
          nodes={displayedNodes}
          edges={displayedEdges}
          inventorySearchRef={inventoryRef}
          title="Knowledge graph"
          loading={loading}
          emptyState={
            nodes.length === 0 ? (
              <EmptyState
                size="section"
                icon={Network}
                className="border-0"
                title="No graph records yet"
                description="Documents and their relationships appear as the intent runs."
              />
            ) : (
              <EmptyState
                size="section"
                className="border-0"
                title="No records in this view"
                description={
                  typeFilters.size > 0
                    ? 'No record of the selected types is in this scope.'
                    : 'Widen the scope to see the remaining records.'
                }
                action={
                  <Button variant="outline" size="sm" onClick={showEverything}>
                    Show all records
                  </Button>
                }
              />
            )
          }
          focusNodeId={revealNodeId}
          focusRequestId={focusRequestId}
          headerLeading={
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-none">
              <div className="relative min-w-28 flex-1 sm:w-52 sm:flex-none">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={inventoryRef}
                  role="combobox"
                  aria-label="Search complete graph inventory"
                  aria-autocomplete="list"
                  aria-expanded={searchResults.length > 0}
                  aria-controls={searchResults.length > 0 ? 'intent-graph-inventory' : undefined}
                  aria-activedescendant={
                    searchResults[activeResult] ? `intent-graph-result-${activeResult}` : undefined
                  }
                  value={inventoryQuery}
                  onChange={(event) => {
                    setInventoryQuery(event.target.value);
                    setActiveResult(0);
                  }}
                  onKeyDown={handleInventoryKeyDown}
                  placeholder="Search all records…"
                  className="h-8 pl-7 pr-7 text-xs"
                />
                {inventoryQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setInventoryQuery('');
                      setActiveResult(0);
                    }}
                    aria-label="Clear inventory search"
                    className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
                {inventoryQuery && (
                  <div className="absolute left-0 top-full z-40 mt-1 max-h-72 w-80 max-w-[calc(100vw-1.5rem)] overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
                    {searchResults.length > 0 ? (
                      <div
                        id="intent-graph-inventory"
                        role="listbox"
                        aria-label="Complete graph inventory results"
                      >
                        {searchResults.map((node, index) => {
                          const scope = isSharedContext(node)
                            ? 'Shared · available'
                            : node.graphLayer
                              ? 'Derived'
                              : null;
                          return (
                            <button
                              id={`intent-graph-result-${index}`}
                              key={node.id}
                              type="button"
                              role="option"
                              tabIndex={-1}
                              aria-selected={activeResult === index}
                              onMouseDown={(event) => event.preventDefault()}
                              onMouseEnter={() => setActiveResult(index)}
                              onClick={() => chooseInventoryNode(node)}
                              className={cn(
                                'flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left',
                                activeResult === index
                                  ? 'bg-accent text-accent-foreground'
                                  : 'hover:bg-muted',
                              )}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs font-medium">
                                  {node.label}
                                </span>
                                <span className="block text-2xs text-muted-foreground">
                                  {getNodeCfg(node.type).label}
                                </span>
                              </span>
                              {scope && (
                                <span className="shrink-0 text-2xs text-muted-foreground">
                                  {scope}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                        No matching records
                      </p>
                    )}
                    {searchMatches.length > MAX_SEARCH_RESULTS && (
                      <p className="px-2 py-1 text-2xs text-muted-foreground">
                        Refine the search to see more
                      </p>
                    )}
                  </div>
                )}
              </div>

              {revealNodeId && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="shrink-0"
                  aria-label={backLabel}
                  onClick={() => {
                    setView(returnView.current.view);
                    setLayer(returnView.current.layer);
                    setRevealNodeId(null);
                    inventoryRef.current?.focus();
                  }}
                >
                  <ArrowLeft aria-hidden="true" />
                  <span className="hidden sm:inline">{backLabel}</span>
                </Button>
              )}
            </div>
          }
        />
      </GraphPageProvider>
    </div>
  );
}
