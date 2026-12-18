import { useState } from 'react';
import { cn } from '@/lib/utils';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { getNodeCfg } from './graphTypes';

/** Chips always shown below `lg`; the rest fold behind "Show N more types". */
const INLINE_CHIPS_BELOW_LG = 6;

export interface GraphLegendProps {
  presentTypes: Set<string>;
  typeCounts: Record<string, number>;
  typeFilters: Set<string>;
  onToggleTypeFilter: (type: string) => void;
  /** Resets every type filter; shown as "Show all types" when a filter is active. */
  onClearAll?: () => void;
  /** `floating`: card over the canvas (default). `inline`: chip row for a summary bar. */
  variant?: 'floating' | 'inline';
  className?: string;
}

export function GraphLegend({
  presentTypes,
  typeCounts,
  typeFilters,
  onToggleTypeFilter,
  onClearAll,
  variant = 'floating',
  className,
}: GraphLegendProps) {
  const types = [...presentTypes].filter((type) => (typeCounts[type] || 0) > 0);
  const [showFolded, setShowFolded] = useState(false);

  if (variant === 'inline') {
    const leading = new Set(
      types
        .toSorted((a, b) => (typeCounts[b] || 0) - (typeCounts[a] || 0))
        .slice(0, INLINE_CHIPS_BELOW_LG),
    );
    const foldedCount = types.filter((type) => !leading.has(type) && !typeFilters.has(type)).length;
    return (
      <div className={cn('flex min-w-0 max-w-full items-center gap-1.5', className)}>
        <div
          role="group"
          aria-label="Record types"
          className="flex min-w-0 items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] sm:flex-wrap sm:overflow-visible"
        >
          {types.map((type) => {
            const cfg = getNodeCfg(type);
            const active = typeFilters.has(type);
            const folded = !showFolded && !active && !leading.has(type);
            return (
              <button
                key={type}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleTypeFilter(type)}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'border-foreground/30 bg-foreground/10 text-foreground'
                    : 'border-transparent bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                  folded && 'max-lg:hidden',
                )}
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full ring-1 ring-black/10"
                  style={{ backgroundColor: cfg.color }}
                />
                {cfg.label}
              </button>
            );
          })}
          {foldedCount > 0 && !showFolded && (
            <button
              type="button"
              aria-expanded={false}
              onClick={() => setShowFolded(true)}
              className="inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full border border-dashed px-2 text-2xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
            >
              Show {foldedCount} more types
            </button>
          )}
        </div>
        {typeFilters.size > 0 && onClearAll && (
          <Button
            variant="link"
            size="xs"
            className="h-6 shrink-0 px-1 text-2xs"
            onClick={onClearAll}
          >
            Show all types
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className={cn('absolute bottom-3 left-3 z-10', className)}>
      <Card className="bg-background/90 shadow-lg backdrop-blur-sm">
        <div className="border-b px-2.5 py-1.5">
          <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            Legend
          </span>
        </div>
        <CardContent role="group" aria-label="Legend" className="space-y-0.5 p-2">
          {types.map((type) => {
            const cfg = getNodeCfg(type);
            const count = typeCounts[type] || 0;
            const Icon = cfg.icon;
            return (
              <button
                key={type}
                type="button"
                aria-pressed={typeFilters.has(type)}
                className={cn(
                  'flex min-h-6 w-full items-center gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-muted/50',
                  typeFilters.has(type) && 'bg-muted',
                )}
                onClick={() => onToggleTypeFilter(type)}
              >
                <span
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 rounded shadow-sm ring-1 ring-black/5"
                  style={{
                    background: `linear-gradient(135deg, ${cfg.gradientFrom}, ${cfg.gradientTo})`,
                  }}
                />
                <Icon aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                <span className="flex-1 text-2xs text-foreground/80">{cfg.label}</span>
                <span className="text-2xs font-medium tabular-nums text-muted-foreground">
                  {count}
                </span>
              </button>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}
