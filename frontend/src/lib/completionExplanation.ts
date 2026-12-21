import { uiI18n } from '@/lib/i18n';
const explanations: Record<string, string> = {
  get unit_plan_missing() {
    return uiI18n.t('completionExplanation.theListOfPlannedUnitsIsMissing');
  },
  get legacy_workflow_unpinned() {
    return uiI18n.t('completionExplanation.thisRunDidnTRecordWhichSteps');
  },
  get pinned_plan_read_failed() {
    return uiI18n.t('completionExplanation.theSavedWorkflowCouldNotBeLoaded');
  },
  get pinned_plan_unverified() {
    return uiI18n.t('completionExplanation.theSavedWorkflowCouldNotBeVerified');
  },
  get completion_read_limit() {
    return uiI18n.t('completionExplanation.onlyPartOfTheRunHistoryWas');
  },
  get completion_read_failed() {
    return uiI18n.t('completionExplanation.theRunHistoryCouldNotBeLoaded');
  },
  get expected_sections_unknown() {
    return uiI18n.t('completionExplanation.theRunHistoryDoesnTIdentifyThe');
  },
  get legacy_section_mapping_unknown() {
    return uiI18n.t('completionExplanation.theRunHistoryDoesnTIdentifyWhich');
  },
  get repository_evidence_missing() {
    return uiI18n.t('completionExplanation.theRunHistoryDoesnTShowWhether');
  },
  get repository_evidence_invalid() {
    return uiI18n.t('completionExplanation.theSavedRepositoryResultsCouldNotBe');
  },
  get repository_integration_incomplete() {
    return uiI18n.t('completionExplanation.someRepositoryChangesStillNeedToBe');
  },
  get unit_row_missing() {
    return uiI18n.t('completionExplanation.thePlannedUnitHasNoSavedResult');
  },
  get unit_state_missing() {
    return uiI18n.t('completionExplanation.theUnitHasNoSavedStatus');
  },
  get legacy_skip_scope_unknown() {
    return uiI18n.t('completionExplanation.theRunHistoryDoesnTIdentifyWhich2');
  },
};

export function completionExplanation(reason?: string | null) {
  return (
    (reason && explanations[reason]) ||
    uiI18n.t('completionExplanation.theRunHistoryDoesnTShowWhether2')
  );
}
