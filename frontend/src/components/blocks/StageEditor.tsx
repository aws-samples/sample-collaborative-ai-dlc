import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { GitBranch, Plus, ShieldCheck, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { isImeComposing } from '@/lib/ime';

export interface StageForm {
  leadAgent?: string;
  supportAgents?: string[];
  phase?: string;
  mode?: string;
  execution?: string;
  condition?: string;
  forEach?: string | null;
  produces?: string[];
  consumes?: { artifact: string; required: boolean; conditionalOn?: string }[];
  requires?: string[];
  blocksOn?: string[];
  inputs?: string;
  outputs?: string;
  sensors?: string[];
  reviewer?: string | null;
  reviewerMaxIterations?: number | null;
  humanValidation?: string;
  [key: string]: unknown;
}

export interface ReferenceOption {
  id: string;
  label: string;
  description?: string;
  // Where the block comes from ('library', 'SYSTEM', or a release label), shown
  // beside the option when the pickers mix sources.
  source?: string;
}

export interface StageReferenceOptions {
  agents?: ReferenceOption[];
  artifacts?: ReferenceOption[];
  sensors?: ReferenceOption[];
  stages?: ReferenceOption[];
}

interface Props {
  value: StageForm;
  onChange: (next: StageForm) => void;
  disabled?: boolean;
  referenceOptions?: StageReferenceOptions;
  responsibilities?: ReactNode;
}

const NONE = '__none__';
const UNIT_OF_WORK = 'unit-of-work';

const csvToList = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
const listToCsv = (l?: string[]) => (l ?? []).join(', ');

const unique = (items: string[]) => [...new Set(items.filter(Boolean))];

const verificationLabel = (stage: StageForm) => {
  if (stage.humanValidation === 'required') return uiI18n.t('stageEditor.humanGated');
  if (stage.humanValidation === 'conditional' || stage.reviewer) return 'mixed';
  return uiI18n.t('stageEditor.selfHalting');
};

export function StageEditor({
  value,
  onChange,
  disabled,
  referenceOptions = {},
  responsibilities,
}: Props) {
  const { t } = useTranslation();
  const set = (patch: Partial<StageForm>) => onChange({ ...value, ...patch });
  const summaryBranchId = useId();

  const consumes = value.consumes ?? [];
  const branchEnabled = value.forEach === UNIT_OF_WORK;
  const artifactInputs = consumes.map((input) => input.artifact);
  const artifactOutputs = value.produces ?? [];
  const runMode = value.mode ?? 'inline';
  const execution = value.execution ?? 'ALWAYS';
  const verification = verificationLabel(value);

  const setConsumes = (artifacts: string[]) => {
    const prev = new Map(consumes.map((item) => [item.artifact, item]));
    set({
      consumes: unique(artifacts).map(
        (artifact) => prev.get(artifact) ?? { artifact, required: true },
      ),
    });
  };

  const setConsumeRequired = (artifact: string, required: boolean) => {
    set({
      consumes: consumes.map((item) => (item.artifact === artifact ? { ...item, required } : item)),
    });
  };

  return (
    <div className="space-y-4">
      <div className="sticky top-0 z-10 rounded-md border bg-background/95 p-3 shadow-sm backdrop-blur">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="h-6">
            {value.phase || uiI18n.t('stageEditor.unphased')}
          </Badge>
          <Badge variant="outline" className="h-6">
            {value.leadAgent || uiI18n.t('stageEditor.noLead')}
          </Badge>
          <Badge variant="outline" className="h-6">
            {runMode}
          </Badge>
          <Badge variant={branchEnabled ? 'default' : 'outline'} className="h-6 gap-1">
            <GitBranch className="h-3 w-3" />
            {branchEnabled ? t('stageEditor.unitBranch') : uiI18n.t('stageEditor.singleRun')}
          </Badge>
          <Badge variant="outline" className="h-6">
            {artifactInputs.length} {t('stageEditor.in')} {artifactOutputs.length}{' '}
            {t('stageEditor.out')}
          </Badge>
          <Badge variant="outline" className="h-6 gap-1">
            <ShieldCheck className="h-3 w-3" />
            {verification}
          </Badge>
          <span className="ml-auto flex items-center gap-2">
            <Label htmlFor={summaryBranchId} className="text-xs">
              {t('stageEditor.branchByUnitOfWork')}
            </Label>
            <Switch
              id={summaryBranchId}
              checked={branchEnabled}
              onCheckedChange={(checked) => set({ forEach: checked ? UNIT_OF_WORK : null })}
              disabled={disabled}
            />
          </span>
        </div>
      </div>

      <Tabs defaultValue="overview" className="w-full">
        <TabsList className="flex h-auto flex-wrap">
          <TabsTrigger value="overview">{t('stageEditor.overview')}</TabsTrigger>
          <TabsTrigger value="flow">{t('stageEditor.flow')}</TabsTrigger>
          <TabsTrigger value="run">{t('stageEditor.run')}</TabsTrigger>
          <TabsTrigger value="verify">{t('environmentBuilder.verify')}</TabsTrigger>
          {responsibilities && (
            <TabsTrigger value="responsibilities">{t('stageEditor.responsibilities')}</TabsTrigger>
          )}
          <TabsTrigger value="advanced">{t('stageEditor.advanced')}</TabsTrigger>
        </TabsList>

        {responsibilities && (
          <TabsContent value="responsibilities" className="pt-2">
            {responsibilities}
          </TabsContent>
        )}

        <TabsContent value="overview" className="space-y-4 pt-2">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="grid gap-2">
              <Label>{t('stageEditor.phase')}</Label>
              <Input
                value={value.phase ?? ''}
                onChange={(e) => set({ phase: e.target.value })}
                placeholder={t('stageEditor.ideation')}
                disabled={disabled}
              />
            </div>
            <ChipPicker
              label={t('stageEditor.leadAgent')}
              single
              values={value.leadAgent ? [value.leadAgent] : []}
              options={referenceOptions.agents}
              onChange={(items) => set({ leadAgent: items[0] ?? '' })}
              disabled={disabled}
              placeholder={t('stageEditor.searchAgents')}
            />
          </div>
          <ChipPicker
            label={t('stageEditor.supportAgents')}
            values={value.supportAgents ?? []}
            options={referenceOptions.agents}
            onChange={(items) => set({ supportAgents: items })}
            disabled={disabled}
            placeholder={t('stageEditor.addSupportAgents')}
          />
          <div className="grid gap-4 md:grid-cols-2">
            <div className="grid gap-2">
              <Label>{t('stageEditor.inputsSummary')}</Label>
              <Textarea
                value={value.inputs ?? ''}
                onChange={(e) => set({ inputs: e.target.value })}
                placeholder={t('stageEditor.humanReadableDescriptionOfWhatThisStage')}
                disabled={disabled}
              />
            </div>
            <div className="grid gap-2">
              <Label>{t('stageEditor.outputsSummary')}</Label>
              <Textarea
                value={value.outputs ?? ''}
                onChange={(e) => set({ outputs: e.target.value })}
                placeholder={t('stageEditor.humanReadableDescriptionOfWhatThisStage2')}
                disabled={disabled}
              />
            </div>
          </div>
        </TabsContent>

        <TabsContent value="flow" className="space-y-4 pt-2">
          <ChipPicker
            label={t('stageEditor.artifactsConsumed')}
            values={artifactInputs}
            options={referenceOptions.artifacts}
            onChange={setConsumes}
            disabled={disabled}
            placeholder={t('stageEditor.addInputArtifacts')}
          />
          {consumes.length > 0 && (
            <div className="rounded-md border">
              {consumes.map((item) => (
                <div
                  key={item.artifact}
                  className="flex flex-wrap items-center gap-3 border-b px-3 py-2 text-xs last:border-b-0"
                >
                  <span className="font-medium">{item.artifact}</span>
                  <span className="ml-auto flex items-center gap-2">
                    <Label htmlFor={`required-${item.artifact}`} className="text-xs">
                      {t('common.required')}
                    </Label>
                    <Switch
                      id={`required-${item.artifact}`}
                      checked={item.required !== false}
                      onCheckedChange={(checked) => setConsumeRequired(item.artifact, checked)}
                      disabled={disabled}
                    />
                  </span>
                </div>
              ))}
            </div>
          )}
          <ChipPicker
            label={t('stageEditor.artifactsProduced')}
            values={value.produces ?? []}
            options={referenceOptions.artifacts}
            onChange={(items) => set({ produces: items })}
            disabled={disabled}
            placeholder={t('stageEditor.addOutputArtifacts')}
          />
          <ChipPicker
            label={t('stageEditor.dependencyStages')}
            values={value.requires ?? []}
            options={referenceOptions.stages}
            onChange={(items) => set({ requires: items })}
            disabled={disabled}
            placeholder={t('stageEditor.addRequiredStages')}
          />
        </TabsContent>

        <TabsContent value="run" className="space-y-4 pt-2">
          <div className="grid gap-4 md:grid-cols-2">
            <SelectField
              label={t('stageEditor.runMode')}
              value={runMode}
              values={['inline', 'subagent', 'agent-team']}
              onChange={(mode) => set({ mode })}
              disabled={disabled}
            />
            <SelectField
              label={t('stageEditor.executionPolicy')}
              value={execution}
              values={['ALWAYS', 'CONDITIONAL']}
              onChange={(next) => set({ execution: next })}
              disabled={disabled}
            />
          </div>
          {execution === 'CONDITIONAL' && (
            <div className="grid gap-2">
              <Label>{t('stageEditor.condition')}</Label>
              <Input
                value={value.condition ?? ''}
                onChange={(e) => set({ condition: e.target.value })}
                placeholder={t('stageEditor.eGProjectIsBrownfield')}
                disabled={disabled}
              />
            </div>
          )}
          <div className="flex items-center justify-between gap-4 rounded-md border p-3">
            <div className="space-y-1">
              <Label htmlFor="branch-unit-work" className="text-sm">
                {t('stageEditor.branchByUnitOfWork')}
              </Label>
              {value.forEach && value.forEach !== UNIT_OF_WORK && (
                <p className="text-xs text-amber-600 dark:text-amber-500">
                  {t('stageEditor.currentValueIsUnsupportedByRuntime')} {value.forEach}
                </p>
              )}
            </div>
            <Switch
              id="branch-unit-work"
              checked={branchEnabled}
              onCheckedChange={(checked) => set({ forEach: checked ? UNIT_OF_WORK : null })}
              disabled={disabled}
            />
          </div>
        </TabsContent>

        <TabsContent value="verify" className="space-y-4 pt-2">
          <ChipPicker
            label={t('stageEditor.deterministicSensors')}
            values={value.sensors ?? []}
            options={referenceOptions.sensors}
            onChange={(items) => set({ sensors: items })}
            disabled={disabled}
            placeholder={t('stageEditor.addSensors')}
          />
          <div className="grid gap-4 md:grid-cols-2">
            <ChipPicker
              label={t('stageEditor.reviewer')}
              single
              values={value.reviewer ? [value.reviewer] : []}
              options={referenceOptions.agents}
              onChange={(items) => set({ reviewer: items[0] ?? null })}
              disabled={disabled}
              placeholder={t('stageEditor.searchReviewerAgents')}
            />
            <div className="grid gap-2">
              <Label>{t('stageEditor.reviewerMaxIterations')}</Label>
              <Input
                type="number"
                min={1}
                value={value.reviewerMaxIterations ?? ''}
                onChange={(e) =>
                  set({ reviewerMaxIterations: e.target.value ? Number(e.target.value) : null })
                }
                placeholder="2"
                disabled={disabled}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border p-3">
            <div className="space-y-1">
              <Label htmlFor="human-validation-required" className="text-sm">
                {t('stageEditor.humanValidationRequired')}
              </Label>
              <SelectField
                compact
                label={t('stageEditor.humanValidationMode')}
                value={value.humanValidation ?? 'none'}
                values={['none', 'conditional', 'required']}
                onChange={(humanValidation) => set({ humanValidation })}
                disabled={disabled}
              />
            </div>
            <Switch
              id="human-validation-required"
              checked={value.humanValidation === 'required'}
              onCheckedChange={(checked) => set({ humanValidation: checked ? 'required' : 'none' })}
              disabled={disabled}
            />
          </div>
        </TabsContent>

        <TabsContent value="advanced" className="space-y-4 pt-2">
          <ManualCsvField
            label={t('stageEditor.manualInputArtifacts')}
            value={artifactInputs}
            onChange={setConsumes}
            disabled={disabled}
          />
          <ManualCsvField
            label={t('stageEditor.manualOutputArtifacts')}
            value={value.produces ?? []}
            onChange={(items) => set({ produces: items })}
            disabled={disabled}
          />
          <ManualCsvField
            label={t('stageEditor.manualStageDependencies')}
            value={value.requires ?? []}
            onChange={(items) => set({ requires: items })}
            disabled={disabled}
          />
          <ManualCsvField
            label={t('stageEditor.blocksOn')}
            value={value.blocksOn ?? []}
            onChange={(items) => set({ blocksOn: items })}
            disabled={disabled}
          />
          <div className="grid gap-2">
            <Label>{t('stageEditor.rawForEachValue')}</Label>
            <Input
              value={value.forEach ?? ''}
              onChange={(e) => set({ forEach: e.target.value || null })}
              placeholder="unit-of-work"
              disabled={disabled}
            />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function SelectField({
  label,
  value,
  values,
  onChange,
  disabled,
  compact,
}: {
  label: string;
  value: string;
  values: string[];
  onChange: (value: string) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <div className={compact ? 'grid gap-1' : 'grid gap-2'}>
      {!compact && <Label>{label}</Label>}
      <Select
        value={value || NONE}
        onValueChange={(next) => onChange(next === NONE ? '' : next)}
        disabled={disabled}
      >
        <SelectTrigger className={compact ? 'h-8 w-52 text-xs' : undefined} aria-label={label}>
          <SelectValue placeholder={label} />
        </SelectTrigger>
        <SelectContent>
          {values.map((item) => (
            <SelectItem key={item} value={item}>
              {item}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function ManualCsvField({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={listToCsv(value)}
        onChange={(e) => onChange(csvToList(e.target.value))}
        placeholder={t('stageEditor.commaSeparatedIds')}
        disabled={disabled}
      />
    </div>
  );
}

function ChipPicker({
  label,
  values,
  options = [],
  onChange,
  disabled,
  placeholder,
  single,
}: {
  label: string;
  values: string[];
  options?: ReferenceOption[];
  onChange: (items: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  single?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState('');
  const selected = useMemo(() => new Set(values), [values]);
  const matches = useMemo(() => {
    const q = draft.trim().toLowerCase();
    return options
      .filter((option) => !selected.has(option.id))
      .filter((option) => !q || option.id.includes(q) || option.label.toLowerCase().includes(q))
      .slice(0, 6);
  }, [draft, options, selected]);

  const add = (item: string) => {
    const next = item.trim();
    if (!next) return;
    onChange(single ? [next] : unique([...values, next]));
    setDraft('');
  };
  const remove = (item: string) => onChange(values.filter((value) => value !== item));

  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="rounded-md border bg-background p-2">
        <div className="mb-2 flex min-h-7 flex-wrap gap-1">
          {values.length === 0 && (
            <span className="text-xs text-muted-foreground">{t('common.none')}</span>
          )}
          {values.map((item) => {
            const option = options.find((candidate) => candidate.id === item);
            return (
              <Badge
                key={item}
                variant="secondary"
                className="gap-1"
                title={option?.source ? `${item} · ${option.source}` : item}
              >
                {option?.label ?? item}
                {!disabled && (
                  <button
                    type="button"
                    className="rounded-full hover:text-destructive"
                    onClick={() => remove(item)}
                    aria-label={t('stageEditor.removeItem', { item })}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </Badge>
            );
          })}
        </div>
        {!disabled && (
          <div className="relative flex gap-2">
            <Input
              id={id}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(event) => {
                if ((event.key === 'Enter' || event.key === ',') && !isImeComposing(event)) {
                  event.preventDefault();
                  add(draft);
                }
              }}
              placeholder={placeholder}
              className="h-8 text-xs"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-8 w-8"
              onClick={() => add(draft)}
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
            {draft.trim() && matches.length > 0 && (
              <div className="absolute left-0 right-10 top-9 z-20 rounded-md border bg-popover p-1 shadow-md">
                {matches.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className="block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-accent"
                    onClick={() => add(option.id)}
                  >
                    <span className="font-medium">{option.label}</span>
                    <span className="ml-2 text-muted-foreground">{option.id}</span>
                    {option.source && (
                      <span className="ml-2 rounded border px-1 text-[10px] text-muted-foreground">
                        {option.source}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
