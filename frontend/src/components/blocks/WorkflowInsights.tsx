import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Disclosure } from '@/components/ui/disclosure';
import { LoadingState } from '@/components/ui/empty-state';
import { AUTONOMY_STYLES } from '@/lib/autonomy';
import { displayStageName, humanizeSlug } from '@/lib/displayNames';
import type { CompiledWorkflow } from '@/services/workflows';

interface Props {
  compiled: CompiledWorkflow | null;
  /** Human name for a stage id; defaults to the humanized slug. */
  stageName?: (stageId: string) => string;
  /**
   * The stages shown on the board. When given, the autonomy profile is counted
   * over them so its denominator matches every other count on the page.
   */
  countedStageIds?: ReadonlySet<string>;
  /** The compiled view is still being computed: this section shows its own skeleton. */
  loading?: boolean;
}

const rollupOver = (
  perStage: CompiledWorkflow['autonomy']['perStage'],
  stageIds: ReadonlySet<string>,
) => {
  const rollup = { selfHalting: 0, mixed: 0, humanGated: 0, total: stageIds.size };
  for (const stageId of stageIds) {
    const level = perStage[stageId];
    if (level === 'self-halting') rollup.selfHalting += 1;
    else if (level === 'mixed') rollup.mixed += 1;
    else if (level === 'human-gated') rollup.humanGated += 1;
  }
  return rollup;
};

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// The compiled view's structural checks (artifact wiring, cycles) and the
// autonomy profile. Shown under the plan issues on the Validate tab.
export function WorkflowInsights({
  compiled,
  stageName = displayStageName,
  countedStageIds,
  loading = false,
}: Props) {
  if (loading && !compiled) {
    return <LoadingState label="Checking the workflow structure" lines={3} />;
  }
  const rollup =
    compiled && countedStageIds
      ? rollupOver(compiled.autonomy.perStage, countedStageIds)
      : compiled?.autonomy.rollup;
  const graph = compiled?.graph;

  const orphans = graph?.orphanProduces ?? [];
  const terminalOutputs = orphans.filter((o) => o.terminal === true);
  const unwiredProduces = orphans.filter((o) => o.terminal !== true);
  const unknownArtifacts = graph?.unknownArtifacts ?? [];

  const blocking =
    (graph && !graph.acyclic ? 1 : 0) +
    (graph?.danglingConsumes.length ?? 0) +
    unknownArtifacts.length;
  const unused = unwiredProduces.length;

  const isClean =
    graph != null &&
    graph.acyclic &&
    graph.danglingConsumes.length === 0 &&
    unknownArtifacts.length === 0 &&
    unwiredProduces.length === 0;

  return (
    <div className="space-y-4">
      <section aria-labelledby="workflow-autonomy-heading" className="space-y-1.5">
        <h3 id="workflow-autonomy-heading" className="text-sm font-medium">
          Autonomy profile
        </h3>
        {rollup && rollup.total > 0 ? (
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            {(
              [
                ['human-gated', rollup.humanGated, 'need human approval'],
                ['mixed', rollup.mixed, 'ask for approval when needed'],
                ['self-halting', rollup.selfHalting, 'run without a human'],
              ] as const
            )
              .filter(([, count]) => count > 0)
              .map(([level, count, wording]) => (
                <li
                  key={level}
                  className="flex items-center gap-1.5"
                  title={AUTONOMY_STYLES[level].tooltip}
                >
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-muted-foreground/60"
                  />
                  <span className="tabular-nums">{count}</span> {wording}
                </li>
              ))}
            <li className="text-muted-foreground">
              of {plural(rollup.total, 'stage')} in the workflow
            </li>
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Place stages to see the autonomy profile.</p>
        )}
      </section>

      {graph && (
        <section className="space-y-1.5">
          {isClean ? (
            <>
              <h3 className="text-sm font-medium">Artifact wiring</h3>
              <p className="flex items-center gap-2 text-sm text-agent-success-fg">
                <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0" />
                No cycles, no missing producers, no unused outputs.
              </p>
            </>
          ) : (
            <Disclosure
              variant="section"
              title="Artifact wiring"
              headingLevel={3}
              status={
                <Badge variant={graph.acyclic ? 'warning' : 'destructive'} size="sm">
                  {!graph.acyclic
                    ? 'Dependency loop'
                    : blocking > 0
                      ? `${plural(blocking, 'input')} without a producer`
                      : plural(unused, 'unused output')}
                </Badge>
              }
              description="Whole-workflow checks over every placed stage, independent of the scope."
            >
              <ul className="space-y-1 text-sm">
                {!graph.acyclic && (
                  <li className="flex items-start gap-2 text-destructive">
                    <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Cycle: {graph.cycles.map((stageId) => stageName(stageId)).join(' → ')}
                    </span>
                  </li>
                )}
                {graph.danglingConsumes.map((d) => (
                  <li
                    key={`${d.stageId}-${d.artifact}`}
                    className="flex items-start gap-2 text-warning-fg"
                  >
                    <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <strong className="font-medium">{stageName(d.stageId)}</strong> needs{' '}
                      {humanizeSlug(d.artifact)}, which no placed stage produces.
                    </span>
                  </li>
                ))}
                {unknownArtifacts.map((u) => (
                  <li
                    key={`${u.stageId}-${u.artifact}-${u.role}`}
                    className="flex items-start gap-2 text-destructive"
                  >
                    <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <strong className="font-medium">{stageName(u.stageId)}</strong>{' '}
                      {u.role === 'produces' ? 'produces' : 'needs'} {humanizeSlug(u.artifact)},
                      which is not a registered artifact (
                      <code className="text-xs">{u.artifact}</code>).
                    </span>
                  </li>
                ))}
                {unwiredProduces.map((o) => (
                  <li key={o.artifact} className="flex items-start gap-2 text-warning-fg">
                    <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{humanizeSlug(o.artifact)} is produced but never used.</span>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}

          {terminalOutputs.length > 0 && (
            <Disclosure
              variant="inline"
              title={plural(terminalOutputs.length, 'final output')}
              description="End-of-flow artifacts, not consumed by design."
            >
              <ul className="flex flex-wrap gap-x-3 gap-y-0.5">
                {terminalOutputs.map((o) => (
                  <li key={o.artifact} className="text-xs text-muted-foreground">
                    {humanizeSlug(o.artifact)}
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
        </section>
      )}
    </div>
  );
}
