import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Project Settings → Agent tab: agent CLI picker + per-CLI model override.
// Self-contained: loads CLI capabilities and global model defaults itself,
// saves through projectsService, and syncs updates upward.

import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Bot, CheckCircle2, ChevronRight, Cpu, ExternalLink, Languages, Plug } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import {
  projectsService,
  type Project,
  type AgentCli,
  type CliModels,
  type TierModels,
} from '@/services/projects';
import {
  agentsService,
  type AgentModel,
  type ModelListSources,
  type RuntimeCliStatus,
} from '@/services/agents';
import { invalidateProjects } from '@/hooks/useProjectsCache';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { ConfigStatusBadge } from '@/components/settings/ConfigStatusBadge';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { CustomMcpServersSection } from '@/components/settings/CustomMcpServersSection';
import { CustomRulesSection } from '@/components/settings/CustomRulesSection';
import { ConversationLanguageField } from '@/components/ConversationLanguageField';
import { TierModelsSection, canonicalTierModels } from '@/components/settings/TierModelsSection';
import { UnpricedModelNote } from '@/components/settings/UnpricedModelNote';
import { CachedModelListNote } from '@/components/settings/CachedModelListNote';
import { AgentCredentialScopeCard } from '@/components/settings/AgentCredentialScopeCard';
import type { CustomRule } from '@/services/projects';
import { AGENT_CLIS, AGENT_CLI_METADATA, modelListSources } from '@/lib/agentCli';
import { conversationLanguageLabel, resolveConversationLanguage } from '@/lib/conversationLanguage';
import { bedrockGatewayUnavailable } from '@/lib/bedrockGateway';

// Radix Select can't hold an empty-string value, so the "use the default" choice
// carries this sentinel; it maps back to '' (cleared override) on change.
const MODEL_DEFAULT_SENTINEL = '__default__';

interface Props {
  project: Project;
  canEdit: boolean;
  onProjectUpdated: (updates: Partial<Project>) => void;
}

export function AgentTab({ project, canEdit, onProjectUpdated }: Props) {
  const { t } = useTranslation();
  // Capabilities — which CLIs are usable, per-CLI model lists, runtime status.
  const [availableCliNames, setAvailableCliNames] = useState<AgentCli[]>([]);
  const [runtimeModelOverride, setRuntimeModelOverride] = useState<Record<AgentCli, boolean>>({
    kiro: true,
    claude: true,
    opencode: true,
    codex: true,
  });
  const [modelOptions, setModelOptions] = useState<Partial<Record<AgentCli, AgentModel[]>>>({});
  // A list the backend could not read now and served from its cache says so.
  const [modelSources, setModelSources] = useState<ModelListSources>({});
  const [runtimeClis, setRuntimeClis] = useState<RuntimeCliStatus[] | null>(null);
  // CLIs a platform admin disabled — they can't become the recommendation.
  const [disabledClis, setDisabledClis] = useState<AgentCli[]>([]);
  const [globalCliModels, setGlobalCliModels] = useState<CliModels>({});
  // Names of the globally-provided MCP servers (shown for reference in the
  // project MCP editor; the config/secrets are not exposed to project admins).
  const [globalMcpServerNames, setGlobalMcpServerNames] = useState<string[]>([]);
  // The `${VAR}` refs used by each global MCP server, keyed by server name — lets
  // the project editor compute survivors and run the SAME cross-tier collision
  // check the backend does (a flat ref list would false-block a same-name override).
  const [globalMcpServerSecretRefs, setGlobalMcpServerSecretRefs] = useState<
    Record<string, string[]>
  >({});
  const [mcpGatewayOnly, setMcpGatewayOnly] = useState(false);

  // Form state
  const [editAgentCli, setEditAgentCli] = useState<AgentCli>(project.agentCli ?? 'kiro');
  const [savingCli, setSavingCli] = useState(false);
  const [cliResult, setCliResult] = useState<SaveResult>(null);
  const [cliError, setCliError] = useState<string | null>(null);

  const [editCliModels, setEditCliModels] = useState<CliModels>(project.cliModels || {});
  const [editTierModels, setEditTierModels] = useState<TierModels>(project.tierModels || {});
  // Collapsed by default; opens automatically when the project already carries
  // tier overrides so existing configuration is never hidden.
  const [tierOpen, setTierOpen] = useState(
    Object.keys(canonicalTierModels(project.tierModels || {})).length > 0,
  );
  const [savingModels, setSavingModels] = useState(false);
  const [modelsResult, setModelsResult] = useState<SaveResult>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);

  // Output language for agent prose (#784), chosen in the shared picker (a
  // listed language or any other BCP 47 tag); the backend re-resolves and
  // stores the names.
  const [editLanguageTag, setEditLanguageTag] = useState(project.conversationLanguage?.tag ?? '');
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [languageResult, setLanguageResult] = useState<SaveResult>(null);
  const [languageError, setLanguageError] = useState<string | null>(null);
  // The picker's Other field holds a tag that failed validation: saving now
  // would store the previous tag instead.
  const [languageInvalid, setLanguageInvalid] = useState(false);
  // Resync when the component survives a project switch — the only state here
  // snapshotted from the project prop rather than read in render.
  useEffect(() => {
    setEditLanguageTag(project.conversationLanguage?.tag ?? '');
    setLanguageResult(null);
    setLanguageError(null);
    setLanguageInvalid(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Custom MCP servers (raw JSON string) + custom agent rules (uploaded .md).
  const [customMcpServers, setCustomMcpServers] = useState('{}');
  const [projectMcpSecretsSet, setProjectMcpSecretsSet] = useState<Record<string, boolean>>({});
  // Members can't read the raw config, only the derived server names (read-only).
  const [mcpServerNames, setMcpServerNames] = useState<string[]>([]);
  const [customRules, setCustomRules] = useState<CustomRule[]>([]);
  const [customMsg, setCustomMsg] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    agentsService
      .getProjectCapabilities(project.id, true)
      .then((c) => {
        setAvailableCliNames(c.available);
        if (c.runtimeModelOverride) setRuntimeModelOverride(c.runtimeModelOverride);
        if (c.runtimeClis) setRuntimeClis(c.runtimeClis);
        setDisabledClis(c.disabledClis ?? []);
        if (c.models) setModelOptions(c.models);
        setModelSources(modelListSources(c.models));
      })
      .catch(() => {
        /* non-fatal — keep empty runtime status and model options */
      });
    agentsService
      .getSettings()
      .then((settings) => {
        setGlobalCliModels(settings.cliModels || {});
        setGlobalMcpServerNames(settings.customMcpServerNames || []);
        setGlobalMcpServerSecretRefs(settings.globalMcpServerSecretRefs || {});
        setMcpGatewayOnly(settings.runtimeMcpCredentials === 'gateway_only');
      })
      .catch(() => {
        /* non-fatal — placeholders fall back to generic defaults */
      });
  }, [project.id]);

  // Custom rules (steering docs) are readable by any member — fetch for all so
  // members can see which docs the agent runs with. The backend returns
  // filenames only (no download URL) for non-editors.
  useEffect(() => {
    projectsService
      .getCustomRules(project.id)
      .then((rulesResp) => setCustomRules(rulesResp.customRules ?? []))
      .catch(() => setCustomRules([]));
  }, [project.id]);

  // Custom MCP servers: the GET is role-aware. Owners/admins get the raw config
  // (editable); members get server names only (read-only list). Fetch for all.
  useEffect(() => {
    projectsService
      .getCustomMcpServers(project.id)
      .then((resp) => {
        if (typeof resp.customMcpServers === 'string') {
          setCustomMcpServers(resp.customMcpServers);
          try {
            const parsed = JSON.parse(resp.customMcpServers || '{}');
            setMcpServerNames(
              parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? Object.keys(parsed)
                : [],
            );
          } catch {
            setMcpServerNames([]);
          }
        } else {
          setMcpServerNames(resp.mcpServerNames ?? []);
        }
      })
      .catch(() => {
        setCustomMcpServers('{}');
        setMcpServerNames([]);
      });
  }, [project.id]);

  // MCP secrets are owner-only on the backend, so only fetch when canEdit.
  useEffect(() => {
    if (!canEdit) return;
    projectsService
      .getMcpSecrets(project.id)
      .then((resp) => setProjectMcpSecretsSet(resp.mcpSecretsSet ?? {}))
      .catch(() => setProjectMcpSecretsSet({}));
  }, [project.id, canEdit]);

  // Is a CLI usable for a run? Prefer the v2 runtime's truth (installed + authed);
  // fall back to the ECS-pool-derived list when the runtime hasn't reported.
  const isCliAvailable = (cli: AgentCli): boolean => {
    if (runtimeClis) return runtimeClis.find((c) => c.cli === cli)?.available ?? false;
    return availableCliNames.includes(cli);
  };
  const isCliInstalled = (cli: AgentCli): boolean => {
    if (runtimeClis) return runtimeClis.find((c) => c.cli === cli)?.installed ?? false;
    return availableCliNames.includes(cli);
  };
  const isCliDisabledByAdmin = (cli: AgentCli): boolean =>
    disabledClis.includes(cli) || runtimeClis?.find((c) => c.cli === cli)?.enabled === false;
  const cliUnavailableReason = (cli: AgentCli): string | null => {
    if (isCliDisabledByAdmin(cli)) return uiI18n.t('intentAgentPicker.disabledByAdmin');
    const rt = runtimeClis?.find((c) => c.cli === cli);
    if (!rt) return isCliAvailable(cli) ? null : uiI18n.t('agentTab.notAvailable');
    if (rt.available) return null;
    if (!rt.installed) return t('intentAgentPicker.notInstalled');
    if (!rt.authed) return uiI18n.t('agentTab.noCredentials');
    if (rt.unavailableReason === 'bedrock-gateway') return bedrockGatewayUnavailable();
    return uiI18n.t('agentTab.notAvailable');
  };
  // The model that will actually run for the SELECTED CLI: the project override,
  // else the Admin global default, else the CLI's own default.
  const effectiveModelFor = (cli: AgentCli): string =>
    editCliModels[cli] ||
    globalCliModels[cli] ||
    (cli === 'kiro' ? uiI18n.t('agentTab.autoKiroDefault') : t('agentTab.adminRuntimeDefault'));

  // How many tier cells this project overrides — shown on the collapsed
  // disclosure so the deviation from the Admin config is visible at a glance.
  const tierOverrideCount = Object.values(canonicalTierModels(editTierModels)).reduce(
    (n, row) => n + Object.keys(row ?? {}).length,
    0,
  );

  const saveCli = async () => {
    if (editAgentCli === project.agentCli) return;
    setSavingCli(true);
    setCliResult(null);
    try {
      await projectsService.update(project.id, { agentCli: editAgentCli });
      onProjectUpdated({ agentCli: editAgentCli });
      invalidateProjects();
      setCliResult('saved');
    } catch (err) {
      setCliError(err instanceof Error ? err.message : t('agentTab.failedToUpdateAgentCLI'));
      setCliResult('error');
    } finally {
      setSavingCli(false);
      setTimeout(() => setCliResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  const saveModels = async () => {
    setSavingModels(true);
    setModelsResult(null);
    try {
      const saved = await projectsService.update(project.id, {
        cliModels: editCliModels,
        tierModels: canonicalTierModels(editTierModels),
      });
      const nextModels = saved.cliModels || editCliModels;
      const nextTierModels = saved.tierModels || canonicalTierModels(editTierModels);
      setEditCliModels(nextModels);
      setEditTierModels(nextTierModels);
      onProjectUpdated({ cliModels: nextModels, tierModels: nextTierModels });
      setModelsResult('saved');
    } catch (err) {
      setModelsError(
        err instanceof Error ? err.message : t('agentTab.failedToUpdateModelOverride'),
      );
      setModelsResult('error');
    } finally {
      setSavingModels(false);
      setTimeout(() => setModelsResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  const saveLanguage = async () => {
    if (languageInvalid) {
      setLanguageError(t('agentTab.enterAValidLanguageTagBeforeSaving'));
      setLanguageResult('error');
      return;
    }
    const resolved = resolveConversationLanguage(editLanguageTag);
    if ('error' in resolved) {
      setLanguageError(resolved.error);
      setLanguageResult('error');
      return;
    }
    setSavingLanguage(true);
    setLanguageResult(null);
    try {
      const saved = await projectsService.update(project.id, {
        conversationLanguage: resolved.value?.tag ?? null,
      });
      const next = saved.conversationLanguage ?? resolved.value ?? null;
      onProjectUpdated({ conversationLanguage: next });
      setEditLanguageTag(next?.tag ?? '');
      setLanguageResult('saved');
    } catch (err) {
      setLanguageError(
        err instanceof Error ? err.message : t('agentTab.failedToUpdateOutputLanguage'),
      );
      setLanguageResult('error');
    } finally {
      setSavingLanguage(false);
      setTimeout(() => setLanguageResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  const saveCustomMcpServers = async (value: string) => {
    await projectsService.updateCustomMcpServers(project.id, value);
    setCustomMcpServers(value);
  };

  const saveProjectMcpSecrets = async (secrets: Record<string, string>) => {
    await projectsService.updateMcpSecrets(project.id, secrets);
    const fresh = await projectsService
      .getMcpSecrets(project.id)
      .catch(() => ({ mcpSecretsSet: {} as Record<string, boolean> }));
    setProjectMcpSecretsSet(fresh.mcpSecretsSet ?? {});
  };

  const presignCustomRules = (docs: Array<{ filename: string }>) =>
    projectsService.presignCustomRules(project.id, docs);

  const commitCustomRules = (docs: Array<{ filename: string }>) =>
    projectsService.commitCustomRules(project.id, docs);

  const refreshCustomRules = async () => {
    const refreshed = await projectsService.getCustomRules(project.id);
    setCustomRules(refreshed.customRules ?? []);
  };

  return (
    <div className="space-y-6">
      {canEdit && (
        <AgentCredentialScopeCard
          key={project.id}
          scope="space"
          projectId={project.id}
          presentation="disclosure"
          requiredProviders={[AGENT_CLI_METADATA[project.agentCli ?? 'kiro'].credentialProvider]}
        />
      )}

      <SettingsCard
        icon={<Bot />}
        title={t('agentTab.recommendedCLI')}
        badge={
          <ConfigStatusBadge
            ok={isCliInstalled(project.agentCli ?? 'kiro')}
            okLabel={AGENT_CLI_METADATA[project.agentCli ?? 'kiro'].label}
            notOkLabel={uiI18n.t('agentTab.labelNotInstalled', {
              label: AGENT_CLI_METADATA[project.agentCli ?? 'kiro'].label,
            })}
            notOkTone="warning"
          />
        }
        description={t('agentTab.setTheCLIShownAsRecommendedOn')}
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            {AGENT_CLIS.map((key) => {
              const cfg = AGENT_CLI_METADATA[key];
              const isAvailable = isCliAvailable(key);
              const isInstalled = isCliInstalled(key);
              const unavailableReason = cliUnavailableReason(key);
              const isSelected = editAgentCli === key;
              const isCurrent = project.agentCli === key;
              const isDisabledByAdmin = isCliDisabledByAdmin(key);
              const isSelectable =
                ((isInstalled && !isDisabledByAdmin) || isCurrent) && canEdit && !savingCli;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => isSelectable && setEditAgentCli(key)}
                  disabled={!isSelectable}
                  className={cn(
                    'relative rounded-md border p-3.5 text-left transition-all',
                    isSelected
                      ? 'border-primary/60 bg-primary/[0.04] shadow-sm ring-1 ring-primary/40'
                      : isSelectable
                        ? 'border-border hover:border-primary/25 hover:bg-muted/40'
                        : 'border-border bg-muted/40 opacity-60 cursor-default',
                  )}
                >
                  {isSelected && (
                    <CheckCircle2 className="absolute right-3 top-3 h-4 w-4 text-primary" />
                  )}
                  <p className="text-xs font-semibold text-foreground">{cfg.label}</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                    {cfg.description}
                  </p>
                  {!isInstalled && (
                    <span className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-agent-warning/15 px-2 py-0.5 text-[10px] font-medium leading-4 text-amber-600 dark:text-amber-400">
                      <span className="h-1.5 w-1.5 rounded-full bg-current" />
                      {t('intentAgentPicker.notInstalled')}
                    </span>
                  )}
                  {isInstalled && !isAvailable && (
                    <span className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium leading-4 text-muted-foreground">
                      <span className="h-1.5 w-1.5 rounded-full bg-current" />
                      {unavailableReason ?? uiI18n.t('agentTab.noCredential')}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {canEdit && (
            <SaveStatusButton
              onClick={saveCli}
              disabled={editAgentCli === project.agentCli}
              saving={savingCli}
              label={t('agentTab.saveRecommendation')}
              result={cliResult}
              errorMessage={cliError}
            />
          )}
        </div>
      </SettingsCard>

      <SettingsCard
        icon={<Cpu />}
        title={t('agentTab.modelOverrides')}
        description={t('agentTab.optionalSpaceSpecificModelsForEveryInstalled')}
      >
        <div className="space-y-4">
          <div className="space-y-3">
            {AGENT_CLIS.map((cli) => {
              const isSelected = editAgentCli === cli;
              const isEditable = canEdit && isCliInstalled(cli) && runtimeModelOverride[cli];
              const options = modelOptions[cli] ?? [];
              const current = editCliModels[cli] || '';
              // The discovered list may not include a previously-saved custom
              // id; surface it so the dropdown can still show + keep it.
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
              const defaultLabel = globalCliModels[cli]
                ? t('agentTab.defaultGlobalValue', { value: globalCliModels[cli] })
                : cli === 'kiro'
                  ? t('agentTab.defaultKiroAuto')
                  : t('intentAgentPicker.defaultRuntime');
              return (
                <div key={cli} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Label htmlFor={`model-${cli}`} className="text-xs">
                        {AGENT_CLI_METADATA[cli].modelLabel}
                      </Label>
                      {isSelected && (
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium leading-4 text-primary">
                          <span className="h-1.5 w-1.5 rounded-full bg-current" />
                          {t('agentTab.selected')}
                        </span>
                      )}
                    </div>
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
                  {options.length > 0 ? (
                    <Select
                      value={current || MODEL_DEFAULT_SENTINEL}
                      onValueChange={(v) =>
                        setEditCliModels((cur) => ({
                          ...cur,
                          [cli]: v === MODEL_DEFAULT_SENTINEL ? '' : v,
                        }))
                      }
                      disabled={!isEditable || savingModels}
                    >
                      <SelectTrigger
                        id={`model-${cli}`}
                        className="text-sm disabled:cursor-default"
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
                      </SelectContent>
                    </Select>
                  ) : (
                    // Fallback to free-text when the model list couldn't be
                    // discovered (runtime unreachable / no Bedrock access).
                    <Input
                      id={`model-${cli}`}
                      value={current}
                      onChange={(e) =>
                        setEditCliModels((cur) => ({
                          ...cur,
                          [cli]: e.target.value,
                        }))
                      }
                      placeholder={
                        globalCliModels[cli]
                          ? t('agentTab.defaultValue', { value: globalCliModels[cli] })
                          : t('intentConfigurationDialog.default')
                      }
                      className="font-mono text-sm h-9 disabled:cursor-default"
                      disabled={!isEditable || savingModels}
                    />
                  )}
                  <UnpricedModelNote
                    options={options}
                    selected={current}
                    data-testid={`model-unpriced-${cli}`}
                  />
                  <CachedModelListNote
                    source={modelSources[cli]}
                    data-testid={`model-source-${cli}`}
                  />
                </div>
              );
            })}
          </div>
          {/* Effective readout for the space recommendation. */}
          <div className="rounded-lg bg-muted/40 px-3.5 py-2.5 text-xs">
            <span className="text-muted-foreground">{t('agentTab.recommended')} </span>
            <span className="font-mono font-medium">
              {AGENT_CLI_METADATA[editAgentCli]?.label ?? editAgentCli}
            </span>
            <span className="text-muted-foreground"> · </span>
            <span className="font-mono">{effectiveModelFor(editAgentCli)}</span>
          </div>
          {/* Per-tier overrides — win row/CLI-wise over the Admin tier config. */}
          <div className="border-t pt-3">
            <Collapsible open={tierOpen} onOpenChange={setTierOpen}>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  data-testid="project-tier-overrides-toggle"
                  className="flex w-full items-center gap-1.5 text-left"
                >
                  <ChevronRight
                    className={cn(
                      'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform',
                      tierOpen && 'rotate-90',
                    )}
                  />
                  <span className="text-sm font-medium text-foreground">
                    {t('defaultModelsCard.perTierOverrides')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {tierOverrideCount > 0
                      ? uiI18n.t('defaultModelsCard.tieroverridecountSet', { tierOverrideCount })
                      : uiI18n.t('agentTab.optional')}
                  </span>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="space-y-2 pt-3">
                  <p className="text-xs text-muted-foreground">
                    {t('agentTab.pinADifferentModelForASpecific')}
                  </p>
                  <TierModelsSection
                    value={editTierModels}
                    onChange={setEditTierModels}
                    modelOptions={modelOptions}
                    modelSources={modelSources}
                    modelsLoaded={runtimeClis !== null || Object.keys(modelOptions).length > 0}
                    disabled={!canEdit || savingModels}
                    idPrefix="project"
                    inheritedModels={{ ...globalCliModels, ...editCliModels }}
                  />
                </div>
              </CollapsibleContent>
            </Collapsible>
          </div>
          {canEdit && (
            <SaveStatusButton
              onClick={saveModels}
              saving={savingModels}
              label={t('agentTab.saveModel')}
              result={modelsResult}
              errorMessage={modelsError}
            />
          )}
        </div>
      </SettingsCard>

      <SettingsCard
        icon={<Languages />}
        title={t('agentTab.outputLanguage')}
        description={t('agentTab.theLanguageAgentsUseForArtifactsQuestions')}
      >
        {canEdit ? (
          <div className="flex items-start gap-3">
            <div className="flex-1">
              <ConversationLanguageField
                key={project.id}
                id="conversation-language"
                label={t('agentTab.language')}
                value={editLanguageTag || null}
                note={t('agentTab.afterSave')}
                onInvalidChange={setLanguageInvalid}
                onChange={(tag) => {
                  setEditLanguageTag(tag ?? '');
                  setLanguageResult(null);
                  setLanguageError(null);
                }}
              />
            </div>
            <div className="pt-6">
              <SaveStatusButton
                onClick={saveLanguage}
                saving={savingLanguage}
                label={t('agentTab.saveLanguage')}
                result={languageResult}
                errorMessage={languageError}
              />
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {conversationLanguageLabel(project.conversationLanguage) ?? t('keys.unset')}
          </p>
        )}
      </SettingsCard>

      {/* Custom MCP servers — owner get the full editor; members get a
          read-only list of server names (the raw config may carry secrets). */}
      {canEdit ? (
        <>
          <CustomMcpServersSection
            value={customMcpServers}
            onChange={setCustomMcpServers}
            onSave={saveCustomMcpServers}
            canEdit={canEdit}
            globalServerNames={globalMcpServerNames}
            projectId={project.id}
            mcpSecretsSet={projectMcpSecretsSet}
            onSaveSecrets={saveProjectMcpSecrets}
            globalServerSecretRefs={globalMcpServerSecretRefs}
            gatewayOnly={mcpGatewayOnly}
            description={t('agentTab.customMCPServersInjectedIntoThisSpace')}
          />

          {customMsg && (
            <p
              className={cn(
                'text-xs',
                customMsg.kind === 'success' ? 'text-agent-success' : 'text-destructive',
              )}
            >
              {customMsg.text}
            </p>
          )}
        </>
      ) : (
        <SettingsCard
          icon={<Plug />}
          title={t('agentTab.mcpServers')}
          description={t('agentTab.customMCPServersInjectedIntoThisSpace')}
        >
          {mcpServerNames.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-4">
              {t('agentTab.noMCPServers')}
            </p>
          ) : (
            <div className="divide-y divide-border border rounded-md">
              {mcpServerNames.map((name) => (
                <div key={name} className="px-3 py-2">
                  <span className="font-mono text-xs truncate">{name}</span>
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      )}

      {/* Custom rules (steering docs) — visible to all members read-only; only
          owners get upload/delete controls and download URLs. */}
      <CustomRulesSection
        docs={customRules}
        onPresign={presignCustomRules}
        onCommit={commitCustomRules}
        onRefresh={refreshCustomRules}
        canEdit={canEdit}
        description={t('agentTab.markdownDocumentsLoadedIntoTheAgentContext')}
        onSuccess={(text) => setCustomMsg({ kind: 'success', text })}
        onError={(text) => setCustomMsg({ kind: 'error', text })}
        onClearMessages={() => setCustomMsg(null)}
      />
    </div>
  );
}
