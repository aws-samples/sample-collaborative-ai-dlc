import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Network, Sparkles } from 'lucide-react';

const CENTERED = 'absolute inset-0 flex flex-col items-center justify-center gap-4';

export interface GraphPlaceholderProps {
  /** The records are being fetched. */
  loading: boolean;
  /** The records are there; their first layout has not been painted yet. */
  arranging: boolean;
  /** Shown instead of the default when there is nothing on the map. */
  emptyState?: ReactNode;
}

/**
 * What the canvas shows in place of the map: that the records are loading,
 * that their layout is being arranged, or that there is nothing to show yet.
 */
export function GraphPlaceholder({ loading, arranging, emptyState }: GraphPlaceholderProps) {
  const { t } = useTranslation();
  if (loading || arranging) {
    const [title, detail] = loading
      ? [t('graphCanvas.loadingGraph'), t('graphCanvas.fetchingArtifactsAndRelationships')]
      : [t('graphCanvas.arrangingLayout'), t('graphCanvas.settlingNodePositions')];
    return (
      <div className={`${CENTERED} z-30`}>
        <div className="relative">
          <div className="h-16 w-16 rounded-2xl bg-primary/10 flex items-center justify-center">
            <Network className="h-8 w-8 text-primary animate-pulse" />
          </div>
          <Loader2 className="absolute -bottom-1 -right-1 h-5 w-5 animate-spin text-muted-foreground" />
        </div>
        <div className="text-center">
          <p className="text-sm font-medium">{title}</p>
          <p className="text-xs text-muted-foreground mt-0.5">{detail}</p>
        </div>
      </div>
    );
  }
  return (
    <div className={CENTERED}>
      {emptyState || (
        <>
          <div className="h-20 w-20 rounded-2xl bg-muted/50 flex items-center justify-center">
            <Sparkles className="h-10 w-10 text-muted-foreground/40" />
          </div>
          <div className="text-center max-w-xs">
            <p className="text-sm font-semibold">{t('graphCanvas.noDataYet')}</p>
            <p className="text-xs text-muted-foreground mt-1">
              {t('graphCanvas.theKnowledgeGraphWillAppearHereOnce')}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
