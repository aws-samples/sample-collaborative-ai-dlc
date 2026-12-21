import { uiI18n } from '@/lib/i18n';
// Failure code → one plain sentence. Codes come from the orchestrator's
// `fail(reason, …)` calls (lambda/v2-orchestrator/index.js, section.js) and
// from stage outcomes (lambda/agentcore/commands/run-stage.js), surfaced as
// `intent.failure.code` or as the prefix of the legacy `failureReason` string
// ("stage_failed: <stageId>: <reason>: <detail>"). The raw text stays available
// as `technical` for a "Technical details" disclosure.

export const genericFailureSentence = () =>
  uiI18n.t('failureReasons.theRunStoppedBecauseOfAnInternal');
export const GENERIC_FAILURE_SENTENCE = genericFailureSentence();

export const FAILURE_SENTENCES: Record<string, string> = {
  // Stage outcomes (agent runtime)
  get not_implemented() {
    return uiI18n.t('failureReasons.thisStageUsesAModeThisPlatform');
  },
  get cli_error() {
    return uiI18n.t('failureReasons.theAgentCouldNotBeStartedFor');
  },
  get cli_nonzero_exit() {
    return uiI18n.t('failureReasons.theAgentExitedWithAnErrorBefore');
  },
  get no_cli() {
    return uiI18n.t('failureReasons.theAgentToolSelectedForThisRun');
  },
  get credential_invalid() {
    return uiI18n.t('failureReasons.theAgentCredentialWasRejectedItNeeds');
  },
  get credential_unavailable() {
    return uiI18n.t('failureReasons.noUsableAgentCredentialWasAvailableFor');
  },
  get credential_quota_exhausted() {
    return uiI18n.t('failureReasons.theAgentCredentialRanOutOfQuota');
  },
  get mcp_secret_error() {
    return uiI18n.t('failureReasons.aToolServerSecretIsMissingOr');
  },
  get methodology_body_unavailable() {
    return uiI18n.t('failureReasons.theStageInstructionsCouldNotBeLoaded');
  },
  get conductor_unavailable() {
    return uiI18n.t('failureReasons.theStageCoordinatorInstructionsCouldNotBe');
  },
  get lead_persona_unavailable() {
    return uiI18n.t('failureReasons.theLeadAgentPersonaForThisStage');
  },
  get reviewer_not_found() {
    return uiI18n.t('failureReasons.theReviewerConfiguredForThisStageDoes');
  },
  get sensor_blocked() {
    return uiI18n.t('failureReasons.aRequiredAutomatedCheckFailedAndHeld');
  },
  get workspace_restore_failed() {
    return uiI18n.t('failureReasons.theWorkspaceCouldNotBeRestoredTo');
  },
  get loopback_archive_failed() {
    return uiI18n.t('failureReasons.earlierWorkCouldNotBeArchivedBefore');
  },
  get gate_not_found() {
    return uiI18n.t('failureReasons.theAnswerThisStageWasWaitingFor');
  },
  get gate_not_answered() {
    return uiI18n.t('failureReasons.theStageResumedBeforeItsQuestionWas');
  },
  get engine_crashed() {
    return uiI18n.t('failureReasons.theAgentRuntimeStoppedUnexpectedly');
  },
  get stage_attempt_conflict() {
    return uiI18n.t('failureReasons.anotherAttemptOfThisStageTookOver');
  },
  // Orchestrator run-level reasons
  get stage_failed() {
    return uiI18n.t('failureReasons.aStageReportedAnErrorAndThe');
  },
  get init_ws_failed() {
    return uiI18n.t('failureReasons.theWorkspaceCouldNotBePreparedFor');
  },
  get init_ws_callback_failed() {
    return uiI18n.t('failureReasons.workspaceSetupDidNotReportBackIn');
  },
  get init_ws_bad_callback_result() {
    return uiI18n.t('failureReasons.workspaceSetupReportedAResultThePlatform');
  },
  get stage_callback_failed() {
    return uiI18n.t('failureReasons.theStageDidNotReportBackIn');
  },
  get stage_bad_callback_result() {
    return uiI18n.t('failureReasons.theStageReportedAResultThePlatform');
  },
  get dispatch_failed() {
    return uiI18n.t('failureReasons.theStageCouldNotBeSentTo');
  },
  get checkpoint_failed() {
    return uiI18n.t('failureReasons.theWorkCouldNotBeSavedAt');
  },
  get plan_invalid() {
    return uiI18n.t('failureReasons.theWorkflowPlanForThisIntentIs');
  },
  get rewind_stage_not_found() {
    return uiI18n.t('failureReasons.theStageChosenToRestartFromIs');
  },
  get rewind_upstream_incomplete() {
    return uiI18n.t('failureReasons.theRunCannotRestartThereBecauseEarlier');
  },
  get parked_without_gate() {
    return uiI18n.t('failureReasons.theRunPausedWithoutAQuestionTo');
  },
  get durable_deadline_expired() {
    return uiI18n.t('failureReasons.theRunReachedItsMaximumLifetimeWhile');
  },
  get gate_callback_conflict() {
    return uiI18n.t('failureReasons.theQuestionWasAlreadyLinkedToA');
  },
  get units_promotion_failed() {
    return uiI18n.t('failureReasons.theUnitsOfWorkCouldNotBe');
  },
  get loopback_reset_failed() {
    return uiI18n.t('failureReasons.goingBackToAnEarlierStageCould');
  },
  get invalid_walking_skeleton() {
    return uiI18n.t('failureReasons.thePlanNamesAWalkingSkeletonThat');
  },
  get unit_plan_missing() {
    return uiI18n.t('failureReasons.aParallelSectionStartedWithoutAUnits');
  },
  get invalid_unit_waves() {
    return uiI18n.t('failureReasons.theUnitsOfWorkScheduleIsInconsistent');
  },
  get section_aborted() {
    return uiI18n.t('failureReasons.someoneStoppedTheRunAfterSomeUnits');
  },
  get section_incomplete() {
    return uiI18n.t('failureReasons.someUnitsOfWorkDidNotFinish');
  },
  get completion_unverified() {
    return uiI18n.t('failureReasons.thePlatformCouldNotConfirmTheRun');
  },
  get gateway_grant_retirement_failed() {
    return uiI18n.t('failureReasons.temporaryAccessGrantedToTheRunCould');
  },
  get orchestrator_error() {
    return genericFailureSentence();
  },
};

// A native intent runs without stages, so its failures name none. Its reasons
// come from preparing the workspace (lambda/agentcore/commands/native-prepare.js,
// native-install.js), from a run of the agent (commands/native-turn.js,
// native-turn.js) and from the loop of the orchestrator around the two. This
// table is read first for a native intent, and only for one: a reason it shares
// with a platform stage keeps its sentence above for a platform intent, and a
// shared reason that is not listed here already reads without a stage. The
// sentences name no file, state or command of a methodology.
export const NATIVE_FAILURE_SENTENCES: Record<string, string> = {
  // Preparing the workspace
  get native_identifier_invalid() {
    return uiI18n.t('failureReasons.theIdentifiersOfThisIntentCannotBe');
  },
  get execution_unavailable() {
    return uiI18n.t('failureReasons.theAgentRuntimeCouldNotReadThe');
  },
  get execution_not_found() {
    return uiI18n.t('failureReasons.theAgentRuntimeFoundNoRecordOf');
  },
  get native_execution_required() {
    return uiI18n.t('failureReasons.theAgentRuntimeWasAskedToRun');
  },
  get native_repository_required() {
    return uiI18n.t('failureReasons.theIntentHasNoRepositoryToWork');
  },
  get native_storage_unavailable() {
    return uiI18n.t('failureReasons.theAgentRuntimeHasNoWorkspaceStorage');
  },
  get native_workspace_invalid() {
    return uiI18n.t('failureReasons.theWorkspaceOfThisIntentOnThe');
  },
  get native_scope_active() {
    return uiI18n.t('failureReasons.theAgentRuntimeCouldNotOpenThe');
  },
  get native_sandbox_invalid() {
    return uiI18n.t('failureReasons.theSandboxSettingsThisIntentWasStarted');
  },
  get checkout_failed() {
    return uiI18n.t('failureReasons.aRepositoryCouldNotBeCheckedOut');
  },
  get branch_setup_failed() {
    return uiI18n.t('failureReasons.theIntentBranchCouldNotBeCreated');
  },
  get native_checkout_missing() {
    return uiI18n.t('failureReasons.aRepositoryCheckoutIsMissingFromThe');
  },
  get native_record_failed() {
    return uiI18n.t('failureReasons.theStartingPointOfTheRepositoriesCould');
  },
  get attachment_materialization_failed() {
    return uiI18n.t('failureReasons.theFilesAttachedToTheIntentCould');
  },
  get native_methodology_setting_invalid() {
    return uiI18n.t('failureReasons.theMethodologySettingThisIntentWasStarted');
  },
  get native_methodology_source_unreachable() {
    return uiI18n.t('failureReasons.theMethodologyCouldNotBeFetchedFrom');
  },
  get native_methodology_source_invalid() {
    return uiI18n.t('failureReasons.theMethodologyRepositoryAnsweredButWhatIt');
  },
  get native_methodology_install_failed() {
    return uiI18n.t('failureReasons.theMethodologyCouldNotBeInstalledInto');
  },
  get native_methodology_record_failed() {
    return uiI18n.t('failureReasons.theInstalledMethodologyCouldNotBeRecorded');
  },
  get native_workspace_busy() {
    return uiI18n.t('failureReasons.theWorkspaceWasStillInUseBy');
  },
  get native_prepare_already_running() {
    return uiI18n.t('failureReasons.anEarlierRequestWasAlreadyPreparingThe');
  },
  get native_prepare_callback_heartbeat_failed() {
    return uiI18n.t('failureReasons.theAgentRuntimeCouldNotReachThe');
  },
  get native_prepare_job_crashed() {
    return uiI18n.t('failureReasons.preparingTheWorkspaceStoppedUnexpectedly');
  },
  get native_prepare_no_result() {
    return uiI18n.t('failureReasons.preparingTheWorkspaceEndedWithoutAResult');
  },
  // A run of the agent
  get native_turn_invalid() {
    return uiI18n.t('failureReasons.theRequestToRunTheAgentWas');
  },
  get native_workspace_not_prepared() {
    return uiI18n.t('failureReasons.theWorkspaceWasNotFullyPreparedWhen');
  },
  get native_cli_unsupported() {
    return uiI18n.t('failureReasons.theAgentToolSelectedForThisRun2');
  },
  get mcp_config_error() {
    return uiI18n.t('failureReasons.theToolServerSettingsOfTheSpace');
  },
  get runtime_mcp_gateway_only() {
    return uiI18n.t('failureReasons.thisDeploymentOnlyAllowsToolServersBehind');
  },
  get cli_error() {
    return uiI18n.t('failureReasons.theAgentCouldNotBeStartedOr');
  },
  get cli_nonzero_exit() {
    return uiI18n.t('failureReasons.theAgentExitedWithAnErrorBefore2');
  },
  get native_turn_timeout() {
    return uiI18n.t('failureReasons.theAgentDidNotFinishItsWork');
  },
  get native_turn_failed() {
    return uiI18n.t('failureReasons.theMethodologyCouldNotStartTheAgent');
  },
  get native_turn_already_running() {
    return uiI18n.t('failureReasons.anEarlierRequestWasAlreadyRunningThe');
  },
  get native_turn_callback_heartbeat_failed() {
    return uiI18n.t('failureReasons.theAgentRuntimeCouldNotReachThe2');
  },
  get native_turn_job_crashed() {
    return uiI18n.t('failureReasons.theAgentStoppedUnexpectedly');
  },
  get native_turn_no_result() {
    return uiI18n.t('failureReasons.theAgentEndedWithoutAResultThe');
  },
  // The loop of the orchestrator (lambda/v2-orchestrator/native.js)
  get native_runtime_unsupported() {
    return uiI18n.t('failureReasons.theAgentRuntimeOfThisSpaceRuns');
  },
  get native_prepare_failed() {
    return uiI18n.t('failureReasons.theWorkspaceCouldNotBePrepared');
  },
  get native_prepare_dispatch_failed() {
    return uiI18n.t('failureReasons.preparingTheWorkspaceCouldNotBeSent');
  },
  get native_prepare_callback_failed() {
    return uiI18n.t('failureReasons.preparingTheWorkspaceDidNotReportBack');
  },
  get native_prepare_result_invalid() {
    return uiI18n.t('failureReasons.preparingTheWorkspaceReportedAResultThe');
  },
  get native_turn_dispatch_failed() {
    return uiI18n.t('failureReasons.theRequestToRunTheAgentCould');
  },
  get native_turn_callback_failed() {
    return uiI18n.t('failureReasons.theAgentDidNotReportBackIn');
  },
  get native_turn_result_invalid() {
    return uiI18n.t('failureReasons.theAgentReportedAResultThePlatform');
  },
};

export interface FailureDescription {
  code?: string;
  stageId?: string;
  sentence: string;
  technical: string;
}

export interface DescribeFailureOptions {
  /** The failure of a native intent: its reasons are read first, and no sentence names a stage. */
  native?: boolean;
}

const STAGE_FAILED = /^stage_failed: ([^:]+): ([a-z][a-z0-9_]*)(?::|$)/;
const CODE_PREFIX = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::|$)/;

function sentenceFor(code: string | undefined, native: boolean): string {
  if (!code) return genericFailureSentence();
  return (
    (native && NATIVE_FAILURE_SENTENCES[code]) ||
    FAILURE_SENTENCES[code] ||
    genericFailureSentence()
  );
}

export function describeFailure(
  code?: string | null,
  message?: string | null,
  { native = false }: DescribeFailureOptions = {},
): FailureDescription {
  const raw = message?.trim() ?? '';
  const stageMatch = STAGE_FAILED.exec(raw);
  const prefixCode = stageMatch ? stageMatch[2] : CODE_PREFIX.exec(raw)?.[1];
  const explicit = code?.trim() || undefined;
  const resolved = explicit && explicit !== 'stage_failed' ? explicit : (prefixCode ?? explicit);

  const technical =
    resolved && raw && !raw.includes(resolved) ? `${resolved}: ${raw}` : raw || resolved || '';

  return {
    ...(resolved ? { code: resolved } : {}),
    ...(stageMatch ? { stageId: stageMatch[1] } : {}),
    sentence: sentenceFor(resolved, native),
    technical,
  };
}

/**
 * What was recorded beside the code, or null when it says no more than the
 * code and the sentence already do. It can have several lines, for example the
 * last lines a failing script printed.
 */
export function failureDetail({ code, sentence, technical }: FailureDescription): string | null {
  let detail = technical.trim();
  if (code && detail === code) return null;
  if (code && detail.startsWith(`${code}:`)) detail = detail.slice(code.length + 1).trim();
  return detail && detail !== sentence ? detail : null;
}
