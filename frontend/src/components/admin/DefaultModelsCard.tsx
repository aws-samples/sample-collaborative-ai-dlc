// Default agent models card — per-CLI default model IDs used when a project
// doesn't set its own override, plus a collapsed per-tier override table (pin
// a different model for a specific agent tier or the Quorum assists; unset
// cells inherit the defaults). Extracted from the old monolithic Admin page.

import { useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Disclosure } from '@/components/ui/disclosure';
import { Cpu, ExternalLink } from 'lucide-react';
import {
  agentsService,
  type AgentModel,
  type AgentSettings,
  type ModelListSources,
} from '@/services/agents';
import type { CliModels, RuntimeModelCli, TierModels } from '@/services/projects';
import { SettingsDisclosureCard } from '@/components/settings/SettingsDisclosureCard';
import { useAgentSettings } from '@/components/settings/useAgentSettings';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import {
  MODEL_DEFAULT_SENTINEL,
  ModelSelectItem,
  TierModelsSection,
  canonicalTierModels,
  defaultLabel,
  modelLabel,
  withSavedOption,
} from '@/components/settings/TierModelsSection';
import { UnpricedModelNote } from '@/components/settings/UnpricedModelNote';
import { CachedModelListNote } from '@/components/settings/CachedModelListNote';
import { AGENT_CLIS, AGENT_CLI_METADATA, modelListSources } from '@/lib/agentCli';

// A catalog is not the whole story: a model the region serves may be missing from
// it (#674), so the dropdown carries an entry that turns the field back into a
// text input instead of closing the caller out.
const MODEL_CUSTOM_SENTINEL = '__custom__';

function canonicalCliModels(models: CliModels = {}) {
  return AGENT_CLIS.reduce<CliModels>((acc, cli) => {
    const value = models[cli]?.trim();
    if (value) acc[cli] = value;
    return acc;
  }, {});
}

const hasTierOverrides = (settings: AgentSettings | undefined) =>
  Object.keys(canonicalTierModels(settings?.tierModels || {})).length > 0;

export function DefaultModelsCard() {
  // Cached settings render in the first frame; a background refresh re-seeds
  // the fields only while they hold no unsaved edit.
  const agentSettings = useAgentSettings();
  const settings = agentSettings.data;
  const loading = agentSettings.loading;
  const [savedModels, setSavedModels] = useState<CliModels>(() => settings?.cliModels || {});
  const [cliModels, setCliModels] = useState<CliModels>(() => settings?.cliModels || {});
  const [savedTierModels, setSavedTierModels] = useState<TierModels>(
    () => settings?.tierModels || {},
  );
  const [tierModels, setTierModels] = useState<TierModels>(() => settings?.tierModels || {});
  // The override table is collapsed by default (the common case is defaults
  // only); it opens automatically when the saved config already carries
  // overrides so existing configuration is never hidden.
  const [tierOpen, setTierOpen] = useState(() => hasTierOverrides(settings));
  const seeded = useRef(settings);
  const dirty = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);

  // Model options fetched from the capabilities endpoint
  const [modelOptions, setModelOptions] = useState<Partial<Record<RuntimeModelCli, AgentModel[]>>>(
    {},
  );
  const [modelsLoaded, setModelsLoaded] = useState(false);
  // Why each list is what it is (#674): only `catalog` was read just now. A
  // failed lookup shows the last list read (`cached`) or no list at all, and
  // the field says so instead of looking current.
  const [modelSources, setModelSources] = useState<ModelListSources>({});
  const [listsUnavailable, setListsUnavailable] = useState(false);
  // CLI whose field is in free-text mode while a catalog exists: the caller is
  // typing a model ID the catalog does not list.
  const [customEntry, setCustomEntry] = useState<Partial<Record<RuntimeModelCli, boolean>>>({});
  const [retryingLists, setRetryingLists] = useState(false);

  const loadModelLists = () => {
    setListsUnavailable(false);
    return agentsService
      .getCapabilities(true)
      .then((c) => {
        if (c.models) setModelOptions(c.models);
        setModelSources(modelListSources(c.models));
      })
      .catch(() => {
        // Non-fatal: every field falls back to a text input; one notice says why.
        setListsUnavailable(true);
      })
      .finally(() => setModelsLoaded(true));
  };

  useEffect(() => {
    if (!settings || seeded.current === settings) return;
    const first = seeded.current === undefined;
    seeded.current = settings;
    setSavedModels(settings.cliModels || {});
    setSavedTierModels(settings.tierModels || {});
    if (first || !dirty.current) {
      setCliModels(settings.cliModels || {});
      setTierModels(settings.tierModels || {});
    }
    if (first && hasTierOverrides(settings)) setTierOpen(true);
  }, [settings]);

  useEffect(() => {
    if (agentSettings.error) console.error('Failed to load agent settings:', agentSettings.error);
  }, [agentSettings.error]);

  useEffect(() => {
    void loadModelLists();
  }, []);

  const retryModelLists = async () => {
    setRetryingLists(true);
    try {
      await loadModelLists();
    } finally {
      setRetryingLists(false);
    }
  };

  const listUnreadable = (cli: RuntimeModelCli) => {
    const source = modelSources[cli];
    return (
      modelsLoaded &&
      (modelOptions[cli]?.length ?? 0) === 0 &&
      (listsUnavailable || source === 'error' || source === 'unavailable')
    );
  };
  const unreadableClis = AGENT_CLIS.filter(listUnreadable);
  const unreadableTitle =
    unreadableClis.length === AGENT_CLIS.length
      ? "Model lists couldn't be loaded"
      : `The ${unreadableClis.map((cli) => AGENT_CLI_METADATA[cli].label).join(', ')} model list${
          unreadableClis.length === 1 ? " couldn't" : "s couldn't"
        } be loaded`;

  const hasChanges =
    JSON.stringify(canonicalCliModels(cliModels)) !==
      JSON.stringify(canonicalCliModels(savedModels)) ||
    JSON.stringify(canonicalTierModels(tierModels)) !==
      JSON.stringify(canonicalTierModels(savedTierModels));
  dirty.current = hasChanges;

  // How many cells are overridden — shown on the collapsed disclosure so an
  // admin can tell at a glance whether anything deviates from the defaults.
  const tierOverrideCount = Object.values(canonicalTierModels(tierModels)).reduce(
    (n, row) => n + Object.keys(row ?? {}).length,
    0,
  );
  const savedDefaultCount = Object.keys(canonicalCliModels(savedModels)).length;
  const savedTierOverrideCount = Object.values(canonicalTierModels(savedTierModels)).reduce(
    (n, row) => n + Object.keys(row ?? {}).length,
    0,
  );

  const save = async () => {
    setSaving(true);
    setSaveResult(null);
    try {
      const savedTiers = canonicalTierModels(tierModels);
      await agentsService.updateSettings({ cliModels, tierModels: savedTiers });
      // What was written is the saved state. The reread replaces it through
      // the seeding effect; a failed reread keeps the last data, so it must
      // not be applied here.
      setSavedModels(cliModels);
      setSavedTierModels(savedTiers);
      setSaveResult('saved');
      void agentSettings.reload();
    } catch (e) {
      console.error('Failed to save default models:', e);
      setSaveResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setSaveResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <SettingsDisclosureCard
      icon={<Cpu />}
      title="Default Models"
      // Defaults are optional: say so only when none is set; the set
      // models show when the card is opened.
      status={
        !loading && savedDefaultCount === 0 && savedTierOverrideCount === 0 ? (
          <ConfigStatusBadge status="none" label="Using CLI defaults" />
        ) : undefined
      }
      description="Default model per CLI — every agent uses it unless a tier or space override applies."
      defaultOpen={false}
    >
      {loading ? (
        <div className="space-y-3">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : (
        <div className="space-y-4">
          {unreadableClis.length > 0 && (
            <Alert
              tone="warning"
              live
              data-testid="model-lists-unavailable"
              title={unreadableTitle}
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={retryingLists}
                  onClick={() => void retryModelLists()}
                >
                  Retry
                </Button>
              }
            >
              <p className="text-xs">You can still enter model IDs below.</p>
            </Alert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {AGENT_CLIS.map((cli) => {
              const options = modelOptions[cli] ?? [];
              const current = cliModels[cli] || '';
              const metadata = AGENT_CLI_METADATA[cli];
              const hasList = modelsLoaded && options.length > 0;
              const typing = !hasList || Boolean(customEntry[cli]);
              const unsetLabel = defaultLabel();
              const catalogueUnreadable = listUnreadable(cli);
              const recognised = current ? modelLabel(current) : '';

              return (
                <div key={cli} className="space-y-1.5">
                  <label
                    htmlFor={`default-model-${cli}`}
                    className="block text-xs font-medium text-foreground"
                  >
                    {metadata.label}
                  </label>
                  {typing ? (
                    <Input
                      id={`default-model-${cli}`}
                      data-testid={`default-model-input-${cli}`}
                      value={current}
                      onChange={(e) => setCliModels((cur) => ({ ...cur, [cli]: e.target.value }))}
                      placeholder={modelsLoaded ? metadata.modelPlaceholder : 'Loading models…'}
                      className="h-9 font-mono text-sm"
                      disabled={!modelsLoaded || saving}
                    />
                  ) : (
                    <Select
                      value={current || MODEL_DEFAULT_SENTINEL}
                      onValueChange={(v) => {
                        if (v === MODEL_CUSTOM_SENTINEL) {
                          // Keep what is saved; the input below edits it.
                          setCustomEntry((cur) => ({ ...cur, [cli]: true }));
                          return;
                        }
                        setCliModels((cur) => ({
                          ...cur,
                          [cli]: v === MODEL_DEFAULT_SENTINEL ? '' : v,
                        }));
                      }}
                      disabled={saving}
                    >
                      <SelectTrigger
                        id={`default-model-${cli}`}
                        data-testid={`default-model-select-${cli}`}
                        className="h-9 text-sm"
                      >
                        <SelectValue placeholder={unsetLabel} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={MODEL_DEFAULT_SENTINEL}>{unsetLabel}</SelectItem>
                        {withSavedOption(options, current).map((m) => (
                          <ModelSelectItem key={m.id} model={m} />
                        ))}
                        <SelectItem value={MODEL_CUSTOM_SENTINEL}>Other model ID…</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                  {typing && modelsLoaded && (
                    <p className="flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
                      {catalogueUnreadable ? null : (
                        <span>
                          {hasList
                            ? 'Enter a model ID the list does not carry.'
                            : `No ${metadata.label} model list — enter a model ID.`}
                        </span>
                      )}
                      <a
                        href={metadata.modelHelp.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
                      >
                        {metadata.modelHelp.label}
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                      {hasList && (
                        <button
                          type="button"
                          data-testid={`default-model-list-${cli}`}
                          onClick={() => setCustomEntry((cur) => ({ ...cur, [cli]: false }))}
                          disabled={saving}
                          className="underline underline-offset-2 hover:text-foreground"
                        >
                          Choose from the list
                        </button>
                      )}
                    </p>
                  )}
                  {typing && recognised && recognised !== current && (
                    <p className="text-2xs text-muted-foreground">Reads as {recognised}</p>
                  )}
                  <UnpricedModelNote
                    options={options}
                    selected={current}
                    data-testid={`default-model-unpriced-${cli}`}
                  />
                  <CachedModelListNote
                    source={modelSources[cli]}
                    data-testid={`default-model-source-${cli}`}
                  />
                </div>
              );
            })}
          </div>
          <Disclosure
            variant="section"
            title="Per-tier overrides"
            summary={tierOverrideCount > 0 ? `${tierOverrideCount} set` : 'None set'}
            description="Every tier uses the default above unless a cell is set here."
            open={tierOpen}
            onOpenChange={setTierOpen}
            className="pt-1"
          >
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                Pin a different model for a specific agent tier (or the Quorum discussion assists).
                Spaces can override any cell.
              </p>
              <TierModelsSection
                value={tierModels}
                onChange={setTierModels}
                modelOptions={modelOptions}
                modelsLoaded={modelsLoaded}
                modelSources={modelSources}
                disabled={saving}
                idPrefix="admin"
                inheritedModels={cliModels}
              />
            </div>
          </Disclosure>
          {(hasChanges || saving || saveResult) && (
            <SaveStatusButton
              onClick={save}
              disabled={!hasChanges}
              saving={saving}
              label="Save models"
              result={saveResult}
              data-testid="default-models-save-button"
            />
          )}
        </div>
      )}
    </SettingsDisclosureCard>
  );
}
