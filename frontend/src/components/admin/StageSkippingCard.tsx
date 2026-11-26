// Stage Skipping card — the platform-wide toggle for MID-RUN stage skipping:
// the "skip to stage X" option on validation gates and the recompose delta a
// gate answer may carry. Disabled by default — skipping bypasses parts of the
// methodology, so an operator must opt in.
//
// Only CONDITIONAL stages are ever skippable (upstream rule — the same one
// the construction fan-out's per-unit skip matrix enforces); ALWAYS and
// initialization stages always run. Projects can override this platform
// value in their own settings. The effective value is snapshotted onto each
// intent at create, so a flip applies to the NEXT intent — never a run
// mid-flight. Shaping the run BEFORE it starts (which stages execute at all)
// is the compose page's stage grid and is not gated here.

import { SkipForward } from 'lucide-react';
import { AgentToggleCard } from './AgentToggleCard';

export type StageSkippingMode = 'enabled' | 'disabled';

export const STAGE_SKIPPING_DEFAULT: StageSkippingMode = 'disabled';

export const stageSkippingSummary = (mode: StageSkippingMode) =>
  mode === 'enabled' ? 'On' : 'Off';

interface Props {
  value: StageSkippingMode;
  onChange: (value: StageSkippingMode) => void;
  disabled?: boolean;
  defaultOpen: boolean;
}

export function StageSkippingCard({ value, onChange, disabled, defaultOpen }: Props) {
  return (
    <AgentToggleCard
      icon={<SkipForward />}
      title="Stage skipping"
      summary={stageSkippingSummary(value)}
      description="Let users jump ahead mid-run — skip conditional workflow stages from a stage's approval gate."
      switchId="stage-skipping-switch"
      switchLabel="Allow mid-run stage skipping"
      help={
        <>
          Adds &quot;skip to stage X&quot; to approval gates while a run is live. Only conditional
          stages are skippable — required stages (requirements analysis, code generation, build
          &amp; test, …) and initialization always run; downstream stages treat a skipped
          stage&apos;s outputs as absent by design. Choosing which stages run in the first place
          happens on the compose page and is not affected by this toggle. Spaces can override this
          in their settings; applies to intents created after saving.
        </>
      }
      checked={value === 'enabled'}
      onCheckedChange={(checked) => onChange(checked ? 'enabled' : 'disabled')}
      disabled={disabled}
      defaultOpen={defaultOpen}
    />
  );
}
