import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useId } from 'react';
import type { AgentCapabilities, AgentModel } from '@/services/agents';
import type { AgentCli } from '@/services/projects';
import {
  AGENT_CLIS,
  AGENT_CLI_METADATA,
  AGENT_CREDENTIAL_SOURCE_LABELS,
  modelListSources,
} from '@/lib/agentCli';
import { bedrockGatewayUnavailable } from '@/lib/bedrockGateway';
import { CachedModelListNote } from '@/components/settings/CachedModelListNote';
import { UnpricedModelNote } from '@/components/settings/UnpricedModelNote';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Bot, CheckCircle2, KeyRound, Loader2 } from 'lucide-react';

// Native drafts currently run Claude Code only.
export const NATIVE_CLI: AgentCli = 'claude';
const NATIVE_CLIS: readonly AgentCli[] = [NATIVE_CLI];
const MODEL_DEFAULT_SENTINEL = '__default__';

export const cliAvailableIn = (capabilities: AgentCapabilities | null, cli: AgentCli) =>
  capabilities?.runtimeClis?.find((status) => status.cli === cli)?.available ??
  capabilities?.available.includes(cli) ??
  false;

interface AgentPickerProps {
  agentCapabilities: AgentCapabilities | null;
  capabilitiesLoading: boolean;
  capabilitiesError: string | null;
  native: boolean;
  selectedCli: AgentCli | null;
  recommendedCli?: AgentCli;
  disabled: boolean;
  onSelect: (cli: AgentCli) => void;
  onAddCredential: () => void;
}

export function IntentAgentPicker({
  agentCapabilities,
  capabilitiesLoading,
  capabilitiesError,
  native,
  selectedCli,
  recommendedCli,
  disabled,
  onSelect,
  onAddCredential,
}: AgentPickerProps) {
  const { t } = useTranslation();
  const groupId = useId();
  const runtimeCliStatus = new Map(
    (agentCapabilities?.runtimeClis ?? []).map((status) => [status.cli, status]),
  );
  const cliAvailable = (cli: AgentCli) => cliAvailableIn(agentCapabilities, cli);
  const offeredClis = native ? NATIVE_CLIS : AGENT_CLIS;
  const availableCliCount = offeredClis.filter(cliAvailable).length;
  const hasEffectiveCredential = offeredClis.some((cli) => {
    const status = runtimeCliStatus.get(cli);
    return Boolean(
      status?.credentialSource ??
      agentCapabilities?.credentialSources?.[AGENT_CLI_METADATA[cli].credentialProvider],
    );
  });
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Bot className="h-4 w-4 text-muted-foreground" />
        <div className="flex items-center gap-1">
          <span id={groupId} className="text-sm font-medium">
            {t('intentAgentPicker.agentCLI')}
          </span>
          <span className="text-destructive" title={t('common.required')} aria-hidden="true">
            *
          </span>
        </div>
        {capabilitiesLoading && (
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-muted-foreground"
            role="status"
            aria-label={t('intentAgentPicker.loadingAgentCLIs')}
            data-testid="agent-cli-loader"
          />
        )}
      </div>
      {capabilitiesLoading ? (
        <div
          className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
          data-testid="agent-cli-placeholders"
        >
          {offeredClis.map((cli) => (
            <Skeleton key={cli} className="min-h-20 rounded-md" />
          ))}
        </div>
      ) : (
        <div
          role="radiogroup"
          aria-labelledby={groupId}
          aria-required="true"
          className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
        >
          {offeredClis.map((cli) => {
            const status = runtimeCliStatus.get(cli);
            const available = cliAvailable(cli);
            const selected = selectedCli === cli;
            const source =
              status?.credentialSource ??
              agentCapabilities?.credentialSources?.[AGENT_CLI_METADATA[cli].credentialProvider] ??
              null;
            const disabledByAdmin =
              status?.enabled === false || (agentCapabilities?.disabledClis ?? []).includes(cli);
            const unavailableReason = disabledByAdmin
              ? uiI18n.t('intentAgentPicker.disabledByAdmin')
              : status?.installed === false
                ? t('intentAgentPicker.notInstalled')
                : status?.authed === false || !source
                  ? uiI18n.t('intentAgentPicker.noCredential')
                  : status?.unavailableReason === 'bedrock-gateway'
                    ? bedrockGatewayUnavailable()
                    : uiI18n.t('intentAgentPicker.unavailableHint');
            return (
              <label
                key={cli}
                className={`relative min-h-20 rounded-md border px-3 py-2.5 text-left transition-colors focus-within:ring-2 focus-within:ring-ring ${
                  selected
                    ? 'border-primary bg-primary/[0.04] ring-1 ring-primary'
                    : available
                      ? 'hover:border-primary/40 hover:bg-muted/30'
                      : 'cursor-not-allowed bg-muted/30 opacity-60'
                }`}
              >
                <input
                  type="radio"
                  name={groupId}
                  value={cli}
                  required
                  checked={selected}
                  disabled={disabled || capabilitiesLoading || !available}
                  onChange={() => onSelect(cli)}
                  className="sr-only"
                  data-testid={`agent-cli-${cli}`}
                />
                {selected && (
                  <CheckCircle2 className="absolute right-2.5 top-2.5 h-4 w-4 text-primary" />
                )}
                <span className="block pr-5 text-xs font-semibold">
                  {AGENT_CLI_METADATA[cli].label}
                </span>
                <span className="mt-2 flex flex-wrap gap-1 text-2xs text-muted-foreground">
                  {recommendedCli === cli && (
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary">
                      {t('intentAgentPicker.recommended')}
                    </span>
                  )}
                  {source && (
                    <span className="rounded bg-muted px-1.5 py-0.5">
                      {AGENT_CREDENTIAL_SOURCE_LABELS[source]} {t('intentAgentPicker.key')}
                    </span>
                  )}
                  {!available && <span>{unavailableReason}</span>}
                </span>
              </label>
            );
          })}
        </div>
      )}
      {!capabilitiesLoading && availableCliCount === 0 && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-agent-warning/30 bg-agent-warning/[0.06] px-3 py-2">
          <p className="text-xs text-muted-foreground">
            {capabilitiesError ??
              (hasEffectiveCredential
                ? t('intentAgentPicker.noConfiguredAgentCLIIsCurrentlyAvailable')
                : t('intentAgentPicker.noAgentCredentialIsCurrentlyAvailableAdd'))}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={onAddCredential}
          >
            <KeyRound className="mr-1.5 h-3.5 w-3.5" />
            {t('intentAgentPicker.addCredential')}
          </Button>
        </div>
      )}
    </div>
  );
}

interface NativeModelProps {
  agentCapabilities: AgentCapabilities | null;
  capabilitiesLoading: boolean;
  nativeModel: string;
  disabled: boolean;
  onChange: (model: string | null) => void;
}

export function IntentNativeModelPicker({
  agentCapabilities,
  capabilitiesLoading,
  nativeModel,
  disabled,
  onChange,
}: NativeModelProps) {
  const { t } = useTranslation();
  // The model of a native draft: the shared draft's own value, picked from the
  // list the runtime reports. A model the list does not hold (a custom id set
  // on the space) stays selectable, so opening the page never changes it.
  const nativeModelOptions: AgentModel[] = agentCapabilities?.models?.[NATIVE_CLI] ?? [];
  const nativeModelChoices: AgentModel[] =
    nativeModel && !nativeModelOptions.some((option) => option.id === nativeModel)
      ? [
          { id: nativeModel, name: t('intentAgentPicker.customModel', { nativeModel }) },
          ...nativeModelOptions,
        ]
      : nativeModelOptions;

  return (
    <div className="space-y-1.5" data-testid="native-model">
      <Label htmlFor="draft-model" className="text-sm font-medium">
        {t('intentAgentPicker.model')}
      </Label>
      <Select
        value={nativeModel || MODEL_DEFAULT_SENTINEL}
        onValueChange={(value) => onChange(value === MODEL_DEFAULT_SENTINEL ? null : value)}
        disabled={
          disabled ||
          capabilitiesLoading ||
          agentCapabilities?.runtimeModelOverride?.[NATIVE_CLI] === false
        }
      >
        <SelectTrigger id="draft-model">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={MODEL_DEFAULT_SENTINEL}>
            {t('intentAgentPicker.defaultRuntime')}
          </SelectItem>
          {nativeModelChoices.map((model) => (
            <SelectItem key={model.id} value={model.id}>
              <span className="font-mono text-xs">{model.name}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {t('intentAgentPicker.theModel')} {AGENT_CLI_METADATA[NATIVE_CLI].label}{' '}
        {t('intentAgentPicker.runsThisIntentWithItStartsAs')}
      </p>
      <UnpricedModelNote
        options={nativeModelOptions}
        selected={nativeModel}
        data-testid="native-model-unpriced"
      />
      <CachedModelListNote
        source={modelListSources(agentCapabilities?.models)[NATIVE_CLI]}
        data-testid="native-model-source"
      />
    </div>
  );
}
