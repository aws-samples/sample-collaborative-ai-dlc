// Failure code → one plain sentence. Codes come from the orchestrator's
// `fail(reason, …)` calls (lambda/v2-orchestrator/index.js, section.js) and
// from stage outcomes (lambda/agentcore/commands/run-stage.js), surfaced as
// `intent.failure.code` or as the prefix of the legacy `failureReason` string
// ("stage_failed: <stageId>: <reason>: <detail>"). The raw text stays available
// as `technical` for a "Technical details" disclosure.

export const GENERIC_FAILURE_SENTENCE = 'The run stopped because of an internal error.';

export const FAILURE_SENTENCES: Record<string, string> = {
  // Stage outcomes (agent runtime)
  not_implemented: 'This stage uses a mode this platform version does not support yet.',
  cli_error: 'The agent could not be started for this stage.',
  cli_nonzero_exit: 'The agent exited with an error before finishing the stage.',
  no_cli: 'The agent tool selected for this run is not installed in the runtime.',
  credential_invalid: 'The agent credential was rejected; it needs to be rotated in settings.',
  credential_unavailable: 'No usable agent credential was available for this run.',
  credential_quota_exhausted: 'The agent credential ran out of quota.',
  mcp_secret_error: 'A tool server secret is missing or misconfigured.',
  methodology_body_unavailable:
    'The stage instructions could not be loaded from the AI-DLC release.',
  conductor_unavailable: 'The stage coordinator instructions could not be loaded.',
  lead_persona_unavailable: 'The lead agent persona for this stage could not be loaded.',
  reviewer_not_found: 'The reviewer configured for this stage does not exist in the release.',
  sensor_blocked: 'A required automated check failed and held the stage.',
  workspace_restore_failed: 'The workspace could not be restored to continue the stage.',
  loopback_archive_failed: 'Earlier work could not be archived before going back a stage.',
  gate_not_found: 'The answer this stage was waiting for could not be found.',
  gate_not_answered: 'The stage resumed before its question was answered.',
  engine_crashed: 'The agent runtime stopped unexpectedly.',
  stage_attempt_conflict: 'Another attempt of this stage took over.',
  // Orchestrator run-level reasons
  stage_failed: 'A stage reported an error and the run stopped.',
  init_ws_failed:
    'The workspace could not be prepared, for example the repository checkout failed.',
  init_ws_callback_failed: 'Workspace setup did not report back in time.',
  init_ws_bad_callback_result: 'Workspace setup reported a result the platform could not read.',
  stage_callback_failed: 'The stage did not report back in time.',
  stage_bad_callback_result: 'The stage reported a result the platform could not read.',
  dispatch_failed: 'The stage could not be sent to the agent runtime.',
  checkpoint_failed: 'The work could not be saved at the end of the stage.',
  plan_invalid: 'The workflow plan for this intent is not valid.',
  rewind_stage_not_found: 'The stage chosen to restart from is not in this workflow.',
  rewind_upstream_incomplete:
    'The run cannot restart there because earlier stages are not complete.',
  parked_without_gate: 'The run paused without a question to answer.',
  durable_deadline_expired: 'The run reached its maximum lifetime while waiting for an answer.',
  gate_callback_conflict: 'The question was already linked to a different stage attempt.',
  units_promotion_failed: 'The units of work could not be prepared from the plan.',
  loopback_reset_failed: 'Going back to an earlier stage could not reset the later stages.',
  invalid_walking_skeleton: 'The plan names a walking skeleton that is not a valid unit.',
  unit_plan_missing: 'A parallel section started without a units-of-work plan.',
  invalid_unit_waves: 'The units-of-work schedule is inconsistent.',
  section_aborted: 'Someone stopped the run after some units could not finish.',
  section_incomplete: 'Some units of work did not finish.',
  completion_unverified: 'The platform could not confirm the run finished; the work is preserved.',
  gateway_grant_retirement_failed: 'Temporary access granted to the run could not be revoked.',
  orchestrator_error: GENERIC_FAILURE_SENTENCE,
};

// A native intent runs without the stage engine, so its failures name no
// stage. Its reasons come from preparing the workspace
// (lambda/agentcore/commands/native-prepare.js, native-install.js), from a run
// of the agent (commands/native-turn.js, native-turn.js) and from the loop of
// the orchestrator around the two. This table is read first for a native
// intent, and only for one: a reason it shares with a platform stage keeps its
// sentence above for a platform intent, and a shared reason that is not listed
// here already reads without a stage. The sentences name no file, state or
// command of a methodology.
export const NATIVE_FAILURE_SENTENCES: Record<string, string> = {
  // Preparing the workspace
  native_identifier_invalid: 'The identifiers of this intent cannot be used for a workspace.',
  execution_unavailable: 'The agent runtime could not read the record of this run.',
  execution_not_found: 'The agent runtime found no record of this run.',
  native_execution_required:
    'The agent runtime was asked to run a native intent, but this run is not one.',
  native_repository_required:
    'The intent has no repository to work in, or its primary repository is not one of them.',
  native_storage_unavailable: 'The agent runtime has no workspace storage for native intents.',
  native_workspace_invalid:
    'The workspace of this intent on the storage is not a usable directory.',
  native_scope_active: 'The agent runtime could not open the workspace of this intent.',
  native_sandbox_invalid: 'The sandbox settings this intent was started with are not valid.',
  checkout_failed:
    'A repository could not be checked out; it may be unreachable, or the space has no working connection to it.',
  branch_setup_failed:
    'The intent branch could not be created in a repository; its base branch may not exist.',
  native_checkout_missing:
    'A repository checkout is missing from the workspace of this intent, so the run cannot be resumed.',
  native_record_failed: 'The starting point of the repositories could not be recorded.',
  attachment_materialization_failed:
    'The files attached to the intent could not be copied into the workspace.',
  native_methodology_setting_invalid:
    'The methodology setting this intent was started with is missing or not valid; check the methodology setting of the space.',
  native_methodology_source_unreachable:
    'The methodology could not be fetched from its repository; check the methodology setting of the space and its connection.',
  native_methodology_source_invalid:
    'The methodology repository answered, but what it holds at the configured version cannot be used.',
  native_methodology_install_failed: 'The methodology could not be installed into the workspace.',
  native_methodology_record_failed: 'The installed methodology could not be recorded for this run.',
  native_workspace_busy: 'The workspace was still in use by another step of this run.',
  native_workspace_not_emptied:
    'The workspace of this intent could not be emptied before it is set up again.',
  native_prepare_already_running: 'An earlier request was already preparing the workspace.',
  native_prepare_callback_heartbeat_failed:
    'The agent runtime could not reach the platform while it prepared the workspace.',
  native_prepare_job_crashed: 'Preparing the workspace stopped unexpectedly.',
  native_prepare_no_result: 'Preparing the workspace ended without a result.',
  // A run of the agent
  native_turn_invalid: 'The request to run the agent was not valid.',
  native_workspace_not_prepared: 'The workspace was not fully prepared when the agent started.',
  native_cli_unsupported: 'The agent tool selected for this run cannot run a native intent.',
  mcp_config_error: 'The tool server settings of the space or the platform are not valid.',
  runtime_mcp_gateway_only:
    'This deployment only allows tool servers behind its gateway; remove the ones configured directly in the settings.',
  cli_error: 'The agent could not be started, or it ended without saying how.',
  cli_nonzero_exit: 'The agent exited with an error before it finished.',
  native_turn_timeout: 'The agent did not finish its work within the time allowed.',
  native_turn_failed: 'The methodology could not start the agent or read how its work ended.',
  native_turn_already_running: 'An earlier request was already running the agent.',
  native_turn_callback_heartbeat_failed:
    'The agent runtime could not reach the platform while the agent ran.',
  native_turn_job_crashed: 'The agent stopped unexpectedly.',
  native_turn_no_result: 'The agent ended without a result the platform could read.',
  // The loop of the orchestrator (lambda/v2-orchestrator/native.js)
  native_runtime_unsupported:
    'The agent runtime of this space runs an image that cannot run a native intent yet.',
  native_prepare_failed: 'The workspace could not be prepared.',
  native_prepare_dispatch_failed: 'Preparing the workspace could not be sent to the agent runtime.',
  native_prepare_callback_failed: 'Preparing the workspace did not report back in time.',
  native_prepare_result_invalid:
    'Preparing the workspace reported a result the platform could not read.',
  native_turn_dispatch_failed:
    'The request to run the agent could not be sent to the agent runtime.',
  native_turn_callback_failed: 'The agent did not report back in time.',
  native_turn_result_invalid: 'The agent reported a result the platform could not read.',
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
  if (!code) return GENERIC_FAILURE_SENTENCE;
  return (
    (native && NATIVE_FAILURE_SENTENCES[code]) ||
    FAILURE_SENTENCES[code] ||
    GENERIC_FAILURE_SENTENCE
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
