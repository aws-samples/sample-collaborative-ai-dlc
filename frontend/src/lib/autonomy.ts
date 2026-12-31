import { uiI18n } from '@/lib/i18n';
import type { AutonomyLevel } from '@/services/workflows';

export const AUTONOMY_STYLES: Record<
  AutonomyLevel,
  { dot: string; label: string; chipLabel: string; tooltip: string }
> = {
  'self-halting': {
    dot: 'bg-emerald-500',
    get label() {
      return uiI18n.t('stageEditor.selfHalting');
    },
    get chipLabel() {
      return uiI18n.t('autonomy.auto');
    },
    get tooltip() {
      return uiI18n.t('autonomy.gateFullyAutonomousNoHumanApprovalRequired');
    },
  },
  mixed: {
    dot: 'bg-amber-500',
    get label() {
      return uiI18n.t('workflowInsights.mixed');
    },
    get chipLabel() {
      return uiI18n.t('autonomy.mixed');
    },
    get tooltip() {
      return uiI18n.t('autonomy.gateMixedAutonomySomeStepsNeedHuman');
    },
  },
  'human-gated': {
    dot: 'bg-rose-500',
    get label() {
      return uiI18n.t('stageEditor.humanGated');
    },
    get chipLabel() {
      return uiI18n.t('autonomy.humanGate');
    },
    get tooltip() {
      return uiI18n.t('autonomy.gateHumanValidationRequiredClickTheChip');
    },
  },
};
