import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState, useMemo, useCallback, useId } from 'react';
import type { CompiledWorkflow } from '@/services/workflows';
import type { StageState } from '@/services/intents';
import {
  computeLayout,
  groupDependencies,
  dependencyEdgePath,
  isExecuteInScope,
  paletteColorForIndex,
  PHASE_ORDER,
  PHASE_LABEL_KEYS,
  NODE_W,
  NODE_H,
  EDGE_ARROW_LENGTH,
  EDGE_STYLES,
  STATUS_NODE_STYLE,
  type PhaseInput,
} from './scope-graph-utils';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface WorkflowScopeGraphProps {
  compiled: CompiledWorkflow;
  scopes?: string[];
  phases?: PhaseInput[];
  defaultScope?: string;
  activeScope?: string | null;
  onActiveScopeChange?: (scope: string) => void;
  hideScopeSelector?: boolean;
  /** The host renders its own legend (e.g. a Sheet header). */
  hideLegend?: boolean;
  /** The host renders its own "n of m stages run" sentence. */
  hideSummary?: boolean;
  /**
   * Draw a stage's dependency edges only while it is hovered, focused or
   * selected, instead of every edge at once. Needs `onStageClick` so the
   * nodes are focusable. Default: every edge, always.
   */
  edgesOnFocus?: boolean;
  stageMeta?: Record<string, { number: string; name: string; phase: string }>;
  scopeDescriptions?: Record<string, string>;
  readOnly?: boolean;
  onToggleScope?: (stageId: string, scopeId: string, next: 'EXECUTE' | 'SKIP') => void;
  stageStatus?: Record<string, StageState>;
  onStageClick?: (stageId: string) => void;
}

function deriveScopeList(
  scopeGrid: Record<string, Record<string, 'EXECUTE' | 'SKIP'>>,
  graphNodeIds: Set<string>,
): string[] {
  const scopes: string[] = [];
  for (const key of Object.keys(scopeGrid)) {
    if (!graphNodeIds.has(key)) scopes.push(key);
  }
  if (scopes.length > 0) return scopes;
  const inner = Object.values(scopeGrid)[0];
  if (inner) return Object.keys(inner);
  return [];
}

function pickDefaultScope(
  scopeList: string[],
  scopeGrid: Record<string, Record<string, 'EXECUTE' | 'SKIP'>>,
): string {
  let best = scopeList[0] ?? '';
  let bestCount = -1;
  for (const scope of scopeList) {
    const row = scopeGrid[scope] ?? {};
    const count = Object.values(row).filter((v) => v === 'EXECUTE').length;
    if (count > bestCount) {
      best = scope;
      bestCount = count;
    }
  }
  return best;
}

export function WorkflowScopeGraph({
  compiled,
  scopes: scopesProp,
  phases: phasesProp,
  defaultScope,
  activeScope: activeScopeProp,
  onActiveScopeChange,
  hideScopeSelector,
  hideLegend,
  hideSummary,
  edgesOnFocus = false,
  stageMeta: stageMetaProp,
  scopeDescriptions: scopeDescProp,
  readOnly,
  onToggleScope,
  stageStatus,
  onStageClick,
}: WorkflowScopeGraphProps) {
  const { t } = useTranslation();
  const edgeArrowId = useId();
  const graphNodeIds = useMemo(
    () => new Set(compiled.graph.nodes.map((n) => n.stageId)),
    [compiled],
  );

  const scopeList = useMemo(
    () => scopesProp ?? deriveScopeList(compiled.scopeGrid, graphNodeIds),
    [scopesProp, compiled.scopeGrid, graphNodeIds],
  );

  const [internalActiveScope, setInternalActiveScope] = useState(
    () => defaultScope ?? pickDefaultScope(scopeList, compiled.scopeGrid),
  );
  const activeScope = activeScopeProp ?? internalActiveScope;

  const phaseList = useMemo(
    () => phasesProp ?? PHASE_ORDER.map((path) => ({ path, name: t(PHASE_LABEL_KEYS[path]) })),
    [phasesProp, t],
  );

  const layout = useMemo(
    () => computeLayout(compiled.graph.nodes, phaseList),
    [compiled.graph.nodes, phaseList],
  );

  const colorByPath = useMemo(() => {
    const map: Record<string, string> = {};
    const sorted = phaseList.toSorted((a, b) => a.path.localeCompare(b.path));
    sorted.forEach((p, i) => {
      map[p.path] = paletteColorForIndex(i);
    });
    map['__other__'] = '#cbd5e1';
    return map;
  }, [phaseList]);

  const meta = stageMetaProp ?? {};
  const descriptions = scopeDescProp ?? {};
  const editable = !readOnly && !!onToggleScope;

  const executeSet = useMemo(() => {
    const set = new Set<string>();
    for (const node of compiled.graph.nodes) {
      if (isExecuteInScope(compiled.scopeGrid, node.stageId, activeScope)) set.add(node.stageId);
    }
    return set;
  }, [compiled, activeScope]);

  const dependencyGroups = useMemo(
    () => groupDependencies(compiled.graph.edges),
    [compiled.graph.edges],
  );
  const liveEdges = useMemo(
    () => dependencyGroups.filter((e) => executeSet.has(e.from) && executeSet.has(e.to)).length,
    [dependencyGroups, executeSet],
  );
  const totalStages = compiled.graph.nodes.length;
  const hasPerUnitStages = compiled.graph.nodes.some((n) => n.forEach === 'unit-of-work');

  // Dependency edges are drawn for one stage at a time — the hovered one, or
  // the one pinned by a click/tap — instead of the whole graph at once.
  const [hoverStage, setHoverStage] = useState<string | null>(null);
  const [pinnedStage, setPinnedStage] = useState<string | null>(null);
  const focusStage = edgesOnFocus ? (hoverStage ?? pinnedStage) : null;
  const focusEdges = useMemo(
    () =>
      !edgesOnFocus
        ? dependencyGroups
        : focusStage
          ? dependencyGroups.filter((e) => e.from === focusStage || e.to === focusStage)
          : [],
    [dependencyGroups, edgesOnFocus, focusStage],
  );
  // Keep every route outside the cards and underneath their labels.
  const edgeLayer = focusEdges.map((edge) => {
    const from = layout.positions.get(edge.from);
    const to = layout.positions.get(edge.to);
    if (!from || !to) return null;
    const live = executeSet.has(edge.from) && executeSet.has(edge.to);
    const style = EDGE_STYLES[edge.kind] ?? EDGE_STYLES.requires;
    return (
      <path
        key={edge.id}
        data-edge={edge.id}
        d={dependencyEdgePath(from, to)}
        fill="none"
        stroke={
          edgesOnFocus
            ? edge.kind === 'blocks'
              ? 'var(--destructive)'
              : 'var(--muted-foreground)'
            : live
              ? style.color
              : style.dimColor
        }
        strokeWidth={style.width}
        strokeDasharray={style.dash}
        strokeLinecap="butt"
        strokeLinejoin="round"
        markerEnd={`url(#${edgeArrowId})`}
        opacity={live ? 0.85 : edgesOnFocus ? 0.5 : 0.18}
        className="pointer-events-stroke"
      >
        <title>
          {`${meta[edge.from]?.name ?? edge.from} → ${meta[edge.to]?.name ?? edge.to}\n${edge.details.join('\n')}`}
        </title>
      </path>
    );
  });

  const handleNodeKeyDown = useCallback(
    (e: React.KeyboardEvent, stageId: string) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (edgesOnFocus) setPinnedStage((cur) => (cur === stageId ? null : stageId));
        onStageClick?.(stageId);
      }
    },
    [onStageClick, edgesOnFocus],
  );

  return (
    <div className="flex flex-col gap-3">
      {!hideScopeSelector && (
        <div className="flex flex-wrap gap-1.5">
          {scopeList.map((scope) => (
            <Button
              key={scope}
              variant={scope === activeScope ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                if (activeScopeProp !== undefined) {
                  onActiveScopeChange?.(scope);
                  return;
                }
                setInternalActiveScope(scope);
              }}
            >
              {scope}
            </Button>
          ))}
        </div>
      )}

      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          // Keep nodes at their designed size; narrow hosts scroll without scaling the graph.
          width={layout.width}
          height={layout.height}
          className="max-w-none rounded border border-border bg-card/50 block"
        >
          <defs>
            <marker
              id={edgeArrowId}
              viewBox="0 0 6 6"
              refX={0}
              refY={3}
              markerWidth={EDGE_ARROW_LENGTH}
              markerHeight={6}
              markerUnits="userSpaceOnUse"
              orient="auto"
            >
              <path d="M 0 0 L 6 3 L 0 6 Z" fill="context-stroke" />
            </marker>
          </defs>
          {layout.phaseColumns.map(({ phasePath, name: colName, x, colWidth }) => (
            <g key={phasePath}>
              <rect
                x={x - 5}
                y={22}
                width={colWidth + 10}
                height={layout.height - 24}
                rx={6}
                fill="var(--muted)"
                opacity={0.3}
              />
              <text
                x={x + colWidth / 2}
                y={20}
                textAnchor="middle"
                fill="var(--muted-foreground)"
                className="text-sm font-semibold"
              >
                {colName}
              </text>
            </g>
          ))}

          {edgeLayer}

          {compiled.graph.nodes.map((node) => {
            const pos = layout.positions.get(node.stageId);
            if (!pos) return null;
            const inScope = executeSet.has(node.stageId);
            const statusEntry = stageStatus?.[node.stageId];
            const statusStyle = statusEntry ? STATUS_NODE_STYLE[statusEntry] : undefined;
            const fill = statusStyle
              ? statusStyle.fill
              : inScope
                ? (colorByPath[pos.phasePath] ?? '#94a3b8')
                : '#cbd5e1';
            const textFill = statusStyle ? statusStyle.textFill : inScope ? '#ffffff' : '#475569';
            const nodeOpacity = statusStyle ? (statusStyle.opacity ?? 1) : inScope ? 1 : 0.6;
            const stageInfo = meta[node.stageId];
            const displayNum = stageInfo?.number ?? '';
            const displayName = stageInfo?.name ?? node.stageId;
            const repetitionWidth = node.forEach === 'unit-of-work' ? 58 : 92;
            const switchWidth = uiI18n.resolvedLanguage === 'ja' ? 54 : 42;
            const badgeRight = NODE_W - (stageStatus ? 8 : switchWidth + 16);
            const repetitionX = badgeRight - repetitionWidth;
            const labelX = displayNum ? 34 : 16;
            const labelRight = node.forEach ? repetitionX - 8 : badgeRight;
            return (
              <g
                key={node.stageId}
                transform={`translate(${pos.x},${pos.y})`}
                opacity={nodeOpacity}
                className={cn(
                  statusStyle?.pulse && 'animate-pulse-subtle',
                  onStageClick &&
                    'focus-visible:[outline:2px_solid_var(--ring)] [outline-offset:2px]',
                )}
                data-stage-status={statusEntry ?? undefined}
                data-focused={focusStage === node.stageId || undefined}
                {...(edgesOnFocus
                  ? {
                      onMouseEnter: () => setHoverStage(node.stageId),
                      onMouseLeave: () =>
                        setHoverStage((cur) => (cur === node.stageId ? null : cur)),
                      onFocus: () => setHoverStage(node.stageId),
                      onBlur: () => setHoverStage((cur) => (cur === node.stageId ? null : cur)),
                    }
                  : {})}
                onClick={() => {
                  if (edgesOnFocus)
                    setPinnedStage((cur) => (cur === node.stageId ? null : node.stageId));
                  onStageClick?.(node.stageId);
                }}
                {...(onStageClick
                  ? {
                      role: 'button',
                      tabIndex: 0,
                      'aria-label': stageInfo?.name || node.stageId,
                      style: { cursor: 'pointer' },
                      onKeyDown: (e: React.KeyboardEvent) => handleNodeKeyDown(e, node.stageId),
                    }
                  : {})}
              >
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx={6}
                  fill={fill}
                  stroke={
                    focusStage === node.stageId ? 'var(--ring)' : (statusStyle?.stroke ?? 'none')
                  }
                  strokeWidth={focusStage === node.stageId ? 2 : (statusStyle?.strokeWidth ?? 0)}
                  strokeDasharray={
                    focusStage === node.stageId ? undefined : (statusStyle?.strokeDash ?? undefined)
                  }
                />
                <text
                  x={10}
                  y={32}
                  fill={textFill}
                  className="text-[11px] font-bold"
                  opacity={inScope ? 0.8 : 0.85}
                >
                  {displayNum}
                </text>
                <foreignObject x={labelX} y={0} width={labelRight - labelX} height={NODE_H}>
                  <div className="flex h-full items-center">
                    <span
                      className="truncate text-[13px]"
                      style={{ color: textFill }}
                      title={displayName}
                    >
                      {displayName}
                    </span>
                  </div>
                </foreignObject>
                {!stageStatus && (
                  <g
                    transform={`translate(${NODE_W - switchWidth - 8}, ${NODE_H / 2 - 9})`}
                    style={editable && activeScope ? { cursor: 'pointer' } : undefined}
                    onClick={
                      editable && activeScope
                        ? (e) => {
                            e.stopPropagation();
                            onToggleScope(node.stageId, activeScope, inScope ? 'SKIP' : 'EXECUTE');
                          }
                        : undefined
                    }
                  >
                    <rect
                      width={switchWidth}
                      height={18}
                      rx={9}
                      fill={inScope ? '#10b981' : '#94a3b8'}
                      opacity={inScope ? 0.9 : 0.7}
                    />
                    <text
                      x={switchWidth / 2}
                      y={13}
                      textAnchor="middle"
                      fill={inScope ? '#ffffff' : '#e2e8f0'}
                      className="text-[11px] font-semibold"
                    >
                      {inScope ? t('workflowScopeGraph.exec') : t('workflowScopeGraph.skip')}
                    </text>
                  </g>
                )}
                {node.forEach && (
                  <g
                    transform={`translate(${repetitionX}, ${NODE_H / 2 - 8})`}
                    role="img"
                    aria-label={
                      node.forEach === 'unit-of-work'
                        ? t('workflowScopeGraph.perUnitRunsOncePerUnitOf')
                        : t('workflowScopeGraph.unsupportedRepetitionMode')
                    }
                  >
                    <title>
                      {node.forEach === 'unit-of-work'
                        ? t('workflowScopeGraph.perUnitRunsOncePerUnitOf')
                        : t('workflowScopeGraph.unsupportedRepetitionMode')}
                    </title>
                    <rect
                      width={repetitionWidth}
                      height={16}
                      rx={8}
                      fill={node.forEach === 'unit-of-work' ? '#0f766e' : '#92400e'}
                      opacity={0.92}
                    />
                    <text
                      x={repetitionWidth / 2}
                      y={12}
                      textAnchor="middle"
                      fill="#ffffff"
                      className="text-[11px] font-semibold"
                    >
                      {node.forEach === 'unit-of-work'
                        ? t('workflowScopeGraph.perUnit')
                        : uiI18n.t('workflowScopeGraph.unsupported')}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {edgesOnFocus && compiled.graph.edges.length > 0 && (
        <p className="text-2xs text-muted-foreground" data-testid="scope-graph-edge-hint">
          {focusStage
            ? uiI18n.t('quantities.focus', {
                count: focusEdges.length,
                stage: meta[focusStage]?.name ?? focusStage,
                hint:
                  pinnedStage === focusStage
                    ? uiI18n.t('workflowScopeGraph.selectItAgainToClear')
                    : '',
              })
            : t('workflowScopeGraph.hoverOrSelectAStageToSee')}
          {uiI18n.t('workflowScopeGraph.arrowsPointToDependentStages')}
        </p>
      )}

      {!hideSummary && (
        <p className="text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">{activeScope}</span>
          {descriptions[activeScope] ? (
            <>
              {' · '}
              <em>{descriptions[activeScope]}</em>
            </>
          ) : null}
          {'. '}
          {executeSet.size} {t('questionEditor.of')} {totalStages}{' '}
          {t('workflowScopeGraph.stagesRun')} {liveEdges}{' '}
          {t('workflowScopeGraph.edgesLiveWithinScope')}
          {editable && uiI18n.t('workflowScopeGraph.toggleHint')}
        </p>
      )}

      {!hideLegend && (
        <ul
          aria-label={t('graphLegend.legend')}
          className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-muted-foreground"
        >
          {layout.phaseColumns
            .filter((c) => c.phasePath !== '__other__')
            .map((col) => (
              <li key={col.phasePath} className="flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className="inline-block h-2.5 w-4 rounded-sm"
                  style={{ background: colorByPath[col.phasePath] }}
                />
                {col.name}
              </li>
            ))}
          <li className="flex items-center gap-1">
            <span
              aria-hidden="true"
              className="inline-block h-2.5 w-4 rounded-sm"
              style={{ background: '#cbd5e1', opacity: 0.6 }}
            />
            {t('workflowScopeGraph.skippedInScope')}
          </li>
          {hasPerUnitStages && (
            <li className="flex items-center gap-1">
              <span
                aria-hidden="true"
                className="inline-block rounded-full px-1.5 text-2xs font-semibold text-white"
                style={{ background: '#0f766e' }}
              >
                {t('workflowScopeGraph.perUnit')}
              </span>
              {t('workflowScopeGraph.runsOncePerUnitOfWork')}
            </li>
          )}
          <li className="flex items-center gap-1">
            <svg width={16} height={8} aria-hidden="true">
              <line
                x1={0}
                y1={4}
                x2={16}
                y2={4}
                stroke="var(--border)"
                strokeWidth={1.5}
                strokeDasharray="4 3"
              />
            </svg>
            {t('workflowScopeGraph.dataFlow')}
          </li>
          <li className="flex items-center gap-1">
            <svg width={16} height={8} aria-hidden="true">
              <line x1={0} y1={4} x2={16} y2={4} stroke="var(--border)" strokeWidth={2} />
            </svg>
            {t('environmentBuilder.requires')}
          </li>
          <li className="flex items-center gap-1">
            <svg width={16} height={8} aria-hidden="true">
              <line x1={0} y1={4} x2={16} y2={4} stroke="var(--destructive)" strokeWidth={3} />
            </svg>
            {t('workflowScopeGraph.blocks')}
          </li>
        </ul>
      )}
    </div>
  );
}
