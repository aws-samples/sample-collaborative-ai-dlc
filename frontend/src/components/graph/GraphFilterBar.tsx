import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { getNodeCfg } from './graphTypes';

export interface GraphFilterBarProps {
  presentTypes: Set<string>;
  typeCounts: Record<string, number>;
  typeFilters: Set<string>;
  onToggleTypeFilter: (type: string) => void;
  onClearAll: () => void;
}

export function GraphFilterBar({
  presentTypes,
  typeCounts,
  typeFilters,
  onToggleTypeFilter,
  onClearAll,
}: GraphFilterBarProps) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5 px-4 py-1.5 border-b bg-muted/20 shrink-0 flex-wrap">
      <span className="mr-1 text-2xs font-medium text-muted-foreground">
        {t('graphFilterBar.showTypes')}
      </span>
      {[...presentTypes].map((type) => {
        const cfg = getNodeCfg(type);
        const active = typeFilters.has(type);
        const count = typeCounts[type] || 0;
        if (count === 0) return null;
        return (
          <button
            key={type}
            type="button"
            aria-pressed={active}
            onClick={() => onToggleTypeFilter(type)}
            className={cn(
              'inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-2xs font-medium transition-colors',
              active
                ? 'border-foreground/20 bg-foreground/8 text-foreground shadow-sm'
                : 'border-transparent bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            <span
              className="h-2.5 w-2.5 rounded-full shrink-0 ring-1 ring-black/10"
              style={{ backgroundColor: cfg.color }}
            />
            {cfg.label}
            <span className="tabular-nums text-muted-foreground">{count}</span>
          </button>
        );
      })}
      {typeFilters.size > 0 && (
        <button
          onClick={onClearAll}
          className="ml-2 text-2xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          {t('graphFilterBar.showAllTypes')}
        </button>
      )}
    </div>
  );
}
