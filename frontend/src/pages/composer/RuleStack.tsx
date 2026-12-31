import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { AlertTriangle, Pencil, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Block } from '@/services/blocks';
import type {
  RuleInapplicable,
  RuleLayer,
  RuleRef,
  RuleUnplaced,
  Workflow,
} from '@/services/workflows';

// V2's resolution chain. Authored rule bodies are concatenated into the
// per-stage steering doc in this layer order (by rule id within a layer), so
// the stack renders the order the agent reads them.
const LAYER_CHAIN: RuleLayer[] = [
  'org',
  'team',
  'team-learnings',
  'project',
  'project-learnings',
  'phase',
  'stage',
];

interface RuleStackProps {
  workflow: Workflow;
  ruleLib: Block[];
  // Rule ids from compiled.rules.unresolved — refs whose block doesn't exist.
  unresolved: string[];
  // compiled.rules.inapplicable — refs whose block exists but that runs skip.
  inapplicable?: RuleInapplicable[];
  // compiled.rules.unplaced — phase rules whose phase no placed stage has.
  unplaced?: RuleUnplaced[];
  readOnly: boolean;
  // A rule write is in flight; a second attach would race the first.
  saving?: boolean;
  onAddRule: (ruleId: string, layer: RuleLayer, ruleTenant: string) => void;
  onRemoveRule: (layer: RuleLayer, ruleId: string) => void;
}

const blockLayer = (block: Block): RuleLayer | null =>
  typeof block.layer === 'string' && (LAYER_CHAIN as string[]).includes(block.layer)
    ? (block.layer as RuleLayer)
    : null;

// Runs resolve a rule by id with the user library over SYSTEM (and over the
// release library when one is in force), so the composer shows one block per id.
const effectiveRules = (ruleLib: Block[]): Block[] => {
  const byId = new Map<string, Block>();
  for (const block of ruleLib) if (block.tenantId === 'SYSTEM') byId.set(block.id, block);
  for (const block of ruleLib) if (block.tenantId !== 'SYSTEM') byId.set(block.id, block);
  return [...byId.values()];
};

// A rule from the selected AI-DLC release opens in that release's closure, the
// body the workflow runs; the live library may hold a different SYSTEM body
// under the same id, or none. A library rule (including an override) opens as
// before.
const blockEditorPath = (block: Block): string =>
  block.source === 'release' && typeof block.releaseId === 'string'
    ? `/blocks/rule/${encodeURIComponent(block.id)}?release=${encodeURIComponent(block.releaseId)}`
    : `/blocks/rule/${block.id}`;

// Why runs skip a ref whose block exists (compiled.rules.inapplicable).
const INAPPLICABLE_TEXT: Record<RuleInapplicable['reason'], string> = {
  get stage_layer() {
    return uiI18n.t('ruleStack.stageLayerRuleNotAppliedToRuns');
  },
  get layer_unset() {
    return uiI18n.t('ruleStack.itsRuleBlockHasNoLayerSo');
  },
  get phase_unset() {
    return uiI18n.t('ruleStack.phaseRuleWithoutAPhaseSoNo');
  },
  get layer_unsupported() {
    return uiI18n.t('ruleStack.itsRuleBlockHasALayerOutside');
  },
};

// Why a library rule cannot be attached right now, or null when it can.
const attachBlocker = (block: Block, attached: boolean): string | null => {
  if (attached) return uiI18n.t('ruleStack.alreadyAttachedToThisWorkflow');
  if (block.notInRelease) return uiI18n.t('ruleStack.notInTheReleaseNewIntentsRun');
  const layer = blockLayer(block);
  if (!layer) return uiI18n.t('ruleStack.noLayerSetEditTheRuleBlock');
  if (layer === 'stage') return uiI18n.t('ruleStack.stageLayerRulesAreNotAppliedTo');
  if (layer === 'phase' && !block.phase) {
    return uiI18n.t('ruleStack.phaseRuleWithoutAPhaseEditThe');
  }
  return null;
};

export function RuleStack({
  workflow,
  ruleLib,
  unresolved,
  inapplicable = [],
  unplaced = [],
  readOnly,
  saving = false,
  onAddRule,
  onRemoveRule,
}: RuleStackProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [filter, setFilter] = useState('');

  const rules = effectiveRules(ruleLib);
  const blockFor = (ref: RuleRef) => rules.find((block) => block.id === ref.ruleId);
  // A rule applies at its block's layer, whichever layer its ref is filed under.
  const appliedLayer = (ref: RuleRef): RuleLayer => {
    const block = blockFor(ref);
    return (block && blockLayer(block)) ?? ref.layer;
  };

  const refsByLayer = new Map<RuleLayer, RuleRef[]>();
  for (const ref of workflow.ruleRefs) {
    const layer = appliedLayer(ref);
    const refs = refsByLayer.get(layer) ?? [];
    refs.push(ref);
    refsByLayer.set(layer, refs);
  }
  const layersWithRefs = LAYER_CHAIN.filter((layer) => (refsByLayer.get(layer) ?? []).length > 0);

  const isAttached = (block: Block) => workflow.ruleRefs.some((ref) => ref.ruleId === block.id);

  const query = filter.toLowerCase();
  const filteredLib = rules.filter(
    (block) =>
      !query ||
      block.name.toLowerCase().includes(query) ||
      block.id.toLowerCase().includes(query) ||
      (typeof block.description === 'string' && block.description.toLowerCase().includes(query)),
  );

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <section>
        <h3 className="text-sm font-medium">{t('ruleStack.ruleStack')}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t('ruleStack.rulesAttachAtALayerOfThe')}
        </p>
        {layersWithRefs.length === 0 && (
          <p className="mt-3 text-sm italic text-muted-foreground">
            {t('ruleStack.noRulesAttachedPickOneFromThe')}
          </p>
        )}
        <div className="mt-3 space-y-3">
          {layersWithRefs.map((layer) => (
            <div key={layer} data-testid={`rule-layer-${layer}`}>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {layer}
              </p>
              <ul className="mt-1 space-y-1">
                {(refsByLayer.get(layer) ?? [])
                  .toSorted((a, b) => a.ruleId.localeCompare(b.ruleId))
                  .map((ref) => {
                    const block = blockFor(ref);
                    const broken = unresolved.includes(ref.ruleId);
                    const ignored = inapplicable.find(
                      (entry) => entry.ruleId === ref.ruleId && entry.layer === ref.layer,
                    );
                    const misfiled = Boolean(block) && !ignored && appliedLayer(ref) !== ref.layer;
                    const idle = unplaced.find(
                      (entry) => entry.ruleId === ref.ruleId && entry.layer === ref.layer,
                    );
                    return (
                      <li
                        key={`${ref.layer}:${ref.ruleId}`}
                        className="flex items-center gap-2 rounded-md border bg-card p-2 text-sm"
                      >
                        <span className="truncate font-medium">{block?.name ?? ref.ruleId}</span>
                        <Badge variant="outline" className="h-4 shrink-0 px-1 text-2xs">
                          {(block ? block.tenantId : ref.ruleTenant) === 'SYSTEM'
                            ? uiI18n.t('blockLibrary.system')
                            : uiI18n.t('ruleStack.library')}
                        </Badge>
                        {broken && (
                          <span className="flex shrink-0 items-center gap-1 text-xs text-rose-600">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            {block?.notInRelease
                              ? uiI18n.t('ruleStack.notInTheReleaseNewIntentsRun2')
                              : uiI18n.t('ruleStack.unresolvedNoRuleBlockHasThisId')}
                          </span>
                        )}
                        {idle && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t('ruleStack.noStageIsPlacedInThe')} {idle.phase}{' '}
                            {t('ruleStack.phaseYetSoNoRunLoadsIt')}
                          </span>
                        )}
                        {ignored && (
                          <span className="flex shrink-0 items-center gap-1 text-xs text-warning-fg">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            {INAPPLICABLE_TEXT[ignored.reason]}
                          </span>
                        )}
                        {misfiled && (
                          <span className="shrink-0 text-xs text-warning-fg">
                            {t('ruleStack.filedUnder')} {ref.layer}
                            {t('ruleStack.appliesAtItsBlockSLayer')}
                          </span>
                        )}
                        {!readOnly && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="ml-auto h-6 w-6 shrink-0"
                            title={t('ruleStack.removeRuleFromWorkflow')}
                            aria-label={t('ruleStack.removeRuleIdFromTheLayerLayer', {
                              ruleId: ref.ruleId,
                              layer: ref.layer,
                            })}
                            onClick={() => onRemoveRule(ref.layer, ref.ruleId)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </li>
                    );
                  })}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-lg border bg-muted/40">
        <div className="border-b bg-muted/30 p-2.5">
          <p className="text-xs font-medium">{t('ruleStack.libraryRules')}</p>
          <Input
            placeholder={t('ruleStack.filterRules')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="mt-2 h-7 text-xs"
          />
        </div>
        <div className="flex max-h-[32rem] flex-col gap-2 overflow-y-auto p-2">
          {filteredLib.length === 0 && (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {t('ruleStack.noRulesMatch')}
            </p>
          )}
          {filteredLib.map((block) => {
            const layer = blockLayer(block);
            const attached = isAttached(block);
            const blocker = attachBlocker(block, attached);
            return (
              <div
                key={`${block.tenantId}:${block.id}`}
                className="group shrink-0 rounded-md border bg-card p-2 text-xs shadow-sm"
              >
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-medium">{block.name}</span>
                  {block.readOnly && (
                    <Badge variant="outline" className="h-4 shrink-0 px-1 text-2xs">
                      {t('blockLibrary.system')}
                    </Badge>
                  )}
                  {layer && (
                    <Badge variant="secondary" className="h-4 shrink-0 px-1 text-2xs">
                      {layer}
                    </Badge>
                  )}
                  {attached && (
                    <Badge variant="secondary" className="h-4 shrink-0 px-1 text-2xs">
                      {t('ruleStack.attached')}
                    </Badge>
                  )}
                  <span className="ml-auto flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5 opacity-0 transition-opacity group-hover:opacity-100"
                      title={t('blockPalette.openInBlockLibrary')}
                      aria-label={t('blockPalette.openNameInBlockLibrary', { name: block.name })}
                      onClick={() => navigate(blockEditorPath(block))}
                    >
                      <Pencil className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5"
                      title={blocker ?? t('ruleStack.attachToWorkflow')}
                      aria-label={t('ruleStack.attachNameToTheWorkflow', { name: block.name })}
                      disabled={readOnly || saving || blocker != null}
                      onClick={() => layer && onAddRule(block.id, layer, block.tenantId)}
                    >
                      <Plus className="h-3 w-3" />
                    </Button>
                  </span>
                </div>
                {typeof block.description === 'string' && block.description && (
                  <p className="mt-0.5 line-clamp-1 text-2xs text-muted-foreground">
                    {block.description}
                  </p>
                )}
                {blocker && !attached && (
                  <p className="mt-0.5 text-2xs text-warning-fg">{blocker}</p>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
