import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Card, CardContent } from '@/components/ui/card';
import { Keyboard, X } from 'lucide-react';

export interface GraphKeyboardHelpProps {
  onClose: () => void;
}

export function GraphKeyboardHelp({ onClose }: GraphKeyboardHelpProps) {
  const { t } = useTranslation();
  return (
    <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20">
      <Card className="bg-background/95 backdrop-blur-sm shadow-xl">
        <div className="px-4 py-2 border-b flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Keyboard className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="text-xs font-semibold">
              {t('graphKeyboardHelp.keyboardShortcuts')}
            </span>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <CardContent className="p-3">
          <div className="grid grid-cols-2 gap-x-8 gap-y-1">
            {[
              [uiI18n.t('graphKeyboardHelp.fOr'), t('graphKeyboardHelp.searchNodes')],
              ['1', t('graphKeyboardHelp.forceLayout')],
              ['2', t('graphKeyboardHelp.hierarchicalLayout')],
              ['c', t('graphKeyboardHelp.toggleClusters')],
              ['m', t('graphKeyboardHelp.toggleMinimap')],
              ['s', t('graphKeyboardHelp.toggleStatistics')],
              ['+ / -', t('graphKeyboardHelp.zoomInOut')],
              ['0', t('graphKeyboardHelp.fitToContent')],
              ['Esc', t('graphKeyboardHelp.clearSelection')],
              ['?', t('graphKeyboardHelp.thisHelp')],
            ].map(([key, desc]) => (
              <div key={key} className="flex items-center gap-2 py-0.5">
                <kbd className="inline-flex h-5 items-center rounded border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground min-w-[28px] justify-center">
                  {key}
                </kbd>
                <span className="text-[11px] text-muted-foreground">{desc}</span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
