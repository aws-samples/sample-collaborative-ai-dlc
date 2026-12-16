import { describe, expect, it } from 'vitest';
import {
  FAILURE_SENTENCES,
  GENERIC_FAILURE_SENTENCE,
  NATIVE_FAILURE_SENTENCES,
  describeFailure,
  failureDetail,
} from './failureReasons';

describe('describeFailure', () => {
  it('turns a known structured code into a plain sentence', () => {
    expect(describeFailure('not_implemented', 'mode pipeline')).toEqual({
      code: 'not_implemented',
      sentence: FAILURE_SENTENCES.not_implemented,
      technical: 'not_implemented: mode pipeline',
    });
  });

  it('recovers the stage and inner code from a legacy failureReason string', () => {
    const result = describeFailure(
      undefined,
      'stage_failed: reverse-engineering: not_implemented: mode pipeline',
    );
    expect(result).toEqual({
      code: 'not_implemented',
      stageId: 'reverse-engineering',
      sentence: FAILURE_SENTENCES.not_implemented,
      technical: 'stage_failed: reverse-engineering: not_implemented: mode pipeline',
    });
  });

  it('reads the stage from the failureReason when the code is the inner reason', () => {
    const result = describeFailure(
      'not_implemented',
      'stage_failed: reverse-engineering: not_implemented: mode pipeline',
    );
    expect(result.stageId).toBe('reverse-engineering');
    expect(result.technical).toBe(
      'stage_failed: reverse-engineering: not_implemented: mode pipeline',
    );
  });

  it('reads a run-level code that prefixes the message', () => {
    expect(describeFailure(null, 'init_ws_failed: clone refused')).toMatchObject({
      code: 'init_ws_failed',
      sentence: FAILURE_SENTENCES.init_ws_failed,
    });
  });

  it('falls back to a generic sentence and keeps the raw text as technical detail', () => {
    expect(describeFailure('brand_new_code', 'something odd')).toEqual({
      code: 'brand_new_code',
      sentence: GENERIC_FAILURE_SENTENCE,
      technical: 'brand_new_code: something odd',
    });
    expect(describeFailure()).toEqual({ sentence: GENERIC_FAILURE_SENTENCE, technical: '' });
    expect(describeFailure(undefined, 'Free text from somewhere')).toEqual({
      sentence: GENERIC_FAILURE_SENTENCE,
      technical: 'Free text from somewhere',
    });
  });

  it('writes every table entry as one plain sentence', () => {
    for (const [code, sentence] of Object.entries(FAILURE_SENTENCES)) {
      expect(sentence, code).toMatch(/^[A-Z][^_]*\.$/);
    }
  });
});

// The reasons a native intent fails with: what preparing its workspace and a
// run of its agent answer (lambda/agentcore/commands/native-prepare.js,
// native-install.js, commands/native-turn.js, native-turn.js), and what the
// loop of the orchestrator records around them.
const PREPARE_REASONS = [
  'native_identifier_invalid',
  'execution_unavailable',
  'execution_not_found',
  'native_execution_required',
  'native_repository_required',
  'native_storage_unavailable',
  'native_workspace_invalid',
  'native_scope_active',
  'native_sandbox_invalid',
  'checkout_failed',
  'branch_setup_failed',
  'native_checkout_missing',
  'native_record_failed',
  'attachment_materialization_failed',
  'native_methodology_setting_invalid',
  'native_methodology_source_unreachable',
  'native_methodology_source_invalid',
  'native_methodology_install_failed',
  'native_methodology_record_failed',
  'native_workspace_busy',
  'native_prepare_already_running',
  'native_prepare_callback_heartbeat_failed',
  'native_prepare_job_crashed',
  'native_prepare_no_result',
];
const TURN_REASONS = [
  'native_turn_invalid',
  'native_workspace_not_prepared',
  'native_cli_unsupported',
  'no_cli',
  'credential_unavailable',
  'credential_invalid',
  'credential_quota_exhausted',
  'mcp_config_error',
  'mcp_secret_error',
  'package_registry_error',
  'runtime_mcp_gateway_only',
  'cli_error',
  'cli_nonzero_exit',
  'native_turn_timeout',
  'native_turn_failed',
  'native_turn_already_running',
  'native_turn_callback_heartbeat_failed',
  'native_turn_job_crashed',
  'native_turn_no_result',
];
const LOOP_REASONS = [
  'native_runtime_unsupported',
  'native_prepare_failed',
  'native_prepare_dispatch_failed',
  'native_prepare_callback_failed',
  'native_prepare_result_invalid',
  'native_turn_dispatch_failed',
  'native_turn_callback_failed',
  'native_turn_result_invalid',
  'gateway_grant_retirement_failed',
];
const NATIVE_REASONS = [...PREPARE_REASONS, ...TURN_REASONS, ...LOOP_REASONS];

describe('describeFailure for a native intent', () => {
  const native = (code?: string | null, message?: string | null) =>
    describeFailure(code, message, { native: true });

  it.each(NATIVE_REASONS)('says why a run ended with %s, without a stage', (code) => {
    const { sentence } = native(code);
    expect(sentence).not.toBe(GENERIC_FAILURE_SENTENCE);
    expect(sentence).toMatch(/^[A-Z][^_]*\.$/);
    // A native intent has no stage and no workflow to place a failure at.
    expect(sentence).not.toMatch(/stage|workflow/i);
    // No file, state or command of a methodology, and not its name.
    expect(sentence).not.toMatch(/ai-?dlc|aidlc|\.md\b|\//i);
  });

  it('keeps the internal error of the orchestrator generic', () => {
    expect(native('orchestrator_error').sentence).toBe(GENERIC_FAILURE_SENTENCE);
  });

  it.each([
    ['cli_error', 'The agent could not be started, or it ended without saying how.'],
    ['cli_nonzero_exit', 'The agent exited with an error before it finished.'],
  ])('reads %s without a stage, and as before for a platform intent', (code, sentence) => {
    expect(native(code).sentence).toBe(sentence);
    expect(FAILURE_SENTENCES[code]).toMatch(/stage/);
    expect(describeFailure(code).sentence).toBe(FAILURE_SENTENCES[code]);
    expect(describeFailure(code, null, { native: false }).sentence).toBe(FAILURE_SENTENCES[code]);
  });

  it.each([
    'no_cli',
    'credential_unavailable',
    'credential_invalid',
    'credential_quota_exhausted',
    'mcp_secret_error',
    'package_registry_error',
    'gateway_grant_retirement_failed',
  ])('keeps the wording of %s, which names no stage', (code) => {
    expect(native(code).sentence).toBe(FAILURE_SENTENCES[code]);
  });

  it('says what a member can do about the reasons a member can do something about', () => {
    expect(native('native_methodology_source_unreachable').sentence).toMatch(
      /methodology setting of the space/,
    );
    expect(native('native_methodology_setting_invalid').sentence).toMatch(
      /methodology setting of the space/,
    );
    expect(native('native_storage_unavailable').sentence).toBe(
      'The agent runtime has no workspace storage for native intents.',
    );
    expect(native('credential_invalid').sentence).toMatch(/settings/);
  });

  it('answers a platform intent as before for a reason only a native run has', () => {
    for (const code of Object.keys(NATIVE_FAILURE_SENTENCES)) {
      expect(describeFailure(code).sentence, code).toBe(
        FAILURE_SENTENCES[code] ?? GENERIC_FAILURE_SENTENCE,
      );
    }
    expect(describeFailure('native_turn_timeout').sentence).toBe(GENERIC_FAILURE_SENTENCE);
    expect(describeFailure('checkout_failed', 'clone refused').sentence).toBe(
      GENERIC_FAILURE_SENTENCE,
    );
  });

  it('falls back to the generic sentence for a reason it does not know, and keeps the code', () => {
    expect(native('native_brand_new', 'something odd')).toEqual({
      code: 'native_brand_new',
      sentence: GENERIC_FAILURE_SENTENCE,
      technical: 'native_brand_new: something odd',
    });
  });

  it('reads the reason from the start of the recorded text', () => {
    expect(native(null, 'native_methodology_install_failed: step 3 failed\nexit 1')).toEqual({
      code: 'native_methodology_install_failed',
      sentence: NATIVE_FAILURE_SENTENCES.native_methodology_install_failed,
      technical: 'native_methodology_install_failed: step 3 failed\nexit 1',
    });
  });
});

describe('failureDetail', () => {
  it('names the package registry a stage could not prepare, beside its sentence', () => {
    const detail =
      'The package registry "Corp npm" no longer exists. A platform administrator deleted it after this intent started, and the intent cannot use it any more.';
    const failure = describeFailure(
      undefined,
      `stage_failed: code-generation: package_registry_error: ${detail}`,
    );

    expect(failure).toMatchObject({
      code: 'package_registry_error',
      stageId: 'code-generation',
      sentence: FAILURE_SENTENCES.package_registry_error,
    });
    expect(failureDetail(failure)).toContain('"Corp npm" no longer exists');
    expect(failureDetail(describeFailure('package_registry_error', detail, { native: true }))).toBe(
      detail,
    );
  });

  it('is what was recorded beside the code, with its lines', () => {
    expect(failureDetail(describeFailure('native_turn_timeout', 'line one\nline two'))).toBe(
      'line one\nline two',
    );
    expect(failureDetail(describeFailure(null, 'native_turn_timeout: line one\nline two'))).toBe(
      'line one\nline two',
    );
  });

  it('is nothing when the record holds the code alone', () => {
    expect(failureDetail(describeFailure('native_turn_timeout', 'native_turn_timeout'))).toBeNull();
    expect(failureDetail(describeFailure('native_turn_timeout', null))).toBeNull();
    expect(failureDetail(describeFailure(null, 'native_turn_timeout'))).toBeNull();
    expect(failureDetail(describeFailure())).toBeNull();
  });

  it('is nothing when the record repeats the sentence', () => {
    const sentence = NATIVE_FAILURE_SENTENCES.native_turn_timeout;
    expect(
      failureDetail(describeFailure('native_turn_timeout', sentence, { native: true })),
    ).toBeNull();
  });

  it('keeps a text without a code', () => {
    expect(failureDetail(describeFailure(undefined, 'Free text from somewhere'))).toBe(
      'Free text from somewhere',
    );
  });
});
