import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { AUTONOMY_STYLES } from '@/lib/autonomy';
import type { CompiledWorkflow, RuleInapplicable } from '@/services/workflows';

interface Props {
  compiled: CompiledWorkflow | null;
  // Unresolved rule ids that exist in the library but not in the release in
  // force, so the warning names the release rather than a missing block.
  notInReleaseRuleIds?: string[];
}

const INAPPLICABLE_REASON: Record<RuleInapplicable['reason'], string> = {
  get stage_layer() {
    return uiI18n.t('workflowInsights.stageLayerRulesAreNotAppliedYet');
  },
  get layer_unset() {
    return uiI18n.t('workflowInsights.itsBlockHasNoLayer');
  },
  get phase_unset() {
    return uiI18n.t('workflowInsights.aPhaseRuleWithoutAPhase');
  },
  get layer_unsupported() {
    return uiI18n.t('workflowInsights.itsBlockHasALayerOutsideThe');
  },
};
export function WorkflowInsights({ compiled, notInReleaseRuleIds = [] }: Props) {
  const { t } = useTranslation();
  const rollup = compiled?.autonomy.rollup;
  const graph = compiled?.graph;
  const [showTerminal, setShowTerminal] = useState(false);

  const orphans = graph?.orphanProduces ?? [];
  const terminalOutputs = orphans.filter((o) => o.terminal === true);
  const unwiredProduces = orphans.filter((o) => o.terminal !== true);
  const unknownArtifacts = graph?.unknownArtifacts ?? [];
  const unresolvedRules = compiled?.rules.unresolved ?? [];
  const inapplicableRules = compiled?.rules.inapplicable ?? [];
  const unplacedRules = compiled?.rules.unplaced ?? [];

  const isClean =
    graph != null &&
    graph.acyclic &&
    graph.danglingConsumes.length === 0 &&
    unknownArtifacts.length === 0 &&
    unwiredProduces.length === 0 &&
    unresolvedRules.length === 0 &&
    inapplicableRules.length === 0;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{t('workflowInsights.autonomyProfile')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {rollup && rollup.total > 0 ? (
            <div className="flex items-center gap-4 text-sm">
              <span className="flex items-center gap-1.5">
                <span
                  className={cn('h-2.5 w-2.5 rounded-full', AUTONOMY_STYLES['self-halting'].dot)}
                />
                {rollup.selfHalting} {t('stageEditor.selfHalting')}
              </span>
              <span className="flex items-center gap-1.5">
                <span className={cn('h-2.5 w-2.5 rounded-full', AUTONOMY_STYLES['mixed'].dot)} />
                {rollup.mixed} {t('workflowInsights.mixed')}
              </span>
              <span className="flex items-center gap-1.5">
                <span
                  className={cn('h-2.5 w-2.5 rounded-full', AUTONOMY_STYLES['human-gated'].dot)}
                />
                {rollup.humanGated} {t('stageEditor.humanGated')}
              </span>
              <span className="text-muted-foreground ml-auto">
                {rollup.selfHalting}/{rollup.total} {t('workflowInsights.canRunWithoutAHuman')}
              </span>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t('workflowInsights.placeStagesToSeeTheAutonomyProfile')}
            </p>
          )}
        </CardContent>
      </Card>

      {graph && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">{t('workflowInsights.validation')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {isClean && terminalOutputs.length === 0 ? (
              <p className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                <CheckIcon /> {t('workflowInsights.noCyclesNoOrphanArtifacts')}
              </p>
            ) : (
              <ul className="space-y-1">
                {!graph.acyclic && (
                  <li className="flex items-center gap-2 text-rose-600">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    {t('workflowInsights.cycle')} {graph.cycles.join(' → ')}
                  </li>
                )}
                {graph.danglingConsumes.map((d) => (
                  <li
                    key={`${d.stageId}-${d.artifact}`}
                    className="flex items-center gap-2 text-rose-600"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <strong>{d.stageId}</strong> {t('workflowInsights.consumes')}{' '}
                    <strong>{d.artifact}</strong> {t('workflowInsights.noProducer')}
                  </li>
                ))}
                {unresolvedRules.map((ruleId, index) => (
                  <li
                    key={`rule-${ruleId}-${index}`}
                    className="flex items-center gap-2 text-rose-600"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                    {notInReleaseRuleIds.includes(ruleId) ? (
                      <>
                        {t('workflowInsights.ruleRef')} <strong>{ruleId}</strong>{' '}
                        {t('workflowInsights.isNotInTheReleaseNewIntents')}
                      </>
                    ) : (
                      <>
                        {t('workflowInsights.ruleRef')} <strong>{ruleId}</strong>{' '}
                        {t('workflowInsights.matchesNoRuleBlockSoRunsSkip')}
                      </>
                    )}
                  </li>
                ))}
                {inapplicableRules.map((entry) => (
                  <li
                    key={`rule-ignored-${entry.layer}-${entry.ruleId}`}
                    className="flex items-center gap-2 text-warning-fg"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                    {t('workflowInsights.rule')} <strong>{entry.ruleId}</strong>{' '}
                    {t('workflowInsights.resolvesButRunsSkipIt')}
                    {INAPPLICABLE_REASON[entry.reason]}
                    {t('workflowInsights.fixTheRuleBlockOrRemoveThe')}
                  </li>
                ))}
                {unknownArtifacts.map((u) => (
                  <li
                    key={`${u.stageId}-${u.artifact}-${u.role}`}
                    className="flex items-center gap-2 text-rose-600"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <strong>{u.stageId}</strong> {u.role} <strong>{u.artifact}</strong>{' '}
                    {t('workflowInsights.notInTheArtifactRegistryTypo')}
                  </li>
                ))}

                {unwiredProduces.map((o) => (
                  <li key={o.artifact} className="flex items-center gap-2 text-amber-600">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <strong>{o.artifact}</strong> {t('workflowInsights.producedButNeverConsumed')}
                  </li>
                ))}

                {isClean && (
                  <li className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                    <CheckIcon /> {t('workflowInsights.noCyclesNoDanglingConsumesNoUnwired')}
                  </li>
                )}
              </ul>
            )}

            {unplacedRules.length > 0 && (
              <ul className="space-y-1 pt-1" aria-label={t('workflowInsights.ruleNotes')}>
                {unplacedRules.map((entry) => (
                  <li
                    key={`rule-unplaced-${entry.layer}-${entry.ruleId}`}
                    className="text-xs text-muted-foreground"
                  >
                    {t('workflowInsights.phaseRule')} <strong>{entry.ruleId}</strong>{' '}
                    {t('workflowInsights.appliesToThe')} {entry.phase}{' '}
                    {t('workflowInsights.phaseWhereNoStageIsPlacedYet')}
                  </li>
                ))}
              </ul>
            )}

            {terminalOutputs.length > 0 && (
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setShowTerminal((v) => !v)}
                  className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ChevronRight
                    className={cn('h-3 w-3 transition-transform', showTerminal && 'rotate-90')}
                  />
                  {terminalOutputs.length}{' '}
                  {uiI18n.t('quantities.terminalOutputLabel', { count: terminalOutputs.length })}{' '}
                  {t('workflowInsights.endOfFlowArtifactsNotConsumedBy')}
                </button>
                {showTerminal && (
                  <ul className="mt-1 ml-4 flex flex-wrap gap-x-3 gap-y-0.5">
                    {terminalOutputs.map((o) => (
                      <li key={o.artifact} className="text-xs text-muted-foreground">
                        {o.artifact}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </>
  );
}

function CheckIcon() {
  return <span className="h-2 w-2 rounded-full bg-emerald-500 inline-block" />;
}
