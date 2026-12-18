import { Card, CardContent } from '@/components/ui/card';
import { Keyboard, X } from 'lucide-react';

export interface GraphKeyboardHelpProps {
  /** Whether the canvas has a minimap to switch on. */
  minimap: boolean;
  onClose: () => void;
}

export function GraphKeyboardHelp({ minimap, onClose }: GraphKeyboardHelpProps) {
  return (
    <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20">
      <Card className="bg-background/95 backdrop-blur-sm shadow-xl">
        <div className="px-4 py-2 border-b flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Keyboard className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="text-xs font-semibold">Keyboard shortcuts</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <CardContent className="p-3">
          <div className="grid grid-cols-2 gap-x-8 gap-y-1">
            {[
              ['f or /', 'Search nodes'],
              ['← / →', 'Navigate visible nodes'],
              ['Enter / Space', 'Open node details'],
              ['1', 'Automatic layout'],
              ['2', 'Hierarchy layout'],
              ['c', 'Group by type'],
              ...(minimap ? [['m', 'Toggle minimap']] : []),
              ['s', 'Toggle statistics'],
              ['r', 'Replay how the graph was built'],
              ['t', 'Trace lineage of the open node'],
              ['+ / -', 'Zoom in / out'],
              ['0', 'Fit to content'],
              ['Esc', 'Clear selection, end replay'],
              ['?', 'This help'],
            ].map(([key, desc]) => (
              <div key={key} className="flex items-center gap-2 py-0.5">
                <kbd className="inline-flex h-5 items-center rounded border bg-muted px-1.5 min-w-7 justify-center font-mono text-2xs font-medium text-muted-foreground">
                  {key}
                </kbd>
                <span className="text-xs text-muted-foreground">{desc}</span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
