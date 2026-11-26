// Admin › Agents › General. Loads the agent settings record ONCE and hands it
// to every card below; the four switch-style settings (CLIs, graph
// enrichment, stage skipping, composer) edit one draft saved by one footer
// action. Cards that carry their own multi-step flows (credentials review,
// default models, the MCP editor with secrets and verification) keep their
// own save.

import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { ErrorState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { RefreshIndicator } from '@/components/settings/RefreshIndicator';
import { useAgentSettings } from '@/components/settings/useAgentSettings';
import { useSettingsDraft } from '@/components/settings/useSettingsDraft';
import { agentsService, type AgentSettings, type AgentSettingsUpdate } from '@/services/agents';
import type { AgentCli } from '@/services/projects';
import { AgentCredentialsCard } from './AgentCredentialsCard';
import { AgentClisCard, normalizeDisabledClis, sameCliSet } from './AgentClisCard';
import { DefaultModelsCard } from './DefaultModelsCard';
import { countMcpServers } from '@/components/settings/CustomMcpServersSection';
import { GlobalMcpServersCard } from './GlobalMcpServersCard';
import {
  GRAPH_ENRICHMENT_DEFAULT,
  GraphEnrichmentCard,
  type GraphEnrichmentMode,
} from './GraphEnrichmentCard';
import {
  STAGE_SKIPPING_DEFAULT,
  StageSkippingCard,
  type StageSkippingMode,
} from './StageSkippingCard';
import { COMPOSER_BYPASS_DEFAULT, ComposerCard, type ComposerBypassMode } from './ComposerCard';

interface ToggleDraft {
  disabledClis: AgentCli[];
  deriveEnrichment: GraphEnrichmentMode;
  stageSkipping: StageSkippingMode;
  composeLlmBypass: ComposerBypassMode;
}

const draftFrom = (settings: AgentSettings): ToggleDraft => ({
  disabledClis: normalizeDisabledClis(settings.disabledClis),
  deriveEnrichment: settings.deriveEnrichment === 'llm' ? 'llm' : GRAPH_ENRICHMENT_DEFAULT,
  stageSkipping: settings.stageSkipping === 'enabled' ? 'enabled' : STAGE_SKIPPING_DEFAULT,
  composeLlmBypass: settings.composeLlmBypass === 'disabled' ? 'disabled' : COMPOSER_BYPASS_DEFAULT,
});

function changedFields(draft: ToggleDraft, saved: ToggleDraft): AgentSettingsUpdate {
  const update: AgentSettingsUpdate = {};
  if (!sameCliSet(draft.disabledClis, saved.disabledClis)) update.disabledClis = draft.disabledClis;
  if (draft.deriveEnrichment !== saved.deriveEnrichment)
    update.deriveEnrichment = draft.deriveEnrichment;
  if (draft.stageSkipping !== saved.stageSkipping) update.stageSkipping = draft.stageSkipping;
  if (draft.composeLlmBypass !== saved.composeLlmBypass)
    update.composeLlmBypass = draft.composeLlmBypass;
  return update;
}

function advancedSummary(saved: ToggleDraft, mcpCount: number | null): string {
  const parts: string[] = [];
  if (saved.deriveEnrichment !== GRAPH_ENRICHMENT_DEFAULT) parts.push('Graph enrichment on');
  if (saved.stageSkipping !== STAGE_SKIPPING_DEFAULT) parts.push('Stage skipping on');
  if (saved.composeLlmBypass !== COMPOSER_BYPASS_DEFAULT) parts.push('Composer agent always');
  if (mcpCount === null) parts.push('MCP servers unreadable');
  else if (mcpCount > 0) parts.push(`${mcpCount} MCP server${mcpCount === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'All defaults';
}

const SAVED_NOTICE_MS = 4000;

const sameToggles = (a: ToggleDraft, b: ToggleDraft) =>
  Object.keys(changedFields(a, b)).length === 0;

export function AgentGeneralSettings() {
  const agentSettings = useAgentSettings();
  const settings = agentSettings.data ?? null;
  const loading = agentSettings.loading;
  const loadFailed = settings === null && Boolean(agentSettings.error);
  const toggles = useSettingsDraft(agentSettings.data, draftFrom, sameToggles);
  const saved = toggles.saved ?? null;
  const draft = toggles.draft ?? null;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);

  useEffect(() => {
    if (agentSettings.error) console.error('Failed to load agent settings:', agentSettings.error);
  }, [agentSettings.error]);

  useEffect(() => {
    if (!justSaved) return;
    const timer = setTimeout(() => setJustSaved(false), SAVED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [justSaved]);

  const update = useMemo(() => (draft && saved ? changedFields(draft, saved) : {}), [draft, saved]);
  const dirty = Object.keys(update).length > 0;
  useUnsavedChangesGuard(dirty, { guardSearchParams: ['tab', 'subtab'] });

  const patch = (partial: Partial<ToggleDraft>) => {
    toggles.edit((prev) => ({ ...prev, ...partial }));
    setJustSaved(false);
  };

  const save = async () => {
    if (!draft || !dirty) return;
    setSaving(true);
    setSaveError(null);
    try {
      await agentsService.updateSettings(update);
      // The write invalidates the shared record; keep this draft as saved
      // until the reread replaces it.
      const fresh = await agentSettings.reload();
      toggles.markSaved(draft, fresh ?? agentSettings.data);
      setJustSaved(true);
    } catch (e) {
      console.error('Failed to save agent settings:', e);
      setSaveError(e instanceof Error ? e.message : 'Failed to save agent settings');
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    toggles.discard();
    setSaveError(null);
  };

  const mcpCount = settings ? countMcpServers(settings.customMcpServers) : 0;
  const advancedOpen = saved !== null && advancedSummary(saved, mcpCount) !== 'All defaults';

  return (
    <div className="relative space-y-6">
      <RefreshIndicator
        active={agentSettings.refreshing}
        className="absolute right-0 top-0 -translate-y-full pb-1"
      />
      <AgentCredentialsCard />

      {loading ? (
        <Skeleton className="h-14 w-full rounded-lg" label="Loading agent settings" />
      ) : loadFailed || !settings || !draft || !saved ? (
        <ErrorState
          size="section"
          title="Agent settings could not be loaded"
          description="Agent CLIs and advanced settings are hidden until the current values are known, so nothing is saved over them."
          onRetry={() => void agentSettings.reload()}
        />
      ) : (
        <AgentClisCard
          disabled={draft.disabledClis}
          onChange={(disabledClis) => patch({ disabledClis })}
          busy={saving}
        />
      )}

      <DefaultModelsCard />

      {loading ? (
        <Skeleton className="h-10 w-full rounded-lg" label="Loading advanced agent settings" />
      ) : settings && draft && saved ? (
        <Disclosure
          variant="section"
          headingLevel={2}
          title="Advanced agent settings"
          summary={advancedSummary(draft, mcpCount)}
          defaultOpen={advancedOpen}
          contentClassName="pt-4"
        >
          <div className="space-y-4">
            <GraphEnrichmentCard
              value={draft.deriveEnrichment}
              onChange={(deriveEnrichment) => patch({ deriveEnrichment })}
              disabled={saving}
              defaultOpen={saved.deriveEnrichment !== GRAPH_ENRICHMENT_DEFAULT}
            />
            <StageSkippingCard
              value={draft.stageSkipping}
              onChange={(stageSkipping) => patch({ stageSkipping })}
              disabled={saving}
              defaultOpen={saved.stageSkipping !== STAGE_SKIPPING_DEFAULT}
            />
            <ComposerCard
              value={draft.composeLlmBypass}
              onChange={(composeLlmBypass) => patch({ composeLlmBypass })}
              disabled={saving}
              defaultOpen={saved.composeLlmBypass !== COMPOSER_BYPASS_DEFAULT}
            />
            <GlobalMcpServersCard
              settings={settings}
              onSettingsChange={(next) => agentSettings.setData(() => next)}
              defaultOpen={mcpCount === null || mcpCount > 0}
            />
          </div>
        </Disclosure>
      ) : null}

      <p role="status" className="sr-only">
        {justSaved && !dirty ? 'Saved' : null}
      </p>

      {dirty || justSaved ? (
        <section
          aria-label={dirty ? 'Unsaved changes' : 'Saved changes'}
          className="sticky bottom-0 z-20 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-background/95 px-4 py-3 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/85"
        >
          {dirty ? (
            <>
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium">Unsaved changes</p>
                {saveError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {saveError}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Applies to intents created after saving.
                  </p>
                )}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={discard} disabled={saving}>
                  Discard
                </Button>
                <Button type="button" size="sm" onClick={() => void save()} loading={saving}>
                  Save changes
                </Button>
              </div>
            </>
          ) : (
            <p className="flex items-center gap-2 text-sm font-medium text-agent-success-fg">
              <CheckCircle2 aria-hidden="true" className="h-4 w-4" />
              Saved · applies to intents created from now on
            </p>
          )}
        </section>
      ) : null}
    </div>
  );
}
