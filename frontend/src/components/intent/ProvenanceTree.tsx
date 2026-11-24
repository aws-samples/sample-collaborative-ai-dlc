import { artifactReference, findArtifactByReference } from '@/contexts/artifactContent';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FileText, GitPullRequest, Layers, Package } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { IntentArtifact, IntentDetail, IntentGraphNode } from '@/services/intents';
import type { IntentStageRow } from '@/contexts/IntentContext';
import type { GraphNeighbor } from '@/hooks/useIntentGraph';
import { DiscussButton } from '@/components/discussion/DiscussButton';
import { ArtifactHistoryDrawer } from '@/components/intent/ArtifactHistoryDrawer';
import { IntentGraphPopover } from '@/components/intent/IntentGraphPopover';
import { DerivedItemCountChip } from '@/components/intent/DerivedItemCountChip';
import { type CodeItem, type UnitBranchItem } from '@/components/intent/CodeSection';
import { GitProviderIcon } from '@/components/icons/git-providers';
import { UnitBranchEntry } from '@/components/intent/UnitBranchEntry';
import {
  isDocumentArtifact,
  stripDocSuffix,
  detectDocCommonSuffix,
  docProvenance,
  type DocProvenance,
} from '@/components/intent/documentHelpers';
import { AlertTriangle } from 'lucide-react';
import { getTimeAgo } from '@/lib/timeAgo';
import { nodeTypeTextColor, shortNodeType } from '@/components/graph/nodeStyles';
import { DerivedItemRow } from '@/components/intent/DerivedItemRow';
import {
  onWorkProductFocus,
  useScrollAndFlash,
  type WorkProductFocus,
} from '@/components/intent/workProductsFocus';

interface ProvenanceTreeProps {
  detail: IntentDetail;
  stageRows: IntentStageRow[];
  phaseNameOf: (phasePath: string) => string;
  getNeighbors: (id: string) => GraphNeighbor[];
  itemsByArtifact: Map<string, IntentGraphNode[]>;
  derivedItems: IntentGraphNode[];
  codeItems: CodeItem[];
  unitBranchItems: UnitBranchItem[];
  openArtifactPreview: (id: string) => void;
  openItemPreview: (id: string) => void;
  documentOrder?: 'oldest-first' | 'newest-first';
}

interface PhaseNode {
  phasePath: string;
  phaseLabel: string;
  stages: StageNode[];
}

interface StageNode {
  stageId: string;
  stageLabel: string;
  unitSlug: string | null;
  sectionIndex: number | null;
  documents: IntentArtifact[];
  order: number;
}

const HIDDEN_ITEM_TYPES = new Set(['StoryMapEntry']);

function stageBranchKey(
  phasePath: string,
  stageId: string | null | undefined,
  unitSlug: string | null | undefined,
  sectionIndex: number | null | undefined,
): string {
  const laneKey =
    unitSlug && sectionIndex != null ? `s${sectionIndex}:${unitSlug}` : (unitSlug ?? '__common__');
  return `${phasePath || '__other__'}/${stageId ?? '__none__'}/${laneKey}`;
}

export function ProvenanceTree({
  detail,
  stageRows,
  phaseNameOf,
  getNeighbors,
  itemsByArtifact,
  derivedItems,
  codeItems,
  unitBranchItems,
  openArtifactPreview,
  openItemPreview,
  documentOrder = 'oldest-first',
}: ProvenanceTreeProps) {
  const activeArtifacts = detail.artifacts.filter((a) => !a.supersededAt);
  const documents = activeArtifacts.filter(isDocumentArtifact);

  const documentIdSet = useMemo(() => new Set(documents.map((d) => d.id)), [documents]);

  const commonSuffix = useMemo(
    () => detectDocCommonSuffix(documents.map((a) => a.title ?? '')),
    [documents],
  );

  const getProvenance = useMemo(
    () => docProvenance(stageRows, phaseNameOf),
    [stageRows, phaseNameOf],
  );

  const tree = useMemo(
    () => buildPhaseTree(documents, getProvenance, documentOrder),
    [documents, getProvenance, documentOrder],
  );

  // Derived items keep the standardized graph node palette (nodeStyles).
  const itemTypeLegend = useMemo(() => {
    const types = new Set<string>();
    for (const item of derivedItems) {
      if (!HIDDEN_ITEM_TYPES.has(item.type)) types.add(item.type);
    }
    return [...types].toSorted();
  }, [derivedItems]);

  // Unlinked: artifactId absent OR points to a non-rendered-document artifact.
  const unlinkedItems = useMemo(
    () =>
      derivedItems.filter(
        (i) =>
          !HIDDEN_ITEM_TYPES.has(i.type) && (!i.artifactId || !documentIdSet.has(i.artifactId)),
      ),
    [derivedItems, documentIdSet],
  );

  // Inverted expansion state: phases and stages render expanded by default
  // (newly streamed ones included) — users opt OUT per branch. Docs' item
  // lists stay opt-in.
  const [collapsedPhases, setCollapsedPhases] = useState<Set<string>>(new Set());
  const [collapsedStages, setCollapsedStages] = useState<Set<string>>(new Set());
  const [expandedDocs, setExpandedDocs] = useState<Set<string>>(new Set());
  const [codeExpanded, setCodeExpanded] = useState(false);
  const [otherItemsExpanded, setOtherItemsExpanded] = useState(false);

  const togglePhase = (path: string) =>
    setCollapsedPhases((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const toggleStage = (stageKey: string) =>
    setCollapsedStages((prev) => {
      const next = new Set(prev);
      if (next.has(stageKey)) next.delete(stageKey);
      else next.add(stageKey);
      return next;
    });

  const toggleDoc = (docId: string) =>
    setExpandedDocs((prev) => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });

  const expandToArtifact = useCallback(
    (artifactId: string) => {
      const doc = findArtifactByReference(documents, artifactId);
      if (!doc) return;
      const prov = getProvenance(doc);
      const phasePath = prov.phasePath || '__other__';
      setCollapsedPhases((p) => {
        if (!p.has(phasePath)) return p;
        const next = new Set(p);
        next.delete(phasePath);
        return next;
      });
      const stageKey = stageBranchKey(phasePath, prov.stageId, prov.unitSlug, prov.sectionIndex);
      setCollapsedStages((p) => {
        if (!p.has(stageKey)) return p;
        const next = new Set(p);
        next.delete(stageKey);
        return next;
      });
    },
    [documents, getProvenance],
  );

  const expandToItem = useCallback(
    (itemId: string, filterArtifactId?: string) => {
      const item = itemId ? derivedItems.find((i) => i.id === itemId) : null;
      const targetArtifactId = item?.artifactId ?? filterArtifactId ?? null;

      const doc = findArtifactByReference(documents, targetArtifactId);
      if (doc) {
        const reference = artifactReference(doc);
        expandToArtifact(reference);
        setExpandedDocs((p) => new Set([...p, reference]));
      } else {
        setOtherItemsExpanded(true);
      }
    },
    [derivedItems, expandToArtifact, documents],
  );

  // The focus handler closes over per-render state; subscribe to the bus once
  // and route through a ref so streaming artifact updates never leave a
  // listener-less gap between unsubscribe and resubscribe.
  const focusHandlerRef = useRef<(focus: WorkProductFocus) => void>(() => {});
  const scrollAndFlash = useScrollAndFlash();
  useEffect(() => {
    focusHandlerRef.current = (focus: WorkProductFocus) => {
      if (focus.kind === 'artifact') {
        const doc = findArtifactByReference(documents, focus.id);
        if (!doc) return;
        const reference = artifactReference(doc);
        expandToArtifact(reference);
        scrollAndFlash(`artifact-${reference}`);
        openArtifactPreview(reference);
        return;
      }
      // DerivedItemCountChip sends {kind:'item', id:'', filterArtifactId}
      if (!focus.id && focus.filterArtifactId) {
        const doc = findArtifactByReference(documents, focus.filterArtifactId);
        if (!doc) return;
        const reference = artifactReference(doc);
        expandToArtifact(reference);
        setExpandedDocs((p) => new Set([...p, reference]));
        scrollAndFlash(`artifact-${reference}`);
        return;
      }
      expandToItem(focus.id, focus.filterArtifactId);
      scrollAndFlash(focus.id ? `item-${focus.id}` : 'provenance-other-items');
    };
  }, [documents, expandToArtifact, expandToItem, openArtifactPreview, scrollAndFlash]);

  useEffect(() => onWorkProductFocus((focus) => focusHandlerRef.current(focus)), []);

  if (tree.length === 0 && codeItems.length === 0 && unlinkedItems.length === 0) {
    return null;
  }

  const codeBranch =
    codeItems.length > 0 ? (
      <TreeBranch
        icon={<GitPullRequest className="h-3.5 w-3.5 text-muted-foreground" />}
        label="Code"
        count={codeItems.length}
        expanded={codeExpanded}
        onToggle={() => setCodeExpanded(!codeExpanded)}
        id="provenance-code"
      >
        <div className="space-y-1 pl-5">
          {codeItems.map((item) => (
            <CodeItemRow key={item.repo} item={item} />
          ))}
        </div>
      </TreeBranch>
    ) : null;

  return (
    <div className="space-y-1" role="tree" aria-label="Work products">
      {documentOrder === 'newest-first' && codeBranch}

      {tree.map((phase) => (
        <TreeBranch
          key={phase.phasePath}
          icon={<Package className="h-3.5 w-3.5 text-muted-foreground" />}
          label={phase.phaseLabel}
          count={phase.stages.reduce((s, st) => s + st.documents.length, 0)}
          expanded={!collapsedPhases.has(phase.phasePath)}
          onToggle={() => togglePhase(phase.phasePath)}
          id={`provenance-phase-${phase.phasePath}`}
        >
          <div className="space-y-0.5 pl-5">
            {phase.stages.map((stage) => {
              const stageKey = stageBranchKey(
                phase.phasePath,
                stage.stageId,
                stage.unitSlug,
                stage.sectionIndex,
              );
              const unitBranchItem = stage.unitSlug
                ? unitBranchItems.find(
                    (item) =>
                      item.unitSlug === stage.unitSlug &&
                      (stage.sectionIndex == null || item.sectionIndex === stage.sectionIndex),
                  )
                : null;
              const planIndex = stage.documents.findIndex(isCodeGenerationPlan);
              const summaryIndex = stage.documents.findIndex(isCodeSummary);
              const renderedBranchItem =
                (planIndex >= 0 || summaryIndex >= 0) && unitBranchItem?.branch
                  ? unitBranchItem
                  : null;
              const branchBeforeIndex =
                renderedBranchItem && summaryIndex >= 0
                  ? planIndex >= 0
                    ? Math.max(planIndex, summaryIndex)
                    : summaryIndex
                  : -1;
              const branchAfterIndex =
                renderedBranchItem && summaryIndex < 0 && planIndex >= 0 ? planIndex : -1;
              return (
                <TreeBranch
                  key={stageKey}
                  icon={<Layers className="h-3 w-3 text-muted-foreground" />}
                  label={stage.stageLabel}
                  count={stage.documents.length + (renderedBranchItem ? 1 : 0)}
                  expanded={!collapsedStages.has(stageKey)}
                  onToggle={() => toggleStage(stageKey)}
                  id={`provenance-stage-${stageKey}`}
                  compact
                  unitSlug={stage.unitSlug}
                >
                  <div className="space-y-0.5 pl-5">
                    {stage.documents.map((doc, documentIndex) => {
                      const docItems = itemsByArtifact.get(doc.id) ?? [];
                      const visibleItems = docItems.filter((i) => !HIDDEN_ITEM_TYPES.has(i.type));
                      const hasItems = visibleItems.length > 0;
                      const isExpanded = expandedDocs.has(artifactReference(doc));

                      return (
                        <Fragment key={artifactReference(doc)}>
                          {documentIndex === branchBeforeIndex && renderedBranchItem && (
                            <UnitBranchEntry
                              item={renderedBranchItem}
                              alignWithDocuments
                              showPullRequests
                            />
                          )}
                          <DocumentRow
                            doc={doc}
                            commonSuffix={commonSuffix}
                            getNeighbors={getNeighbors}
                            itemCount={visibleItems.length}
                            hasItems={hasItems}
                            expanded={isExpanded}
                            onToggle={() => toggleDoc(artifactReference(doc))}
                            onPreview={() => openArtifactPreview(artifactReference(doc))}
                          />
                          {isExpanded && hasItems && (
                            <div className="space-y-0.5 pl-5">
                              {visibleItems.map((item) => (
                                <DerivedItemRow
                                  key={item.id}
                                  item={item}
                                  getNeighbors={getNeighbors}
                                  onPreview={() => openItemPreview(item.id)}
                                />
                              ))}
                            </div>
                          )}
                          {documentIndex === branchAfterIndex && renderedBranchItem && (
                            <UnitBranchEntry
                              item={renderedBranchItem}
                              alignWithDocuments
                              showPullRequests
                            />
                          )}
                        </Fragment>
                      );
                    })}
                  </div>
                </TreeBranch>
              );
            })}
          </div>
        </TreeBranch>
      ))}

      {documentOrder === 'oldest-first' && codeBranch}

      {unlinkedItems.length > 0 && (
        <TreeBranch
          icon={<Layers className="h-3.5 w-3.5 text-muted-foreground" />}
          label="Other items"
          count={unlinkedItems.length}
          expanded={otherItemsExpanded}
          onToggle={() => setOtherItemsExpanded(!otherItemsExpanded)}
          id="provenance-other-items"
        >
          <div className="space-y-0.5 pl-5">
            {unlinkedItems.map((item) => (
              <DerivedItemRow
                key={item.id}
                item={item}
                getNeighbors={getNeighbors}
                onPreview={() => openItemPreview(item.id)}
              />
            ))}
          </div>
        </TreeBranch>
      )}

      {/* Legend for the item chevron colors — only types present, ≥2 (a
          single-entry legend is noise). */}
      {itemTypeLegend.length > 1 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/40 px-2 pt-2">
          {itemTypeLegend.map((t) => (
            <span
              key={t}
              className="inline-flex items-center gap-1 text-[10px] text-muted-foreground/80"
            >
              <ChevronRight className={cn('h-3 w-3', nodeTypeTextColor(t))} strokeWidth={3} />
              {shortNodeType(t)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function TreeBranch({
  icon,
  label,
  count,
  expanded,
  onToggle,
  children,
  id,
  compact,
  unitSlug,
}: {
  icon: React.ReactNode;
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
  id?: string;
  compact?: boolean;
  unitSlug?: string | null;
}) {
  return (
    <div id={id} role="treeitem" aria-expanded={expanded}>
      <button
        type="button"
        className={cn(
          'flex w-full items-center gap-1.5 rounded-md px-2 text-left transition-colors hover:bg-muted/50',
          compact ? 'py-1' : 'py-1.5',
        )}
        onClick={onToggle}
        aria-expanded={expanded}
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
        )}
        {icon}
        <span className={cn('text-sm font-medium', compact && 'text-xs')}>{label}</span>
        {unitSlug && (
          <Badge
            variant="outline"
            className="h-4 px-1 text-[9px] font-normal text-muted-foreground"
          >
            {unitSlug}
          </Badge>
        )}
        <Badge variant="secondary" className="h-4 px-1 text-[9px]">
          {count}
        </Badge>
      </button>
      {expanded && <div role="group">{children}</div>}
    </div>
  );
}

function DocumentRow({
  doc,
  commonSuffix,
  getNeighbors,
  itemCount,
  hasItems,
  expanded,
  onToggle,
  onPreview,
}: {
  doc: IntentArtifact;
  commonSuffix: string | null;
  getNeighbors: (id: string) => GraphNeighbor[];
  itemCount: number;
  hasItems: boolean;
  expanded: boolean;
  onToggle: () => void;
  onPreview: () => void;
}) {
  return (
    <div
      id={`artifact-${artifactReference(doc)}`}
      className="group/doc flex items-center gap-1.5 rounded-md px-2 py-1 scroll-mt-4 hover:bg-muted/50 transition-colors"
    >
      {hasItems ? (
        <button
          type="button"
          onClick={onToggle}
          className="shrink-0 p-0.5"
          aria-expanded={expanded}
          aria-label={`Expand items for ${doc.title || doc.id}`}
        >
          {expanded ? (
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3 w-3 text-muted-foreground" />
          )}
        </button>
      ) : (
        <span className="w-4 shrink-0" />
      )}
      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <button
        type="button"
        className="min-w-0 flex-1 truncate text-left text-sm hover:underline"
        onClick={onPreview}
      >
        {doc.title ? stripDocSuffix(doc.title, commonSuffix) : doc.id}
      </button>
      {doc.staleSince && (
        <AlertTriangle
          aria-label="Possibly stale"
          className="h-3 w-3 shrink-0 text-agent-waiting"
        />
      )}
      {doc.createdAt && (
        <span className="shrink-0 text-[11px] text-muted-foreground/60">
          {getTimeAgo(doc.createdAt)}
        </span>
      )}
      <DerivedItemCountChip artifactId={doc.id} count={itemCount} />
      <ArtifactHistoryDrawer artifact={doc} />
      <IntentGraphPopover neighbors={getNeighbors(doc.id)} className="shrink-0" />
      <DiscussButton entityType="artifact" entityId={doc.id} entityTitle={doc.title || doc.id} />
    </div>
  );
}

function CodeItemRow({ item }: { item: CodeItem }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5">
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2 text-sm font-medium">
          <span className="truncate">{item.repo || 'Repository'}</span>
        </div>
        {item.branch && (
          <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
            <GitPullRequest className="h-3 w-3 shrink-0" />
            {item.branchUrl ? (
              <a
                href={item.branchUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono text-primary hover:underline underline-offset-2"
              >
                {item.branch}
              </a>
            ) : (
              <code className="font-mono">{item.branch}</code>
            )}
            {item.baseBranch && (
              <>
                {' → '}
                <code className="font-mono">{item.baseBranch}</code>
              </>
            )}
          </p>
        )}
      </div>
      {item.prUrl && (
        <a
          href={item.prUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`PR${item.prNumber ? ` #${item.prNumber}` : ''} for ${item.repo}`}
          className="inline-flex shrink-0 items-center gap-1 text-xs text-primary hover:underline"
        >
          <GitProviderIcon provider={item.provider} className="h-3 w-3" />
          PR{item.prNumber ? ` #${item.prNumber}` : ''}
        </a>
      )}
    </div>
  );
}

const artifactTs = (a: IntentArtifact) => (a.createdAt ? new Date(a.createdAt).getTime() : 0);

const artifactIdentity = (artifact: IntentArtifact) =>
  `${artifact.artifactType ?? ''} ${artifact.title ?? ''}`.toLowerCase().replaceAll(/[_\s]+/g, '-');

const isCodeGenerationPlan = (artifact: IntentArtifact) =>
  artifactIdentity(artifact).includes('code-generation-plan');

const isCodeSummary = (artifact: IntentArtifact) =>
  artifactIdentity(artifact).includes('code-summary');

function buildPhaseTree(
  documents: IntentArtifact[],
  getProvenance: (a: IntentArtifact) => DocProvenance,
  documentOrder: 'oldest-first' | 'newest-first',
): PhaseNode[] {
  const phases = new Map<string, PhaseNode>();
  const stageNodeMap = new Map<string, StageNode>();

  for (const doc of documents) {
    const prov = getProvenance(doc);
    const phasePath = prov.phasePath || '__other__';
    const phaseLabel = prov.phaseLabel || 'Other';

    if (!phases.has(phasePath)) {
      phases.set(phasePath, { phasePath, phaseLabel, stages: [] });
    }

    const stageKey = stageBranchKey(phasePath, prov.stageId, prov.unitSlug, prov.sectionIndex);
    let stageNode = stageNodeMap.get(stageKey);
    if (!stageNode) {
      stageNode = {
        stageId: prov.stageId ?? '__none__',
        stageLabel: prov.stageLabel ?? 'General',
        unitSlug: prov.unitSlug,
        sectionIndex: prov.sectionIndex,
        documents: [],
        order: prov.stageOrder,
      };
      stageNodeMap.set(stageKey, stageNode);
      phases.get(phasePath)!.stages.push(stageNode);
    }
    stageNode.documents.push(doc);
  }

  for (const phase of phases.values()) {
    phase.stages.sort((a, b) => {
      const stageOrder =
        a.order !== b.order
          ? a.order - b.order
          : codepointCompare(a.unitSlug ?? '', b.unitSlug ?? '');
      // Same order (same stage, different units): tie-break with unitSlug for determinism.
      return documentOrder === 'newest-first' ? -stageOrder : stageOrder;
    });
    for (const stage of phase.stages) {
      stage.documents.sort((a, b) => {
        const chronological = artifactTs(a) - artifactTs(b);
        return documentOrder === 'newest-first' ? -chronological : chronological;
      });
    }
  }

  // Sort phases in workflow (AIDLC) order — earliest path first, __other__
  // always last. Codepoint comparison (not localeCompare) so '01' vs '10'
  // ordering never depends on the browser locale's collation rules.
  return [...phases.values()].toSorted((a, b) => {
    if (a.phasePath === '__other__') return 1;
    if (b.phasePath === '__other__') return -1;
    const phaseOrder = codepointCompare(a.phasePath, b.phasePath);
    return documentOrder === 'newest-first' ? -phaseOrder : phaseOrder;
  });
}

function codepointCompare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
