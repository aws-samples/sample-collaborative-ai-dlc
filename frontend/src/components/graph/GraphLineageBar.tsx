import { uiI18n } from '@/lib/i18n';
import { Waypoints } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { Lineage } from './graphRelations';

export interface GraphLineageBarProps {
  /** The lineage of the open record while it is being traced; null while tracing is off. */
  lineage: Lineage | null;
  onToggle: () => void;
  /** Width (px) a docked panel covers on the right, so the bar centers on what is left. */
  insetRight?: number;
}

function summary({ upstream, downstream }: Lineage): string {
  if (upstream.size + downstream.size === 0) return uiI18n.t('graphLineageBar.noLineage');
  return uiI18n.t('graphLineageBar.comesFromLeadsTo', {
    upstream: upstream.size,
    downstream: downstream.size,
  });
}

/** The switch that traces the lineage of the open record, and what the trace found. */
export function GraphLineageBar({ lineage, onToggle, insetRight = 0 }: GraphLineageBarProps) {
  const tracing = lineage !== null;
  return (
    <div
      className="absolute top-3 z-10 flex -translate-x-1/2 items-center gap-2"
      style={{ left: `calc((100% - ${insetRight}px) / 2)` }}
    >
      <Button
        type="button"
        variant={tracing ? 'secondary' : 'outline'}
        size="xs"
        className={cn('shadow-sm backdrop-blur-sm', !tracing && 'bg-background/95')}
        aria-pressed={tracing}
        onClick={onToggle}
        title={uiI18n.t('graphLineageBar.showWhatThisRecordComesFrom')}
      >
        <Waypoints />
        {uiI18n.t('graphLineageBar.traceLineage')}
      </Button>
      {lineage && (
        <span
          role="status"
          className="whitespace-nowrap rounded-md border bg-background/95 px-2 py-1 text-2xs text-muted-foreground shadow-sm backdrop-blur-sm"
        >
          {summary(lineage)}
        </span>
      )}
    </div>
  );
}
