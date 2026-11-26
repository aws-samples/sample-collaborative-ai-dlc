// Composer card — the platform-wide toggle for the composer's deterministic
// keyword bypass. When enabled (the default) an intent whose text cleanly
// matches exactly ONE stock scope's keywords is composed without any LLM
// call; disabling it routes every compose through the composer agent (useful
// when keyword vocabularies overlap or scopes were heavily customized).

import { Wand2 } from 'lucide-react';
import { AgentToggleCard } from './AgentToggleCard';

export type ComposerBypassMode = 'enabled' | 'disabled';

export const COMPOSER_BYPASS_DEFAULT: ComposerBypassMode = 'enabled';

export const composerSummary = (mode: ComposerBypassMode) =>
  mode === 'enabled' ? 'Keywords first' : 'Agent always';

interface Props {
  value: ComposerBypassMode;
  onChange: (value: ComposerBypassMode) => void;
  disabled?: boolean;
  defaultOpen: boolean;
}

export function ComposerCard({ value, onChange, disabled, defaultOpen }: Props) {
  return (
    <AgentToggleCard
      icon={<Wand2 />}
      title="Composer"
      summary={composerSummary(value)}
      description="How intent composition picks a workflow projection: deterministic keyword matching first, or always the composer agent."
      switchId="compose-bypass-switch"
      switchLabel="Deterministic keyword bypass"
      help={
        <>
          When on, an intent whose text cleanly matches exactly one stock scope&apos;s keywords is
          composed without an LLM call. Turn off to route every compose through the composer agent.
          Either way, proposals are re-validated by the plan resolver and applied only after human
          approval.
        </>
      }
      checked={value === 'enabled'}
      onCheckedChange={(checked) => onChange(checked ? 'enabled' : 'disabled')}
      disabled={disabled}
      defaultOpen={defaultOpen}
    />
  );
}
