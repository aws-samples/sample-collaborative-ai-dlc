// Tier-model overrides — the shared compact editor for the agent tier → model
// configuration (services/projects.ts TierModels). Rendered collapsed inside
// the Admin Default Models card (global config) and the project Agent tab
// (per-project overrides that win row/CLI-wise over the global config).
//
// Four override rows: the three upstream agent tiers (judgment / balanced /
// templated) plus Quorum (discussion/edit one-shot surfaces). The legacy
// `fallback` row is deliberately NOT rendered — the flat per-CLI default model
// IS the fallback (a tier row beats it; everything tier-less inherits it) —
// though saved fallback values keep resolving in the backend.
//
// Every unset cell shows what it actually inherits (the caller passes the
// effective per-CLI defaults) with the same "Default · …" wording as the
// per-CLI pickers, and every model is named for people (displayModel) with
// its raw id one glance away inside the option.

import * as SelectPrimitive from '@radix-ui/react-select';
import { Check } from 'lucide-react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { AgentModel, ModelListSources } from '@/services/agents';
import type { CliModels, RuntimeModelCli, TierModels, TierModelRow } from '@/services/projects';
import { AGENT_CLIS, AGENT_CLI_METADATA } from '@/lib/agentCli';
import { displayModel } from '@/lib/displayNames';
import { UnpricedModelNote } from '@/components/settings/UnpricedModelNote';
import { CachedModelListNote } from '@/components/settings/CachedModelListNote';

// Radix Select can't hold an empty-string value, so the "unset" choice carries
// this sentinel; it maps back to '' (cleared) on change.
export const MODEL_DEFAULT_SENTINEL = '__default__';

/** What an unset per-CLI default resolves to. */
export const CLI_BUILT_IN_LABEL = 'CLI built-in';

// The rows the editor exposes (fallback is legacy-only, see header).
export const TIER_MODEL_ROWS: { row: TierModelRow; label: string; description: string }[] = [
  { row: 'judgment', label: 'Judgment', description: 'architect, developer, design, …' },
  { row: 'balanced', label: 'Balanced', description: 'reviewer agents' },
  { row: 'templated', label: 'Templated', description: 'delivery, operations, pipeline' },
  { row: 'quorum', label: 'Quorum', description: 'discussion + edit assists' },
];

// Drop empty strings so change detection and save payloads stay canonical.
// Preserves a legacy `fallback` row untouched (the editor never renders it,
// but saving must not silently erase it).
export function canonicalTierModels(models: TierModels = {}): TierModels {
  const rows: TierModelRow[] = ['judgment', 'balanced', 'templated', 'fallback', 'quorum'];
  return rows.reduce<TierModels>((acc, row) => {
    const rowValue = models[row] ?? {};
    const cleaned = AGENT_CLIS.reduce<CliModels>((rowAcc, cli) => {
      const value = rowValue[cli]?.trim();
      if (value) rowAcc[cli] = value;
      return rowAcc;
    }, {});
    if (Object.keys(cleaned).length > 0) acc[row] = cleaned;
    return acc;
  }, {});
}

/**
 * Human name for a model id: displayModel when it knows the id, otherwise the
 * catalogue's own name, otherwise the id itself.
 */
export function modelLabel(id: string, name?: string): string {
  const display = displayModel(id);
  if (display !== id) return display;
  return name?.trim() || id;
}

/** "Default · Claude Sonnet 4.6" / "Default · CLI built-in" — the one wording for an inherited value. */
export function defaultLabel(inherited?: string): string {
  return `Default · ${inherited ? modelLabel(inherited) : CLI_BUILT_IN_LABEL}`;
}

/**
 * A model choice: the human name is the option text (what the trigger shows);
 * the raw id stays visible in the list for people who need it. Composed on the
 * Radix primitive because ui/select's SelectItem puts every child in ItemText.
 */
export function ModelSelectItem({ model }: { model: AgentModel }) {
  const label = modelLabel(model.id, model.name);
  return (
    <SelectPrimitive.Item
      value={model.id}
      className="relative flex w-full cursor-default select-none items-center gap-2 rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <Check className="h-4 w-4" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{label}</SelectPrimitive.ItemText>
      {label !== model.id && (
        <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
          {model.id}
        </span>
      )}
    </SelectPrimitive.Item>
  );
}

/** Options for a saved id the list does not carry: keeps the selection visible. */
export function withSavedOption(options: AgentModel[], current: string): AgentModel[] {
  if (!current || options.some((option) => option.id === current)) return options;
  return [{ id: current, name: current }, ...options];
}

interface Props {
  value: TierModels;
  onChange: (next: TierModels) => void;
  modelOptions: Partial<Record<RuntimeModelCli, AgentModel[]>>;
  modelsLoaded: boolean;
  /** Where each CLI's list comes from; a cached list is marked in its column header. */
  modelSources?: ModelListSources;
  disabled?: boolean;
  /** Distinguishes admin vs project instances in test ids + element ids. */
  idPrefix: string;
  /** The effective per-CLI defaults an unset cell inherits (flat default
   *  models, for the project card merged with the global tier config). */
  inheritedModels?: CliModels;
}

export function TierModelsSection({
  value,
  onChange,
  modelOptions,
  modelsLoaded,
  modelSources = {},
  disabled = false,
  idPrefix,
  inheritedModels = {},
}: Props) {
  const setCell = (row: TierModelRow, cli: RuntimeModelCli, model: string) => {
    onChange({ ...value, [row]: { ...value[row], [cli]: model } });
  };

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-separate border-spacing-y-1.5">
        <thead>
          <tr>
            <th
              scope="col"
              className="w-44 pr-3 text-left text-2xs font-medium text-muted-foreground"
            >
              <span className="sr-only">Tier</span>
            </th>
            {AGENT_CLIS.map((cli) => (
              <th
                key={cli}
                scope="col"
                className="pr-2 text-left text-2xs font-medium text-muted-foreground"
              >
                {AGENT_CLI_METADATA[cli].label}
                <CachedModelListNote
                  source={modelSources[cli]}
                  short
                  data-testid={`${idPrefix}-tier-model-source-${cli}`}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TIER_MODEL_ROWS.map(({ row, label, description }) => (
            <tr key={row}>
              <td className="pr-3 align-middle">
                <span className="text-xs font-semibold text-foreground">{label}</span>
                <span className="block text-2xs leading-tight text-muted-foreground">
                  {description}
                </span>
              </td>
              {AGENT_CLIS.map((cli) => {
                const options = modelOptions[cli] ?? [];
                const current = value[row]?.[cli] || '';
                const cellId = `${idPrefix}-tier-model-${row}-${cli}`;
                const placeholder = defaultLabel(inheritedModels[cli]);
                const accessibleName = `${label} · ${AGENT_CLI_METADATA[cli].label}`;
                return (
                  <td key={cli} className="pr-2 align-middle">
                    {modelsLoaded && options.length > 0 ? (
                      <Select
                        value={current || MODEL_DEFAULT_SENTINEL}
                        onValueChange={(v) =>
                          setCell(row, cli, v === MODEL_DEFAULT_SENTINEL ? '' : v)
                        }
                        disabled={disabled}
                      >
                        <SelectTrigger
                          id={cellId}
                          data-testid={cellId}
                          aria-label={accessibleName}
                          className="h-8 text-xs disabled:cursor-default"
                        >
                          <SelectValue placeholder={placeholder} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={MODEL_DEFAULT_SENTINEL}>{placeholder}</SelectItem>
                          {withSavedOption(options, current).map((m) => (
                            <ModelSelectItem key={m.id} model={m} />
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <>
                        <Input
                          id={cellId}
                          data-testid={cellId}
                          aria-label={accessibleName}
                          value={current}
                          onChange={(e) => setCell(row, cli, e.target.value)}
                          placeholder={placeholder}
                          className="h-8 font-mono text-xs"
                          disabled={disabled}
                          aria-describedby={
                            current && modelLabel(current) !== current
                              ? `${cellId}-reads-as`
                              : undefined
                          }
                        />
                        {current && modelLabel(current) !== current && (
                          <p id={`${cellId}-reads-as`} className="text-2xs text-muted-foreground">
                            Reads as {modelLabel(current)}
                          </p>
                        )}
                      </>
                    )}
                    <UnpricedModelNote
                      options={options}
                      selected={current}
                      data-testid={`${cellId}-unpriced`}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
