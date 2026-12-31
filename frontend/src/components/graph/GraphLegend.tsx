import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Card, CardContent } from '@/components/ui/card';
import { getNodeCfg } from './graphTypes';

export interface GraphLegendProps {
  presentTypes: Set<string>;
  typeCounts: Record<string, number>;
  typeFilters: Set<string>;
  onToggleTypeFilter: (type: string) => void;
}

export function GraphLegend({
  presentTypes,
  typeCounts,
  typeFilters,
  onToggleTypeFilter,
}: GraphLegendProps) {
  const { t } = useTranslation();
  const types = [...presentTypes].filter((type) => (typeCounts[type] || 0) > 0);
  return (
    <div className="absolute bottom-3 left-3 z-10">
      <Card className="bg-background/90 shadow-lg backdrop-blur-sm">
        <div className="border-b px-2.5 py-1.5">
          <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t('graphLegend.legend')}
          </span>
        </div>
        <CardContent role="group" aria-label={t('graphLegend.legend')} className="space-y-0.5 p-2">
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
