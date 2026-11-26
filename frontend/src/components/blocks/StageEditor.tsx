import { useId, useMemo, useState, type ReactNode } from 'react';
import { Plus, X } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Input } from '@/components/ui/input';
import { KeyValueList, type KeyValueItem } from '@/components/ui/key-value-list';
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
import { displayPhase, displayStageName, humanizeSlug } from '@/lib/displayNames';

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
  // A trailing "(variant)" split off the name ('Collab-dev'), shown as a badge.
  variant?: string;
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
  // Release and system stages read as a record, not as a disabled form.
  readOnly?: boolean;
  referenceOptions?: StageReferenceOptions;
  responsibilities?: ReactNode;
}

const UNIT_OF_WORK = 'unit-of-work';
const STANDARD_PHASES = ['initialization', 'ideation', 'inception', 'construction', 'operation'];

const phaseChoices = (current?: string) =>
  current && !STANDARD_PHASES.includes(current) ? [...STANDARD_PHASES, current] : STANDARD_PHASES;

const RUN_MODE_LABELS: Record<string, string> = {
  inline: 'Inline',
  subagent: 'Subagent',
  'agent-team': 'Agent team',
};
const EXECUTION_LABELS: Record<string, string> = {
  ALWAYS: 'Always',
  CONDITIONAL: 'Only when a condition holds',
};
const HUMAN_VALIDATION_LABELS: Record<string, string> = {
  none: 'Never required',
  conditional: 'Asked for when the stage needs it',
  required: 'Required for every run',
};

const csvToList = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
const listToCsv = (l?: string[]) => (l ?? []).join(', ');

const unique = (items: string[]) => [...new Set(items.filter(Boolean))];

const optionText = (option: ReferenceOption) =>
  option.variant ? `${option.label} (${option.variant})` : option.label;

const optionLabel = (id: string, options?: ReferenceOption[]) => {
  const option = options?.find((candidate) => candidate.id === id);
  return option ? optionText(option) : humanizeSlug(id);
};

// Picker options name their origin as 'library' (mergeReferenceBlocks); the
// Block Library page calls the same thing "Shared library".
const sourceText = (source: string) => (source === 'library' ? 'Shared library' : source);

const VariantBadge = ({ variant }: { variant?: string }) =>
  variant ? (
    <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
      {variant}
    </Badge>
  ) : null;

const joinNames = (names: string[]) => (names.length ? names.join(', ') : undefined);

export function StageEditor({
  value,
  onChange,
  disabled,
  readOnly,
  referenceOptions = {},
  responsibilities,
}: Props) {
  const set = (patch: Partial<StageForm>) => onChange({ ...value, ...patch });
  const idPrefix = useId();
  const fieldId = (field: string) => `${idPrefix}-${field}`;

  const consumes = value.consumes ?? [];
  const branchEnabled = value.forEach === UNIT_OF_WORK;
  const artifactInputs = consumes.map((input) => input.artifact);
  const artifactOutputs = value.produces ?? [];
  const runMode = value.mode ?? 'inline';
  const execution = value.execution ?? 'ALWAYS';

  if (readOnly)
    return (
      <div className="space-y-4">
        <StageSummary value={value} referenceOptions={referenceOptions} />
        {responsibilities}
      </div>
    );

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
      <Tabs defaultValue="overview" className="w-full">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="overview">Phase &amp; agents</TabsTrigger>
          <TabsTrigger value="flow">Flow</TabsTrigger>
          <TabsTrigger value="run">Run</TabsTrigger>
          <TabsTrigger value="verify">Verify</TabsTrigger>
          {responsibilities && <TabsTrigger value="responsibilities">Responsibilities</TabsTrigger>}
        </TabsList>

        {responsibilities && (
          <TabsContent value="responsibilities" className="pt-2">
            {responsibilities}
          </TabsContent>
        )}

        <TabsContent value="overview" className="space-y-4 pt-2">
          <div className="grid gap-4 md:grid-cols-2">
            <SelectField
              label="Phase"
              value={value.phase ?? ''}
              values={phaseChoices(value.phase)}
              labels={Object.fromEntries(
                phaseChoices(value.phase).map((phase) => [phase, displayPhase(phase)]),
              )}
              placeholder="Choose a phase"
              onChange={(phase) => set({ phase })}
              disabled={disabled}
            />
            <ChipPicker
              label="Lead agent"
              single
              values={value.leadAgent ? [value.leadAgent] : []}
              options={referenceOptions.agents}
              onChange={(items) => set({ leadAgent: items[0] ?? '' })}
              disabled={disabled}
              placeholder="Search agents"
            />
          </div>
          <ChipPicker
            label="Support agents"
            values={value.supportAgents ?? []}
            options={referenceOptions.agents}
            onChange={(items) => set({ supportAgents: items })}
            disabled={disabled}
            placeholder="Add support agents"
          />
          <div className="grid gap-4 md:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor={fieldId('inputs')}>Inputs summary</Label>
              <Textarea
                id={fieldId('inputs')}
                value={value.inputs ?? ''}
                onChange={(e) => set({ inputs: e.target.value })}
                placeholder="Human-readable description of what this stage reads"
                disabled={disabled}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor={fieldId('outputs')}>Outputs summary</Label>
              <Textarea
                id={fieldId('outputs')}
                value={value.outputs ?? ''}
                onChange={(e) => set({ outputs: e.target.value })}
                placeholder="Human-readable description of what this stage writes"
                disabled={disabled}
              />
            </div>
          </div>
        </TabsContent>

        <TabsContent value="flow" className="space-y-5 pt-2">
          <ReferenceList
            label="Artifacts consumed"
            values={artifactInputs}
            options={referenceOptions.artifacts}
            onChange={setConsumes}
            disabled={disabled}
            placeholder="Add an input artifact"
            required={{
              values: Object.fromEntries(
                consumes.map((item) => [item.artifact, item.required !== false]),
              ),
              onChange: setConsumeRequired,
            }}
          />
          <ReferenceList
            label="Artifacts produced"
            values={artifactOutputs}
            options={referenceOptions.artifacts}
            onChange={(items) => set({ produces: items })}
            disabled={disabled}
            placeholder="Add an output artifact"
          />
          <ReferenceList
            label="Dependency stages"
            help="Stages whose outputs this one needs; they run first."
            values={value.requires ?? []}
            options={referenceOptions.stages}
            onChange={(items) => set({ requires: items })}
            disabled={disabled}
            placeholder="Add a stage"
          />
          <ReferenceList
            label="Waits for"
            help="Stages that must finish before this one starts, even without a shared artifact."
            values={value.blocksOn ?? []}
            options={referenceOptions.stages}
            onChange={(items) => set({ blocksOn: items })}
            disabled={disabled}
            placeholder="Add a stage"
          />
        </TabsContent>

        <TabsContent value="run" className="space-y-4 pt-2">
          <div className="grid gap-4 md:grid-cols-2">
            <SelectField
              label="Run mode"
              value={runMode}
              values={['inline', 'subagent', 'agent-team']}
              labels={RUN_MODE_LABELS}
              onChange={(mode) => set({ mode })}
              disabled={disabled}
            />
            <SelectField
              label="Execution policy"
              value={execution}
              values={['ALWAYS', 'CONDITIONAL']}
              labels={EXECUTION_LABELS}
              onChange={(next) => set({ execution: next })}
              disabled={disabled}
            />
          </div>
          {execution === 'CONDITIONAL' && (
            <div className="grid gap-2">
              <Label htmlFor={fieldId('condition')}>Condition</Label>
              <Input
                id={fieldId('condition')}
                value={value.condition ?? ''}
                onChange={(e) => set({ condition: e.target.value })}
                placeholder="e.g. project is brownfield"
                disabled={disabled}
              />
            </div>
          )}
          <div className="flex items-center justify-between gap-4 rounded-md border p-3">
            <div className="space-y-1">
              <Label htmlFor={fieldId('branch-unit-work')} className="text-sm">
                Branch by unit of work
              </Label>
              <p className="text-xs text-muted-foreground">
                Run this stage once per unit of work instead of once per intent.
              </p>
            </div>
            <Switch
              id={fieldId('branch-unit-work')}
              checked={branchEnabled}
              onCheckedChange={(checked) => set({ forEach: checked ? UNIT_OF_WORK : null })}
              disabled={disabled}
            />
          </div>
          {value.forEach && value.forEach !== UNIT_OF_WORK && (
            <Alert tone="warning" title="Unsupported branching value">
              <p>
                This stage is stored with a branching value this platform version does not run (
                <code className="font-mono text-xs">{value.forEach}</code>). Turn the switch on to
                branch by unit of work, or off to run once.
              </p>
            </Alert>
          )}
        </TabsContent>

        <TabsContent value="verify" className="space-y-4 pt-2">
          <ChipPicker
            label="Deterministic sensors"
            values={value.sensors ?? []}
            options={referenceOptions.sensors}
            onChange={(items) => set({ sensors: items })}
            disabled={disabled}
            placeholder="Add sensors"
          />
          <div className="grid gap-4 md:grid-cols-2">
            <ChipPicker
              label="Reviewer"
              single
              values={value.reviewer ? [value.reviewer] : []}
              options={referenceOptions.agents}
              onChange={(items) => set({ reviewer: items[0] ?? null })}
              disabled={disabled}
              placeholder="Search reviewer agents"
            />
            <div className="grid gap-2">
              <Label htmlFor={fieldId('reviewer-max-iterations')}>Reviewer max iterations</Label>
              <Input
                id={fieldId('reviewer-max-iterations')}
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
          <div className="max-w-md rounded-md border p-3">
            <SelectField
              label="Human validation mode"
              value={value.humanValidation ?? 'none'}
              values={['none', 'conditional', 'required']}
              labels={HUMAN_VALIDATION_LABELS}
              onChange={(humanValidation) => set({ humanValidation })}
              disabled={disabled}
            />
            <p className="mt-2 text-xs text-muted-foreground">
              Choose whether approval is never required, conditional, or required for every run.
            </p>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

export function StageSummary({
  value,
  referenceOptions = {},
}: {
  value: StageForm;
  referenceOptions?: StageReferenceOptions;
}) {
  const consumes = value.consumes ?? [];
  const perUnit = value.forEach === UNIT_OF_WORK;
  const mode = RUN_MODE_LABELS[value.mode ?? 'inline'] ?? humanizeSlug(value.mode ?? 'inline');
  const conditional = (value.execution ?? 'ALWAYS') === 'CONDITIONAL';
  const agentName = (id: string) => optionLabel(id, referenceOptions.agents);
  const artifactName = (id: string) => optionLabel(id, referenceOptions.artifacts);
  const stageName = (id: string) =>
    referenceOptions.stages?.find((option) => option.id === id)?.label ?? displayStageName(id);
  const approval =
    HUMAN_VALIDATION_LABELS[value.humanValidation ?? 'none'] ?? HUMAN_VALIDATION_LABELS.none;

  const items: KeyValueItem[] = [
    { label: 'Phase', value: value.phase ? displayPhase(value.phase) : undefined },
    { label: 'Lead agent', value: value.leadAgent ? agentName(value.leadAgent) : undefined },
    { label: 'Support agents', value: joinNames((value.supportAgents ?? []).map(agentName)) },
    {
      label: 'Runs as',
      value: `${mode}, ${perUnit ? 'once per unit of work' : 'once per intent'}`,
    },
    { label: 'When it runs', value: conditional ? 'Only when its condition holds' : 'Always' },
    ...(conditional ? [{ label: 'Condition', value: value.condition, empty: 'Not set' }] : []),
    { label: 'Human approval', value: approval },
    {
      label: 'Reviewer',
      value: value.reviewer
        ? `${agentName(value.reviewer)}${value.reviewerMaxIterations ? ` · up to ${value.reviewerMaxIterations} iterations` : ''}`
        : undefined,
      empty: 'None',
    },
    {
      label: 'Sensors',
      value: joinNames(
        (value.sensors ?? []).map((id) => optionLabel(id, referenceOptions.sensors)),
      ),
      empty: 'None',
    },
    {
      label: 'Artifacts consumed',
      value: joinNames(
        consumes.map(
          (input) => `${artifactName(input.artifact)}${input.required ? '' : ' (optional)'}`,
        ),
      ),
      empty: 'None',
    },
    {
      label: 'Artifacts produced',
      value: joinNames((value.produces ?? []).map(artifactName)),
      empty: 'None',
    },
    {
      label: 'Dependency stages',
      value: joinNames((value.requires ?? []).map(stageName)),
      empty: 'None',
    },
    {
      label: 'Waits for',
      value: joinNames((value.blocksOn ?? []).map(stageName)),
      empty: 'Nothing',
    },
  ];

  return (
    <div className="space-y-5">
      <KeyValueList items={items} columns={2} />
      {value.inputs || value.outputs ? (
        <KeyValueList
          items={[
            { label: 'What it reads', value: value.inputs },
            { label: 'What it writes', value: value.outputs },
          ]}
          columns={2}
        />
      ) : null}
    </div>
  );
}

function SelectField({
  label,
  value,
  values,
  labels = {},
  placeholder = label,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  values: string[];
  labels?: Record<string, string>;
  placeholder?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} aria-label={label}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {values.map((item) => (
            <SelectItem key={item} value={item}>
              {labels[item] ?? humanizeSlug(item)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function useSuggestions(draft: string, values: string[], options: ReferenceOption[]) {
  const selected = useMemo(() => new Set(values), [values]);
  return useMemo(() => {
    const q = draft.trim().toLowerCase();
    return options
      .filter((option) => !selected.has(option.id))
      .filter((option) => !q || option.id.includes(q) || option.label.toLowerCase().includes(q))
      .slice(0, 6);
  }, [draft, options, selected]);
}

function SuggestionMenu({
  matches,
  onPick,
}: {
  matches: ReferenceOption[];
  onPick: (id: string) => void;
}) {
  return (
    <div className="absolute left-0 right-10 top-9 z-20 rounded-md border bg-popover p-1 shadow-md">
      {matches.map((option) => (
        <button
          key={option.id}
          type="button"
          className="block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-accent"
          onClick={() => onPick(option.id)}
        >
          <span className="font-medium">{option.label}</span>
          {option.variant && <span className="ml-1 text-muted-foreground">({option.variant})</span>}
          <span className="ml-2 text-muted-foreground">{option.id}</span>
          {option.source && (
            <span className="ml-2 rounded border px-1 text-2xs text-muted-foreground">
              {sourceText(option.source)}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

function AddReferenceRow({
  id,
  label,
  values,
  options,
  onAdd,
  placeholder,
}: {
  id: string;
  label: string;
  values: string[];
  options: ReferenceOption[];
  onAdd: (id: string) => void;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState('');
  const matches = useSuggestions(draft, values, options);
  const add = (item: string) => {
    const next = item.trim();
    if (!next) return;
    onAdd(next);
    setDraft('');
  };
  return (
    <div className="relative flex gap-2">
      <Input
        id={id}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ',') {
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
        aria-label={`Add ${label}`}
      >
        <Plus className="h-3.5 w-3.5" />
      </Button>
      {draft.trim() && matches.length > 0 && <SuggestionMenu matches={matches} onPick={add} />}
    </div>
  );
}

// One relation = one visible control; the text form stays behind a disclosure (B8).
function ReferenceList({
  label,
  help,
  values,
  options = [],
  onChange,
  disabled,
  placeholder,
  required,
}: {
  label: string;
  help?: string;
  values: string[];
  options?: ReferenceOption[];
  onChange: (items: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  required?: {
    values: Record<string, boolean>;
    onChange: (id: string, required: boolean) => void;
  };
}) {
  const id = useId();
  const add = (item: string) => onChange(unique([...values, item]));
  const remove = (item: string) => onChange(values.filter((value) => value !== item));

  return (
    <div role="group" aria-labelledby={`${id}-label`} className="grid gap-2">
      <Label id={`${id}-label`} htmlFor={`${id}-add`}>
        {label}
      </Label>
      {help && <p className="-mt-1 text-xs text-muted-foreground">{help}</p>}
      <div className="rounded-md border bg-background">
        {values.length === 0 ? (
          <p className="px-3 py-2 text-xs text-muted-foreground">None</p>
        ) : (
          <ul aria-label={label} className="divide-y">
            {values.map((item) => {
              const option = options.find((candidate) => candidate.id === item);
              const name = option ? optionText(option) : humanizeSlug(item);
              return (
                <li
                  key={item}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
                  title={item}
                >
                  <span className="min-w-0 flex-1 basis-48 text-sm">
                    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-medium">
                      <span className="break-words">{option?.label ?? name}</span>
                      <VariantBadge variant={option?.variant} />
                    </span>
                    {option?.source && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {sourceText(option.source)}
                      </span>
                    )}
                  </span>
                  {required && (
                    <span className="ml-auto flex items-center gap-2">
                      <Label htmlFor={`${id}-required-${item}`} className="text-xs">
                        Required
                      </Label>
                      <Switch
                        id={`${id}-required-${item}`}
                        aria-label={`Required: ${name}`}
                        checked={required.values[item] !== false}
                        onCheckedChange={(checked) => required.onChange(item, checked)}
                        disabled={disabled}
                      />
                    </span>
                  )}
                  {!disabled && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => remove(item)}
                      aria-label={`Remove ${name}`}
                    >
                      <X aria-hidden="true" />
                      Remove
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {!disabled && (
          <div className="border-t p-2">
            <AddReferenceRow
              id={`${id}-add`}
              label={label}
              values={values}
              options={options}
              onAdd={add}
              placeholder={placeholder}
            />
          </div>
        )}
      </div>
      {!disabled && (
        <Disclosure variant="inline" title="Edit as text" className="justify-self-start">
          <CsvField label={label} values={values} onChange={onChange} />
        </Disclosure>
      )}
    </div>
  );
}

function CsvField({
  label,
  values,
  onChange,
}: {
  label: string;
  values: string[];
  onChange: (items: string[]) => void;
}) {
  const [draft, setDraft] = useState(() => listToCsv(values));
  const [editing, setEditing] = useState(false);
  const text = editing ? draft : listToCsv(values);
  return (
    <div className="grid gap-1.5">
      <Input
        aria-label={`${label} as text`}
        value={text}
        onFocus={() => {
          setDraft(listToCsv(values));
          setEditing(true);
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          setEditing(false);
          onChange(unique(csvToList(draft)));
        }}
        placeholder="comma-separated ids"
        className="h-8 font-mono text-xs"
      />
      <p className="text-xs text-muted-foreground">
        Comma-separated ids, applied when you leave the field.
      </p>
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
  const id = useId();
  const add = (item: string) => onChange(single ? [item] : unique([...values, item]));
  const remove = (item: string) => onChange(values.filter((value) => value !== item));

  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="rounded-md border bg-background p-2">
        <div className="mb-2 flex min-h-7 flex-wrap gap-1">
          {values.length === 0 && <span className="text-xs text-muted-foreground">None</span>}
          {values.map((item) => {
            const option = options.find((candidate) => candidate.id === item);
            const name = option ? optionText(option) : humanizeSlug(item);
            return (
              <Badge
                key={item}
                variant="secondary"
                className="gap-1"
                title={option?.source ? `${item} · ${sourceText(option.source)}` : item}
              >
                {name}
                {!disabled && (
                  <button
                    type="button"
                    className="rounded-full hover:text-destructive"
                    onClick={() => remove(item)}
                    aria-label={`Remove ${name}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </Badge>
            );
          })}
        </div>
        {!disabled && (
          <AddReferenceRow
            id={id}
            label={label}
            values={values}
            options={options}
            onAdd={add}
            placeholder={placeholder}
          />
        )}
      </div>
    </div>
  );
}
