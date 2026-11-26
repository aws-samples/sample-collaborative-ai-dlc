import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Plus, Pencil } from 'lucide-react';
import type { Block } from '@/services/blocks';
import { displayPhase } from '@/lib/displayNames';
import { stageLabel } from './phaseDisplay';

const ALL_PHASES = '__all__';

interface BlockPaletteProps {
  stages: Block[];
  placedStageIds: Set<string>;
  readOnly: boolean;
  onAdd: (stageId: string) => void;
}

export function BlockPalette({ stages, placedStageIds, readOnly, onAdd }: BlockPaletteProps) {
  const navigate = useNavigate();
  const [filter, setFilter] = useState('');
  const [phaseFilter, setPhaseFilter] = useState(ALL_PHASES);

  const phaseOptions = [
    ...new Set(
      stages
        .map((stage) => (typeof stage.phase === 'string' ? stage.phase : null))
        .filter((phase): phase is string => phase !== null),
    ),
  ].toSorted();

  const filteredStages = stages.filter((stage) => {
    if (phaseFilter !== ALL_PHASES) {
      const stagePhase = typeof stage.phase === 'string' ? stage.phase : null;
      if (stagePhase !== phaseFilter) return false;
    }
    if (!filter) return true;
    const query = filter.toLowerCase();
    const label = stageLabel(stage.id, stage);
    return (
      stage.name.toLowerCase().includes(query) ||
      label.name.toLowerCase().includes(query) ||
      (typeof stage.description === 'string' && stage.description.toLowerCase().includes(query))
    );
  });

  return (
    <div className="w-full border rounded-lg flex flex-col bg-muted/40">
      <div className="border-b p-2.5 bg-muted/30">
        <p className="text-sm font-medium">Library stages</p>
        <div className="mt-2 flex items-center gap-2">
          <Select value={phaseFilter} onValueChange={setPhaseFilter}>
            <SelectTrigger className="h-7 w-28 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_PHASES}>All phases</SelectItem>
              {phaseOptions.map((phase) => (
                <SelectItem key={phase} value={phase}>
                  {displayPhase(phase)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            placeholder="Filter stages…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="h-7 min-w-0 flex-1 text-xs"
          />
        </div>
      </div>
      <div className="flex max-h-[36rem] flex-col gap-2 overflow-y-auto p-2">
        {filteredStages.length === 0 && (
          <p className="text-xs text-muted-foreground py-4 text-center">No stages match.</p>
        )}
        {filteredStages.map((stage) => {
          const placed = placedStageIds.has(stage.id);
          const draggable = !placed && !readOnly;
          const defaultGrouping = typeof stage.phase === 'string' ? stage.phase : null;
          const label = stageLabel(stage.id, stage);
          const fullName = label.variant ? `${label.name} (${label.variant})` : label.name;

          return (
            <div
              key={stage.id}
              className={`group shrink-0 border rounded-md p-2 text-xs transition-colors bg-card shadow-sm ${
                placed
                  ? 'opacity-50 cursor-default'
                  : readOnly
                    ? 'cursor-default'
                    : 'cursor-grab hover:border-foreground/40 hover:bg-accent/30'
              }`}
              draggable={draggable}
              onDragStart={(e) => {
                if (!draggable) return;
                e.dataTransfer.setData('application/x-aidlc-stage', stage.id);
                e.dataTransfer.effectAllowed = 'move';
              }}
            >
              <div className="flex items-center gap-1.5">
                <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className="truncate text-sm font-medium">{label.name}</span>
                  {label.variant && (
                    <Badge
                      variant="outline"
                      size="sm"
                      className="shrink-0 font-medium text-muted-foreground"
                    >
                      {label.variant}
                    </Badge>
                  )}
                  {placed && (
                    <Badge variant="secondary" size="sm" className="shrink-0 font-medium">
                      In workflow
                    </Badge>
                  )}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100"
                    title="Open in Block Library"
                    aria-label={`Open ${fullName} in Block Library`}
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate(`/blocks/stage/${stage.id}`);
                    }}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    title="Add to workflow"
                    aria-label={`Add ${fullName} to workflow`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onAdd(stage.id);
                    }}
                    disabled={!draggable}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </span>
              </div>
              {defaultGrouping && (
                <p className="mt-1 text-2xs text-muted-foreground">
                  Recommended phase:{' '}
                  <span className="font-medium text-foreground/80">
                    {displayPhase(defaultGrouping)}
                  </span>
                </p>
              )}
              {stage.description && (
                <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {stage.description}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
