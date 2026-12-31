import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Default agent models card — per-CLI default model IDs used when a project
// doesn't set its own override, plus a collapsed per-tier override table (pin
// a different model for a specific agent tier or the Quorum assists; unset
// cells inherit the defaults). Extracted from the old monolithic Admin page.

import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { ChevronRight, Cpu, ExternalLink } from 'lucide-react';
import { agentsService, type AgentModel, type ModelListSources } from '@/services/agents';
import type { CliModels, RuntimeModelCli, TierModels } from '@/services/projects';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { TierModelsSection, canonicalTierModels } from '@/components/settings/TierModelsSection';
import { UnpricedModelNote } from '@/components/settings/UnpricedModelNote';
import { CachedModelListNote } from '@/components/settings/CachedModelListNote';
import { AGENT_CLIS, AGENT_CLI_METADATA, modelListSources } from '@/lib/agentCli';

// Radix Select can't hold an empty-string value, so the "use the default" choice
// carries this sentinel; it maps back to '' (cleared override) on change.
const MODEL_DEFAULT_SENTINEL = '__default__';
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

export function DefaultModelsCard() {
  const { t } = useTranslation();
  const [savedModels, setSavedModels] = useState<CliModels>({});
  const [cliModels, setCliModels] = useState<CliModels>({});
  const [savedTierModels, setSavedTierModels] = useState<TierModels>({});
  const [tierModels, setTierModels] = useState<TierModels>({});
  // The override table is collapsed by default (the common case is defaults
  // only); it opens automatically when the saved config already carries
  // overrides so existing configuration is never hidden.
  const [tierOpen, setTierOpen] = useState(false);
  const [loading, setLoading] = useState(true);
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
  const codexSource = modelSources.codex;
  // CLI whose field is in free-text mode while a catalog exists: the caller is
  // typing a model ID the catalog does not list.
  const [customEntry, setCustomEntry] = useState<Partial<Record<RuntimeModelCli, boolean>>>({});

  useEffect(() => {
    agentsService
      .getSettings()
      .then((s) => {
        setSavedModels(s.cliModels || {});
        setCliModels(s.cliModels || {});
        setSavedTierModels(s.tierModels || {});
        setTierModels(s.tierModels || {});
        if (Object.keys(canonicalTierModels(s.tierModels || {})).length > 0) setTierOpen(true);
      })
      .catch((e) => console.error('Failed to load agent settings:', e))
      .finally(() => setLoading(false));

    agentsService
      .getCapabilities(true)
      .then((c) => {
        if (c.models) setModelOptions(c.models);
        setModelSources(modelListSources(c.models));
      })
      .catch(() => {
        /* non-fatal — fall back to Input fields when models unavailable */
      })
      .finally(() => setModelsLoaded(true));
  }, []);

  const hasChanges =
    JSON.stringify(canonicalCliModels(cliModels)) !==
      JSON.stringify(canonicalCliModels(savedModels)) ||
    JSON.stringify(canonicalTierModels(tierModels)) !==
      JSON.stringify(canonicalTierModels(savedTierModels));

  // How many cells are overridden — shown on the collapsed disclosure so an
  // admin can tell at a glance whether anything deviates from the defaults.
  const tierOverrideCount = Object.values(canonicalTierModels(tierModels)).reduce(
    (n, row) => n + Object.keys(row ?? {}).length,
    0,
  );

  const save = async () => {
    setSaving(true);
    setSaveResult(null);
    try {
      await agentsService.updateSettings({
        cliModels,
        tierModels: canonicalTierModels(tierModels),
      });
      const fresh = await agentsService.getSettings();
      setSavedModels(fresh.cliModels || {});
      setCliModels(fresh.cliModels || {});
      setSavedTierModels(fresh.tierModels || {});
      setTierModels(fresh.tierModels || {});
      setSaveResult('saved');
    } catch (e) {
      console.error('Failed to save default models:', e);
      setSaveResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setSaveResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <SettingsCard
      icon={<Cpu />}
      title={t('defaultModelsCard.defaultModels')}
      description={t('defaultModelsCard.defaultModelPerCLIEveryAgentUses')}
    >
      {loading ? (
        <div className="space-y-3">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {AGENT_CLIS.map((cli) => {
              const options = modelOptions[cli] ?? [];
              const current = cliModels[cli] || '';
              // If a previously-saved model ID isn't in the discovered list,
              // surface it so the dropdown still shows + keeps it.
              const optionIds = new Set(options.map((o) => o.id));
              const extraOption: AgentModel[] =
                current && !optionIds.has(current)
                  ? [
                      {
                        id: current,
                        name: uiI18n.t('defaultModelsCard.currentCustom', { current }),
                      },
                    ]
                  : [];
              const defaultLabel = t('defaultModelsCard.noDefaultUseCLIBuiltIn');

              return (
                <div key={cli} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <label
                      htmlFor={`default-model-${cli}`}
                      className="text-xs font-medium text-foreground"
                    >
                      {AGENT_CLI_METADATA[cli].modelLabel}
                    </label>
                    <a
                      href={AGENT_CLI_METADATA[cli].modelHelp.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {AGENT_CLI_METADATA[cli].modelHelp.label}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                  {modelsLoaded && options.length > 0 && !customEntry[cli] ? (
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
                      disabled={!modelsLoaded || saving}
                    >
                      <SelectTrigger
                        id={`default-model-${cli}`}
                        data-testid={`default-model-select-${cli}`}
                        className="text-sm h-9"
                      >
                        <SelectValue placeholder={defaultLabel} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={MODEL_DEFAULT_SENTINEL}>{defaultLabel}</SelectItem>
                        {[...extraOption, ...options].map((m) => (
                          <SelectItem key={m.id} value={m.id}>
                            <span className="font-mono text-xs">{m.name}</span>
                          </SelectItem>
                        ))}
                        <SelectItem value={MODEL_CUSTOM_SENTINEL}>
                          <span className="text-xs">{t('defaultModelsCard.customModelID')}</span>
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  ) : (
                    <>
                      <Input
                        id={`default-model-${cli}`}
                        data-testid={`default-model-input-${cli}`}
                        value={current}
                        onChange={(e) => setCliModels((cur) => ({ ...cur, [cli]: e.target.value }))}
                        placeholder={AGENT_CLI_METADATA[cli].modelPlaceholder}
                        className="font-mono text-sm h-9"
                        disabled={!modelsLoaded || saving}
                      />
                      {modelsLoaded && options.length > 0 && (
                        <button
                          type="button"
                          data-testid={`default-model-list-${cli}`}
                          onClick={() => setCustomEntry((cur) => ({ ...cur, [cli]: false }))}
                          disabled={saving}
                          className="text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          {t('defaultModelsCard.chooseFromTheList')}
                        </button>
                      )}
                    </>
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
                  {cli === 'codex' &&
                    modelsLoaded &&
                    (codexSource === 'error' || codexSource === 'unavailable') && (
                      <p
                        data-testid="codex-catalog-unavailable"
                        className="text-[11px] text-muted-foreground"
                      >
                        {t('defaultModelsCard.couldNotReadThisRegionSCodex')}
                      </p>
                    )}
                </div>
              );
            })}
          </div>
          <div className="border-t pt-3">
            <Collapsible open={tierOpen} onOpenChange={setTierOpen}>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  data-testid="tier-overrides-toggle"
                  className="flex w-full items-center gap-1.5 text-left"
                >
                  <ChevronRight
                    className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${tierOpen ? 'rotate-90' : ''}`}
                  />
                  <span className="text-sm font-medium text-foreground">
                    {t('defaultModelsCard.perTierOverrides')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {tierOverrideCount > 0
                      ? uiI18n.t('defaultModelsCard.tieroverridecountSet', { tierOverrideCount })
                      : uiI18n.t('defaultModelsCard.optionalEveryTierUsesTheDefaultsAbove')}
                  </span>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="space-y-2 pt-3">
                  <p className="text-xs text-muted-foreground">
                    {t('defaultModelsCard.pinADifferentModelForASpecific')}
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
              </CollapsibleContent>
            </Collapsible>
          </div>
          <SaveStatusButton
            onClick={save}
            disabled={!hasChanges}
            saving={saving}
            label={t('defaultModelsCard.saveModels')}
            result={saveResult}
            data-testid="default-models-save-button"
          />
        </div>
      )}
    </SettingsCard>
  );
}
