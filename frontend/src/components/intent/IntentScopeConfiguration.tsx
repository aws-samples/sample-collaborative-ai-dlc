import type { ScopeSummary } from '@/hooks/useIntentScope';
import type { ComponentProps } from 'react';
import { ComposePanel } from '@/components/intent/ComposePanel';
import { StageGridEditor } from '@/components/intent/StageGridEditor';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Disclosure } from '@/components/ui/disclosure';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AlertCircle, Info, Loader2, MousePointerClick } from 'lucide-react';

interface Props {
  scope: string | null;
  scopeOptions: string[];
  customized: boolean;
  summary: ScopeSummary | null;
  loading: boolean;
  previewNote: string | null;
  previewErrors: string[];
  predefinedDisabled: boolean;
  onSelectScope: (scope: string) => void;
  expanded: boolean;
  onExpandedChange: (open: boolean) => void;
  composer: ComponentProps<typeof ComposePanel> | null;
  stageEditor: ComponentProps<typeof StageGridEditor>;
}

export function IntentScopeConfiguration({
  scope,
  scopeOptions,
  customized,
  summary,
  loading,
  previewNote,
  previewErrors,
  predefinedDisabled,
  onSelectScope,
  expanded,
  onExpandedChange,
  composer,
  stageEditor,
}: Props) {
  return (
    <section className="rounded-md border" aria-labelledby="scope-heading">
      <h2
        id="scope-heading"
        className="flex min-h-10 items-center gap-1 rounded-t-md bg-accent/60 px-2 py-2 text-sm font-medium"
      >
        Scope
        <span className="text-destructive" title="Required" aria-hidden="true">
          *
        </span>
      </h2>
      <div className="space-y-4 px-3 pb-3 pt-1">
        <div className="grid gap-3 lg:grid-cols-3">
          {/* Predefined — pick a built-in scope (1/3) */}
          <div className="lg:col-span-1 border rounded-md p-3 space-y-1.5">
            <div className="flex items-center gap-2">
              <MousePointerClick className="h-4 w-4 text-muted-foreground" />
              <Label htmlFor="draft-scope" className="text-sm font-medium">
                Predefined
              </Label>
            </div>
            <p className="text-xs text-muted-foreground">Built-in stage sets for common work</p>
            <Select
              required
              value={customized && scope ? '__composed__' : (scope ?? '')}
              onValueChange={(v) => {
                // Picking a stock scope leaves any composed grid behind.
                if (v) onSelectScope(v);
              }}
              disabled={predefinedDisabled || scopeOptions.length === 0}
            >
              <SelectTrigger id="draft-scope">
                <SelectValue
                  placeholder={customized ? `composed grid (${scope})` : 'Select a scope'}
                />
              </SelectTrigger>
              <SelectContent>
                {customized && scope && (
                  <SelectItem value="__composed__" disabled>
                    composed grid ({scope})
                  </SelectItem>
                )}
                {scopeOptions.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Compose with AI — propose a scope/grid from the prompt (2/3) */}
          {composer && (
            <div className="lg:col-span-2">
              <ComposePanel {...composer} />
            </div>
          )}
        </div>
        {loading && stageEditor.stages.length === 0 && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Label className="text-sm font-medium">Stages</Label>
              <Loader2
                className="h-3.5 w-3.5 animate-spin text-muted-foreground"
                role="status"
                aria-label="Loading stages"
                data-testid="stages-loader"
              />
            </div>
            <Skeleton className="h-24 rounded-md" data-testid="stages-placeholders" />
          </div>
        )}

        {stageEditor.stages.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Label className="text-sm font-medium">Stages</Label>
              {customized && scope && (
                <button
                  type="button"
                  className="ml-auto text-xs underline text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  data-testid="grid-reset"
                  disabled={stageEditor.disabled}
                  onClick={() => {
                    const back = scopeOptions.includes(scope.replace(/-custom$/, ''))
                      ? scope.replace(/-custom$/, '')
                      : (scopeOptions[0] ?? scope);
                    onSelectScope(back);
                  }}
                >
                  reset to scope
                </button>
              )}
            </div>

            {/* Run-shape summary + exclusion note for the current selection */}
            {scope && summary && (
              <p className="text-xs text-foreground" data-testid="scope-summary">
                {(() => {
                  const label = customized
                    ? 'Customized scope'
                    : `"${scope.charAt(0).toUpperCase() + scope.slice(1)}" scope`;
                  const parts = [
                    `Runs ${summary.executedStages} of ${summary.totalStages} stages`,
                    `${summary.approvalGates} approval gate${summary.approvalGates === 1 ? '' : 's'}`,
                  ];
                  if (summary.perUnitStages > 0) {
                    parts.push(
                      `${summary.perUnitStages} stage${summary.perUnitStages === 1 ? '' : 's'} fan${summary.perUnitStages === 1 ? 's' : ''} out per unit of work`,
                    );
                  }
                  if (summary.skippedStages > 0) parts.push(`${summary.skippedStages} deselected`);
                  return `${label}: ${parts.join(' · ')}`;
                })()}
              </p>
            )}
            {previewNote && (
              <p
                className="flex items-start gap-1.5 text-xs text-sky-700 dark:text-sky-300"
                data-testid="preview-note"
              >
                <Info className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                {previewNote}
              </p>
            )}
            {previewErrors.length > 0 && (
              <div className="space-y-0.5" data-testid="grid-errors">
                {previewErrors.map((msg, i) => (
                  <p key={i} className="flex items-start gap-1.5 text-xs text-destructive">
                    <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                    {msg}
                  </p>
                ))}
              </div>
            )}

            {/* Optional stage refinement — collapsed by default */}
            <Disclosure
              variant="row"
              title="Customize stages"
              summary="Optional"
              open={expanded}
              onOpenChange={onExpandedChange}
              className={`rounded-md border ${
                expanded
                  ? '[&>[data-slot=disclosure-header]]:rounded-b-none [&>[data-slot=disclosure-header]]:bg-accent/60 [&>[data-slot=disclosure-header]:hover]:bg-accent/60'
                  : ''
              }`}
              contentClassName="space-y-2 px-3 pb-3 pt-0"
            >
              <p className="text-xs text-muted-foreground">
                Every stage this workflow can run, grouped by phase. Checked stages execute;
                unchecked ones are skipped, and downstream stages treat their outputs as absent by
                design. Initialization always runs.
              </p>
              <StageGridEditor {...stageEditor} />
            </Disclosure>
          </div>
        )}
      </div>
    </section>
  );
}
