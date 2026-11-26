// Graph enrichment card — the derive-time LLM summary toggle. When enabled,
// each approved artifact gets ONE bounded one-shot summary call through the
// already-configured agent CLI (same credentials/model selection as stage
// runs — no separate inference path). Deterministic graph topology is
// unaffected either way; the toggle only adds/withholds summary metadata.
//
// The value is snapshotted onto each intent at create, so a flip applies to
// the NEXT intent — never a run mid-flight. Usefulness is measurable in the
// intent Audit view (enrichment token spend vs. compact-read adoption).

import { Sparkles } from 'lucide-react';
import { AgentToggleCard } from './AgentToggleCard';

export type GraphEnrichmentMode = 'off' | 'llm';

export const GRAPH_ENRICHMENT_DEFAULT: GraphEnrichmentMode = 'off';

export const graphEnrichmentSummary = (mode: GraphEnrichmentMode) =>
  mode === 'llm' ? 'On' : 'Off';

interface Props {
  value: GraphEnrichmentMode;
  onChange: (value: GraphEnrichmentMode) => void;
  disabled?: boolean;
  defaultOpen: boolean;
}

export function GraphEnrichmentCard({ value, onChange, disabled, defaultOpen }: Props) {
  return (
    <AgentToggleCard
      icon={<Sparkles />}
      title="Graph enrichment"
      summary={graphEnrichmentSummary(value)}
      description="Optional LLM summaries (gist + key claims) on derived graph nodes, generated after each approved artifact."
      switchId="graph-enrichment-switch"
      switchLabel="LLM summaries on derived artifacts"
      help={
        <>
          One bounded call per approved artifact via the configured agent CLI — adds model cost,
          never changes graph topology. Applies to intents created after saving; spend and impact
          show up in each intent&apos;s Audit view.
        </>
      }
      checked={value === 'llm'}
      onCheckedChange={(checked) => onChange(checked ? 'llm' : 'off')}
      disabled={disabled}
      defaultOpen={defaultOpen}
    />
  );
}
